#!/usr/bin/env node
// Run: LIVESTREAM_LOAD_DATABASE_URL=postgres://postgres@127.0.0.1:5439/postgres node scripts/livestream-load.mjs
// Requires a disposable localhost PostgreSQL admin connection with CREATEDB.
// Starts an isolated copy of the real Next API, migrates a new DB, then drops it.
// Measures API/DB access, not CDN video delivery or three-hour playback.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  lstat,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import postgres from "postgres";

export function localAdminUrl(value) {
  if (!value)
    throw new Error(
      "Set LIVESTREAM_LOAD_DATABASE_URL to a disposable localhost PostgreSQL admin URL (database: postgres)",
    );
  const url = new URL(value);
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol));
  assert.ok(
    ["127.0.0.1", "[::1]"].includes(url.hostname),
    "Use a literal loopback database host",
  );
  assert.equal(
    url.pathname,
    "/postgres",
    "Admin connection must target /postgres",
  );
  assert.equal(url.search, "", "Database URL parameters are not allowed");
  return url;
}

const digest = (value) => createHash("sha256").update(value).digest("hex");
const token = () => randomBytes(32).toString("base64url");

async function freePort() {
  const socket = createServer();
  await new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", resolve);
  });
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

async function cleanupTemp(work) {
  const tempRoot = await realpath(tmpdir());
  const resolved = await realpath(work);
  assert.equal(
    path.dirname(resolved),
    tempRoot,
    "Cleanup must stay directly under the temp directory",
  );
  assert.match(path.basename(resolved), /^livestream-load-[A-Za-z0-9]+$/);
  assert.equal(
    (await lstat(work)).isSymbolicLink(),
    false,
    "Temp root must not be a link",
  );
  // Unlink junctions/symlinks without ever traversing their targets.
  async function unlinkLinks(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isSymbolicLink())
        await rm(target, { recursive: false, force: true });
      else if (entry.isDirectory()) await unlinkLinks(target);
    }
  }
  await unlinkLinks(resolved);
  await rm(resolved, { recursive: true, force: true });
}

export async function main() {
  const adminUrl = localAdminUrl(process.env.LIVESTREAM_LOAD_DATABASE_URL);
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const database = `livestream_load_${randomUUID().replaceAll("-", "")}`;
  const admin = postgres(adminUrl.toString(), { max: 1, connect_timeout: 5 });
  let sql,
    child,
    work,
    created = false;
  let log = "";
  try {
    await admin`CREATE DATABASE ${admin(database)}`;
    created = true;
    const url = new URL(adminUrl);
    url.pathname = `/${database}`;
    sql = postgres(url.toString(), {
      max: 1,
      prepare: false,
      onnotice: () => {},
    });
    for (const name of (await readdir(path.join(root, "db/migrations")))
      .filter((name) => name.endsWith(".sql"))
      .sort()) {
      await sql.unsafe(
        await readFile(path.join(root, "db/migrations", name), "utf8"),
      );
    }
    const [event] =
      await sql`INSERT INTO events(title,starts_at,ends_at,timezone,venue,instagram)
      VALUES ('Local load test',now()-interval '1 hour',now()+interval '2 hours','UTC','localhost','local') RETURNING id`;
    const [ticketClass] =
      await sql`INSERT INTO ticket_classes(event_id,name,mode,price)
      VALUES (${event.id},'Local stream','LIVESTREAM',10000) RETURNING id`;
    // LIVE simulation issues no media URL and never invokes a paid provider.
    const config = {
      provider: "simulation",
      state: "LIVE",
      viewerAccess: true,
      scheduledStart: new Date(Date.now() - 3_600_000).toISOString(),
      scheduledEnd: new Date(Date.now() + 7_200_000).toISOString(),
    };
    await sql`UPDATE site_settings SET value=${sql.json(config)} WHERE key='stream'`;
    const viewers = Array.from({ length: 1000 }, (_, i) => ({
      id: randomUUID(),
      order: randomUUID(),
      entitlement: randomUUID(),
      email: `load-${i}@example.invalid`,
      claim: token(),
      session: null,
    }));
    await sql.begin(async (tx) => {
      await tx`INSERT INTO orders ${tx(
        viewers.map((v) => ({
          id: v.order,
          idempotency_key: randomUUID(),
          status: "CONFIRMED",
          total: 10000,
          expires_at: new Date(Date.now() + 86_400_000),
          buyer_email: v.email,
          is_demo: true,
        })),
      )}`;
      await tx`INSERT INTO order_items ${tx(
        viewers.map((v) => ({
          order_id: v.order,
          class_id: ticketClass.id,
          quantity: 1,
          unit_price: 10000,
        })),
      )}`;
      await tx`INSERT INTO stream_entitlements ${tx(
        viewers.map((v) => ({
          id: v.entitlement,
          event_id: event.id,
          order_id: v.order,
          active: true,
        })),
      )}`;
      await tx`INSERT INTO claim_sessions ${tx(
        viewers.map((v) => ({
          id: v.id,
          token_hash: digest(v.claim),
          destination_hash: digest(v.email),
          scope: "LIVESTREAM",
          expires_at: new Date(Date.now() + 86_400_000),
        })),
      )}`;
    });
    work = await mkdtemp(path.join(tmpdir(), "livestream-load-"));
    await mkdir(path.join(work, "app/api/livestream/access"), {
      recursive: true,
    });
    await cp(
      path.join(root, "app/api/livestream/access/route.ts"),
      path.join(work, "app/api/livestream/access/route.ts"),
    );
    await cp(path.join(root, "lib"), path.join(work, "lib"), {
      filter: (file) => !file.endsWith("buyer-checkout.ts"),
      recursive: true,
    });
    for (const name of ["package.json", "tsconfig.json", "next.config.ts"])
      await cp(path.join(root, name), path.join(work, name));
    await writeFile(
      path.join(work, "app/layout.tsx"),
      'import type { ReactNode } from "react";\nexport default function Layout({ children }: { children: ReactNode }) { return <html lang="en"><body>{children}</body></html>; }\n',
    );
    await symlink(
      path.join(root, "node_modules"),
      path.join(work, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const port = await freePort();
    const endpoint = `http://127.0.0.1:${port}/api/livestream/access`;
    // Inherit OS essentials only: no .env files, provider credentials or production URLs.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        /^(path|systemroot|windir|comspec|temp|tmp|home|userprofile|appdata|localappdata)$/i.test(
          key,
        ),
      ),
    );
    const childOptions = {
      cwd: work,
      env: {
        ...env,
        NODE_ENV: "production",
        NEXT_TELEMETRY_DISABLED: "1",
        DEMO_MODE: "true",
        DEMO_LOCAL: "true",
        DEMO_DATABASE_URL: url.toString(),
        DATABASE_URL: "",
        DB_POOL_MAX: "2",
        REAL_TRANSACTIONS_ENABLED: "false",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    };
    const next = path.join(root, "node_modules/next/dist/bin/next");
    function launch(args) {
      const process = spawn(processExecPath, [next, ...args], childOptions);
      process.on("error", (error) => {
        log += error.message;
      });
      for (const stream of [process.stdout, process.stderr])
        stream.on("data", (chunk) => {
          log = (log + chunk).slice(-12000);
        });
      return process;
    }
    const processExecPath = process.execPath;
    console.log("Building isolated production API (type checks enabled)...");
    child = launch(["build", work, "--webpack"]);
    const buildCode = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
    assert.equal(buildCode, 0, `Isolated production build failed\n${log}`);
    console.log(log);
    log = "";
    child = launch([
      "start",
      work,
      "--hostname",
      "127.0.0.1",
      "--port",
      String(port),
    ]);
    async function request(viewer, body = {}, expected = 200) {
      const start = performance.now();
      const response = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          ...(viewer ? { Cookie: `sof_stream_claim=${viewer.claim}` } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      const payload = await response.json();
      assert.equal(response.status, expected, payload.error);
      if (expected === 200) {
        assert.match(payload.session, /^[A-Za-z0-9_-]{43}$/);
        assert.equal(payload.config.state, "LIVE");
        assert.equal(payload.playback?.provider, "simulation");
        viewer.session = payload.session;
      }
      return performance.now() - start;
    }
    let ready = false;
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline && child.exitCode === null) {
      try {
        await request(null, {}, 401);
        ready = true;
        break;
      } catch {
        await sleep(250);
      }
    }
    assert.ok(ready, `Isolated API did not start\n${log}`);
    const results = [];
    async function wave(scope, phase, body) {
      const latencies = [],
        errors = {};
      const start = performance.now();
      await Promise.all(
        viewers.slice(0, scope).map(async (v) => {
          try {
            latencies.push(await request(v, body(v)));
          } catch (error) {
            errors[error.message] = (errors[error.message] ?? 0) + 1;
          }
        }),
      );
      latencies.sort((a, b) => a - b);
      const seconds = (performance.now() - start) / 1000;
      const percentile = (p) =>
        Math.round(
          latencies[Math.max(0, Math.ceil(latencies.length * p) - 1)] ?? 0,
        );
      const [dbStats] =
        await sql`SELECT count(*)::int connections,count(*) FILTER(WHERE wait_event_type='Lock')::int lock_waiters FROM pg_stat_activity WHERE datname=current_database()`;
      const result = {
        ...dbStats,
        runnerRSS: process.memoryUsage().rss,
        viewers: scope,
        phase,
        requests: scope,
        ok: latencies.length,
        errors,
        seconds: +seconds.toFixed(2),
        rps: +(scope / seconds).toFixed(1),
        p50_ms: percentile(0.5),
        p95_ms: percentile(0.95),
        p99_ms: percentile(0.99),
        over_client_deadline: latencies.filter((ms) => ms > 10_000).length,
      };
      results.push(result);
      console.log(JSON.stringify(result));
      assert.equal(
        latencies.length,
        scope,
        `Failed ${scope} viewer ${phase} wave`,
      );
    }
    for (const scope of [100, 250, 500, 750, 1000]) {
      await sql`UPDATE stream_viewer_sessions SET active=false,ended_at=now() WHERE active=true`;
      for (const v of viewers) v.session = null;
      await wave(scope, "join", () => ({}));
      await wave(scope, "heartbeat", (v) => ({
        session: v.session,
        refreshPlayback: false,
      }));
      await wave(scope, "reconnect", (v) => ({
        session: v.session,
        refreshPlayback: true,
      }));
      const [{ total }] =
        await sql`SELECT count(*)::int AS total FROM stream_viewer_sessions WHERE active=true`;
      assert.equal(total, scope);
      await request(viewers[0], { session: viewers[1].session }, 409);
      await request(viewers[0], {}, 200);
      const previous = viewers[0].session;
      await request(viewers[0], {});
      await request(viewers[0], { session: previous }, 200);
      await sql`UPDATE stream_viewer_sessions SET last_heartbeat=now() WHERE token_hash=${digest(viewers[0].session)}`;
      const [before] =
        await sql`SELECT last_heartbeat FROM stream_viewer_sessions WHERE token_hash=${digest(viewers[0].session)}`;
      await request(viewers[0], { session: viewers[0].session });
      const [throttled] =
        await sql`SELECT last_heartbeat FROM stream_viewer_sessions WHERE token_hash=${digest(viewers[0].session)}`;
      assert.equal(
        +throttled.last_heartbeat,
        +before.last_heartbeat,
        "Early heartbeat must not write",
      );
      await sql`UPDATE stream_viewer_sessions SET last_heartbeat=now()-interval '20 seconds' WHERE token_hash=${digest(viewers[0].session)}`;
      await request(viewers[0], { session: viewers[0].session });
      const [renewed] =
        await sql`SELECT last_heartbeat>now()-interval '5 seconds' AS fresh FROM stream_viewer_sessions WHERE token_hash=${digest(viewers[0].session)}`;
      assert.equal(renewed.fresh, true, "Due heartbeat must renew");
      await sql`UPDATE stream_entitlements SET active=false WHERE id=${viewers[0].entitlement}`;
      await request(viewers[0], { session: viewers[0].session }, 403);
      await sql`UPDATE stream_entitlements SET active=true WHERE id=${viewers[0].entitlement}`;
      await sql`UPDATE stream_viewer_sessions SET last_heartbeat=now()-interval '91 seconds' WHERE token_hash=${digest(viewers[0].session)}`;
      await request(viewers[0], { session: viewers[0].session }, 409);
    }
    // Exercise the same browser cookie through a broadcast interruption and return.
    const v = viewers[1];
    for (const state of ["INTERRUPTED", "LIVE"]) {
      await sql`UPDATE site_settings SET value=${sql.json({ ...config, state })} WHERE key='stream'`;
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          Cookie: "sof_stream_claim=" + v.claim,
          "content-type": "application/json",
        },
        body: JSON.stringify({ session: v.session }),
      });
      const payload = await response.json();
      assert.equal(response.status, 200);
      assert.equal(payload.config.state, state);
      assert.ok(payload.session === v.session);
      if (state === "INTERRUPTED") assert.equal(payload.playback, null);
      else assert.equal(payload.playback.provider, "simulation");
    }
    const duration = Number(process.env.SOF_LOAD_SECONDS ?? 0);
    if (duration > 0) {
      const start = performance.now(),
        times = [],
        errors = [];
      const [plan] =
        await sql`EXPLAIN (ANALYZE,FORMAT JSON) SELECT * FROM stream_slots WHERE id=${viewers[1].entitlement}`;
      console.log(JSON.stringify({ plan: plan["QUERY PLAN"] }));
      await request(viewers[0], {});
      let peak = 0,
        locks = 0;
      const monitor = setInterval(async () => {
        const [stats] =
          await sql`select count(*)::int n,count(*) filter(where wait_event_type='Lock')::int locks from pg_stat_activity where datname=current_database()`;
        peak = Math.max(peak, stats.n);
        locks += stats.locks;
      }, 3000);
      try {
        await Promise.all(
          viewers.map(async (v, i) => {
            await sleep(i * 20);
            while (performance.now() - start < duration * 1000) {
              try {
                times.push(
                  await request(v, {
                    session: v.session,
                    refreshPlayback: false,
                  }),
                );
              } catch (err) {
                errors.push(err.name);
              }
              await sleep(20000 + Math.random() * 3000);
            }
          }),
        );
      } finally {
        clearInterval(monitor);
      }
      times.sort((a, b) => a - b);
      const [totals] =
        await sql`select count(*)::int n,count(distinct claim_session_id)::int buyers from stream_viewer_sessions where active and last_heartbeat>now()-interval '90 seconds'`;
      console.log(
        JSON.stringify({
          duration,
          requests: times.length,
          rps: times.length / duration,
          errors: errors.length,
          peak,
          locks,
          totals,
          ms: [0.5, 0.95, 0.99].map((p) => times[Math.floor(times.length * p)]),
        }),
      );
      assert.equal(errors.length, 0);
      assert.equal(totals.n, 1000);
      assert.equal(totals.buyers, 1000);
    }
    console.log(
      JSON.stringify({
        passed: true,
        clientDeadlineMs: 10_000,
        loadSloPassed: results.every(
          (result) =>
            result.over_client_deadline === 0 && result.p95_ms < 10_000,
        ),
        productionReady: false,
        poolMax: 2,
        mode: "isolated next build + next start / PostgreSQL; no media or paid-provider traffic; full playback readiness unverified",
        results,
      }),
    );
  } finally {
    if (child && child.exitCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await exited;
    }
    if (sql) await sql.end({ timeout: 5 });
    if (created) {
      await admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=${database} AND pid<>pg_backend_pid()`;
      await admin`DROP DATABASE ${admin(database)}`;
    }
    await admin.end({ timeout: 5 });
    if (work) {
      await cleanupTemp(work);
    }
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });

import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import {
  cp,
  mkdtemp,
  symlink,
  unlink,
  rm,
  readdir,
  mkdir,
  readFile,
} from "node:fs/promises";
import { join, resolve, basename } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import postgres from "postgres";
import { setTimeout as sleep } from "node:timers/promises";

const phase = process.argv[2];
assert(["before", "after"].includes(phase));
const help = process.argv.includes("--payment-help");
if (help) assert.equal(phase, "after");
const out = resolve(help ? "artifacts/screenshots/v32" : "artifacts/screenshots/v31", phase);
const root = await mkdtemp(join(tmpdir(), "visual31-"));
const name = "visual31_" + randomBytes(8).toString("hex");
const base = "postgres://postgres@127.0.0.1:58431/";
import { origin as url, migrationFiles } from "./visual31-checks.mjs";
const safe = Object.fromEntries(
  Object.entries(process.env).filter(([k]) =>
    /^(path|systemroot|windir|comspec|temp|tmp|home|userprofile|appdata|localappdata|PLAYWRIGHT_BROWSERS_PATH)$/i.test(
      k,
    ),
  ),
);
for (const k of Object.keys(process.env))
  if (!(k in safe)) delete process.env[k];
const env = {
  ...safe,
  APP_URL: url,
  NEXT_PUBLIC_APP_URL: url,
  DATABASE_URL: base + name,
  DB_TARGET: "development",
  NODE_ENV: "production",
  VERCEL_ENV: "preview",
  REAL_TRANSACTIONS_ENABLED: "false",
  DEMO_MODE: "false",
  UAT_MODE: "false",
  EMAIL_PROVIDER: "disabled",
  NOTIFICATION_PROVIDER: "disabled",
  PAYMENT_PROVIDER: "static_qris",
  NEXT_TELEMETRY_DISABLED: "1",
  STREAM_ACCESS_CODE_SECRET: randomBytes(32).toString("hex"),
};
const admin = postgres(base + "postgres", { max: 1 });
let sql,
  server,
  created = false;
try {
  await mkdir(out, { recursive: true });
  await symlink(
    resolve("node_modules"),
    join(root, "node_modules"),
    "junction",
  );
  await cp("package.json", join(root, "package.json"));
  await cp(".next", join(root, ".next"), {
    recursive: true,
    filter: (p) =>
      ![
        ".next/node_modules",
        ".next/cache",
        ".next/dev",
        ".next/standalone",
      ].includes(p.replaceAll("\\", "/")) && !basename(p).startsWith(".env"),
  });
  await symlink(
    resolve(".next/node_modules"),
    join(root, ".next/node_modules"),
    "junction",
  );
  await symlink(resolve("public"), join(root, "public"), "junction");
  console.log(
    "Copied build",
    await readFile(join(root, ".next/BUILD_ID"), "utf8"),
  );
  for (let n = 0; ; n++) {
    try {
      await admin`select 1`;
      break;
    } catch (e) {
      if (n > 200 || e.code !== "57P03") throw e;
      await sleep(2500);
    }
  }
  await admin`create database ${admin(name)}`;
  created = true;
  sql = postgres(base + name, { max: 1, onnotice: () => {} });
  const [target] =
    await sql`select current_database() db,inet_server_port() port`;
  assert(target.db === name && target.port === 58431);
  const dir = join(root, "db/migrations");
  await mkdir(dir, { recursive: true });
  const entries = await readdir("db/migrations");
  const files = phase==="before" ? migrationFiles(entries) : entries.filter(f=>/^\d{3}-.*\.sql$/.test(f)).sort();
  for (const f of files) await cp(join("db/migrations", f), join(dir, f));
  const migrate = spawn(process.execPath, [resolve("scripts/migrate.mjs")], {
    cwd: root,
    env,
    windowsHide: true,
    stdio: ["ignore", "ignore", "inherit"],
  });
  assert.equal((await once(migrate, "exit"))[0], 0);
  console.log("Migrated", files.length);
  server = spawn(
    process.execPath,
    [
      resolve("node_modules/next/dist/bin/next"),
      "start",
      "-H",
      "127.0.0.1",
      "-p",
      "3192",
    ],
    { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  server.stderr.on("data", chunk => console.warn("Next diagnostic",String(chunk).match(/EADDRINUSE|ECONNREFUSED|MODULE_NOT_FOUND|ENOMEM|EACCES|RangeError|SyntaxError/)?.[0] ?? "server error"));
  await Promise.race([
    new Promise((r) =>
      server.stdout.on("data", (d) => {
        if (String(d).includes("Ready")) r();
      }),
    ),
    once(server, "exit").then(() => {
      throw Error("Server stopped");
    }),
    sleep(120000, null, { ref: false }).then(() => {
      throw Error("Startup timeout");
    }),
  ]);
  console.log("Ready");
  await (
    help ? await import("../tests/expired-help.browser.mjs") : await import("./visual31-scenes.mjs")
  ).capture({ sql, url, out, safe });
} finally {
  if (server && server.exitCode === null) {
    const exit = once(server, "exit");
    server.kill();
    await exit;
  }
  await sql?.end();
  if (created) await admin`drop database ${admin(name)} with (force)`;
  await admin.end();
  for (const folder of [".next/node_modules", "public", "node_modules"])
    await unlink(join(root, folder)).catch(() => {});
  await rm(root, { recursive: true, force: true });
}

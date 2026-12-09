import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { chromium } from "playwright";
import { browserLaunchOptions } from "../scripts/browser-launch.mjs";

// Explicit invocation only: owns port 3191 and its own database on the local test cluster.
assert.ok(process.argv.includes("--run") || process.argv.includes("--prepare"), "Use --prepare (DB only) or --run (starts isolated local app)");
const project = fileURLToPath(new URL("../", import.meta.url));
const appUrl = "http://127.0.0.1:3191";
const databaseName = "sof_finance_reconciliation_test";
const databaseUrl = `postgresql://postgres@127.0.0.1:58431/${databaseName}`;
const privateRoot = join(homedir(), ".codex", "private", "symphonyoffaith");
await mkdir(privateRoot, { recursive: true });
const evidence = await mkdtemp(join(privateRoot, "finance-reconciliation-"));
const env = { ...process.env, DATABASE_URL: databaseUrl, DEMO_DATABASE_URL: "", DB_TARGET: "development",
  NODE_ENV: "production", VERCEL_ENV: "production", DEMO_MODE: "false", DEMO_PRODUCTION: "false",
  REAL_TRANSACTIONS_ENABLED: "true", DELIVERY_TEST_ENABLED: "false", APP_URL: appUrl,
  NEXT_PUBLIC_APP_URL: appUrl, EMAIL_PROVIDER: "disabled", NOTIFICATION_PROVIDER: "disabled", PAYMENT_PROVIDER: "static_qris" };
const report = { database: databaseName, port: 3191, checks: [], passed: false };
let app, browser, sql, serverLog = "", appStopped = true;
const ids = [];
let staffId;
const snapshot = async id => (await sql`SELECT id,status,attempts,manual_retry_count,dispatch_key,provider_reference,
  failure_class,next_attempt_at,submission_started_at FROM delivery_jobs WHERE id=${id}`)[0];
const audits = id => sql`SELECT actor_id,action,resource_id,details FROM audit_logs WHERE resource_id=${id} ORDER BY id`;
function command(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += chunk; });
    child.on("error", reject);
    child.on("exit", code => code === 0 ? resolve(output) : reject(Error(`Local setup command failed (${code}): ${output.slice(-2000)}`)));
  });
}
try {
  const admin = postgres("postgresql://postgres@127.0.0.1:58431/postgres", { max: 1 });
  try {
    if (!(await admin`SELECT 1 FROM pg_database WHERE datname=${databaseName}`).length) {
      await admin.unsafe("CREATE DATABASE sof_finance_reconciliation_test");
    }
  } finally { await admin.end(); }
  await writeFile(join(evidence, "migrations.log"), await command(["scripts/migrate.mjs"]));
  sql = postgres(databaseUrl, { max: 2 });
  const [target] = await sql`SELECT current_database() AS name,inet_server_port() AS port`;
  assert.deepEqual({ ...target }, { name: databaseName, port: 58431 });
  const [constraint] = await sql`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
    WHERE conrelid='delivery_jobs'::regclass AND conname='delivery_jobs_status_check'`;
  assert.ok(constraint.definition.includes("'READ'"), "Migration 035 required");
  const token = randomBytes(32).toString("base64url");
  const run = randomUUID();
  const fixtures = await sql.begin(async tx => {
    const [staff] = await tx`INSERT INTO users(name,email,password_hash,role,is_demo)
      VALUES ('Finance reconciliation browser',${`finance-${run}@example.test`},'not-a-login-password','FINANCE',false) RETURNING id`;
    staffId = staff.id;
    await tx`INSERT INTO sessions(token_hash,user_id,expires_at)
      VALUES (${createHash("sha256").update(token).digest("hex")},${staffId},now()+interval '1 hour')`;
    const result = [];
    for (const [name, status, reference] of [
      ["sent-read", "SENT", `local-receipt-${run}`],
      ["unknown-accepted", "UNKNOWN", null],
      ["unknown-not-accepted", "UNKNOWN", null],
      ["unknown-read", "UNKNOWN", null],
    ]) {
      const [order] = await tx`INSERT INTO orders(idempotency_key,status,total,expires_at,is_demo,buyer_name)
        VALUES (${randomUUID()},'CONFIRMED',100000,now()+interval '1 day',false,${`Finance ${name} ${run}`}) RETURNING id`;
      const [job] = await tx`INSERT INTO delivery_jobs(order_id,channel,kind,recipient,status,attempts,provider_name,provider_reference,
        failure_class,submission_started_at,next_attempt_at,updated_at)
        VALUES (${order.id},'WHATSAPP','ORDER_FULFILLMENT','0000000000',${status},1,'local-fixture',${reference},
          ${status === "UNKNOWN" ? "UNKNOWN" : null},now()-interval '20 minutes',now()+interval '1 day',now()-interval '20 minutes') RETURNING id,dispatch_key`;
      result.push({ name, ...job, orderId: order.id, reference });
    }
    return result;
  });
  ids.push(...fixtures);
  await writeFile(join(evidence, "fixtures.json"), JSON.stringify(fixtures, null, 2));
  report.checks.push("Dedicated local database migrated through READ schema; synthetic FINANCE session and four delivery fixtures created");
  if (process.argv.includes("--prepare")) {
    report.prepared = true;
  } else {
    app = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", "3191"], {
      cwd: project, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    appStopped = false;
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error("Local app startup timeout")), 45_000);
      app.once("error", error => { clearTimeout(timeout); reject(error); });
      app.once("exit", code => { clearTimeout(timeout); reject(Error(`Local app exited (${code})`)); });
      app.stderr.on("data", chunk => { serverLog += chunk; });
      app.stdout.on("data", chunk => {
        serverLog += chunk;
        if (String(chunk).includes("Ready")) { clearTimeout(timeout); resolve(); }
      });
    });
    browser = await chromium.launch(browserLaunchOptions());
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const external = [];
    await context.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin === appUrl) return route.continue();
      external.push(url.origin); return route.abort();
    });
    await context.addCookies([{ name: "sof_session", value: token, url: appUrl, httpOnly: true, sameSite: "Lax" },
      { name: "sof_locale", value: "en", url: appUrl }]);
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", error => pageErrors.push(error.message));
    page.setDefaultTimeout(15_000);
    async function open(job) {
      const response = await page.goto(`${appUrl}/admin/deliveries?q=${job.orderId}&channel=WHATSAPP`);
      assert.equal(response.status(), 200);
      await page.getByRole("heading", { name: "Deliveries", exact: true }).waitFor();
      const row = page.locator("tr").filter({ has: page.locator(`input[name="id"][value="${job.id}"]`) });
      assert.equal(await row.count(), 1, "App must read this harness's isolated fixture database");
      assert.equal(await row.getByRole("button", { name: "Queue retry", exact: true }).count(), 0);
      await row.getByText("Reconcile with provider", { exact: true }).click();
      return row.locator("form").filter({ has: page.locator('select[name="outcome"]') });
    }
    async function submit(form, outcome, reference, reason, expected) {
      await form.locator('[name="outcome"]').selectOption(outcome);
      await form.locator('[name="providerReference"]').fill(reference);
      await form.locator('[name="reason"]').fill(reason);
      await form.evaluate(element => { element.noValidate = true; }); // Exercise server validation as well as native constraints.
      await Promise.all([
        page.waitForURL(url => url.searchParams.get("result") === expected),
        form.getByRole("button", { name: "Record reconciliation", exact: true }).click(),
      ]);
      await page.getByRole("status").filter({ hasText: expected === "reconciled" ? "No message was sent" : "cannot be resent" }).waitFor();
    }
    async function unchanged(job, before) {
      assert.deepEqual(await snapshot(job.id), before);
      assert.equal((await audits(job.id)).length, 0);
    }
    async function success(job, outcome, reference, previousStatus, reason) {
      const before = await snapshot(job.id);
      await submit(await open(job), outcome, reference, reason, "reconciled");
      const after = await snapshot(job.id);
      assert.equal(after.status, outcome === "NOT_ACCEPTED" ? "FAILED" : outcome);
      assert.equal(after.provider_reference, reference || null);
      for (const key of ["attempts", "manual_retry_count", "dispatch_key", "next_attempt_at", "submission_started_at"]) {
        assert.deepEqual(after[key], before[key], `${key} must not change: reconciliation cannot resend`);
      }
      const entries = await audits(job.id);
      const entry = entries.at(-1);
      assert.equal(entry.actor_id, staffId);
      assert.equal(entry.action, "RECONCILE_DELIVERY");
      assert.equal(entry.details.outcome, outcome);
      assert.equal(entry.details.previousStatus, previousStatus);
      assert.equal(entry.details.dispatchKey, before.dispatch_key);
      assert.equal(entry.details.previousProviderReference, before.provider_reference);
      assert.equal(entry.details.provider, "local-fixture");
      assert.equal(entry.details.reason, reason);
      assert.equal(entry.details.providerReference, reference || null);
      if (outcome === "NOT_ACCEPTED") {
        assert.equal(after.failure_class, "PERMANENT");
        assert.equal(await page.getByRole("button", { name: "Queue retry", exact: true }).count(), 1);
      } else {
        assert.equal(await page.getByRole("button", { name: "Queue retry", exact: true }).count(), 0);
      }
      if (outcome === "READ") {
        assert.equal(await page.getByText("Reconcile with provider", { exact: true }).count(), 0);
        assert.ok((await page.locator("tbody").textContent()).includes("Read"));
      }
      report.checks.push(`${job.name}: ${previousStatus} => ${after.status}; FINANCE audit evidence verified; attempts/dispatch/retry unchanged`);
      await page.screenshot({ path: join(evidence, `${job.name}-${outcome}.png`), fullPage: true });
      return entries;
    }
    const sent = fixtures[0], before = await snapshot(sent.id);
    let form = await open(sent);
    assert.equal(await form.locator('textarea[name="reason"]').getAttribute("required"), "");
    assert.equal(await form.locator('textarea[name="reason"]').getAttribute("minlength"), "10");
    await submit(form, "READ", "", "Local receipt reviewed with read confirmation", "unavailable");
    await unchanged(sent, before);
    await submit(await open(sent), "READ", sent.reference, "", "unavailable");
    await unchanged(sent, before);
    await submit(await open(sent), "READ", sent.reference, "short", "unavailable");
    await unchanged(sent, before);
    await submit(await open(sent), "READ", "different-local-receipt", "Local receipt reference mismatch test evidence", "unavailable");
    await unchanged(sent, before);
    report.checks.push("SENT => READ rejects missing reference, missing/short evidence, and mismatched receipt reference; no mutation/audit/retry");
    assert.equal((await success(sent, "READ", sent.reference, "SENT", "Local receipt confirms the synthetic message was read")).length, 1);
    const accepted = fixtures[1], acceptedRef = `local-unknown-${run}`;
    await success(accepted, "SENT", acceptedRef, "UNKNOWN", "Local receipt confirms acceptance; delivery not yet confirmed");
    assert.equal((await success(accepted, "READ", acceptedRef, "SENT", "Local receipt now confirms read for the accepted message")).length, 2);
    await success(fixtures[2], "NOT_ACCEPTED", "", "UNKNOWN", "Local provider receipt confirms this message was never accepted");
    await success(fixtures[3], "READ", `local-direct-read-${run}`, "UNKNOWN", "Local receipt confirms acceptance and read in one reconciliation");
    assert.equal(Number((await sql`SELECT count(*) AS count FROM delivery_jobs WHERE order_id IN ${sql(fixtures.map(f => f.orderId))}`)[0].count), 4);
    assert.equal(Number((await sql`SELECT count(*) AS count FROM audit_logs WHERE resource_id IN ${sql(fixtures.map(f => f.id))} AND action<>'RECONCILE_DELIVERY'`)[0].count), 0);
    assert.deepEqual(external, []);
    assert.deepEqual(pageErrors, []);
    report.jobs = await Promise.all(fixtures.map(async job => ({ name: job.name, snapshot: await snapshot(job.id), audit: await audits(job.id) })));
    report.passed = true;
  }
} catch (error) {
  report.failure = error.stack;
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (app && app.exitCode === null) {
    const exited = new Promise(resolve => app.once("exit", resolve));
    app.kill(); await exited;
  }
  appStopped = true;
  if (sql) {
    // Keep only evidence artifacts; clean up this run's synthetic records.
    await sql.begin(async tx => {
      for (const job of ids) {
        await tx`DELETE FROM audit_logs WHERE resource_id=${job.id}`;
        await tx`DELETE FROM delivery_jobs WHERE id=${job.id}`;
        await tx`DELETE FROM orders WHERE id=${job.orderId}`;
      }
      if (staffId) {
        await tx`DELETE FROM sessions WHERE user_id=${staffId}`;
        await tx`DELETE FROM users WHERE id=${staffId}`;
      }
    });
    await sql.end();
  }
  await writeFile(join(evidence, "next-server.log"), serverLog);
  await writeFile(join(evidence, "results.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, prepared: report.prepared ?? false, checks: report.checks, failure: report.failure, evidence, appStopped }));
}

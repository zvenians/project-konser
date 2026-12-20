// PostgreSQL test cluster only. No external providers or live test credentials.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import postgres from "postgres";
import { startS3TestServer, testR2 } from "./s3-test-server.mjs";
const base = "postgres://postgres@127.0.0.1:58431/";
const safe = Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    /^(path|systemroot|windir|comspec|temp|tmp|home|userprofile|appdata|localappdata|CI|PLAYWRIGHT_BROWSERS_PATH)$/i.test(
      key,
    ),
  ),
);
const env = {
  ...safe,
  SOF_SHOTS: process.env.SOF_SHOTS ?? "",
  ...(process.env.SOF_TEST_PG_BIN
    ? { SOF_TEST_PG_BIN: process.env.SOF_TEST_PG_BIN }
    : {}),
  ...(process.env.RECOVERY_TEST_MODULE
    ? { RECOVERY_TEST_MODULE: process.env.RECOVERY_TEST_MODULE }
    : {}),
  ...testR2,
  DB_TARGET: "development",
  NODE_ENV: "test",
  VERCEL_ENV: "preview",
  REAL_TRANSACTIONS_ENABLED: "false",
  DEMO_MODE: "false",
  DEMO_PRODUCTION: "false",
  UAT_MODE: "false",
  DELIVERY_TEST_ENABLED: "false",
  EMAIL_PROVIDER: "disabled",
  NOTIFICATION_PROVIDER: "disabled",
  PAYMENT_PROVIDER: "static_qris",
  ALLOW_LEGACY_BLOB_READS: "false",
  STREAM_ACCESS_CODE_SECRET: randomBytes(32).toString("hex"),
  DATABASE_URL: base + "sof_operations_test",
  APP_URL: "http://127.0.0.1:3190",
  NEXT_TELEMETRY_DISABLED: "1",
};
async function run(args, options = {}) {
  console.log("Testing", args.join(" "));
  const child = spawn(process.execPath, args, {
    env: { ...env, ...options },
    stdio: "inherit",
    windowsHide: true,
  });
  const [exit] = await once(child, "exit");
  if (exit !== 0) throw Error("Failed " + args.join(" "));
}
const admin = postgres(base + "postgres", { max: 1, connect_timeout: 5 });
const next = "node_modules/next/dist/bin/next";
let server, storage;
try {
  for (const name of [
    "sof_operations_test",
    "sof_delivery_test",
    "sof_uat_dec9",
  ]) {
    if (!(await admin`SELECT 1 FROM pg_database WHERE datname=${name}`).length)
      await admin`CREATE DATABASE ${admin(name)}`;
    if (name === "sof_uat_dec9") continue;
    await run(["scripts/migrate.mjs"], { DATABASE_URL: base + name });
  }
  await run(["scripts/migrate.mjs"]);
  const partial = process.argv.includes("--integration-only");
  if (!partial) {
    await run(["--experimental-strip-types", "--test", "tests/*.test.mjs"]);
    await run([
      "node_modules/eslint/bin/eslint.js",
      "app",
      "lib",
      "components/stream-viewing-room.tsx",
      "components/live-giving.tsx",
      "components/event-countdown.tsx",
      "components/checkout-cart.tsx",
      "components/ticket-picker.tsx",
      "components/payment-help.tsx",
      "components/payment-review-actions.tsx",
      "components/payment-time.tsx",
      "components/donation-payment.tsx",
      "components/receipt-comparison.tsx",
      "components/public-navigation.tsx",
      "components/donation-form.tsx",
      "components/reservation-countdown.tsx",
      "components/stream-sign-in.tsx",
      "components/recovered-link.tsx",
      "components/readiness-alert.tsx",
    ]);
    await run([next, "typegen"], { NODE_ENV: "production" });
    await run(["node_modules/typescript/bin/tsc", "--noEmit"]);
    await run([next, "build"], { NODE_ENV: "production" });
  }
  for (const test of [
    "database-lifecycle",
    "checkin-window",
    "inventory-readiness",
    "shared-inventory",
    "livestream-presale",
    "operations-release",
    "uat-relay",
    "uat-refill",
    "access-history",
    "reschedule",
    "stream-login",
  ])
    await run(["tests/" + test + "-db.mjs"]);
  await run([
    "--experimental-strip-types",
    "--test",
    "tests/live-giving-db.mjs",
  ]);
  await run(["tests/uat-relay-integration.mjs"]);
  for (const test of ["delivery", "delivery-hardening"])
    await run(["scripts/" + test + "-integration.mjs"], {
      DATABASE_URL: base + "sof_delivery_test",
    });
  for (const test of ["buyer-access", "customer-ux", "status-refresh"])
    await run(["tests/" + test + ".browser.mjs"]);
  await run(["tests/finance-reconciliation.browser.mjs", "--run"]);
  storage = await startS3TestServer();
  env.R2_TEST_ENDPOINT = storage.endpoint;
  server = spawn(
    process.execPath,
    [next, "start", "-H", "127.0.0.1", "-p", "3190"],
    {
      env: { ...env, NODE_ENV: "production" },
      windowsHide: true,
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  await Promise.race([
    new Promise((resolve) =>
      server.stdout.on("data", (d) => {
        if (d.toString().includes("Ready")) resolve();
      }),
    ),
    once(server, "exit").then(() => {
      throw Error("Test server stopped");
    }),
    sleep(45000, null, { ref: false }).then(() => {
      throw Error("Startup timeout");
    }),
  ]);
  for (const test of [
    "buyer",
    "qris",
    "staff-accounts",
    "transactions",
    "qris-ledger",
    "livestream",
    "checkout-hardening",
  ])
    await run(["scripts/" + test + "-integration.mjs"]);
  await run(["--test", "tests/payment-review-ui.mjs"]);
  if (env.SOF_SHOTS) await run(["scripts/visual32.mjs"]);
  console.log("Release checks passed");
} finally {
  server?.kill();
  await storage?.close();
  await admin.end();
}

import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import * as jsx from "react/jsx-runtime";
import { z } from "zod";
import { schedule } from "../lib/schedule.ts";
import { claimCopy } from "../lib/claim-copy.ts";
import { isolatedModule } from "./helpers/isolated-module.mjs";

const id = randomUUID();
const event = {
  id,
  title: "Symphony of Faith",
  timezone: "Asia/Jakarta",
  venue: "Tiara Convention Hall, Medan",
  starts_at: new Date(schedule.startsAt),
  ends_at: new Date(schedule.endsAt),
  checkin_opens_at: new Date(schedule.startsAt),
  checkin_closes_at: new Date(schedule.endsAt),
};
const config = {
  scheduledStart: schedule.startsAt,
  scheduledEnd: schedule.endsAt,
  videoId: "private-video",
};
const feb = {
  checkin_opens_at: new Date("2027-02-07T10:00Z"),
  checkin_closes_at: new Date("2027-02-07T15:00Z"),
};

// Exercise CLI control flow with no socket, env files, credentials or provider.
async function run({
  patch = {},
  others = [],
  stream = config,
  mode = "--postflight",
  url = "postgres://127.0.0.1:58431/sof_operations_test",
  outdated = 0,
  inventory = [],
  manifest,
} = {}) {
  const lines = [],
    statements = [];
  let transaction,
    connected = false;
  function tx(parts, ...values) {
    if (typeof parts === "string") return parts;
    const query = parts.join("?").trim();
    statements.push(query);
    if (/FROM events/i.test(query)) return [{ ...event, ...patch }, ...others];
    if (/FROM site_settings/i.test(query)) return [{ value: stream }];
    if (/stream_access_codes/i.test(query))
      return [{ outdated, codes: 1, aliases: 1 }];
    if (/FROM ticket_inventory/i.test(query)) return inventory;
    if (/count\(\*\)/i.test(query)) return [{ n: 1 }];
    throw Error("Unexpected SQL");
  }
  const db = {
    begin: (options, fn) => {
      transaction = options;
      return fn(tx);
    },
    end() {},
  };
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (name === "postgres")
        return {
          shortCircuit: true,
          url: "data:text/javascript,export default (...args)=>globalThis.fixturePostgres(...args)",
        };
      return next(name, context);
    },
  });
  globalThis.fixturePostgres = () => {
    connected = true;
    return db;
  };
  const { env, argv, exitCode } = process;
  const { log, error } = console;
  let failed;
  try {
    process.env = { DATABASE_URL: url, SOF_EVENT_ID: id };
    if (manifest) process.env.SOF_PDF_MANIFEST = manifest;
    process.argv = [argv[0], "scripts/reschedule-preflight.mjs", mode];
    process.exitCode = 0;
    console.log = console.error = (...args) => lines.push(args.join(" "));
    try {
      await import("../scripts/reschedule-preflight.mjs?" + randomUUID());
    } catch (err) {
      lines.push(String(err));
      failed = true;
    }
    failed ||= process.exitCode !== 0;
  } finally {
    Object.assign(process, { env, argv, exitCode });
    Object.assign(console, { log, error });
    hooks.deregister();
    delete globalThis.fixturePostgres;
  }
  return {
    failed,
    connected,
    transaction,
    statements,
    output: lines.join("\n"),
  };
}

test("PDF evidence must match inventory, allocations and rendered date without disclosing fingerprints", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sof-pdf-"));
  const manifest = join(dir, "synthetic.json");
  t.after(() => {
    unlinkSync(manifest);
    rmdirSync(dir);
  });
  const row = {
    id: randomUUID(),
    class_id: randomUUID(),
    qr_hash: "a".repeat(64),
    file_hash: "b".repeat(64),
    allocations: 1,
    status: "SOLD",
  };
  const evidence = { ...row, visual_date: "2027-03-07" };
  const inventory = [row];
  writeFileSync(manifest, JSON.stringify([evidence]));
  assert.match((await run({ inventory })).output, /"unverified":1/);
  const result = await run({ inventory, manifest });
  assert.equal(result.failed, false);
  assert.match(result.output, /"current":1/);
  assert.doesNotMatch(
    result.output,
    new RegExp([row.id, row.file_hash, row.qr_hash].join("|")),
  );
  for (const change of [
    { visual_date: "2027-02-07" },
    { visual_date: null },
    { id: randomUUID() },
    { class_id: randomUUID() },
    { qr_hash: "c".repeat(64) },
    { file_hash: "d".repeat(64) },
    { allocations: 0 },
  ]) {
    writeFileSync(manifest, JSON.stringify([{ ...evidence, ...change }]));
    const bad = await run({ inventory, manifest });
    assert.equal(bad.failed, true);
    if (change.visual_date) assert.match(bad.output, /"legacy":1/);
  }
});

test("mixed event pair is rejected, a complete March event and encoded config pass", async () => {
  assert.equal(
    (
      await run({
        mode: "--preflight",
        patch: { starts_at: new Date("2027-02-07T12:00Z") },
        stream: { ...config, scheduledStart: "2027-02-07T12:00Z" },
      })
    ).failed,
    true,
  );
  const result = await run({ stream: JSON.stringify(config) });
  assert.equal(result.failed, false);
  assert.doesNotMatch(result.output, new RegExp(id));
  assert.match(result.output, /CURRENT/);
});

test("postflight blocks the February early opening left behind by 052", async () => {
  const result = await run({ patch: feb });
  assert.equal(result.failed, true);
  assert.match(result.output, /CUSTOM_OLD/);
  assert.doesNotMatch(result.output, new RegExp(id));
});

test("preflight reports other events without exposing IDs, running writes or contacting providers", async () => {
  const other = { ...event, ...feb, id: randomUUID(), title: "Other" };
  const result = await run({ mode: "--preflight", others: [other] });
  assert.equal(result.failed, false);
  assert.match(result.transaction, /read only/i);
  assert.ok(result.statements.every((q) => /^(SELECT|WITH)\b/i.test(q)));
  assert.doesNotMatch(
    result.output,
    new RegExp([id, other.id, "private-video"].join("|")),
  );
  assert.match(result.output, /CUSTOM_OLD/);
  assert.match(result.output, /UNVERIFIED/);
});

test("invalid windows, ambiguous targets, provider and active code drift stop postflight", async () => {
  for (const fixture of [
    { patch: { checkin_opens_at: null } },
    { patch: { checkin_closes_at: event.starts_at } },
    { patch: { checkin_opens_at: new Date("2027-03-07T17:00Z") } },
    { patch: { ...feb, checkin_opens_at: new Date("2027-02-07T12:00Z") } },
    { others: [{ ...event, id: randomUUID() }] },
    { stream: { scheduledStart: schedule.startsAt } },
    { stream: "invalid json" },
    { outdated: 1 },
  ])
    assert.equal((await run(fixture)).failed, true);
});

test("rehearsal rejects unsafe connection targets before opening a connection", async () => {
  for (const url of [
    "postgres://example.invalid/test",
    "postgres://localhost/production",
    "postgres://127.0.0.1/sof_test?host=example.invalid",
  ]) {
    const result = await run({ mode: "--dry-run", url });
    assert.equal(result.connected, false);
    assert.equal(result.failed, true);
  }
});

for (const locale of ["id", "en"]) {
  for (const claim of [true, false])
    test(`March date and original QR before ${claim ? "claim PDF" : "private ZIP/PDF"} links (${locale})`, async () => {
      const tickets = [
        { id: randomUUID(), name: "Test A" },
        { id: randomUUID(), name: "Test B" },
      ];
      const { default: Page } = isolatedModule(
        claim
          ? "../app/claim-ticket/page.tsx"
          : "../app/tickets/delivery/[id]/page.tsx",
        {
          "react/jsx-runtime": jsx,
          zod: { z },
          "next/link": { default: "a" },
          "next/navigation": { notFound: () => assert.fail() },
          "@/lib/db": {
            db:
              () =>
              async ([sql]) =>
                sql.includes("FROM orders") ? [{ id }] : tickets,
          },
          "@/lib/claim-actions": {},
          "@/lib/guest": { currentClaim: async () => ({}) },
          "@/lib/claim-copy": { claimCopy },
          "@/lib/schedule": { schedule },
          "@/lib/i18n": {
            getLocale: async () => locale,
            translate: (l, copy) => copy[l],
          },
          "@/lib/demo-config": { demoModeEnabled: () => false },
          "@/lib/download-tokens": {
            verifyTicketDownloadToken: async () => true,
          },
        },
      );
      const html = renderToStaticMarkup(
        await Page({
          params: Promise.resolve({ id }),
          searchParams: Promise.resolve({ token: "x".repeat(43) }),
        }),
      );
      const before = html.split('href="/api/tickets/')[0];
      assert.match(before, locale === "id" ? /7 Maret 2027/ : /March 7, 2027/);
      assert.match(before, /19.00–22.00 WIB/);
      assert.match(before, /QR/);
      assert.equal(
        html.match(/href="\/api\/tickets\//g)?.length,
        claim ? 2 : 3,
      );
    });
}

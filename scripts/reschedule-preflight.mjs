// No live writes. Rehearsals always roll back and require a local restored database.
import postgres from "postgres";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { schedule } from "../lib/schedule.ts";
const url = process.env.DATABASE_URL;
const id = process.env.SOF_EVENT_ID;
const mode = process.argv[2] || "--preflight";
assert.ok(
  id && url && ["--preflight", "--dry-run", "--postflight"].includes(mode),
);
const rehearsal = mode === "--dry-run";
if (rehearsal) {
  const db = new URL(url);
  assert.ok(
    ["localhost", "127.0.0.1", "[::1]"].includes(db.hostname) &&
      !db.search &&
      !db.hash &&
      /^\/sof_([a-z0-9_]*test|march[a-z0-9_]*)$/.test(db.pathname),
  );
}
const migration = readFileSync("db/migrations/052-reschedule.sql", "utf8")
  .trim()
  .slice(6, -7);
const sql = postgres(url, { max: 1 });
const rollback = Error("rollback");
async function report(tx, post) {
  const rows =
    await tx`SELECT id,title,starts_at,ends_at,timezone,venue,checkin_opens_at,checkin_closes_at FROM events`;
  const targets = rows.filter((r) => r.title === "Symphony of Faith");
  assert.ok(
    targets.length === 1 && targets[0].id === id,
    "Identify a single approved event",
  );
  const event = targets[0];
  const windowState = (r) => {
    const a = r.checkin_opens_at,
      b = r.checkin_closes_at;
    if (!a || !b || !(+b > +a)) return "INVALID";
    if (+a < Date.parse("2027-03-01T00:00Z"))
      return +a === Date.parse("2027-02-07T12:00Z") &&
        +b === Date.parse("2027-02-07T15:00Z")
        ? "OLD"
        : "CUSTOM_OLD";
    return +a <= Date.parse(schedule.endsAt) &&
      +b >= Date.parse(schedule.startsAt)
      ? "CURRENT"
      : "CUSTOM";
  };
  console.log(
    JSON.stringify({
      target: id.slice(0, 8),
      window: windowState(event),
      others: rows.filter((r) => r.id !== id).map(windowState),
      externalProvider: "UNVERIFIED",
    }),
  );
  if (post) assert.equal(windowState(event), "CURRENT");
  assert.equal(+event.ends_at - +event.starts_at, 10800000);
  assert.equal(event.timezone, schedule.timezone);
  assert.equal(event.venue, "Tiara Convention Hall, Medan");
  const [setting] =
    await tx`SELECT value FROM site_settings WHERE key='stream'`;
  const cfg =
    typeof setting?.value === "string"
      ? JSON.parse(setting.value)
      : setting?.value;
  for (const [stamp, field, current] of [
    [event.starts_at, "scheduledStart", schedule.startsAt],
    [event.ends_at, "scheduledEnd", schedule.endsAt],
  ]) {
    assert.ok(
      +stamp === Date.parse(current) ||
        (!post && +stamp === Date.parse(current) - 28 * 86400000),
    );
    if (post || cfg?.[field] != null)
      assert.equal(Date.parse(cfg?.[field]), +stamp);
  }
  const counts = {};
  for (const table of [
    "ticket_inventory",
    "ticket_classes",
    "orders",
    "order_items",
    "stream_entitlements",
    "stream_slots",
    "stream_identities",
    "stream_access_codes",
    "stream_code_aliases",
    "claim_sessions",
    "donations",
  ]) {
    const [row] = await tx`SELECT count(*)::int n FROM ${tx(table)}`;
    counts[table] = row.n;
  }
  const [rights] =
    await tx`SELECT count(*)::int AS outdated FROM stream_access_codes c JOIN stream_slots s USING(order_id)
    WHERE s.event_id=${id} AND c.expires_at='2027-02-07 15:00Z'`;
  if (post) assert.equal(rights.outdated, 0);
  const inventory =
    await tx`SELECT t.id,t.class_id,t.status,t.file_hash,encode(sha256(convert_to(t.barcode,'UTF8')),'hex') AS qr_hash,
    (SELECT count(*)::int FROM ticket_allocations a WHERE a.ticket_id=t.id) AS allocations FROM ticket_inventory t JOIN ticket_classes c ON c.id=t.class_id
    WHERE c.event_id=${id} AND NOT t.is_demo AND t.status IN ('AVAILABLE','RESERVED','SOLD')`;
  const manifest = process.env.SOF_PDF_MANIFEST;
  const evidence = manifest ? JSON.parse(readFileSync(manifest, "utf8")) : [];
  const files = new Map(evidence.map((e) => [e.id, e]));
  const pdf = { current: 0, legacy: 0, unverified: 0 };
  for (const row of inventory) {
    const item = files.get(row.id);
    if (
      !item ||
      ![
        "id",
        "class_id",
        "file_hash",
        "qr_hash",
        "status",
        "allocations",
      ].every((k) => item[k] === row[k]) ||
      !item.visual_date
    )
      pdf.unverified++;
    else if (item.visual_date === "2027-03-07") pdf.current++;
    else pdf.legacy++;
  }
  console.log(JSON.stringify({ pdf, counts, rights }));
  if (manifest)
    assert.ok(
      !pdf.legacy &&
        !pdf.unverified &&
        inventory.length === files.size &&
        files.size === evidence.length,
      "Check ticket files and manifest",
    );
  return counts;
}
try {
  await sql.begin(
    rehearsal ? "" : "isolation level repeatable read read only",
    async (tx) => {
      const counts = await report(tx, mode === "--postflight");
      if (rehearsal) {
        await tx`select set_config('sof.event_id',${id},true)`;
        for (let n = 0; n < 2; n++) {
          await tx.unsafe(migration);
          assert.deepEqual(await report(tx, true), counts);
        }
        throw rollback;
      }
    },
  );
} catch (e) {
  if (e !== rollback)
    throw Error(
      "Schedule verification failed. Review the redacted counts and source settings.",
    );
  console.log("Rehearsal rolled back");
} finally {
  await sql.end();
}

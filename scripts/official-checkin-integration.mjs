import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parse } from "csv-parse/sync";
import postgres from "postgres";

const app = new URL(process.env.APP_URL);
const database = new URL(process.env.DATABASE_URL);
assert.equal(app.protocol, "http:");
assert.ok(["localhost", "127.0.0.1"].includes(app.hostname));
assert.equal(database.hostname, "127.0.0.1");
assert.equal(database.pathname, "/sof_operations_test");
const [official] = parse(await readFile(process.env.SOF_PRIVATE_MANIFEST, "utf8"), { columns: true });
assert.match(official.sha256, /^[a-f0-9]{64}$/);

const sql = postgres(database.href, { max: 1 });
const token = randomUUID();
const tokenHash = createHash("sha256").update(token).digest("hex");
let fixture;
try {
  fixture = await sql.begin(async tx => {
    const [event] = await tx`INSERT INTO events(title,starts_at,ends_at,timezone,venue,instagram)
      VALUES ('Isolated QR check-in',now()-interval '1 hour',now()+interval '3 hours','Asia/Jakarta','Test only','https://example.test')
      RETURNING id,starts_at,ends_at,checkin_opens_at,checkin_closes_at`;
    assert.equal(+event.checkin_opens_at, +event.starts_at, "Insert seeds the old opening policy once");
    assert.equal(+event.checkin_closes_at, +event.ends_at, "Insert seeds the old closing policy once");
    const [tier] = await tx`INSERT INTO ticket_classes(event_id,name,mode,price,capacity)
      VALUES (${event.id},'VVIP','VENUE',2000000,77) RETURNING id,price`;
    const [staff] = await tx`INSERT INTO users(name,email,password_hash,role)
      VALUES ('Official QR integration',${token+'@example.test'},'unused','CHECK_IN') RETURNING id`;
    await tx`INSERT INTO sessions VALUES (${tokenHash},${staff.id},now()+interval '1 hour')`;
    const [order] = await tx`INSERT INTO orders(idempotency_key,total,status,expires_at)
      VALUES (${randomUUID()},${tier.price},'CONFIRMED',now()+interval '1 hour') RETURNING id`;
    const [bundle]=await tx`INSERT INTO ticket_classes(event_id,name,mode,price,pdf_class_id,pdf_units_per_unit,venue_admission,email_only)
     VALUES(${event.id},'Legacy','LIVESTREAM',${tier.price},${tier.id},1,true,false) RETURNING id`;
    const [item] = await tx`INSERT INTO order_items(order_id,class_id,quantity,unit_price,reserved_pool,reserved_units)
      VALUES (${order.id},${bundle.id},1,${tier.price},${tier.id},1) RETURNING id`;
    const [ticket] = await tx`INSERT INTO ticket_inventory(class_id,file_key,file_hash,barcode,status)
      VALUES (${tier.id},${'test-only/'+token},${official.sha256},${official.barcode},'SOLD') RETURNING id`;
    await tx`INSERT INTO ticket_allocations(ticket_id,item_id) VALUES (${ticket.id},${item.id})`;
    await tx`UPDATE ticket_classes SET email_only=true WHERE id=${bundle.id}`;
    const [saved]=await tx`SELECT admits_venue FROM order_items WHERE id=${item.id}`;
    assert.equal(saved.admits_venue,true);
    return { bundle:bundle.id,staff: staff.id, order: order.id, item: item.id, ticket: ticket.id, classId:tier.id,eventId:event.id };
  });
  const scan = (barcode = official.barcode, authenticated = true) => fetch(new URL("/api/admin/check-in",app), {
    method: "POST",
    headers: { "content-type": "application/json", ...(authenticated ? { cookie: `sof_session=${token}` } : {}) },
    body: JSON.stringify({ barcode }),
  });
  assert.equal((await scan(official.barcode, false)).status, 403);
  const invalid = await scan("invalid-isolated-" + token);
  assert.equal(invalid.status, 404);
  assert.equal((await invalid.json()).code, "INVALID");
  const assertUnused = async () => {
    const [row] = await sql`SELECT count(*)::int AS total FROM ticket_checkins WHERE ticket_id=${fixture.ticket}`;
    assert.equal(row.total, 0);
  };
  for (const window of ["future", "past"]) {
    if (window === "future")
      await sql`UPDATE events SET checkin_opens_at=now()+interval '1 hour',checkin_closes_at=now()+interval '2 hours' WHERE id=${fixture.eventId}`;
    else
      await sql`UPDATE events SET checkin_opens_at=now()-interval '2 hours',checkin_closes_at=now()-interval '1 hour' WHERE id=${fixture.eventId}`;
    const closed = await scan();
    assert.equal(closed.status, 403, window);
    assert.equal((await closed.json()).code, "CHECK_IN_CLOSED", window);
    await assertUnused();
  }
  await assert.rejects(sql`UPDATE events SET checkin_closes_at=checkin_opens_at WHERE id=${fixture.eventId}`, { code: "23514" });
  await sql`UPDATE events SET checkin_opens_at=now()-interval '1 hour',checkin_closes_at=now()+interval '1 hour' WHERE id=${fixture.eventId}`;
  const [before] = await sql`SELECT checkin_opens_at,checkin_closes_at FROM events WHERE id=${fixture.eventId}`;
  await sql`UPDATE events SET starts_at=now()+interval '1 day',ends_at=now()+interval '2 days' WHERE id=${fixture.eventId}`;
  const [after] = await sql`SELECT checkin_opens_at,checkin_closes_at FROM events WHERE id=${fixture.eventId}`;
  assert.equal(+after.checkin_opens_at, +before.checkin_opens_at, "Concert edits preserve check-in opening");
  assert.equal(+after.checkin_closes_at, +before.checkin_closes_at, "Concert edits preserve check-in closing");
  const outcomes = await Promise.all([scan(), scan()]);
  assert.deepEqual(outcomes.map(response => response.status).sort(), [200, 409]);
  const payloads = await Promise.all(outcomes.map((response) => response.json()));
  assert.deepEqual(payloads.map((result) => result.code).sort(), ["ALREADY_USED", "SUCCESS"]);
  await sql`UPDATE events SET checkin_opens_at=now()-interval '2 hours',checkin_closes_at=now()-interval '1 hour' WHERE id=${fixture.eventId}`;
  assert.equal((await (await scan()).json()).code, "ALREADY_USED", "Used ticket stays used even outside the window");
  await sql`DELETE FROM ticket_checkins WHERE ticket_id=${fixture.ticket}`;
  await sql`UPDATE events SET starts_at=now()-interval '2 days',ends_at=now()-interval '1 day',
    checkin_opens_at=now()-interval '1 hour',checkin_closes_at=now()+interval '1 hour' WHERE id=${fixture.eventId}`;
  assert.equal((await (await scan()).json()).code, "SUCCESS", "Independent check-in also works after concert end");
  console.log("Official QR: independent before/after-concert admission, closed/invalid/duplicate outcomes, role authorization, one-time defaults and concurrent redemption passed.");
} finally {
  if (fixture) await sql.begin(async tx => {
    await tx`DELETE FROM audit_logs WHERE actor_id=${fixture.staff}`;
    await tx`DELETE FROM ticket_checkins WHERE ticket_id=${fixture.ticket}`;
    await tx`DELETE FROM ticket_allocations WHERE ticket_id=${fixture.ticket}`;
    await tx`DELETE FROM ticket_inventory WHERE id=${fixture.ticket}`;
    await tx`DELETE FROM order_items WHERE id=${fixture.item}`;
    await tx`DELETE FROM orders WHERE id=${fixture.order}`;
    await tx`DELETE FROM sessions WHERE token_hash=${tokenHash}`;
    await tx`DELETE FROM users WHERE id=${fixture.staff}`;
    await tx`DELETE FROM ticket_classes WHERE id=${fixture.bundle}`;
    await tx`DELETE FROM ticket_classes WHERE id=${fixture.classId}`;
    await tx`DELETE FROM events WHERE id=${fixture.eventId}`;
  });
  await sql.end();
}

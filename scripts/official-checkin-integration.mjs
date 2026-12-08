import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parse } from "csv-parse/sync";
import postgres from "postgres";

const app = new URL(process.env.APP_URL);
const database = new URL(process.env.DATABASE_URL);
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
      VALUES ('Isolated QR check-in',now()-interval '1 hour',now()+interval '3 hours','Asia/Jakarta','Test only','https://example.test') RETURNING id`;
    const [tier] = await tx`INSERT INTO ticket_classes(event_id,name,mode,price,capacity)
      VALUES (${event.id},'VVIP','VENUE',2000000,77) RETURNING id,price`;
    const [staff] = await tx`INSERT INTO users(name,email,password_hash,role)
      VALUES ('Official QR integration',${token+'@example.test'},'unused','CHECK_IN') RETURNING id`;
    await tx`INSERT INTO sessions VALUES (${tokenHash},${staff.id},now()+interval '1 hour')`;
    const [order] = await tx`INSERT INTO orders(idempotency_key,total,status,expires_at)
      VALUES (${randomUUID()},${tier.price},'CONFIRMED',now()+interval '1 hour') RETURNING id`;
    const [item] = await tx`INSERT INTO order_items(order_id,class_id,quantity,unit_price)
      VALUES (${order.id},${tier.id},1,${tier.price}) RETURNING id`;
    const [ticket] = await tx`INSERT INTO ticket_inventory(class_id,file_key,file_hash,barcode,status)
      VALUES (${tier.id},${'test-only/'+token},${official.sha256},${official.barcode},'SOLD') RETURNING id`;
    await tx`INSERT INTO ticket_allocations(ticket_id,item_id) VALUES (${ticket.id},${item.id})`;
    return { staff: staff.id, order: order.id, item: item.id, ticket: ticket.id, classId:tier.id,eventId:event.id };
  });
  const scan = () => fetch(new URL("/api/admin/check-in",app), {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `sof_session=${token}` },
    body: JSON.stringify({ barcode: official.barcode }),
  });
  const outcomes = await Promise.all([scan(), scan()]);
  assert.deepEqual(outcomes.map(response => response.status).sort(), [200, 409]);
  console.log("Official QR accepted once; simultaneous duplicate returned 409.");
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
    await tx`DELETE FROM ticket_classes WHERE id=${fixture.classId}`;
    await tx`DELETE FROM events WHERE id=${fixture.eventId}`;
  });
  await sql.end();
}

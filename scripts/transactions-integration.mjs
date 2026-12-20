import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chromium } from "playwright";
import postgres from "postgres";
import { browserLaunchOptions } from "./browser-launch.mjs";

const app = new URL(process.env.APP_URL);
const database = new URL(process.env.DATABASE_URL);
assert.ok(["127.0.0.1", "localhost"].includes(app.hostname));
assert.equal(database.hostname, "127.0.0.1");
assert.match(database.pathname, /^\/sof_(qris|operations)_test$/);
assert.notEqual(process.env.REAL_TRANSACTIONS_ENABLED, "true");
const sql = postgres(database.href);
const browser = await chromium.launch(browserLaunchOptions());
const run = randomUUID();
const orderIds = [];
const donationIds = [];
const ticketIds = [];
const staffIds = [];
const references = [];
const klass =
  await sql`SELECT DISTINCT ON (mode) id,event_id,mode FROM ticket_classes ORDER BY mode, id`;
const streamClass = klass.find((c) => c.mode === "LIVESTREAM");
const venueClass = klass.find((c) => c.mode === "VENUE");
const [originalMapping] =
  await sql`SELECT pdf_class_id,pdf_units_per_unit,venue_admission FROM ticket_classes WHERE id=${streamClass.id}`;
await sql`UPDATE ticket_classes SET pdf_class_id=${venueClass.id},pdf_units_per_unit=1,venue_admission=false WHERE id=${streamClass.id}`;
const campaign = (await sql`SELECT id FROM donation_campaigns LIMIT 1`)[0];

async function staff(role) {
  const token = randomUUID();
  const [user] = await sql`INSERT INTO users(name,email,password_hash,role)
    VALUES ('Operations integration',${randomUUID() + "@example.test"},'unused',${role}) RETURNING id`;
  staffIds.push(user.id);
  await sql`INSERT INTO sessions VALUES (${createHash("sha256").update(token).digest("hex")},${user.id},now()+interval '1 hour')`;
  const page = await browser.newPage();
  page.setDefaultNavigationTimeout(90000);
  await page.route("**/api/admin/payment-proofs/*", (route) => route.abort());
  await page
    .context()
    .addCookies([{ name: "sof_session", value: token, url: app.origin }]);
  return page;
}

async function proof(kind, id) {
  return (
    await sql`INSERT INTO payment_submissions(source_type,source_id,receipt_file_key,receipt_name,receipt_mime,receipt_size)
    VALUES (${kind},${id},'private-dummy-proof','proof.png','image/png',1) RETURNING id`
  )[0].id;
}

async function testOrder(label, modes, allocate = true) {
  const [row] =
    await sql`INSERT INTO orders(idempotency_key,status,total,expires_at,buyer_name,buyer_email,buyer_phone)
    VALUES (${randomUUID()},'PAYMENT_REVIEW',150000,now()+interval '1 hour',${run + " " + label},'buyer@example.test','+6281200000000') RETURNING id`;
  orderIds.push(row.id);
  for (const mode of modes) {
    const c = klass.find((item) => item.mode === mode);
    const [item] =
      await sql`INSERT INTO order_items(order_id,class_id,quantity,unit_price)
      VALUES (${row.id},${c.id},1,${150000 / modes.length}) RETURNING id`;
    if (allocate) {
      const key = randomUUID();
      const [ticket] =
        await sql`INSERT INTO ticket_inventory(class_id,file_key,file_hash,barcode,status)
        VALUES (${venueClass.id},${key},${key},${key},'RESERVED') RETURNING id`;
      await sql`UPDATE order_items SET reserved_pool=${venueClass.id},reserved_units=1 WHERE id=${item.id}`;
      ticketIds.push(ticket.id);
      await sql`INSERT INTO ticket_allocations(ticket_id,item_id) VALUES (${ticket.id},${item.id})`;
    }
    if (mode === "LIVESTREAM")
      await sql`INSERT INTO stream_entitlements(event_id,order_id) VALUES (${c.event_id},${row.id})`;
  }
  return { id: row.id, proofId: await proof("ORDER", row.id) };
}

async function testDonation(label) {
  const [row] =
    await sql`INSERT INTO donations(campaign_id,donor_name,amount,donor_email,donor_phone)
    VALUES (${campaign.id},${run + " " + label},150000,'donor@example.test','+6281200000000') RETURNING id`;
  donationIds.push(row.id);
  return { id: row.id, proofId: await proof("DONATION", row.id) };
}

const list = "/admin/transactions";
const query = new URLSearchParams({
  q: run,
  status: "REVIEW",
  sort: "oldest",
  page: "1",
});
const detail = (t) => app.origin + list + "/" + t.id + "?" + query;
async function fillApproval(page, reference, amount = "150000") {
  const merchantTime = new Date(Date.now() + 7 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 16);
  await page.locator("input[name=receivedAmount]").fill(amount);
  await page.locator("input[name=qrisReference]").fill(reference);
  await page.locator("input[name=merchantPaidAt]").fill(merchantTime);
  if(await page.locator("[name=boundaryConfirmed]").count())await page.locator("[name=boundaryConfirmed]").check();
  await page.locator("input[name=merchantConfirmed]").check();
  return merchantTime;
}
const approve = async (page) => {
  await page
    .getByRole("button", { name: "Setujui pembayaran", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Konfirmasi persetujuan", exact: true })
    .click();
};
async function outcome(page, message) {
  await page.locator("main").getByText(message).waitFor({ timeout: 20000 });
}

try {
  const finance = await staff("FINANCE");
  const secondFinance = await staff("FINANCE");
  const operator = await staff("STREAM_OPERATOR");
  const outsider = await browser.newPage();
  const order = await testOrder("mixed", ["VENUE", "LIVESTREAM"]);
  const donation = await testDonation("donation");
  const missingStock = await testOrder("missing-stock", ["VENUE"], false);
  const stale = await testOrder("stale-proof", ["LIVESTREAM"]);

  await finance.goto(app.origin + list + "?" + query);
  await outcome(finance, run + " mixed");
  await outcome(finance, run + " donation");
  await outcome(finance, "Tiket fisik + livestream");
  await finance.goto(app.origin + list + "?" + query + "&kind=LIVESTREAM");
  await outcome(finance, run + " mixed");
  assert.equal(await finance.getByText(run + " donation").count(), 0);
  await operator.goto(detail(order));
  await operator.waitForURL((url) => !url.pathname.startsWith(list), {
    timeout: 90000,
  });
  assert.equal(
    (
      await outsider.request.get(
        app.origin + "/api/admin/payment-proofs/" + order.proofId,
      )
    ).status(),
    403,
  );

  await finance.goto(detail(stale));
  await finance
    .locator("textarea[name=rejectionReason]")
    .fill("Nominal pada riwayat merchant tidak sama.");
  await finance
    .getByRole("button", { name: "Tolak bukti", exact: true })
    .click();
  await finance
    .getByRole("button", { name: "Konfirmasi penolakan", exact: true })
    .click();
  await finance.waitForURL("**&result=reject");
  await outcome(finance, "Bukti pembayaran ditolak.");
  const back = new URL(
    await finance
      .getByRole("link", { name: "Kembali ke transaksi" })
      .getAttribute("href"),
    app.origin,
  );
  assert.equal(back.searchParams.get("sort"), "oldest");
  assert.equal(back.searchParams.get("q"), run);
  assert.equal(back.searchParams.get("page"), "1");
  assert.equal(
    (await sql`SELECT status FROM orders WHERE id=${stale.id}`)[0].status,
    "PAYMENT_REJECTED",
  );
  await proof("ORDER", stale.id);
  await sql`UPDATE orders SET status='PAYMENT_REVIEW' WHERE id=${stale.id}`;

  const baseRef = randomUUID().replaceAll("-", "");
  references.push(baseRef);
  await finance.goto(detail(order));
  assert.equal(
    await finance.locator("input[name=receivedAmount]").inputValue(),
    "",
  );
  await fillApproval(finance, baseRef, "149000");
  await finance.getByRole("button",{name:"Setujui pembayaran",exact:true}).click();
  assert.equal(await finance.getByRole("dialog").count(),0);
  await outcome(finance, /Nominal diterima tidak sama dengan tagihan/);
  assert.equal(
    (await sql`SELECT status FROM orders WHERE id=${order.id}`)[0].status,
    "PAYMENT_REVIEW",
  );

  const orderTime = await fillApproval(finance, baseRef);
  await secondFinance.goto(detail(donation));
  const donationTime = await fillApproval(
    secondFinance,
    baseRef.slice(0, 8).toUpperCase() + " - " + baseRef.slice(8),
  );
  await Promise.all([approve(finance), approve(secondFinance)]);
  for (const page of [finance, secondFinance])
    await page
      .locator("main")
      .getByText(/Pembayaran terverifikasi\.|Nomor ini sudah dipakai/)
      .waitFor({ timeout: 20000 });
  assert.equal(
    (
      await sql`SELECT count(*)::int n FROM bank_receipts WHERE source_id IN (${order.id},${donation.id})`
    )[0].n,
    1,
  );
  const [receipt] =
    await sql`SELECT source_id,merchant_paid_at,amount FROM bank_receipts WHERE source_id IN (${order.id},${donation.id})`;
  assert.equal(
    receipt.merchant_paid_at.toISOString(),
    new Date(
      (receipt.source_id === order.id ? orderTime : donationTime) + ":00+07:00",
    ).toISOString(),
  );
  assert.equal(Number(receipt.amount), 150000);

  const secondRef = randomUUID().replaceAll("-", "");
  references.push(secondRef);
  const remaining = new URL(finance.url()).searchParams.has("result")
    ? secondFinance
    : finance;
  await fillApproval(remaining, secondRef);
  await approve(remaining);
  await remaining.waitForURL("**&result=approve");
  assert.equal(
    (await sql`SELECT status FROM ticket_inventory WHERE id=${ticketIds[0]}`)[0]
      .status,
    "SOLD",
  );
  assert.equal(
    (
      await sql`SELECT active FROM stream_entitlements WHERE order_id=${order.id}`
    )[0].active,
    true,
  );
  assert.equal(
    (
      await sql`SELECT count(*)::int n FROM delivery_jobs WHERE (order_id=${order.id} OR donation_id=${donation.id}) AND kind IN ('ORDER_FULFILLMENT','DONATION_FULFILLMENT')`
    )[0].n,
    4,
  );

  assert.equal((await sql`SELECT count(distinct kind)::int n FROM delivery_jobs WHERE (order_id=${order.id} OR donation_id=${donation.id}) AND kind LIKE 'MAIL:%'`)[0].n,3);
  const stockRef = randomUUID().replaceAll("-", "");
  references.push(stockRef);
  await finance.goto(detail(missingStock));
  await fillApproval(finance, stockRef);
  await approve(finance);
  await outcome(finance, "Alokasi stok tidak cocok.");
  assert.equal(
    (
      await sql`SELECT count(*)::int n FROM bank_receipts WHERE source_id=${missingStock.id}`
    )[0].n,
    0,
  );
  assert.equal(
    (
      await sql`SELECT status FROM payment_submissions WHERE id=${missingStock.proofId}`
    )[0].status,
    "SUBMITTED",
  );

  const doubleRef = randomUUID().replaceAll("-", "");
  references.push(doubleRef);
  for (const page of [finance, secondFinance]) {
    await page.goto(detail(stale));
    await fillApproval(page, doubleRef);
  }
  await Promise.all([approve(finance), approve(secondFinance)]);
  for (const page of [finance, secondFinance])
    await page
      .locator("main")
      .getByText(/Pembayaran terverifikasi\.|Status atau bukti telah berubah/)
      .waitFor({ timeout: 20000 });
  assert.equal(
    (
      await sql`SELECT count(*)::int n FROM bank_receipts WHERE source_id=${stale.id}`
    )[0].n,
    1,
  );
  console.log(
    "Passed finance/role checks, one queue, persisted filters, rejection/resubmission, actual amount + WIB, concurrent duplicates, double approval, stock rollback and delivery outbox.",
  );
} finally {
  await browser.close();
  const ids = [...orderIds, ...donationIds];
  if (ids.length) {
    await sql`DELETE FROM bank_receipts WHERE source_id IN ${sql(ids)}`;
    await sql`DELETE FROM payment_submissions WHERE source_id IN ${sql(ids)}`;
    await sql`DELETE FROM audit_logs WHERE resource_id IN ${sql(ids)}`;
  }
  if (orderIds.length) {
    await sql`DELETE FROM delivery_jobs WHERE order_id IN ${sql(orderIds)}`;
    await sql`DELETE FROM ticket_allocations USING order_items WHERE item_id=order_items.id AND order_id IN ${sql(orderIds)}`;
    await sql`DELETE FROM order_status_history WHERE order_id IN ${sql(orderIds)}`;
    await sql`DELETE FROM stream_entitlements WHERE order_id IN ${sql(orderIds)}`;
    await sql`DELETE FROM order_items WHERE order_id IN ${sql(orderIds)}`;
    await sql`DELETE FROM orders WHERE id IN ${sql(orderIds)}`;
  }
  await sql`UPDATE ticket_classes SET pdf_class_id=${originalMapping.pdf_class_id},pdf_units_per_unit=${originalMapping.pdf_units_per_unit},venue_admission=${originalMapping.venue_admission} WHERE id=${streamClass.id}`;
  if (ticketIds.length)
    await sql`DELETE FROM ticket_inventory WHERE id IN ${sql(ticketIds)}`;
  if (donationIds.length) {
    await sql`DELETE FROM delivery_jobs WHERE donation_id IN ${sql(donationIds)}`;
    await sql`DELETE FROM donations WHERE id IN ${sql(donationIds)}`;
  }
  if (staffIds.length) {
    await sql`DELETE FROM sessions WHERE user_id IN ${sql(staffIds)}`;
    await sql`DELETE FROM users WHERE id IN ${sql(staffIds)}`;
  }
  if (references.length)
    await sql`DELETE FROM qris_reference_claims WHERE reference_key IN ${sql(references.map((r) => r.toUpperCase()))}`;
  await sql.end();
}

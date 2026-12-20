import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import ts from "typescript";
const read = (file) =>
  readFileSync(new URL("../" + file, import.meta.url), "utf8");
function load(file, deps = {}) {
  const exports = {};
  const code = ts.transpileModule(read(file), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  new Function("exports", "require", code)(exports, (key) => deps[key] ?? {});
  return exports;
}
const qris = load("lib/qris-review.ts");
const proof = await import("../lib/payment-proof.ts");
const buyer = load("lib/buyer-order.ts", {
  "node:crypto": await import("node:crypto"),
});
const zod = await import("zod");
const form = (data) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(data)) f.set(k, v);
  return f;
};
const details = {
  receivedAmount: "20000",
  merchantPaidAt: "2020-01-02T07:00",
  qrisReference: "ABC-1234",
  merchantConfirmed: "on",
  confirmed: "on",
  evidence: "Merchant statement checked",
};

test("help requires a valid private file, buyer authorization and matching purchase contact", async () => {
  let writes = 0;
  const tx = async ([sql]) => {
    if (sql.includes("SELECT * FROM orders"))
      return [{ buyer_name: "Example", buyer_email: "test@example.org" }];
    writes++;
    return [];
  };
  const { requestPaymentHelp } = load("lib/payment-help.ts", {
    zod: zod,
    "next/headers": { headers: async () => new Headers() },
    "@/lib/security-rate-limit": { consumeRateLimit: async () => true },
    "@/lib/auth": { currentUser: async () => null },
    "@/lib/db": { db: () => ({ begin: (cb) => cb(tx) }) },
    "@/lib/guest": {
      guestOrderTokenHash: async () => null,
      normalizePhone: () => "+62123456789",
    },
    "@/lib/buyer-order": buyer,
    "@/lib/qris-review": qris,
    "@/lib/payment-proof": proof,
    "@/lib/demo-config": { demoModeEnabled: () => false },
  });
  const f = form({
    ...details,
    orderId: crypto.randomUUID(),
    note: "late",
    buyer: "Example",
    contact: "wrong@example.org",
    proof: new File(
      [
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAE0lEQVQImWP4z8DwnwGM/zMwAAAf7gP9qS/A4gAAAABJRU5ErkJggg==",
          "base64",
        ),
      ],
      "sample.png",
      {
        type: "image/png",
      },
    ),
  });
  assert.equal(await requestPaymentHelp("", f), "invalid");
  f.set("contact", "test@example.org");
  f.set("proof", "bad");
  assert.equal(await requestPaymentHelp("", f), "proof");
  assert.equal(writes, 0);
});

// Set RECOVERY_TEST_MODULE to a local PGlite module URL. No database URL is used.
test(
  "migration, atomic expiry, recovery, tracking and receipt guards",
  { skip: !process.env.RECOVERY_TEST_MODULE },
  async (t) => {
    const { PGlite } = await import(process.env.RECOVERY_TEST_MODULE);
    const pg = new PGlite();
    t.after(() => pg.close());
    for (const file of readdirSync(
      new URL("../db/migrations/", import.meta.url),
    )
      .sort()
      .filter(
        (f) => f.endsWith(".sql") && (parseInt(f) <= 51 || parseInt(f) === 54),
      )) {
      try {
        await pg.exec(read("db/migrations/" + file));
      } catch (e) {
        throw Error(file + " " + e.message + " " + e.position);
      }
    }
    const query = async (sql, args = []) => (await pg.query(sql, args)).rows;
    const tx = async (parts, ...values) => {
      let sql = parts[0],
        args = [];
      values.forEach((v, i) => {
        if (v?.identifier) sql += v.identifier;
        else if (v?.list)
          sql += "(" + v.list.map((id) => "$" + args.push(id)).join(",") + ")";
        else sql += "$" + args.push(v);
        sql += parts[i + 1];
      });
      return query(sql, args);
    };
    const sql = (parts, ...args) =>
      typeof parts === "string"
        ? { identifier: parts }
        : parts.raw
          ? tx(parts, ...args)
          : { list: parts };
    sql.json = JSON.stringify;
    sql.begin = async (cb) => {
      await query("begin");
      try {
        const result = await cb(sql);
        await query("commit");
        return result;
      } catch (e) {
        await query("rollback");
        throw e;
      }
    };
    sql.savepoint = async (cb) => {
      await query("savepoint stock");
      try {
        return await cb(sql);
      } catch (e) {
        await query("rollback to savepoint stock");
        throw e;
      }
    };
    const [actor] = await query(
      "insert into users(email,name,password_hash,role) values('test@example.org','Test','fixture','ADMIN') returning id,is_demo",
    );
    const [event] = await query(
      "insert into events(title,starts_at,ends_at,timezone,venue,instagram) values('Event',now(),now()+interval '1 day','Asia/Jakarta','Hall','test') returning id",
    );
    const [category] = await query(
      "insert into ticket_classes(event_id,name,mode,price,capacity) values($1,'Category','VENUE',20000,3) returning id",
      [event.id],
    );
    const deps = {
      zod: zod,
      "@/lib/db": { db: () => sql },
      "@/lib/demo-config": { demoModeEnabled: () => false },
      "@/lib/auth": {
        requireAdmin: async () => actor,
        requireFinance: async () => actor,
        currentUser: async () => null,
      },
      "next/navigation": {
        redirect: (path) => {
          throw Error(path);
        },
      },
      "@/lib/shared-inventory": load("lib/shared-inventory.ts"),
      "@/lib/qris-review": qris,
    };
    const orders = load("lib/orders.ts", deps);
    deps["@/lib/orders"] = orders;
    const { reopenLatePayment, resolvePaymentException, reviewRefund } = load(
      "lib/payment-exception-actions.ts",
      deps,
    );
    const [o] = await query(
      "insert into orders(idempotency_key,total,created_at,expires_at,buyer_name,buyer_email,guest_access_expires_at) values(gen_random_uuid(),20000,'2020-01-01','2020-01-02','Buyer','buyer@example.org','2020-01-08') returning *",
    );
    assert.equal(o.reservation_version, 1);
    const [item] = await query(
      "insert into order_items(order_id,class_id,quantity,unit_price) values($1,$2,1,20000) returning id",
      [o.id, category.id],
    );
    const [ticket] = await query(
      "insert into ticket_inventory(class_id,file_key,file_hash,barcode,status) values($1,'sample','hash','code','RESERVED') returning id",
      [category.id],
    );
    await query(
      "insert into ticket_allocations(ticket_id,item_id) values($1,$2)",
      [ticket.id, item.id],
    );
    await query(
      "insert into orders(idempotency_key,total,expires_at,status) select gen_random_uuid(),20000,'2020-01-01',s from unnest(array['CONFIRMED','PAYMENT_REVIEW']) s",
    );
    assert.equal(await orders.expireReservations(), 1);
    assert.equal(await orders.expireReservations(), 0);
    assert.equal(
      (
        await query("select status from ticket_inventory where id=$1", [
          ticket.id,
        ])
      )[0].status,
      "AVAILABLE",
    );
    const { requestPaymentHelp } = load("lib/payment-help.ts", {
      ...deps,
      "next/headers": { headers: async () => new Headers() },
      "next/cache": { revalidatePath: () => {} },
      "@/lib/security-rate-limit": { consumeRateLimit: async () => true },
      "@/lib/guest": { guestOrderTokenHash: async () => null },
      "@/lib/buyer-order": buyer,
      "@/lib/payment-proof": proof,
    });
    const help = form({
      ...details,
      orderId: o.id,
      buyer: "Buyer",
      contact: "buyer@example.org",
      note: "late",
      proof: new File(
        [
          Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAE0lEQVQImWP4z8DwnwGM/zMwAAAf7gP9qS/A4gAAAABJRU5ErkJggg==",
            "base64",
          ),
        ],
        "sample.png",
        {
          type: "image/png",
        },
      ),
    });
    assert.equal(await requestPaymentHelp("", help), "invalid");
    const [p] = await query(
      "insert into payment_exceptions(source_type,source_id,kind,expected_amount,received_amount,reason) values('ORDER',$1,'LATE',20000,20000,'Test') returning id",
      [o.id],
    );
    const guest = load("lib/guest.ts", {
      "@/lib/payment-mail-links": {},
      "node:crypto": await import("node:crypto"),
    });
    const { recoverTracking } = load("lib/recovered-link.ts", {
      ...deps,
      "@/lib/guest": guest,
    });
    assert.equal(await recoverTracking(p.id, "wrong@example.org"), null);
    const link = await recoverTracking(p.id, "buyer@example.org");
    const token = new URL(link, "https://example.org").searchParams.get(
      "access",
    );
    const [record] = await query(
      "select guest_token_hash,guest_access_expires_at>now() and guest_access_revoked_at is null as guest_access_active from orders where id=$1",
      [o.id],
    );
    assert.ok(buyer.guestAccessMatches(record, buyer.orderAccessHash(token)));
    assert.equal(await recoverTracking(p.id, "buyer@example.org"), null);
    help.set("accessToken", token);
    assert.equal(await requestPaymentHelp("", help), "received");
    assert.equal(await requestPaymentHelp("", help), "received");
    const originalProof = help.get("proof");
    const replacement = new File(
      [new Uint8Array(await originalProof.arrayBuffer()), new Uint8Array([0])],
      "changed.png",
      { type: "image/png" },
    );
    help.set("proof", replacement);
    assert.equal(await requestPaymentHelp("", help), "conflict");
    help.set("proof", originalProof);
    const requests = await query(
      "select case_id from payment_help_requests where order_id=$1",
      [o.id],
    );
    assert.equal(requests.length, 1);
    assert.notEqual(requests[0].case_id, p.id);
    assert.equal(
      (await query("select status from orders where id=$1", [o.id]))[0].status,
      "EXPIRED",
    );
    await assert.rejects(
      reopenLatePayment(form({ ...details, id: p.id })),
      /result=report/,
    );
    const f = form({ ...details, id: requests[0].case_id });
    f.set("merchantPaidAt", "2020-01-02T07:01");
    await assert.rejects(reopenLatePayment(f), /result=mismatch/);
    f.set("identityMatched", "on");
    f.set("differenceReason", "Checked statement against bank receipt");

    await query("update ticket_inventory set status='SOLD' where id=$1", [
      ticket.id,
    ]);
    await assert.rejects(reopenLatePayment(f), /result=stock/);
    await query("update ticket_inventory set status='AVAILABLE' where id=$1", [
      ticket.id,
    ]);
    await assert.rejects(reopenLatePayment(f), /result=reopened/);
    const [after] = await query("select * from orders where id=$1", [o.id]);
    assert.equal(after.status, "PENDING");
    assert.equal(after.reservation_version, 2);
    assert.deepEqual(after.original_deadline, o.original_deadline);
    assert.equal(after.released_units, 1);
    await assert.rejects(reopenLatePayment(f), /result=stale/);
    await assert.rejects(
      resolvePaymentException(
        form({
          id: requests[0].case_id,
          outcome: "RECORDED",
          confirmed: "on",
          resolution: "Not yet approved at all",
        }),
      ),
      /result=stale/,
    );
    const receipt =
      "insert into bank_receipts(bank_reference,amount,source_type,source_id,recorded_by,merchant_paid_at) values($1,20000,'ORDER',$2,$3,'2020-01-02T00:01Z')";
    await assert.rejects(
      query(receipt, ["ABC1234", crypto.randomUUID(), actor.id]),
      /reserved/,
    );
    await assert.rejects(query(receipt, ["ABC1235", o.id, actor.id]), /differ/);
    await query(receipt, ["ABC1234", o.id, actor.id]);
    const [capped] = await query(
      "insert into orders(idempotency_key,total,status,created_at,expires_at,buyer_name,buyer_email,guest_token_hash,guest_access_expires_at) values(gen_random_uuid(),20000,'PAYMENT_REJECTED','2020-01-01',now()+interval '24 hours','Buyer','buyer@example.org',$1,now()+interval '7 days') returning id",
      [record.guest_token_hash],
    );
    help.set("orderId", capped.id);
    help.set("qrisReference", "CAP-3456");
    const reject =
      "insert into payment_submissions(source_type,source_id,receipt_file_key,receipt_name,receipt_mime,receipt_size,status,rejection_reason,reviewed_at) values('ORDER',$1,gen_random_uuid()::text,'sample','image/png',100,'REJECTED','fixture',now())";
    await query(reject, [capped.id]);
    await query(reject, [capped.id]);
    assert.equal(await requestPaymentHelp("", help), "invalid");
    await query(reject, [capped.id]);
    assert.equal(await requestPaymentHelp("", help), "received");
    const [capRequest] = await query(
      "select case_id from payment_help_requests where order_id=$1",
      [capped.id],
    );
    await assert.rejects(
      reopenLatePayment(
        form({ ...details, qrisReference: "CAP-3456", id: capRequest.case_id }),
      ),
      /result=reopened/,
    );
    assert.equal(
      (await query("select status from orders where id=$1", [capped.id]))[0]
        .status,
      "PENDING",
    );
    const [other] = await query(
      "insert into orders(idempotency_key,total,status,expires_at) values(gen_random_uuid(),20000,'EXPIRED',now()-interval '1 day') returning id",
    );
    const [refund] = await query(
      "insert into payment_exceptions(source_type,source_id,kind,expected_amount,received_amount,reason) values('ORDER',$1,'LATE',20000,20000,'late') returning id",
      [other.id],
    );
    await assert.rejects(
      reviewRefund(
        form({ id: refund.id, reason: "Buyer requests a full refund" }),
      ),
      /reconciliation/,
    );
    const status = async () =>
      (await query("select status from orders where id=$1", [other.id]))[0]
        .status;
    assert.equal(await status(), "EXPIRED");
    const verification = form({
      ...details,
      id: refund.id,
      outcome: "VERIFIED_REFUND",
      resolution: "Bank transfer checked and completed",
      qrisReference: "REF-5566",
      merchantPaidAt: new Date(Date.now() + 7 * 3600000)
        .toISOString()
        .slice(0, 16),
    });
    verification.set("boundaryConfirmed", "on");
    verification.set("receivedAmount", "1");
    await assert.rejects(
      resolvePaymentException(verification),
      /result=invalid/,
    );
    assert.equal(await status(), "EXPIRED");
    verification.set("receivedAmount", "20000");
    await assert.rejects(
      resolvePaymentException(verification),
      /reconciliation/,
    );
    assert.equal(await status(), "REFUNDED");
  },
);

test("existing payment help distinguishes open from resolved without a new exception", async () => {
  for (const status of ["OPEN", "RESOLVED"]) {
    const sql = [];
    const tx = async (strings) => {
      sql.push(strings.join("?"));
      return sql.length === 1
        ? [
            {
              buyer_name: "Maria",
              buyer_email: "m@example.org",
              reservation_version: 1,
            },
          ]
        : [{ status, case_id: crypto.randomUUID() }];
    };
    const { requestPaymentHelp } = load("lib/payment-help.ts", {
      zod,
      "next/headers": { headers: async () => new Headers() },
      "next/cache": { revalidatePath() {} },
      "@/lib/security-rate-limit": { consumeRateLimit: async () => true },
      "@/lib/auth": { currentUser: async () => ({ id: crypto.randomUUID() }) },
      "@/lib/db": { db: () => ({ begin: (fn) => fn(tx) }) },
      "@/lib/guest": { guestOrderTokenHash: async () => null },
      "@/lib/buyer-order": buyer,
      "@/lib/qris-review": qris,
      "@/lib/payment-proof": {
        validatePaymentProof: async () => new Blob(["proof"]),
      },
      "@/lib/demo-config": { demoModeEnabled: () => false },
    });
    assert.equal(
      await requestPaymentHelp(
        "",
        form({
          ...details,
          orderId: crypto.randomUUID(),
          buyer: "Maria",
          contact: "m@example.org",
          note: "late",
        }),
      ),
      status === "OPEN" ? "received" : "resolved",
    );
    assert.equal(sql.length, 2);
    assert.match(sql[0], /FOR UPDATE/);
    assert.match(sql[1], /reservation_version/);
  }
});

test("receipt checks exclusion before and after rendering for delivery, guest and owner", async () => {
  const id = crypto.randomUUID();
  for (const channel of ["delivery", "guest", "owner"]) {
    for (const exclude of ["before", "during", "never"]) {
      let reads = 0,
        renders = 0;
      const { GET } = load("app/api/donations/[id]/receipt/route.ts", {
        zod,
        "@/lib/demo-config": { demoModeEnabled: () => false },
        "@/lib/auth": {
          currentUser: async () => (channel === "owner" ? { id } : null),
        },
        "@/lib/guest": {
          guestDonationTokenHash: async () =>
            channel === "guest" ? "cookie" : null,
          tokenDigest: () => "hash",
        },
        "@/lib/buyer-order": buyer,
        "@/lib/donation-receipts": {
          renderDonationReceipt: async () => {
            renders++;
            return [1];
          },
        },
        "@/lib/db": {
          db:
            () =>
            async (strings, ...values) => {
              const sql = strings.join("?");
              assert.match(
                sql,
                /d.status='VERIFIED' AND d.excluded_at IS NULL AND d.verified_at IS NOT NULL AND d.is_demo=false/,
              );
              assert.doesNotMatch(sql, /moderated/);
              assert.ok(
                values.includes(
                  channel === "delivery"
                    ? "hash"
                    : channel === "guest"
                      ? "cookie"
                      : id,
                ),
              );
              reads++;
              return exclude === "before" ||
                (exclude === "during" && reads === 2)
                ? []
                : [{ id }];
            },
        },
      });
      const response = await GET(
        new Request(
          "https://example.test/" +
            (channel === "delivery" ? "?token=" + "x".repeat(43) : ""),
        ),
        { params: Promise.resolve({ id }) },
      );
      assert.equal(response.status, exclude === "never" ? 200 : 404);
      assert.equal(renders, exclude === "before" ? 0 : 1);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
    }
  }
});

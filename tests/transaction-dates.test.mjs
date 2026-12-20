import assert from "node:assert/strict";
import test from "node:test";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import * as review from "../lib/qris-review.ts";
import { isolatedModule } from "./helpers/isolated-module.mjs";

const row = {
  id: "11111111-1111-4111-8111-111111111111",
  source_type: "ORDER",
  status: "CONFIRMED",
  total: "100000",
  created_at: new Date("2027-03-07T16:00:00Z"),
  merchant_paid_at: new Date("2027-03-07T16:59:00Z"),
  submitted_at: new Date("2027-03-07T17:01:00Z"),
  reviewed_at: new Date("2027-03-08T17:01:00Z"),
};

test("list, totals and next row bind the same half-open WIB day and latest proof", async () => {
  const statements = [];
  function sql(strings, ...values) {
    const query = strings.reduce((text, part, i) => {
      const value = values[i];
      return (
        text +
        part +
        (value?.sql ?? (value instanceof Date ? value.toISOString() : "?"))
      );
    }, "");
    if (/^\s*WITH transactions/.test(query)) {
      statements.push(query.replace(/\s+/g, " "));
      return [];
    }
    return { sql: query };
  }
  const tx = isolatedModule("../lib/admin-transactions.ts", {
    "server-only": {},
    "@/lib/db": { db: () => sql },
  });
  const filters = review.parseTransactionFilters({
    from: "2027-03-08",
    to: "2027-03-08",
    status: "ALL",
  });
  await tx.listTransactions(true, filters);
  await tx.countTransactions(true, filters);
  await tx.nextTransaction(true, filters, row.id);
  assert.equal(statements.length, 3);
  for (const query of statements) {
    assert.match(
      query,
      /coalesce\(submitted_at,\s*created_at\) >= 2027-03-07T17:00:00.000Z/,
    );
    assert.match(
      query,
      /coalesce\(submitted_at,\s*created_at\) < 2027-03-08T17:00:00.000Z/,
    );
    assert.match(query, /ORDER BY submitted_at DESC,\s*id DESC LIMIT 1/);
  }
  for (const i of [0, 2])
    assert.match(statements[i], /END DESC,\s*(?:t\.)?id DESC/);
});

async function page(locale, search) {
  const tx = isolatedModule("../app/admin/transactions/page.tsx", {
    "react/jsx-runtime": jsx,
    "./transactions.css": {},
    "next/link": { default: "a" },
    "next/navigation": { redirect: () => assert.fail("unexpected redirect") },
    "@/lib/auth": { currentUser: async () => ({ role: "FINANCE" }) },
    "@/lib/permissions": { hasCapability: () => true },
    "@/lib/demo-config": { demoModeEnabled: () => true },
    "@/lib/i18n": { getLocale: async () => locale },
    "@/lib/qris-review": review,
    "@/app/actions": {},
    "@/lib/admin-transactions": {
      listTransactions: async () => [
        row,
        { ...row, id: "22222222", submitted_at: null },
      ],
      countTransactions: async () =>
        Object.fromEntries(
          Object.keys(review.transactionLabels.id).map((key) => [key, 2]),
        ),
      transactionKind: () => "VENUE",
      transactionPageSize: 25,
    },
  });
  return renderToStaticMarkup(
    await tx.default({ searchParams: Promise.resolve(search) }),
  );
}

for (const locale of ["id", "en"]) {
  test(
    "show proof on March 8, fallback creation and normalized dates in links, " +
      locale,
    async () => {
      const html = await page(locale, { from: "2027-03-09", to: "2027-03-08" });
      assert.match(html, /role="alert"/);
      assert.match(html, /from=2027-03-08&amp;to=2027-03-09/);
      assert.match(
        html,
        locale === "id"
          ? /Bukti diterima.*8 Mar 2027.*00\.01/s
          : /Proof received.*8 Mar 2027.*00:01/s,
      );
      assert.match(
        html,
        locale === "id"
          ? /Dibuat.*7 Mar 2027.*23\.00/s
          : /Created.*7 Mar 2027.*23:00/s,
      );
    },
  );
  test(
    "invalid and duplicate bounds warn instead of silently broadening, " +
      locale,
    async () => {
      for (const search of [
        { from: "2027-02-29" },
        { to: "broken" },
        { from: ["", "2027-03-08"] },
      ]) {
        assert.match(await page(locale, search), /role="alert"/);
      }
      assert.doesNotMatch(
        await page(locale, { from: "2028-02-29", to: "" }),
        /role="alert"/,
      );
    },
  );
}

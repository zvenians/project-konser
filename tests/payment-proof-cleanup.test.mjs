import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { z } from "zod";
import { cleanupUnreferencedPaymentProof } from "../lib/payment-proof-cleanup.ts";

const actions = await readFile(
  new URL("../app/actions.ts", import.meta.url),
  "utf8",
);
const key = "payment-proofs/unique-proof.png";
const id = "12345678-1234-4234-8234-123456789abc";

// Execute the actual action bodies with local dependencies, without importing
// Next's request runtime or opening a real database/storage connection.
function loadAction(name, dependencies) {
  const start = actions.indexOf(`export async function ${name}(`);
  assert.ok(start >= 0);
  const end = actions.indexOf("\nexport async function ", start + 1);
  const body = actions.slice(start, end).replace(/^export /, "");
  return new Function(
    ...Object.keys(dependencies),
    `${stripTypeScriptTypes(body)}; return ${name};`,
  )(...Object.values(dependencies));
}

for (const [source, name, field, table] of [
  ["ORDER", "submitPaymentProof", "orderId", "orders"],
  ["DONATION", "submitDonationProof", "donationId", "donations"],
]) {
  for (const outcome of ["committed", "rolled back", "query unavailable"]) {
    test(`${source}: lost commit response, ${outcome}`, async () => {
      const failure = new Error("connection lost after COMMIT");
      const queries = [];
      let transactions = 0;
      let deletes = 0;
      let insertedKey;
      const owner = { id, status: "PENDING", expires_at: "2999-01-01" };
      const sql = async () => [owner];
      sql.begin = async (...args) => {
        transactions++;
        if (transactions === 1) {
          await args[0](async (strings, ...values) => {
            const text = strings.join("?");
            if (text.includes("INSERT INTO payment_submissions"))
              insertedKey = values[1];
            return text.includes("SELECT") ? [owner] : [];
          });
          throw failure;
        }
        assert.equal(args[0], "isolation level read committed");
        if (outcome === "query unavailable")
          throw new Error("database offline");
        return args[1](async (strings, ...values) => {
          const text = strings.join("?");
          queries.push(text);
          if (queries.length === 1) {
            assert.equal(text, `SELECT id FROM ${table} WHERE id=? FOR UPDATE`);
            assert.deepEqual(values, [id]);
            return [owner];
          }
          assert.match(
            text,
            /FROM payment_submissions WHERE receipt_file_key=\?/,
          );
          assert.deepEqual(values, [key]);
          return outcome === "committed" ? [{ id: "submission" }] : [];
        });
      };
      const action = loadAction(name, {
        z,
        db: () => sql,
        demoModeEnabled: () => false,
        currentUser: async () => ({ id }),
        paymentAccessToken: () => undefined,
        guestOrderTokenHash: async () => null,
        guestDonationTokenHash: async () => null,
        paymentProof: async () => ({
          name: "proof.png",
          type: "image/png",
          size: 12,
        }),
        storePaymentProof: async (_proof, actualTable, actualId) => {
          assert.equal(actualTable, table);
          assert.equal(actualId, id);
          return { key };
        },
        cleanupUnreferencedPaymentProof,
        deletePrivateObject: async (actualKey) => {
          assert.equal(actualKey, key);
          deletes++;
        },
        redirect: () =>
          assert.fail("failed transaction must preserve error feedback"),
      });
      const form = new FormData();
      form.set(field, id);
      await assert.rejects(action(form), (error) => error === failure);
      assert.equal(insertedKey, key);
      assert.equal(transactions, 2);
      assert.equal(queries.length, outcome === "query unavailable" ? 0 : 2);
      assert.equal(deletes, outcome === "rolled back" ? 1 : 0);
    });
  }
}

test("reconciliation waits for the writer before reading committed references", async () => {
  let releaseWriter;
  const writer = new Promise((resolve) => {
    releaseWriter = resolve;
  });
  let referencesRead = false;
  let deletes = 0;
  const database = () => ({
    begin: async (_mode, run) =>
      run(async (strings) => {
        if (strings.join("").includes("FOR UPDATE")) {
          await writer;
          return [{ id }];
        }
        referencesRead = true;
        return [{ id: "committed-submission" }];
      }),
  });
  const cleanup = cleanupUnreferencedPaymentProof(
    database,
    "ORDER",
    id,
    key,
    async () => {
      deletes++;
    },
  );
  await Promise.resolve();
  assert.equal(referencesRead, false);
  releaseWriter();
  await cleanup;
  assert.equal(referencesRead, true);
  assert.equal(deletes, 0);
});

test("missing owner or failed reconciliation completion retains the proof", async () => {
  for (const missingOwner of [true, false]) {
    let deletes = 0;
    const database = () => ({
      begin: async (_mode, run) => {
        const unreferenced = await run(async (strings) =>
          !missingOwner && strings.join("").includes("FOR UPDATE")
            ? [{ id }]
            : [],
        );
        assert.equal(unreferenced, !missingOwner);
        if (!missingOwner) throw new Error("reconciliation connection lost");
        return false;
      },
    });
    await cleanupUnreferencedPaymentProof(
      database,
      "ORDER",
      id,
      key,
      async () => {
        deletes++;
      },
    );
    assert.equal(deletes, 0);
  }
});

test("cleanup failures do not replace the original action error", async () => {
  let deletes = 0;
  const database = () => ({ begin: async () => true });
  await cleanupUnreferencedPaymentProof(
    database,
    "DONATION",
    id,
    key,
    async () => {
      deletes++;
      throw new Error("storage offline");
    },
  );
  await cleanupUnreferencedPaymentProof(
    () => {
      throw new Error("database offline");
    },
    "ORDER",
    id,
    key,
    async () => {
      deletes++;
    },
  );
  assert.equal(deletes, 1);
});

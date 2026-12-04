import test from "node:test";
import assert from "node:assert/strict";
import { crc32 } from "node:zlib";
import { ticketArchive } from "../lib/ticket-archive.ts";
import { orderAccessHash, orderAccessToken } from "../lib/buyer-order.ts";

const source = (body) => Promise.resolve(new Blob([body]).stream());

function extractStoredEntries(bytes) {
  const last = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(last), 0x06054b50);
  const count = bytes.readUInt16LE(last + 10);
  let cursor = bytes.readUInt32LE(last + 16);
  const files = [];
  for (let i = 0; i < count; i++) {
    assert.equal(bytes.readUInt32LE(cursor), 0x02014b50);
    assert.equal(bytes.readUInt16LE(cursor + 10), 0); // no recompression
    const length = bytes.readUInt16LE(cursor + 28);
    const name = bytes.toString("utf8", cursor + 46, cursor + 46 + length);
    const offset = bytes.readUInt32LE(cursor + 42);
    assert.equal(bytes.readUInt32LE(offset), 0x04034b50);
    const start = offset + length + 30;
    const size = bytes.readUInt32LE(cursor + 24);
    const payload = bytes.subarray(start, start + size);
    assert.equal(crc32(payload), bytes.readUInt32LE(cursor + 16));
    assert.equal(bytes.readUInt32LE(start + size), 0x08074b50);
    files.push([name, payload]);
    cursor += 46 + length;
  }
  return files;
}

test("one valid ZIP preserves original PDF bytes and has unique names", async () => {
  const a = Buffer.from("%PDF-1.7 first\n", "utf8");
  const b = Buffer.from("%PDF-1.7 second\n", "utf8");
  const zip = ticketArchive([
    { filename: "01-Gold.pdf", open: () => source(a) },
    { filename: "02-Gold.pdf", open: () => source(b) },
  ]);
  const bytes = Buffer.from(await new Response(zip).arrayBuffer());
  assert.deepEqual(extractStoredEntries(bytes), [
    ["01-Gold.pdf", a],
    ["02-Gold.pdf", b],
  ]);
});

test("an unavailable PDF fails the stream rather than serving an incomplete archive", async () => {
  const zip = ticketArchive([
    { filename: "01-ticket.pdf", open: () => source("%PDF-first") },
    {
      filename: "02-ticket.pdf",
      open: async () => {
        throw new Error("unavailable");
      },
    },
  ]);
  await assert.rejects(new Response(zip).arrayBuffer(), /unavailable/);
});

test("archive rejects excessive count and path-like or duplicate entry names", async () => {
  assert.throws(() => ticketArchive([]), /Invalid number/);
  const entry = (filename) => ({ filename, open: () => source("data") });
  assert.throws(
    () => ticketArchive(Array(101).fill(entry("any.pdf"))),
    /Invalid number/,
  );
  await assert.rejects(
    new Response(ticketArchive([entry("../ticket.pdf")])).arrayBuffer(),
    /Invalid or duplicate/,
  );
  await assert.rejects(
    new Response(
      ticketArchive([entry("ticket.pdf"), entry("TICKET.pdf")]),
    ).arrayBuffer(),
    /Invalid or duplicate/,
  );
});

test("query access tokens are bounded, strict and hashed", () => {
  const value = "abcd_".repeat(9);
  assert.equal(orderAccessToken(value), value);
  assert.equal(orderAccessToken([value]), undefined);
  assert.equal(orderAccessToken("x".repeat(201)), undefined);
  assert.equal(orderAccessToken(value + " "), undefined);
  assert.equal(orderAccessHash(undefined), null);
  assert.match(orderAccessHash(value), /^[a-f0-9]{64}$/);
});

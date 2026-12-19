import test from "node:test";
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import {
  localOnly,
  migrationFiles,
  checkScreenshot,
} from "./visual31-checks.mjs";

test("baseline has exactly 001–051 even with concurrent migrations", async () => {
  const files = migrationFiles([
    ...(await readdir("db/migrations")),
    "052-new.sql",
    "053-new.sql",
  ]);
  assert.equal(files.at(-1), "051-payment-mail.sql");
  assert.throws(() => migrationFiles([...files.slice(1), files[1]]));
});
test("browser only allows the isolated app", () => {
  assert(localOnly("http://127.0.0.1:3192/livestream"));
  for (const u of [
    "https://example.test",
    "http://127.0.0.1:3190",
    "http://127.0.0.1:3192@example.test",
  ])
    assert(!localOnly(u));
});
test("detects invalid evidence and viewport overflow", () => {
  const bytes = Buffer.alloc(5000);
  assert.throws(() => checkScreenshot(bytes, 390));
  bytes.write("89504e470d0a1a0a", "hex");
  bytes.writeUInt32BE(391, 16);
  bytes.writeUInt32BE(844, 20);
  assert.throws(() => checkScreenshot(bytes, 390));
  checkScreenshot(bytes, 1440);
});

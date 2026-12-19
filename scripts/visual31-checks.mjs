import assert from "node:assert/strict";

export function migrationFiles(entries) {
  const files = entries
    .filter(
      (name) => /^\d{3}-.*\.sql$/.test(name) && Number(name.slice(0, 3)) <= 51,
    )
    .sort();
  assert.equal(files.length, 51);
  files.forEach((file, i) => assert.equal(Number(file.slice(0, 3)), i + 1));
  return files;
}

export const origin = "http://127.0.0.1:3192";
export function localOnly(requestUrl) {
  const url = new URL(requestUrl);
  return url.protocol === "http:" && url.origin === origin;
}

export function checkScreenshot(bytes, width) {
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert(bytes.length > 4000);
  assert(bytes.readUInt32BE(16) <= width, "Horizontal overflow");
  assert(bytes.readUInt32BE(20) > 60);
}

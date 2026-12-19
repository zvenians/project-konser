import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import * as pdf from "pdf-lib";
import QRCode from "qrcode";
import { venueClasses } from "../lib/event.ts";
import { isolatedModule } from "./helpers/isolated-module.mjs";

test("interrupted UAT refill reproduces identical private PDF bytes for the persisted identity", async () => {
  const { createUatPdf } = isolatedModule("../lib/uat-ticket-pdf.ts", {
    "./schedule.ts":await import("../lib/schedule.ts"),
    "server-only": {},
    "pdf-lib": pdf,
    qrcode: { default: QRCode },
    "@/lib/event": { venueClasses },
  });
  const id = randomUUID();
  const input = { id, barcode: `SOF-UAT:${id}`, name: "GOLD", price: 500000 };
  const first = await createUatPdf(input),
    second = await createUatPdf(input);
  assert.equal(
    createHash("sha256").update(first).digest("hex"),
    createHash("sha256").update(second).digest("hex"),
  );
  const document = await pdf.PDFDocument.load(first);
  assert.match(document.getTitle(), /UAT - NOT VALID FOR ENTRY/);
  assert.equal(document.getPageCount(), 1);
  await assert.rejects(
    createUatPdf({ ...input, barcode: "ORIGINAL-PRODUCTION-QR" }),
    /UAT_PDF_IDENTITY_REFUSED/,
  );
});

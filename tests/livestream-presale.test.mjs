import test from "node:test";
import assert from "node:assert/strict";
import {
  requiredReadiness,
  readinessMissing,
} from "../lib/readiness-policy.ts";

test("livestream presales require real access and operational approval, independently of playback load/video evidence", () => {
  const sales = requiredReadiness("LIVESTREAM");
  assert.ok(sales.includes("livestream_sales_approval"));
  assert.ok(sales.includes("livestream_access"));
  assert.ok(!sales.includes("venue_pdf_download"));
  assert.ok(!sales.includes("livestream_capacity"));
  assert.ok(!sales.includes("livestream_playback_3h"));
  const checks = sales.map((key) => ({
    key,
    verified: true,
    expires_at: new Date(Date.now() + 60000),
  }));
  assert.deepEqual(readinessMissing("LIVESTREAM", checks), []);
  assert.ok(
    readinessMissing("LIVESTREAM", checks, Date.now(), "playback").includes(
      "livestream_capacity",
    ),
  );
  assert.ok(
    readinessMissing("LIVESTREAM", checks, Date.now(), "playback").includes(
      "livestream_playback_3h",
    ),
  );
  assert.deepEqual(requiredReadiness("VENUE"), [
    "qris_workflow",
    "email_fulfillment",
    "whatsapp_fulfillment",
    "recovery",
    "privacy",
    "venue_pdf_download",
  ]);
});

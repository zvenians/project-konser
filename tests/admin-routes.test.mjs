import test from "node:test";
import assert from "node:assert/strict";
import { staffHome, visibleAdminSections } from "../lib/admin-routes.ts";
import { hasCapability } from "../lib/permissions.ts";

test("staff sign-in only permits the four operational roles and routes each to their workspace", () => {
  assert.equal(staffHome("ADMIN"), "/admin");
  assert.equal(staffHome("FINANCE"), "/admin/transactions");
  assert.equal(staffHome("CHECK_IN"), "/admin/check-in");
  assert.equal(staffHome("STREAM_OPERATOR"), "/admin/livestream");
  assert.equal(staffHome("CUSTOMER"), null);
  assert.equal(staffHome(""), null);
});

test("staff navigation follows the same capability rules as server operations", () => {
  const menus = (role) => visibleAdminSections(role).map(({ path }) => path);
  assert.deepEqual(menus("FINANCE"), ["/admin/transactions", "/admin/reconciliation", "/admin/donations", "/admin/deliveries", "/admin/reports"]);
  assert.deepEqual(menus("CHECK_IN"), ["/admin/check-in"]);
  assert.deepEqual(menus("STREAM_OPERATOR"), ["/admin/livestream"]);
  assert.deepEqual(menus("CUSTOMER"), []);
  assert.equal(menus("ADMIN").length, 11);
  assert.equal(hasCapability("constructor", "finance"), false);
});

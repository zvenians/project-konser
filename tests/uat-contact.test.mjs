import test from "node:test";
import assert from "node:assert/strict";
import { isolatedModule } from "./helpers/isolated-module.mjs";
import { uatRecipientAllowed } from "../lib/uat-policy.ts";
test("UAT rejects unapproved buyer contacts before reservation or donation writes", () => {
  const { assertUatBuyerContact } = isolatedModule("../lib/uat-contact.ts", {
    "./uat-policy": { isUatMode: () => true, uatRecipientAllowed },
  });
  assert.doesNotThrow(() =>
    assertUatBuyerContact("6287810933977", "kevinoloann@gmail.com"),
  );
  assert.doesNotThrow(() => assertUatBuyerContact("6287810933977", null));
  for (const contacts of [
    ["628123456789", null],
    ["6287810933977", "unapproved@example.test"],
  ])
    assert.throws(
      () => assertUatBuyerContact(...contacts),
      /UAT_CONTACT_NOT_ALLOWED/,
    );
});

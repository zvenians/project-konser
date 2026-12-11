import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  accountSearch,
  changeRoleInput,
  createAccountInput,
  resetPasswordInput,
} from "../app/admin/users/account-input.ts";
import { staffLoginInput, staffUsername } from "../lib/staff-identity.ts";

test("staff identities accept normalized usernames and existing email login", () => {
  for (const [identity, expected] of [
    [" Admin ", "admin"],
    [" FINANCE@EXAMPLE.TEST ", "finance@example.test"],
    ["check-in.1", "check-in.1"],
  ]) {
    assert.equal(
      staffLoginInput.parse({ email: identity, password: "synthetic-password" })
        .email,
      expected,
    );
  }
  for (const value of [
    "",
    "ab",
    "space name",
    "a".repeat(33),
    "a@",
    "../admin",
    "1admin",
  ]) {
    assert.equal(staffUsername.safeParse(value).success, false);
    assert.equal(
      staffLoginInput.safeParse({
        email: value,
        password: "synthetic-password",
      }).success,
      false,
    );
  }
  for (const password of [
    "",
    "a".repeat(73),
    "é".repeat(37),
    "bad\0password",
  ]) {
    assert.equal(
      staffLoginInput.safeParse({ email: "admin", password }).success,
      false,
    );
  }
});

test("staff creation normalizes email and rejects customer roles", () => {
  const input = {
    name: " Test Staff ",
    email: " FINANCE@EXAMPLE.TEST ",
    role: "FINANCE",
    password: "synthetic-passphrase",
    confirmation: "synthetic-passphrase",
  };
  const valid = createAccountInput.parse(input);
  assert.equal(valid.email, "finance@example.test");
  assert.equal(valid.name, "Test Staff");
  assert.equal(valid.username, null);
  assert.equal(
    createAccountInput.parse({ ...input, username: " Checkin " }).username,
    "checkin",
  );
  assert.equal(
    createAccountInput.safeParse({ ...input, username: "invalid name" })
      .success,
    false,
  );
  assert.equal(
    createAccountInput.safeParse({ ...input, role: "CUSTOMER" }).success,
    false,
  );
  assert.equal(
    changeRoleInput.safeParse({ userId: randomUUID(), role: "CUSTOMER" })
      .success,
    false,
  );
  assert.equal(
    changeRoleInput.safeParse({ userId: "unknown", role: "ADMIN" }).success,
    false,
  );
});

test("password changes require confirmation and reject bcrypt truncation", () => {
  const userId = randomUUID();
  const password = "This is a test password";
  assert.equal(
    resetPasswordInput.safeParse({ userId, password, confirmation: password })
      .success,
    true,
  );
  assert.equal(
    resetPasswordInput.safeParse({
      userId,
      password,
      confirmation: "mismatch123456",
    }).success,
    false,
  );
  for (const value of [
    "short",
    "a".repeat(73),
    "é".repeat(37),
    "synthetic\0password",
  ]) {
    assert.equal(
      resetPasswordInput.safeParse({
        userId,
        password: value,
        confirmation: value,
      }).success,
      false,
    );
  }
});

test("account filters treat LIKE metacharacters as literal input and bound page size", () => {
  const query = accountSearch({
    q: "  a_%\\b  ",
    role: "CUSTOMER",
    page: "99999999",
  });
  assert.equal(query.q, "a_%\\b");
  assert.equal(query.pattern, "%a\\_\\%\\\\b%");
  assert.equal(query.role, "");
  assert.equal(query.page, 10_000);
  assert.equal(accountSearch({ role: "CHECK_IN", page: "-2" }).page, 1);
});

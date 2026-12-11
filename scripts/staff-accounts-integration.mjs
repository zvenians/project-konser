import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { compare, hash } from "bcryptjs";
import { chromium } from "playwright";
import postgres from "postgres";
import { browserLaunchOptions } from "./browser-launch.mjs";

const app = new URL(process.env.APP_URL);
const database = new URL(process.env.DATABASE_URL);
assert.ok(["127.0.0.1", "localhost"].includes(app.hostname));
assert.equal(database.hostname, "127.0.0.1");
assert.equal(database.pathname, "/sof_operations_test");
assert.equal(app.protocol, "http:");
const sql = postgres(database.href);
const browser = await chromium.launch(browserLaunchOptions());
const label = randomUUID();
const email = (name) => label + "+" + name + "@example.test";
const initialSecret = "synthetic-" + label;
const replacementSecret = "replacement-" + label;
const createdName = "Staff " + label;
const username = "staff-" + label.slice(0, 16);
const seeded = [];
const emailAddresses = [email("admin"), email("finance"), email("created")];
const base = app.origin;
const digest = (value) => createHash("sha256").update(value).digest("hex");

async function seed(name, role) {
  const token = randomUUID();
  const [user] = await sql`
    INSERT INTO users(name,email,password_hash,role)
    VALUES (${name},${email(name)},${await hash(initialSecret, 12)},${role}) RETURNING id`;
  seeded.push(user.id);
  await sql`INSERT INTO sessions(token_hash,user_id,expires_at) VALUES (${digest(token)},${user.id},now()+interval '1 hour')`;
  return { ...user, token };
}

async function openStaffPage() {
  const page = await browser.newPage({ locale: "id-ID" });
  page.setDefaultNavigationTimeout(90_000);
  return page;
}

async function applySession(page, token) {
  await page
    .context()
    .addCookies([{ name: "sof_session", value: token, url: base }]);
}

async function expectText(locator, text) {
  await locator.filter({ hasText: text }).waitFor();
}

try {
  const admin = await seed("admin", "ADMIN");
  const finance = await seed("finance", "FINANCE");
  const stranger = await openStaffPage();
  await stranger.goto(base + "/admin/users", { waitUntil: "domcontentloaded" });
  await stranger.waitForURL("**/admin/login", {
    waitUntil: "domcontentloaded",
  });
  await stranger.close();
  console.log("Unauthenticated access redirects to the staff login.");

  const financePage = await openStaffPage();
  await applySession(financePage, finance.token);
  await financePage.goto(base + "/admin/users", {
    waitUntil: "domcontentloaded",
  });
  await financePage.waitForURL("**/admin/transactions", {
    waitUntil: "domcontentloaded",
  });
  assert.equal(
    await financePage.getByText(email("admin"), { exact: true }).count(),
    0,
  );
  await financePage.close();
  console.log("Finance cannot see the staff directory.");

  const page = await openStaffPage();
  page.on("pageerror", (error) => console.error(error.message));
  await applySession(page, admin.token);
  await page.goto(base + "/admin/users", { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "Akun panitia" }).waitFor();
  await page.getByText("Tambah akun panitia", { exact: true }).click();
  const creation = page
    .locator("details")
    .filter({ hasText: "Tambah akun panitia" })
    .locator("form");
  await creation.locator('[name="name"]').fill(createdName);
  await creation.locator('[name="email"]').fill(email("created"));
  await creation.locator('[name="username"]').fill(username.toUpperCase());
  await creation.locator('[name="role"]').selectOption("CHECK_IN");
  await creation.locator('[name="password"]').fill(initialSecret);
  await creation.locator('[name="confirmation"]').fill(initialSecret);
  await creation.getByRole("button", { name: "Buat akun" }).click();
  await expectText(creation.getByRole("status"), "Akun panitia dibuat");
  console.log("Admin created the synthetic staff member.");

  const [created] =
    await sql`SELECT id,role,username,password_hash FROM users WHERE email=${email("created")}`;
  assert.equal(created.role, "CHECK_IN");
  assert.equal(created.username, username);
  assert.equal(await compare(initialSecret, created.password_hash), true);
  assert.notEqual(created.password_hash, initialSecret);
  await assert.rejects(
    sql`INSERT INTO users(name,email,username,role,password_hash)
      VALUES ('Duplicate username',${email("duplicate")},${username},'FINANCE',${created.password_hash})`,
    (error) => error.code === "23505",
  );
  await assert.rejects(
    sql`UPDATE users SET role='CUSTOMER' WHERE id=${created.id}`,
    (error) => error.code === "23514",
  );

  const memberPage = await openStaffPage();
  await memberPage.goto(base + "/admin/login", {
    waitUntil: "domcontentloaded",
  });
  await memberPage.locator('[name="email"]').fill(username.toUpperCase());
  await memberPage.locator('[name="password"]').fill(initialSecret);
  await memberPage.getByRole("button", { name: "Masuk", exact: true }).click();
  await memberPage.waitForURL("**/admin/check-in");

  const lockedPage = await openStaffPage();
  await sql`INSERT INTO login_attempts(email,attempts,window_started_at) VALUES (${email("created")},9,now())`;
  await lockedPage.goto(base + "/admin/login");
  await lockedPage.locator('[name="email"]').fill(username);
  await lockedPage
    .locator('[name="password"]')
    .fill("incorrect-synthetic-password");
  await lockedPage.getByRole("button", { name: "Masuk", exact: true }).click();
  await lockedPage.waitForURL("**/admin/login?status=invalid");
  const [attempt] =
    await sql`SELECT attempts,locked_until FROM login_attempts WHERE email=${email("created")}`;
  assert.equal(attempt.attempts, 10);
  assert.ok(attempt.locked_until > new Date());
  assert.equal(
    (await sql`SELECT 1 FROM login_attempts WHERE email=${username}`).length,
    0,
  );
  await lockedPage.locator('[name="email"]').fill(email("created"));
  await lockedPage.locator('[name="password"]').fill(initialSecret);
  await Promise.all([
    lockedPage.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/admin/login",
    ),
    lockedPage.getByRole("button", { name: "Masuk", exact: true }).click(),
  ]);
  await lockedPage.waitForURL("**/admin/login?status=invalid");
  assert.equal(
    (
      await sql`SELECT attempts FROM login_attempts WHERE email=${email("created")}`
    )[0].attempts,
    10,
  );
  await sql`DELETE FROM login_attempts WHERE email=${email("created")}`;
  await lockedPage.close();
  console.log(
    "Username and email share the lockout; changing the identity cannot bypass it.",
  );

  await page.locator('[name="q"]').fill(label);
  await page.getByRole("button", { name: "Cari" }).click();
  await page.waitForURL((url) => url.searchParams.get("q") === label);
  const row = page
    .getByRole("table", { name: "Daftar panitia" })
    .getByRole("row", { name: new RegExp(createdName) });
  await row.getByText("Kelola", { exact: true }).click();
  await row.locator('[name="role"]').selectOption("STREAM_OPERATOR");
  await row.getByRole("button", { name: "Simpan peran" }).click();
  await expectText(row.getByRole("status"), "Peran tersimpan");
  const [{ role }] = await sql`SELECT role FROM users WHERE id=${created.id}`;
  assert.equal(role, "STREAM_OPERATOR");
  assert.equal(
    (await sql`SELECT 1 FROM sessions WHERE user_id=${created.id}`).length,
    0,
  );
  await memberPage.goto(base + "/admin/check-in", {
    waitUntil: "domcontentloaded",
  });
  await memberPage.waitForURL("**/admin/login");

  const active = randomUUID();
  await sql`INSERT INTO sessions(token_hash,user_id,expires_at) VALUES (${digest(active)},${created.id},now()+interval '1 hour')`;
  await row.locator('[name="password"]').fill(replacementSecret);
  await row.locator('[name="confirmation"]').fill(replacementSecret);
  await row.getByRole("button", { name: "Reset kata sandi" }).click();
  await expectText(row.getByRole("status"), "Kata sandi sudah diganti");
  const [after] =
    await sql`SELECT password_hash FROM users WHERE id=${created.id}`;
  assert.equal(await compare(replacementSecret, after.password_hash), true);
  assert.equal(await compare(initialSecret, after.password_hash), false);
  assert.equal(
    (await sql`SELECT 1 FROM sessions WHERE user_id=${created.id}`).length,
    0,
  );
  const history =
    await sql`SELECT action,details FROM audit_logs WHERE actor_id=${admin.id} AND resource_id=${created.id} ORDER BY id`;
  assert.deepEqual(
    history.map(({ action }) => action),
    ["CREATE_STAFF_ACCOUNT", "SET_USER_ROLE", "RESET_STAFF_PASSWORD"],
  );
  assert.equal(JSON.stringify(history).includes(initialSecret), false);
  assert.equal(JSON.stringify(history).includes(replacementSecret), false);

  await memberPage.locator('[name="email"]').fill(email("created"));
  await memberPage.locator('[name="password"]').fill(replacementSecret);
  await memberPage.getByRole("button", { name: "Masuk", exact: true }).click();
  await memberPage.waitForURL("**/admin/livestream");
  console.log(
    "Staff sign-in, authorization, creation, search, role change, password reset and audit verified.",
  );
} finally {
  await browser.close();
  const users =
    await sql`SELECT id FROM users WHERE email IN ${sql(emailAddresses)}`;
  const ids = [...new Set([...seeded, ...users.map(({ id }) => id)])];
  if (ids.length) {
    await sql.begin(async (tx) => {
      await tx`DELETE FROM login_attempts WHERE email IN ${tx(emailAddresses)}`;
      await tx`DELETE FROM audit_logs WHERE actor_id IN ${tx(ids)}`;
      await tx`DELETE FROM sessions WHERE user_id IN ${tx(ids)}`;
      await tx`DELETE FROM users WHERE id IN ${tx(ids)}`;
    });
  }
  await sql.end();
}

// node --test tests/payment-review-ui.mjs
// Mount the real React components with synthetic actions and no network access.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { existsSync } from "node:fs";
import { build } from "esbuild";
import { chromium } from "playwright";

let browser, bundle;
before(async () => {
  const time = existsSync("components/payment-time.tsx")
    ? 'import {PaymentTime} from "./components/payment-time"'
    : "const PaymentTime = () => null";
  bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: "jsx",
      contents: `
        import {ReceiptComparison} from "./components/receipt-comparison";
        import {createRoot} from "react-dom/client";
        import {PaymentReviewActions} from "./components/payment-review-actions";
        ${time};
        window.lookup = async () => false;
        window.saved = [];
        const root = createRoot(document.body);
        window.mount = props => root.render(props.compare
          ? <form><input name="receivedAmount"/><input name="qrisReference"/>
              <input type="datetime-local" name="merchantPaidAt" />
              <ReceiptComparison en amount={150000} reference="REF-1234" time={Date.parse("2027-03-07T16:59Z")}/>
              <input type="checkbox" name="merchantConfirmed" /></form>
          : props.context
          ? <form><PaymentTime name="merchantPaidAt" locale="id" {...props}/></form>
          : <PaymentReviewActions sourceId="abcd1234-test" proofId="proof-a" total={150000}
              proofUrl="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E"
              min="2027-03-07T16:00:30Z" max="2027-03-07T16:59:30Z" {...props}/>);
      `,
    },
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    bundle: true,
    write: false,
    outfile: "fixture.js",
    plugins: [
      {
        name: "synthetic-review",
        setup(builder) {
          builder.onResolve(
            {
              filter:
                /^(sonner|@\/lib\/payment-exception-actions|@\/app\/actions)$/,
            },
            ({ path }) => ({ path, namespace: "fixture" }),
          );
          builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
            contents: `
            export const toast = {error(){}};
            export const checkReference = async ref => window.lookup(ref);
            export async function reviewQrisPayment(_, data) {
              saved.push(Object.fromEntries(data));
              return "ALREADY_REVIEWED";
            }
          `,
          }));
        },
      },
    ],
  });
  browser = await chromium.launch();
});
after(() => browser?.close());

async function fixture(t, props = {}) {
  const page = await browser.newPage({
    timezoneId: "America/Los_Angeles",
    viewport: { width: 320, height: 600 },
  });
  t.after(() => page.close());
  page.setDefaultTimeout(3500);
  await page.route("**/*", (route) => route.abort());
  await page.evaluate(() => {
    window.now = Date.parse("2027-03-07T17:20:10Z");
    window.fetch = async (url) => {
      if (url !== "/api/reservation-time") throw Error("Unexpected request");
      return Response.json(window.now);
    };
  });
  for (const file of bundle.outputFiles) {
    if (file.path.endsWith(".js"))
      await page.addScriptTag({ content: file.text });
    else await page.addStyleTag({ content: file.text });
  }
  await page.evaluate((props) => mount(props), props);
  const field = (name) => page.locator(`[name="${name}"]`);
  const time = field("merchantPaidAt");
  const confirm = page.getByRole("button", { name: "Konfirmasi persetujuan" });
  const approve = page.getByRole("button", {
    name: "Setujui pembayaran",
    exact: true,
  });
  const checked = field("merchantConfirmed");
  async function fill(amount = "150000") {
    await field("receivedAmount").fill(amount);
    await field("qrisReference").fill("REF-1234");
    await time.fill("2027-03-07T23:15");
    await checked.check();
  }
  return { page, field, time, fill, checked, approve, confirm };
}

test("05 receipt keeps local minute and zone, previews WIB and refreshes the server limit", async (t) => {
  const { page, field, time } = await fixture(t, { context: "buyer" });
  const zone = field("paymentZone");
  assert.equal(await zone.inputValue(), "WIB");
  assert.equal(await time.inputValue(), "");
  await zone.selectOption("WITA");
  await time.fill("2027-03-08T00:15");
  assert.equal(await time.getAttribute("max"), "2027-03-08T01:20");
  assert.match(
    await page.locator("output").innerText(),
    /7 Maret 2027, 23[.:]15 WIB/,
  );
  await zone.selectOption("WIT");
  assert.match(await page.locator("output").innerText(), /22[.:]15 WIB/);
  assert.equal(await time.inputValue(), "2027-03-08T00:15");
  await page.evaluate(() => {
    window.now += 86400000;
    window.dispatchEvent(new Event("pageshow"));
  });
  await page.locator('[max="2027-03-09T02:20"]').waitFor();
  await time.clear();
  await page.locator("form").evaluate((f) => f.requestSubmit());
  assert.equal(await time.getAttribute("aria-invalid"), "true");
  assert.ok(await time.getAttribute("aria-describedby"));
  assert.ok(await time.evaluate((el) => el === document.activeElement));
});

test("Finance can move below 38 minutes and seconds within the valid hour", async (t) => {
  const { page, field, time, fill, checked, approve, confirm } = await fixture(
    t,
    {
      min: "2027-03-07T15:38:38Z",
      max: "2027-03-07T16:38:38Z",
    },
  );
  await fill();
  const seconds = field("merchantSecond");
  assert.equal(await seconds.locator("option").count(), 61);
  assert.equal(await seconds.inputValue(), "");
  assert.equal(await time.getAttribute("min"), null);
  await time.fill("2027-03-07T23:37");
  await checked.check();
  for (const s of ["38", "37", "36", "00", "59", "05"]) {
    await seconds.selectOption(s);
    assert.equal(await time.evaluate((el) => el.checkValidity()), true);
    assert.equal(await checked.isChecked(), false);
  }
  await time.fill("2027-03-07T22:38");
  await seconds.selectOption("37");
  assert.equal(await time.evaluate((el) => el.checkValidity()), false);
  await seconds.selectOption("38");
  assert.equal(await time.evaluate((el) => el.checkValidity()), true);
  await time.fill("2027-03-07T23:38");
  await seconds.selectOption("39");
  assert.equal(await time.evaluate((el) => el.checkValidity()), false);
  await time.fill("2027-03-07T23:36");
  await seconds.selectOption("07");
  await checked.check();
  await approve.click();
  await confirm.waitFor();
  assert.match(
    await page.getByRole("dialog").innerText(),
    /23[.:]36[.:]07 WIB/,
  );
  await confirm.click();
  await page.waitForFunction(() => saved.length === 1);
  assert.equal(await page.evaluate(() => saved[0].merchantSecond), "07");
});

test("05 merchant requires independent confirmation at both inclusive bounds", async (t) => {
  const { time, field } = await fixture(t);
  await time.fill("2027-03-07T22:59");
  assert.equal(await time.evaluate((el) => el.checkValidity()), false);
  await time.fill("2027-03-08T00:00");
  assert.equal(await time.evaluate((el) => el.checkValidity()), false);
  await time.fill("2027-03-07T23:00");
  const boundary = field("boundaryConfirmed");
  assert.ok(await boundary.evaluate((el) => el.required));
  await boundary.check();
  await time.fill("2027-03-07T23:59");
  assert.equal(await boundary.isChecked(), false);
  await time.fill("2027-03-07T23:20");
  assert.equal(await boundary.count(), 0);
});

test("donation review accepts 00 after midnight and blocks future seconds until the clock catches up", async (t) => {
  const { page, field, time } = await fixture(t, {
    sourceType: "DONATION",
    locale: "en",
    min: "2027-03-07T16:38:38Z",
    max: "2027-03-07T17:38:38Z",
  });
  const seconds = field("merchantSecond");
  await time.fill("2027-03-08T00:20");
  await seconds.selectOption("00");
  assert.ok(await time.evaluate((el) => el.checkValidity()));
  await seconds.selectOption("59");
  assert.equal(await time.evaluate((el) => el.checkValidity()), false);
  await page.getByText(/not in the future/).waitFor();
  await page.evaluate(() => {
    window.now += 60000;
    window.dispatchEvent(new Event("online"));
  });
  await page.waitForFunction(
    () => document.querySelector("[name=merchantPaidAt]").validity.valid,
  );
  assert.equal(await seconds.inputValue(), "59");
  await time.clear();
  assert.equal(await seconds.inputValue(), "");
});

test("06 mismatched amount blocks approval and edits clear the check", async (t) => {
  const { page, fill, field, checked, approve } = await fixture(t);
  await fill("100000");
  await approve.click();
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.match(await page.locator("body").innerText(), /rekonsiliasi/i);
  await field("receivedAmount").fill("150000");
  assert.equal(await checked.isChecked(), false);
});

test("06 only the latest normalized reference can affect the result, failures are explicit", async (t) => {
  const { page, fill, field } = await fixture(t);
  await page.evaluate(() => {
    window.lookup = (ref) =>
      ref === "REF-1234" ? new Promise((r) => (window.finish = r)) : true;
  });
  await fill();
  const ref = field("qrisReference");
  await ref.focus();
  await ref.fill("REF-5678");
  await ref.blur();
  await page.getByText(/sudah dipakai/).waitFor();
  await page.evaluate(() => window.finish(false));
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.equal(await ref.getAttribute("aria-invalid"), "true");
  await page.evaluate(() => {
    window.lookup = async () => {
      throw Error();
    };
  });
  await ref.focus();
  await ref.fill("REF-9012");
  await ref.blur();
  await page.getByText(/referensi belum dapat diperiksa/i).waitFor();
});

test("06 dialog reflects actual data, cancels safely and submits once", async (t) => {
  const { page, fill, approve, confirm } = await fixture(t);
  await fill();
  await approve.click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  const summary = await dialog.innerText();
  for (const item of [
    "ABCD1234",
    "Tagihan",
    "Diterima",
    "Selisih",
    "23.15 WIB",
    "REF-1234",
  ])
    assert.ok(summary.includes(item), item);
  await page.keyboard.press("Escape");
  assert.ok(await approve.evaluate((el) => el === document.activeElement));
  await approve.click();
  await page.getByRole("button", { name: "Batal" }).click();
  assert.equal(await page.evaluate(() => saved.length), 0);
  await approve.click();
  await confirm.evaluate((button) => {
    button.click();
    button.click();
  });
  await page.getByText(/Status atau bukti telah berubah/).waitFor();
  assert.equal(await page.evaluate(() => saved.length), 1);
});

test("06 a changed proof cannot be submitted from an old dialog", async (t) => {
  const { page, fill, approve, confirm } = await fixture(t);
  await fill();
  await approve.click();
  await confirm.waitFor();
  await page
    .locator("form")
    .first()
    .evaluate((form) => {
      form.elements.proofId.value = "proof-b";
    });
  await confirm.click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => saved.length), 0);
});

test("03 a receipt crossing midnight requires review and edits invalidate both confirmations", async (t) => {
  const { page, field, checked, time } = await fixture(t, { compare: true });
  await field("receivedAmount").fill("100000");
  await field("qrisReference").fill("REF-2234");
  await time.fill("2027-03-08T00:00");
  await page.getByText(/Time \+1 min/).waitFor();
  assert.match(
    await page.getByRole("status").textContent(),
    /50.000.+Different reference/,
  );
  assert.equal(
    await field("differenceReason").evaluate((el) => el.required),
    true,
  );
  await field("identityMatched").check();
  await checked.check();
  await field("qrisReference").fill("ref1234");
  assert.equal(await checked.isChecked(), false);
  assert.equal(await field("identityMatched").isChecked(), false);
  await field("receivedAmount").fill("150000");
  await time.fill("2027-03-07T23:59");
  await page.getByText(/Compare all three/).waitFor();
  assert.equal(
    await field("differenceReason").evaluate((el) => el.required),
    false,
  );
});

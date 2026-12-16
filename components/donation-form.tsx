"use client";

import {
  CUSTOM_NAME,
  CUSTOM_SLUG,
  validAmount,
  type GivingSettings,
} from "@/lib/giving";
import {
  useState,
  useActionState,
  useEffect,
  useSyncExternalStore,
} from "react";
import { unstable_rethrow } from "next/navigation";
import { submitDonationWithFeedback } from "@/app/actions";
import { contributionTiers } from "@/lib/event";
import { secondaryMessages, customerFeedback } from "@/lib/secondary-messages";
import type { Locale } from "@/lib/locale-format";

type BuyerDraft = {
  name: string;
  phone: string;
  email: string;
  amount: string;
  anonymous: boolean;
  idempotencyKey: string;
  recoveryToken: string;
  signature: string;
};
const memory = new Map<string, string>();
const draftEvent = "sof:buyer-draft";
function readDraft(key: string) {
  try {
    return memory.get(key) || sessionStorage.getItem(key) || "";
  } catch {
    return memory.get(key) || "";
  }
}
function saveDraft(key: string, draft: BuyerDraft) {
  const raw = JSON.stringify(draft);
  memory.set(key, raw);
  try {
    sessionStorage.setItem(key, raw);
  } catch {
    /* Keep the form usable when storage is blocked. */
  }
  window.dispatchEvent(new Event(draftEvent));
}
function parseDraft(raw: string, initialKey: string): BuyerDraft {
  let saved: Partial<BuyerDraft> = {};
  try {
    saved = JSON.parse(raw) || {};
  } catch {
    /* An invalid draft starts empty. */
  }
  const text = (field: keyof BuyerDraft) =>
    typeof saved[field] === "string" ? (saved[field] as string) : "";
  return {
    name: text("name"),
    phone: text("phone"),
    email: text("email"),
    amount: text("amount"),
    anonymous: saved.anonymous === true,
    idempotencyKey: /^[0-9a-f-]{36}$/i.test(text("idempotencyKey"))
      ? text("idempotencyKey")
      : initialKey,
    recoveryToken: /^[A-Za-z0-9_-]{43}$/.test(text("recoveryToken"))
      ? text("recoveryToken")
      : "",
    signature: text("signature"),
  };
}
function newRecoveryToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
function prepareSubmission(key: string, initialKey: string, form: FormData) {
  const draft = parseDraft(readDraft(key), initialKey);
  // Language changes do not create a new payment attempt.
  const signature = JSON.stringify(
    [...form.entries()]
      .filter(
        ([name]) =>
          !name.startsWith("$ACTION_") &&
          !["idempotencyKey", "recoveryToken", "website", "locale"].includes(
            name,
          ),
      )
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  const changed = draft.signature !== "" && draft.signature !== signature;
  if (changed) draft.idempotencyKey = crypto.randomUUID();
  if (changed || !draft.recoveryToken) draft.recoveryToken = newRecoveryToken();
  draft.signature = signature;
  saveDraft(key, draft);
  form.set("idempotencyKey", draft.idempotencyKey);
  form.set("recoveryToken", draft.recoveryToken);
}
function subscribe(notify: () => void) {
  window.addEventListener(draftEvent, notify);
  return () => window.removeEventListener(draftEvent, notify);
}
const serverSnapshot = () => "";

// Shared here to keep the two customer forms on the same recovery contract.
export function useBuyerDraft(
  scope: "checkout" | "donation",
  initialKey: string,
) {
  const key = `sof_${scope}_draft_v1`;
  const raw = useSyncExternalStore(
    subscribe,
    () => readDraft(key),
    serverSnapshot,
  );
  const draft = parseDraft(raw, initialKey);
  useEffect(() => {
    const current = parseDraft(readDraft(key), initialKey);
    if (!current.recoveryToken)
      saveDraft(key, { ...current, recoveryToken: newRecoveryToken() });
  }, [key, initialKey]);
  function update(fields: Partial<BuyerDraft>) {
    saveDraft(key, { ...parseDraft(readDraft(key), initialKey), ...fields });
  }
  return {
    draft,
    update,
    prepare: (form: FormData) => prepareSubmission(key, initialKey, form),
  };
}

type GiftProps = {
  locale: Locale;
  giving: Pick<GivingSettings, "min" | "max">;
};
const rp = (amount: number) => "Rp" + amount.toLocaleString("id-ID");

function GiftAmount({
  locale,
  giving: { min, max },
  amount,
  change,
}: GiftProps & { amount: string; change: (value: string) => void }) {
  const en = locale === "en";
  const invalid = !!amount && !validAmount(amount, min, max);
  const range = `${en ? "Enter digits only, from" : "Masukkan angka tanpa pemisah, dari"} ${rp(min)} ${en ? "to" : "hingga"} ${rp(max)}.`;
  return (
    <>
      <input type="hidden" name="tier" value={CUSTOM_SLUG} />
      <label>
        {en ? "How much would you like to give?" : "Mau berkontribusi berapa?"}
        <input
          name="amount"
          type="text"
          required
          inputMode="numeric"
          pattern="[0-9]+"
          placeholder={
            en
              ? "Enter your amount in rupiah"
              : "Masukkan nominal sesuai keinginanmu"
          }
          aria-invalid={invalid}
          aria-describedby="amount-range"
          value={amount}
          onChange={(e) => {
            const value = e.currentTarget.value;
            e.currentTarget.setCustomValidity(
              value && !validAmount(value, min, max) ? range : "",
            );
            change(value);
          }}
        />
      </label>
      <p
        id="amount-range"
        className={invalid ? "checkout-warning" : "hint"}
        aria-live="polite"
      >
        {invalid && (en ? "Invalid amount. " : "Nominal tidak valid. ")}
        {range}
      </p>
    </>
  );
}

function GiftSummary({
  locale,
  giving,
  amount,
}: GiftProps & { amount: string }) {
  return (
    <div aria-live="polite">
      <strong>
        {locale === "en" ? "Contribution summary" : "Ringkasan kontribusi"}
      </strong>
      <p>
        {CUSTOM_NAME} ·{" "}
        {validAmount(amount, giving.min, giving.max) ? rp(Number(amount)) : "—"}
      </p>
    </div>
  );
}

export function DemoGiftAmount(props: GiftProps) {
  const [amount, change] = useState("");
  return (
    <>
      <GiftAmount {...props} amount={amount} change={change} />
      <GiftSummary {...props} amount={amount} />
    </>
  );
}

export function DonationForm({
  locale,
  tier,
  giving,
  idempotencyKey,
}: {
  locale: Locale;
  tier?: string;
  giving?: GiftProps["giving"];
  idempotencyKey: string;
}) {
  const t = secondaryMessages(locale).donate;
  const { draft, update, prepare } = useBuyerDraft("donation", idempotencyKey);
  const selectedTier = contributionTiers.find((item) => item.name === tier);
  const custom = tier === CUSTOM_SLUG ? giving : undefined;
  const invalidAmount =
    custom && !validAmount(draft.amount, custom.min, custom.max);
  const [state, action, pending] = useActionState(
    async (previous: string, form: FormData) => {
      if (custom && !validAmount(form.get("amount"), custom.min, custom.max))
        return "INVALID_INPUT";
      prepare(form);
      try {
        return await submitDonationWithFeedback(previous, form);
      } catch (error) {
        // Leave retry credentials intact on errors, rotate after a completed gift.
        if (
          error instanceof Error &&
          "digest" in error &&
          String(error.digest).startsWith("NEXT_REDIRECT;") &&
          String(error.digest).includes(";/donations/")
        ) {
          update({
            idempotencyKey: crypto.randomUUID(),
            recoveryToken: newRecoveryToken(),
            signature: "",
            amount: "",
          });
        }
        unstable_rethrow(error);
        return "REQUEST_FAILED";
      }
    },
    "",
  );
  return (
    <form
      className="panel"
      action={action}
      aria-busy={pending}
      aria-describedby={state ? "donation-error" : undefined}
    >
      <input type="hidden" name="locale" value={locale} />
      <input type="hidden" name="idempotencyKey" value={draft.idempotencyKey} />
      <input type="hidden" name="recoveryToken" value={draft.recoveryToken} />
      <div hidden aria-hidden="true">
        <label>
          Website
          <input name="website" tabIndex={-1} autoComplete="off" />
        </label>
      </div>
      {selectedTier && (
        <input type="hidden" name="tier" value={selectedTier.name} />
      )}
      {selectedTier && (
        <p className="selected-contribution">
          {selectedTier.name} · Rp{selectedTier.price.toLocaleString("id-ID")}
        </p>
      )}
      <label>
        {t.donorName}
        <input
          name="name"
          autoComplete="name"
          minLength={2}
          maxLength={100}
          required
          value={draft.name}
          onChange={(e) => update({ name: e.target.value })}
        />
      </label>
      {custom ? (
        <GiftAmount
          locale={locale}
          giving={custom}
          amount={draft.amount}
          change={(amount) => update({ amount })}
        />
      ) : (
        <label>
          {t.donationAmountRp}
          <input
            name="amount"
            type="number"
            step={1}
            required
            readOnly={!!selectedTier}
            value={selectedTier?.price ?? draft.amount}
            onChange={(e) => update({ amount: e.target.value })}
          />
        </label>
      )}
      <label>
        WhatsApp
        <input
          name="phone"
          type="tel"
          inputMode="tel"
          autoComplete="tel"
          maxLength={30}
          required
          value={draft.phone}
          onChange={(e) => update({ phone: e.target.value })}
        />
      </label>
      <label>
        Email ({locale === "id" ? "opsional" : "optional"})
        <input
          name="email"
          type="email"
          autoComplete="email"
          maxLength={254}
          value={draft.email}
          onChange={(e) => update({ email: e.target.value })}
        />
      </label>
      <label className="check">
        <input
          type="checkbox"
          name="anonymous"
          checked={draft.anonymous}
          onChange={(e) => update({ anonymous: e.target.checked })}
        />{" "}
        {t.showMeAsAnonymousIfA}
      </label>
      {custom && (
        <GiftSummary locale={locale} giving={custom} amount={draft.amount} />
      )}
      {state && (
        <p id="donation-error" className="checkout-warning" role="alert">
          {customerFeedback(locale, state)}
        </p>
      )}
      <button
        type="submit"
        disabled={pending || !draft.recoveryToken || invalidAmount}
      >
        {pending
          ? locale === "id"
            ? "Memproses…"
            : "Processing…"
          : custom
            ? locale === "en"
              ? "Confirm and continue to QRIS"
              : "Konfirmasi dan lanjut ke QRIS"
            : t.submitDonationForVerification}
      </button>
    </form>
  );
}

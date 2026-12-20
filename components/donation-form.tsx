"use client";

import {
  CUSTOM_NAME,
  CUSTOM_SLUG,
  normalizeGiftInput,
  validAmount,
  type GivingSettings,
} from "@/lib/giving";
import {
  useState,
  useActionState,
  useEffect,
  useRef,
  useCallback,
} from "react";
import { unstable_rethrow } from "next/navigation";
import { submitDonationWithFeedback } from "@/lib/buyer-checkout";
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
function emptyDraft(idempotencyKey: string): BuyerDraft {
  return {
    name: "",
    phone: "",
    email: "",
    amount: "",
    anonymous: false,
    idempotencyKey,
    recoveryToken: "",
    signature: "",
  };
}
function newRecoveryToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
function prepareSubmission(draft: BuyerDraft, form: FormData) {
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

  form.set("idempotencyKey", draft.idempotencyKey);
  form.set("recoveryToken", draft.recoveryToken);
}
// Retry only the same mounted form. Never hydrate contacts or credentials from another buyer.
export function useBuyerDraft(
  scope: "checkout" | "donation",
  initialKey: string,
) {
  const [draft, setDraft] = useState(() => emptyDraft(initialKey));
  const current = useRef(draft);
  const update = useCallback((fields: Partial<BuyerDraft>) => {
    current.current = { ...current.current, ...fields };
    setDraft(current.current);
  }, []);
  const reset = useCallback(() => {
    update({
      ...emptyDraft(crypto.randomUUID()),
      recoveryToken: newRecoveryToken(),
    });
  }, [update]);
  useEffect(() => {
    try {
      for (const kind of ["checkout", "donation"])
        sessionStorage.removeItem("sof_" + kind + "_draft_v1");
    } catch {
      /* Storage may be disabled. */
    }
    const start = () => reset();
    const timer = window.setTimeout(start, 0);
    window.addEventListener("pagehide", start);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pagehide", start);
    };
  }, [scope, reset]);
  return {
    draft,
    update,
    reset,
    prepare(form: FormData) {
      const attempt = { ...current.current };
      prepareSubmission(attempt, form);
      update(attempt);
    },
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
  const range = `${en ? "Enter an amount from" : "Masukkan nominal dari"} ${rp(min)} ${en ? "to" : "hingga"} ${rp(max)}.`;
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
            const value = normalizeGiftInput(e.currentTarget.value);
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
  const { draft, update, prepare, reset } = useBuyerDraft(
    "donation",
    idempotencyKey,
  );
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
          reset();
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
          autoComplete="off"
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
          autoComplete="off"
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
          autoComplete="off"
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

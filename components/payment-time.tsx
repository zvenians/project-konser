"use client";
import { useEffect, useId, useState } from "react";
import { assertPaymentWindow, parsePaymentMinute } from "@/lib/qris-review";

const secondOptions = Array.from({ length: 60 }, (_, i) =>
  String(i).padStart(2, "0"),
);

function wibTime(iso: string, en: boolean) {
  return new Date(iso).toLocaleString(en ? "en-GB" : "id-ID", {
    timeZone: "Asia/Jakarta",
    dateStyle: "medium",
    timeStyle: "medium",
    hourCycle: "h23",
  });
}

function localMinute(ms: number, zone: string) {
  const d = new Date(
    ms + 3600000 * (zone === "WITA" ? 8 : zone === "WIT" ? 9 : 7),
  );
  return d.toISOString().slice(0, 16);
}
export function PaymentTime({
  locale,
  name,
  context,
  min,
  max,
  onChange,
}: {
  locale: "id" | "en";
  name: string;
  context: "merchant" | "buyer" | "refund";
  min?: string;
  max?: string;
  onChange?: (value: string) => void;
}) {
  const en = locale === "en",
    buyer = context === "buyer";
  const id = useId();
  const [zone, setZone] = useState("WIB");
  const [time, setTime] = useState("");
  const [second, setSecond] = useState("");
  const [clock, setClock] = useState<number>();
  const [invalid, setInvalid] = useState(false);
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    let base = 0,
      at = 0,
      seq = 0;
    function sync() {
      if (document.hidden) return;
      const request = ++seq;
      fetch("/api/reservation-time", {
        cache: "no-store",
        signal: AbortSignal.timeout(6000),
      })
        .then(async (r) => {
          const ms = await r.json();
          if (!r.ok || !Number.isFinite(ms)) throw Error();
          if (request !== seq) return;
          base = ms;
          at = performance.now();
          setClock(base);
          setOffline(false);
        })
        .catch(() => {
          if (request === seq) setOffline(true);
        });
    }
    sync();
    const timer = setInterval(() => {
      if (!document.hidden && base) setClock(base + performance.now() - at);
    }, 1000);
    window.addEventListener("pageshow", sync);
    window.addEventListener("online", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      seq++;
      clearInterval(timer);
      window.removeEventListener("pageshow", sync);
      window.removeEventListener("online", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);
  const limit =
    buyer && clock !== undefined ? localMinute(clock, zone) : undefined;
  let instant: Date | undefined;
  let boundary = false;
  let warning = "";
  try {
    if (time) {
      instant = parsePaymentMinute(time, zone);
      if (second) instant.setUTCSeconds(Number(second));
      assertPaymentWindow(
        instant,
        min ? new Date(min) : new Date(0),
        max ? new Date(max) : null,
        new Date(clock ?? +instant),
        false,
        second ? "second" : "minute",
      );
    }
  } catch (error) {
    if (error instanceof Error && error.message === "BOUNDARY_REVIEW") {
      boundary = true;
    } else if (instant && max && +instant > Date.parse(max)) {
      warning = en
        ? "Payment is past the deadline. Check the statement and open reconciliation."
        : "Waktu pembayaran melewati batas. Cek mutasi dan buka rekonsiliasi.";
    } else if (instant && min && +instant < Date.parse(min)) {
      warning = en
        ? "This is before the allowed start. Check the date and hour in WIB."
        : "Waktu ini terlalu awal. Cek lagi tanggal dan jam dalam WIB.";
    } else {
      warning = en
        ? "Enter a valid time that is not in the future."
        : "Pastikan tanggal dan jam benar dan tidak melebihi waktu sekarang.";
    }
  }
  const bad = !!warning || (invalid && !time);
  function update(minute: string, seconds: string) {
    setInvalid(false);
    setTime(minute);
    setSecond(seconds);
    onChange?.(minute && seconds ? minute + ":" + seconds : minute);
  }
  return (
    <div style={{ minWidth: 0, display: "grid", gap: 6 }}>
      {buyer && (
        <label>
          {en ? "Time zone on receipt" : "Zona waktu di struk"}
          <select
            name="paymentZone"
            value={zone}
            onChange={(e) => {
              setZone(e.target.value);
              setInvalid(false);
            }}
          >
            {["WIB", "WITA", "WIT"].map((z) => (
              <option key={z}>{z}</option>
            ))}
          </select>
        </label>
      )}
      <div className={buyer ? undefined : "merchant-time-fields"}>
        <label style={{ minWidth: 0 }}>
          {buyer
            ? en
              ? "Payment time on receipt"
              : "Tanggal dan jam di struk"
            : context === "refund"
              ? en
                ? "Refund transfer time"
                : "Waktu transfer pengembalian"
              : en
                ? "Merchant payment time"
                : "Waktu uang masuk ke merchant"}{" "}
          ({zone})
          <input
            style={{
              minWidth: 0,
              maxWidth: "100%",
              boxSizing: "border-box",
              width: "100%",
            }}
            type="datetime-local"
            required
            name={name}
            step={60}
            // Native pickers can restrict the minute wheel to the start hour's
            // minimum. Validate the complete WIB timestamp instead.
            max={limit}
            ref={(field) => {
              field?.setCustomValidity(warning);
            }}
            value={time}
            aria-invalid={bad}
            aria-describedby={id}
            onInvalid={() => setInvalid(true)}
            onChange={(e) =>
              update(e.target.value, e.target.value ? second : "")
            }
          />
        </label>
        {!buyer && (
          <label>
            {en ? "Seconds" : "Detik"}
            <select
              name="merchantSecond"
              value={second}
              aria-describedby={id}
              onChange={(e) => update(time, e.target.value)}
            >
              <option value="">—</option>
              {secondOptions.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <small id={id}>
        {!buyer && (
          <>
            {en
              ? "Leave seconds blank if not shown."
              : "Kosongkan detik jika tidak tertera."}
            {min && (
              <>
                <br />
                {en ? "From " : "Mulai "}
                {wibTime(min, en)} WIB
              </>
            )}
            {max && (
              <>
                <br />
                {en ? "Until " : "Sampai "}
                {wibTime(max, en)} WIB
              </>
            )}
            <br />
          </>
        )}
        {bad ? (
          <span role="alert">
            {!time
              ? en
                ? "Enter a date and time."
                : "Isi tanggal dan jam."
              : warning}
          </span>
        ) : instant && buyer ? (
          <output>
            {instant
              .toLocaleString(en ? "en-GB" : "id-ID", {
                day: "numeric",
                month: "long",
                year: "numeric",
                hour: "2-digit",
                minute: "2-digit",
                hourCycle: "h23",
                timeZone: "Asia/Jakarta",
              })
              .replace(" pukul ", ", ")}{" "}
            WIB
          </output>
        ) : buyer ? (
          en ? (
            "8 March 2027, 00:15 WITA = 7 March 2027, 23:15 WIB"
          ) : (
            "8 Maret 2027, 00.15 WITA = 7 Maret 2027, 23.15 WIB"
          )
        ) : null}
        {offline &&
          (en
            ? " Server time unavailable. Time will be checked on submission."
            : " Jam server belum terbaca. Waktu akan diperiksa saat dikirim.")}
      </small>
      {boundary && !bad && (
        <label className="check">
          <input
            key={time + second}
            type="checkbox"
            required
            name="boundaryConfirmed"
          />
          {en
            ? "I checked the exact time on the statement. The transfer was within the allowed period."
            : "Saya sudah cek waktu di mutasi. Transfer masih dalam batas waktu."}
        </label>
      )}
    </div>
  );
}

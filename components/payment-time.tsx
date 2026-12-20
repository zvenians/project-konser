"use client";
import { useEffect, useId, useState } from "react";
import { parsePaymentMinute } from "@/lib/qris-review";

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
  const first = min ? localMinute(Date.parse(min), zone) : undefined;
  const last = Math.min(clock ?? Infinity, max ? Date.parse(max) : Infinity);
  const limit = Number.isFinite(last) ? localMinute(last, zone) : undefined;
  let instant: Date | undefined;
  try {
    if (time) instant = parsePaymentMinute(time, zone);
  } catch {}
  const bad =
    invalid ||
    (!!time &&
      (!instant || (!!first && time < first) || (!!limit && time > limit)));
  const boundary =
    !buyer &&
    instant &&
    ((min && +instant < Date.parse(min)) ||
      (max && +instant + 60000 > Date.parse(max)));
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
      <label>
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
          min={first}
          max={limit}
          value={time}
          aria-invalid={bad}
          aria-describedby={id}
          onInvalid={() => setInvalid(true)}
          onChange={(e) => {
            setInvalid(false);
            setTime(e.target.value);
            onChange?.(e.target.value);
          }}
        />
      </label>
      <small id={id}>
        {bad ? (
          <span role="alert">
            {!time
              ? en
                ? "Enter a date and time."
                : "Isi tanggal dan jam."
              : en
                ? "Check the date and time against the permitted period."
                : "Cek lagi tanggal dan jamnya. Pastikan sesuai batas waktu."}
          </span>
        ) : instant ? (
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
          <input key={time} type="checkbox" required name="boundaryConfirmed" />
          {en
            ? "This minute overlaps the time limit. I checked the exact seconds on the statement and the transfer was within the allowed period."
            : "Menit ini bertepatan dengan batas waktu. Saya sudah cek detik di mutasi dan transfer masih dalam waktu yang diizinkan."}
        </label>
      )}
    </div>
  );
}

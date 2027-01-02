"use client";
import { useEffect, useRef, useState } from "react";
import { parsePaymentMinute, referenceKey } from "@/lib/qris-review";
import { formatRupiah } from "@/lib/locale-format";

export function ReceiptComparison({
  en,
  amount,
  reference,
  time,
}: {
  en: boolean;
  amount: number;
  reference: string;
  time: number;
}) {
  const box = useRef<HTMLFieldSetElement>(null);
  const [differences, setDifferences] = useState<string[]>([]);
  useEffect(() => {
    const form = box.current?.form;
    if (!form) return;
    function compare(event?: Event) {
      if (!form) return;
      if (
        event?.target instanceof HTMLInputElement ||
        event?.target instanceof HTMLSelectElement
      ) {
        if (
          ![
            "receivedAmount",
            "qrisReference",
            "merchantPaidAt",
            "merchantSecond",
          ].includes(event.target.name)
        )
          return;
        for (const name of ["identityMatched", "merchantConfirmed"]) {
          const field = form.elements.namedItem(name);
          if (field instanceof HTMLInputElement) field.checked = false;
        }
      }
      const data = new FormData(form);
      const entered = String(data.get("receivedAmount") ?? "");
      const ref = String(data.get("qrisReference") ?? "");
      const minute = String(data.get("merchantPaidAt") ?? "");
      const diff = [];
      if (entered && Number(entered) !== amount) {
        const delta = Number(entered) - amount;
        diff.push(
          (en ? "Amount " : "Nominal ") +
            (delta > 0 ? "+" : "−") +
            formatRupiah(Math.abs(delta)),
        );
      }
      if (ref && referenceKey(ref) !== referenceKey(reference))
        diff.push(en ? "Different reference" : "Referensi berbeda");
      if (minute) {
        try {
          const delta = (+parsePaymentMinute(minute, "WIB") - time) / 60000;
          if (delta)
            diff.push(
              (en ? "Time " : "Waktu ") +
                (delta > 0 ? "+" : "") +
                delta +
                (en ? " min" : " menit"),
            );
        } catch {
          diff.push(en ? "Check the time" : "Periksa jam");
        }
      }
      setDifferences(diff);
    }
    compare();
    form.addEventListener("input", compare);
    return () => form.removeEventListener("input", compare);
  }, [amount, reference, time, en]);
  const required = differences.length > 0;
  return (
    <fieldset ref={box}>
      <legend>
        {en
          ? "Statement compared with the receipt"
          : "Selisih mutasi dengan struk"}
      </legend>
      <p role="status">
        {required
          ? differences.join(" · ")
          : en
            ? "Compare all three fields before continuing."
            : "Cocokkan ketiga data sebelum lanjut."}
      </p>
      <label>
        <input type="checkbox" name="identityMatched" required={required} />
        {en
          ? "I verified that both records refer to this buyer and transaction."
          : "Saya sudah memastikan kedua catatan milik pembeli dan transaksi yang sama."}
      </label>
      <label>
        {en ? "Explain any difference" : "Jelaskan jika ada perbedaan"}
        <textarea
          name="differenceReason"
          required={required}
          minLength={12}
          maxLength={500}
        />
      </label>
    </fieldset>
  );
}

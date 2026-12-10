"use client";

import { simulateUatAllocation } from "@/lib/shared-inventory-uat";
import Link from "next/link";
import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { UatReset } from "@/components/uat-reset";
import {
  refillUatReserveAction,
  runUatChecksAction,
  type UatTestingSnapshot,
} from "@/app/admin/testing/actions";
import type { Locale } from "@/lib/i18n";

export function UatTestingCenter({
  snapshot,
  locale,
}: {
  snapshot: UatTestingSnapshot;
  locale: Locale;
}) {
  const en = locale === "en";
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState("");
  const [progress, setProgress] = useState(snapshot.refill);
  const [quota, setQuota] = useState("");
  const continuing = useRef(false);
  const date = (value: string) =>
    new Intl.DateTimeFormat(en ? "en-GB" : "id-ID", {
      dateStyle: "medium",
      timeStyle: "medium",
      timeZone: "Asia/Jakarta",
    }).format(new Date(value));
  const counts = (rows: { name: string; count: number }[]) =>
    rows.length
      ? rows.map((row) => `${row.name}: ${row.count}`).join(" · ")
      : en
        ? "No records"
        : "Belum ada data";
  return (
    <main className="ops-page">
      <h1>{en ? "UAT Testing Center" : "Pusat Pengujian UAT"}</h1>
      <p>
        {en
          ? "Private Preview · synthetic tickets · ADMIN only. Database counts below are observations, not test results."
          : "Preview privat · tiket sintetis · khusus ADMIN. Jumlah database di bawah adalah pengamatan, bukan hasil pengujian."}
      </p>
      <p>
        {en ? "Observed" : "Diamati"}: {date(snapshot.capturedAt)} WIB
      </p>
      <div className="ops-links">
        <button
          type="button"
          className="secondary-button"
          disabled={pending}
          onClick={() => router.refresh()}
        >
          {en ? "Refresh counts and history" : "Muat ulang jumlah dan riwayat"}
        </button>
        <button
          type="button"
          disabled={pending}
          onClick={() =>
            startTransition(async () => {
              try {
                setMessage((await runUatChecksAction()).message);
                router.refresh();
              } catch {
                setMessage(
                  en
                    ? "Connection interrupted; refresh history before retrying."
                    : "Koneksi terputus; muat ulang riwayat sebelum mencoba lagi.",
                );
              }
            })
          }
        >
          {en ? "Run backend checks" : "Jalankan pemeriksaan backend"}
        </button>
      </div>
      <p role="status" aria-live="polite">
        {message}
      </p>

      <section className="dashboard-section" aria-labelledby="uat-stock-title">
        <h2 id="uat-stock-title">
          {en
            ? "Shared stock and private reserve"
            : "Stok gabungan dan cadangan privat"}
        </h2>
        <div
          className="table-scroll"
          role="region"
          aria-label={en ? "Venue stock by class" : "Stok venue per kelas"}
          tabIndex={0}
        >
          <table>
            <thead>
              <tr>
                {[
                  en ? "Class" : "Kelas",
                  en ? "Capacity" : "Kapasitas",
                  en ? "Available" : "Tersedia",
                  en ? "Reserved" : "Direservasi",
                  en ? "Sold" : "Terjual",
                  en ? "Voided" : "Dibatalkan",
                  en ? "Unused reserve" : "Cadangan belum dipakai",
                ].map((label) => (
                  <th key={label} scope="col">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {snapshot.inventory.map((row) => (
                <tr key={row.name}>
                  <th scope="row">{row.name}</th>
                  <td>{row.capacity}</td>
                  <td>{row.available}</td>
                  <td>{row.reserved}</td>
                  <td>{row.sold}</td>
                  <td>{row.voided}</td>
                  <td>{row.reserve}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p>
          {en
            ? "Reserve must cover each class: VVIP 77, VIP 77, GOLD 177, SILVER 277, REGULER 377. Refill prepares private PDFs only. Existing orders and inventory are unchanged until a separately confirmed reset."
            : "Cadangan harus mencukupi setiap kelas: VVIP 77, VIP 77, GOLD 177, SILVER 277, REGULER 377. Isi cadangan hanya menyiapkan PDF privat. Pesanan dan inventaris berubah hanya setelah reset dikonfirmasi terpisah."}
        </p>
        <p>
          {en ? "Saved batch" : "Batch tersimpan"}: {progress.verified}/
          {progress.total} ·{" "}
          {en
            ? "Registered unused reserve"
            : "Cadangan terdaftar belum dipakai"}
          : {progress.reserve}
        </p>
        <progress
          max={progress.total || 985}
          value={progress.ready ? progress.total || 985 : progress.verified}
          aria-label={en ? "Private PDF preparation" : "Persiapan PDF privat"}
        />
        <div className="ops-links">
          <button
            type="button"
            disabled={pending}
            onClick={() => {
              continuing.current = true;
              startTransition(async () => {
                try {
                  do {
                    const result = await refillUatReserveAction();
                    setMessage(result.message);
                    if (result.progress) setProgress(result.progress);
                    if (!result.ok || result.progress?.ready) break;
                  } while (continuing.current);
                } catch {
                  setMessage(
                    en
                      ? "Connection interrupted. Verified progress is saved; refresh and resume."
                      : "Koneksi terputus. Progres terverifikasi tersimpan; muat ulang dan lanjutkan.",
                  );
                } finally {
                  continuing.current = false;
                  router.refresh();
                }
              });
            }}
          >
            {pending
              ? en
                ? "Working…"
                : "Memproses…"
              : en
                ? "Prepare / resume reserve"
                : "Siapkan / lanjutkan cadangan"}
          </button>
          {pending && (
            <button
              type="button"
              className="secondary-button"
              onClick={() => {
                continuing.current = false;
              }}
            >
              {en ? "Pause after this chunk" : "Jeda setelah bagian ini"}
            </button>
          )}
        </div>
      </section>

      <section className="dashboard-section" aria-labelledby="uat-flow-title">
        <h2 id="uat-flow-title">
          {en ? "Exercise the actual flows" : "Uji alur sebenarnya"}
        </h2>
        <p>
          {en
            ? "Use synthetic UAT QR codes and test proof only. Opening a flow does not record a PASS."
            : "Gunakan QR UAT sintetis dan bukti uji saja. Membuka alur tidak mencatat PASS."}
        </p>
        <div className="ops-links">
          <Link href="/checkout">Checkout</Link>
          <Link href="/claim-ticket">
            {en ? "Claim ticket" : "Klaim tiket"}
          </Link>
          <Link href="/livestream">
            {en ? "Livestream waiting room" : "Ruang tunggu livestream"}
          </Link>
          <Link href="/donate">{en ? "Donate" : "Donasi"}</Link>
          <Link href="/admin/check-in">Check-in</Link>
          <Link href="/admin/transactions">
            {en ? "Transactions" : "Transaksi"}
          </Link>
          <Link href="/admin/deliveries">
            {en ? "Delivery results" : "Hasil pengiriman"}
          </Link>
        </div>
        <dl>
          <dt>{en ? "Accounts by role" : "Akun per peran"}</dt>
          <dd>{counts(snapshot.roles)}</dd>
          <dt>{en ? "Orders" : "Pesanan"}</dt>
          <dd>{counts(snapshot.orders)}</dd>
          <dt>{en ? "Donations" : "Donasi"}</dt>
          <dd>{counts(snapshot.donations)}</dd>
          <dt>{en ? "Deliveries" : "Pengiriman"}</dt>
          <dd>{counts(snapshot.deliveries)}</dd>
          <dt>Check-in</dt>
          <dd>{snapshot.checkins}</dd>
        </dl>
      </section>

      <section
        className="dashboard-section"
        aria-labelledby="uat-provider-title"
      >
        <h2 id="uat-provider-title">
          {en ? "Provider quota" : "Kuota provider"}
        </h2>
        <p>
          {en
            ? "Rolling quota from the dispatch ledger, shared with production. Provider account credit is not included."
            : "Kuota berjalan dari ledger pengiriman, berbagi batas dengan production. Saldo kredit akun provider tidak termasuk."}
        </p>
        <button
          type="button"
          className="secondary-button"
          disabled={pending}
          onClick={() =>
            startTransition(async () => {
              try {
                const response = await fetch("/api/admin/testing/quotas", {
                  cache: "no-store",
                  redirect: "error",
                  signal: AbortSignal.timeout(15_000),
                });
                if (!response.ok) throw new Error("QUOTA_UNAVAILABLE");
                const data = (await response.json()) as {
                  limit: number;
                  used: number;
                  remaining: number;
                  otpReserve: number;
                  uatLimit: number;
                  emailUsed: number;
                  whatsappUsed: number;
                };
                setQuota(
                  en
                    ? `Brevo: ${data.used}/${data.limit} attempts in 24h · ${data.otpReserve} reserved for OTP. UAT email: ${data.emailUsed}/${data.uatLimit}; WhatsApp: ${data.whatsappUsed}/${data.uatLimit}.`
                    : `Brevo: ${data.used}/${data.limit} percobaan dalam 24 jam · ${data.otpReserve} cadangan OTP. Email UAT: ${data.emailUsed}/${data.uatLimit}; WhatsApp: ${data.whatsappUsed}/${data.uatLimit}.`,
                );
              } catch {
                setQuota(
                  en
                    ? "Quota unavailable. No provider quota has been verified."
                    : "Kuota tidak tersedia. Kuota provider belum terverifikasi.",
                );
              }
            })
          }
        >
          {en ? "Read actual quota" : "Baca kuota aktual"}
        </button>
        <p role="status">{quota}</p>
      </section>

      <section className="dashboard-section" aria-labelledby="uat-stream-title">
        <h2 id="uat-stream-title">
          {en
            ? "Livestream category simulation"
            : "Simulasi kategori livestream"}
        </h2>
        <p>
          {en
            ? "Choose an explicit TEST mapping below. This reserves and releases the same synthetic PDF pool inside a database savepoint. It never saves official mapping, opens sales, issues a ticket or grants venue access."
            : "Pilih pemetaan UJI secara eksplisit di bawah. Sistem mereservasi lalu mengembalikan PDF sintetis pada savepoint database yang sama. Tidak menyimpan pemetaan resmi, membuka penjualan, menerbitkan tiket, atau memberi hak masuk venue."}
        </p>
        <form
          className="admin-form"
          action={(form) =>
            startTransition(async () => {
              try {
                const result = await simulateUatAllocation(form);
                setMessage(
                  `${result.code} · ${en ? "Available after release" : "Tersedia setelah dilepas"}: ${result.available}`,
                );
                router.refresh();
              } catch {
                setMessage(
                  en
                    ? "Allocation test could not run. No PASS was recorded."
                    : "Uji alokasi tidak dapat dijalankan. Tidak ada PASS dicatat.",
                );
              }
            })
          }
        >
          <label>
            {en ? "Sales package" : "Paket penjualan"}
            <select name="sourcePackageId" required>
              {snapshot.packages
                .filter((row) => row.mode === "LIVESTREAM")
                .map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.name}
                  </option>
                ))}
            </select>
          </label>
          <label>
            {en
              ? "Test PDF pool (not official mapping)"
              : "Stok PDF uji (bukan pemetaan resmi)"}
            <select name="pdfClassId" required>
              {snapshot.inventory.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            {en ? "Quantity" : "Jumlah"}
            <input
              type="number"
              min={1}
              max={10}
              name="quantity"
              defaultValue={1}
              required
            />
          </label>
          <button type="submit" disabled={pending}>
            {pending
              ? en
                ? "Testing…"
                : "Menguji…"
              : en
                ? "Test shared allocation"
                : "Uji alokasi gabungan"}
          </button>
        </form>
      </section>

      <section
        className="dashboard-section"
        aria-labelledby="uat-history-title"
      >
        <h2 id="uat-history-title">
          {en ? "Backend result history" : "Riwayat hasil backend"}
        </h2>
        {snapshot.history.length === 0 ? (
          <p>
            {en
              ? "No backend UAT checks or operations recorded."
              : "Belum ada pemeriksaan atau operasi UAT backend tercatat."}
          </p>
        ) : (
          <ul className="record-list">
            {snapshot.history.map((row) => (
              <li key={row.id} className="record">
                <div>
                  <strong>
                    {row.result} · {row.action}
                  </strong>
                  <p>
                    <time dateTime={row.recordedAt}>
                      {date(row.recordedAt)} WIB
                    </time>
                  </p>
                  {row.checks.length > 0 && (
                    <ul>
                      {row.checks.map((check) => (
                        <li key={check.name}>
                          {check.result} · {check.name}: {check.observed}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section
        className="dashboard-section"
        aria-labelledby="uat-reset-section"
      >
        <h2 id="uat-reset-section">
          {en
            ? "Reset UAT transactions and stock"
            : "Reset transaksi dan stok UAT"}
        </h2>
        <UatReset locale={locale} />
      </section>
    </main>
  );
}

import { getLocale } from "@/lib/i18n";

export default async function AdminLoading() {
  const en = (await getLocale()) === "en";
  return (
    <main className="ops-page" aria-busy="true" aria-live="polite">
      <h1>{en ? "Loading workspace…" : "Memuat ruang kerja…"}</h1>
      <p>
        {en
          ? "Fetching the latest operational data."
          : "Mengambil data operasional terbaru."}
      </p>
      <div className="ops-loading-lines" aria-hidden="true">
        <span />
        <span />
        <span />
      </div>
    </main>
  );
}

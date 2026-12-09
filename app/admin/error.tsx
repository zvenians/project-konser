"use client";

import { useEffect, useState } from "react";

export default function AdminError({ reset }: { reset: () => void }) {
  const [en, setEn] = useState(false);
  useEffect(() => {
    const timer = setTimeout(
      () => setEn(document.documentElement.lang === "en"),
      0,
    );
    return () => clearTimeout(timer);
  }, []);
  return (
    <main className="ops-page" role="alert">
      <h1>{en ? "Data could not be loaded" : "Data belum dapat dimuat"}</h1>
      <p>
        {en
          ? "Check the transaction status before repeating an action. A failed page load does not confirm that an action failed."
          : "Periksa status transaksi sebelum mengulangi tindakan. Halaman yang gagal dimuat tidak berarti tindakan sebelumnya gagal."}
      </p>
      <button type="button" onClick={reset}>
        {en ? "Reload data" : "Muat ulang data"}
      </button>
    </main>
  );
}

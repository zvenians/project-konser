"use client";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { X } from "lucide-react";
import { DonationPayment } from "./donation-payment";
import {
  giftUpdates,
  givingTime,
  normalizeGiftInput,
  validAmount,
} from "@/lib/giving";
import { QrisPayment } from "./qris-payment";
import "./live-giving.css";

type Gift = { id: string; name: string; amount: number };
type Config = {
  scope: string;
  cursor?: string;
  revision?: string;
  newCount?: number;
  live: boolean;
  uat: boolean;
  min: number;
  max: number;
  seconds: number;
  leaderboard: boolean;
  appreciation: boolean;
  recent: Gift[];
  leaders: { name: string; amount: number; gifts: number }[];
};
type Entry = {
  id: string;
  donor_name: string;
  amount: number;
  created_at: string;
  status: string;
  reason?: string;
  expires_at: string;
  rejections: number;
  help_ref?: string;
  help_status?: string;
  has_receipt: boolean;
};
type History = {
  serverNow: string;
  items: Entry[];
  total: number;
  more: boolean;
};
const api = "/api/livestream/giving";
const money = (n: number) => "Rp" + Number(n).toLocaleString("id-ID");

function stored(name: string, value?: string) {
  try {
    if (value === undefined) return sessionStorage.getItem(name);
    if (value) sessionStorage.setItem(name, value);
    else sessionStorage.removeItem(name);
  } catch {
    /* Storage may be disabled. */
  }
}
type Props = { locale: "id" | "en"; session?: string };
export function LiveGiving(props: Props) {
  return <Panel key={props.session} {...props} />;
}
function Panel({ session, locale }: Props) {
  const standalone = !session;
  const access = useRef("");
  const scope = useRef("");
  const [notice, setNotice] = useState("");
  const [burst, setBurst] = useState(0);
  const t = (id: string, en: string) => (locale === "id" ? id : en);
  const dialog = useRef<HTMLDialogElement>(null);
  const [cfg, setCfg] = useState<Config>();
  const [view, setView] = useState("");
  const [amount, setAmount] = useState("");
  const focusHistoryPage = useRef(false);
  const historyPosition = useRef<HTMLParagraphElement>(null);
  const [page, setPage] = useState(0);
  const [history, setHistory] = useState<History>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [queue, setQueue] = useState<Gift[]>([]);
  const [offline, setOffline] = useState(false);
  const key = useRef("");
  const lock = useRef(false);
  const [tick, refresh] = useState(0);
  const [anonymous, hide] = useState(false);
  const [consent, allow] = useState(false);
  const call = useCallback(
    async (path: string, body?: FormData | string, signal?: AbortSignal) => {
      const res = await fetch(api + path, {
        method: body ? "POST" : "GET",
        body,
        headers: {
          ...(session ? { "x-viewer-session": session } : {}),
          ...(access.current ? { "x-gift-access": access.current } : {}),
          ...(scope.current ? { "x-gift-scope": scope.current } : {}),
          ...(typeof body === "string"
            ? { "Content-Type": "application/json" }
            : {}),
        },
        cache: "no-store",
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(12000)])
          : AbortSignal.timeout(body ? 30000 : 12000),
      });
      if (!res.ok) {
        const problem = await res.json().catch(() => ({}));
        if (problem.error === "CONFLICT" && problem.id)
          return Response.json({ id: problem.id, reconciled: true });
        throw Error(problem.error || "RETRY");
      }
      return res;
    },
    [session],
  );
  useEffect(() => {
    if (standalone && location.hash) {
      access.current = location.hash.slice(1);
      window.history.replaceState(null, "", location.pathname);
    }
    let controller: AbortController | undefined;
    let stop = false,
      timer: number,
      cursor: string | undefined,
      working = false,
      delay = 10000;
    let revision = "0";
    async function poll() {
      if (stop) return;
      if (document.hidden || !navigator.onLine) {
        cursor = undefined;
        controller?.abort();
        setQueue([]);
        setBurst(0);
        return;
      }
      if (working) return;
      working = true;
      controller = new AbortController();
      try {
        const next: Config = await (
          await call(
            standalone ? "?access" : cursor ? "?after=" + cursor : "",
            undefined,
            controller.signal,
          )
        ).json();
        if (stop || controller.signal.aborted) return;
        scope.current = next.scope;
        const ids = new Set(next.recent?.map((g) => g.id));
        const previous = cursor;
        if (next.revision && BigInt(next.revision) < BigInt(revision)) return;
        revision = next.revision ?? "0";
        const { queue: extra, count } = giftUpdates(next, previous, false);
        cursor = next.cursor;
        setCfg(next);
        setQueue((old) =>
          old
            .filter((g) => ids.has(g.id))
            .concat(extra)
            .slice(0, 3),
        );
        setBurst(count > 3 ? count : 0);
        delay = standalone ? 60000 : 10000;
        setOffline(false);
      } catch (e) {
        if (!stop) {
          cursor = undefined;
          setQueue([]);
          setBurst(0);
          setCfg((old) => (old ? { ...old, leaders: [], recent: [] } : old));
          setOffline(true);
          delay = Math.min(60000, delay * 2);
          if (e instanceof Error && e.message === "ACCESS") {
            stored("sof_gift_" + scope.current + "_current", "");
            stored("sof_gift_" + scope.current + "_key", "");
            key.current = "";
            setCfg(undefined);
            dialog.current?.close();
            setHistory(undefined);
          }
        }
      } finally {
        working = false;
        if (!stop) {
          clearTimeout(timer);
          timer = window.setTimeout(poll, delay + Math.random() * 2500);
        }
      }
    }
    void poll();
    document.addEventListener("visibilitychange", poll);
    window.addEventListener("online", poll);
    window.addEventListener("offline", poll);
    return () => {
      stop = true;
      controller?.abort();
      window.removeEventListener("offline", poll);
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", poll);
      window.removeEventListener("online", poll);
    };
  }, [call, standalone]);
  const head = queue[0]?.id;
  useEffect(() => {
    if (head) {
      const timer = setTimeout(
        () => setQueue((q) => q.slice(1)),
        (cfg?.seconds ?? 6) * 1000,
      );
      return () => clearTimeout(timer);
    }
  }, [head, cfg?.seconds]);
  useEffect(() => {
    if (!view || view === "new") return;
    let stopped = false,
      timer: number,
      running = false;
    async function read() {
      if (stopped || running || document.hidden) return;
      running = true;
      try {
        const data: History = await (
          await call(view === "mine" ? "?page=" + page : "?detail=" + view)
        ).json();
        if (!stopped) {
          setHistory(data);
          setError((e) => (e === "RETRY" ? "" : e));
        }
      } catch (e) {
        if (!stopped) {
          const code = e instanceof Error ? e.message : "RETRY";
          if (code === "MISSING" || code === "ACCESS") {
            setHistory(undefined);
            stored("sof_gift_" + scope.current + "_current", "");
            if (code === "ACCESS") {
              setCfg(undefined);
              dialog.current?.close();
            }
            setError(code);
            stopped = true;
          } else setError("RETRY");
        }
      } finally {
        running = false;
        if (!stopped) {
          clearTimeout(timer);
          timer = window.setTimeout(read, 12000);
        }
      }
    }
    void read();
    document.addEventListener("visibilitychange", read);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, [call, page, view, tick]);
  const ready = Boolean(cfg);
  useEffect(() => {
    if (!ready) return;
    const saved = stored("sof_gift_" + scope.current + "_current");
    const target =
      saved && /^[a-f0-9-]{36}$/.test(saved) ? saved : standalone ? "mine" : "";
    if (target) {
      const frame = requestAnimationFrame(() => {
        setView(target);
        dialog.current?.showModal();
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [ready, standalone]);
  useEffect(() => {
    if (history && view === "mine" && focusHistoryPage.current) {
      historyPosition.current?.focus();
      focusHistoryPage.current = false;
    }
  }, [history, view]);
  if (!cfg)
    return standalone ? (
      <section className="lgift">
        <p>
          {t(
            "Gunakan email donasi untuk meminta tautan pribadi. Tautan berlaku 7 hari.",
            "Request a private link using your donation email. It expires in 7 days.",
          )}
        </p>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const email = new FormData(e.currentTarget).get("email");
            setBusy(true);
            try {
              await call("?reissue", JSON.stringify({ email }));
              setNotice(
                t(
                  "Jika ada donasi, cek email dan folder spam.",
                  "If donations match, check your inbox and spam folder.",
                ),
              );
            } catch {
              setNotice(t("Coba lagi nanti.", "Please try again later."));
            } finally {
              setBusy(false);
            }
          }}
        >
          <label>
            Email
            <input type="email" name="email" required maxLength={254} />
          </label>
          <button disabled={busy}>{t("Kirim tautan", "Send link")}</button>
        </form>
        <p role="status">{notice}</p>
      </section>
    ) : null;
  const statuses: Record<string, string> = {
    VERIFIED: t("Sudah dikonfirmasi", "Confirmed"),
    PENDING: t("Menunggu pembayaran", "Awaiting payment"),
    REVIEW: t("Bukti sedang diperiksa panitia", "Under review"),
    REJECTED: t("Bukti ditolak", "Proof declined"),
    EXPIRED: t("Waktu pembayaran habis", "Expired"),
    EXCLUDED: t("Hubungi panitia", "Contact the organizer"),
  };
  const errors: Record<string, string> = {
    MISSING: t(
      "Donasi tidak ditemukan. Lihat Donasi saya.",
      "Donation unavailable. Open My donations.",
    ),
    RATE: t(
      "Tunggu beberapa menit sebelum mencoba lagi.",
      "Please wait a few minutes before retrying.",
    ),
    REVIEW_REQUIRED: t(
      "Bukti ditolak tiga kali. Hubungi panitia di 0823-7921-9493.",
      "Three proofs were declined. Contact the organizer at +62 823 7921 9493.",
    ),
    EMAIL: t(
      "Gunakan email yang sama dengan email pembelian tiket livestream kamu, ya.",
      "Use the email you bought your livestream ticket with.",
    ),
    FILE: t(
      "Pilih gambar JPG, PNG atau WebP maksimal 4 MB.",
      "Choose a JPG, PNG or WebP up to 4 MB.",
    ),
    INVALID: t(
      "Periksa nama dan alamat email kamu.",
      "Check your name and email.",
    ),
    AMOUNT: t("Periksa lagi nominal donasi.", "Check the donation amount."),
    CLOSED: t("Donasi belum tersedia.", "Donations are unavailable."),
    ACCESS: t(
      "Periksa kembali akses siaran kamu.",
      "Check your viewing session.",
    ),
    LIMIT: t(
      "Maksimal tiga donasi belum dibayar. Unggah bukti di Donasi saya.",
      "Up to three unpaid donations. Upload proof in My donations.",
    ),
    STALE: t(
      "Cek status terbaru di Donasi saya.",
      "Check the latest status in My donations.",
    ),
    CONFLICT: t(
      "Periksa donasi sebelumnya di Donasi saya.",
      "Review your earlier payment in My donations.",
    ),
  };
  const d = history?.items.find((item) => item.id === view);
  function open(next: string, p = 0) {
    if (lock.current) return;
    setHistory(undefined);
    if (next === "mine" || next === "new")
      stored("sof_gift_" + scope.current + "_current", "");
    else stored("sof_gift_" + scope.current + "_current", next);
    setView(next);
    focusHistoryPage.current = next === "mine" && p !== page;
    setPage(p);
    setError("");
    dialog.current?.showModal();
    dialog.current?.scrollTo(0, 0);
  }
  async function act(task: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      await task();
    } catch (e) {
      if (e instanceof Error && e.message === "CONFLICT") {
        stored("sof_gift_" + scope.current + "_key", "");
        key.current = "";
      }
      setError(e instanceof Error ? e.message : "RETRY");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    void act(async () => {
      if (view === "new") {
        if (!validAmount(amount, cfg!.min, cfg!.max)) throw Error("AMOUNT");
        key.current ||=
          stored("sof_gift_" + scope.current + "_key") || crypto.randomUUID();
        stored("sof_gift_" + scope.current + "_key", key.current);
        const result = await (
          await call(
            "",
            JSON.stringify({
              name: data.get("name"),
              email: data.get("email"),
              key: key.current,
              amount,
              anonymous,
              publish: consent && !anonymous,
              locale,
            }),
          )
        ).json();
        stored("sof_gift_" + scope.current + "_key", "");
        key.current = "";
        setAmount("");
        hide(false);
        allow(false);
        setHistory(undefined);
        stored("sof_gift_" + scope.current + "_current", result.id);
        setView(result.id);
        if (result.reconciled) setError("CONFLICT");
      } else {
        data.set("id", view);
        await call("", data);
        setHistory(undefined);
        refresh((x) => x + 1);
      }
      dialog.current?.scrollTo(0, 0);
    });
  }
  const mine = t("Donasi saya", "My donations");
  const donate = t("Ikut berdonasi", "Donate");
  return (
    <section className="lgift">
      {cfg.live && (
        <div>
          <h2>
            {t(
              "Mau ikut mendukung konser ini?",
              "Would you like to support this concert?",
            )}
          </h2>
          <p>
            {t(
              "Berapa pun donasimu, sangat berarti bagi kami.",
              "Every donation means a lot to us.",
            )}
          </p>
          <button className="give" onClick={() => open("new")}>
            {donate}
          </button>
        </div>
      )}
      <button onClick={() => open("mine")}>{mine}</button>
      {!standalone && (
        <a href="/livestream/giving">
          {t("Akses riwayat tanpa siaran", "Access history without playback")}
        </a>
      )}
      {burst > 0 && (
        <p role="status">
          {burst === 100 ? "100+" : burst}{" "}
          {t(
            "donasi baru dibagikan. Lihat Donasi terbaru.",
            "new shared gifts. See Latest donations.",
          )}
        </p>
      )}
      {offline && (
        <p role="status">{t("Mencoba menyambung kembali…", "Reconnecting…")}</p>
      )}
      {cfg.appreciation && queue[0] && (
        <p role="status" key={head} className="thanks">
          {t("Terima kasih, ", "Thank you, ")}
          {queue[0].name}
          {t(", atas donasimu!", ", for your gift!")}
        </p>
      )}
      {cfg.leaderboard && (
        <details>
          <summary>{t("Apresiasi Donatur", "Donor recognition")}</summary>
          <p>
            {t(
              "Terima kasih sudah menjadi bagian dari Symphony of Faith.",
              "Thank you for being part of Symphony of Faith.",
            )}
          </p>
          {!cfg.leaders.length && (
            <p>
              {t(
                "Belum ada donasi yang dibagikan.",
                "No donations shared yet.",
              )}
            </p>
          )}
          <ol>
            {cfg.leaders.map((l, i) => (
              <li key={i}>
                <b>
                  {i + 1}. {l.name}
                </b>{" "}
                · {l.gifts} {t("kali", l.gifts === 1 ? "gift" : "gifts")}{" "}
                <strong>{money(l.amount)}</strong>
              </li>
            ))}
          </ol>
        </details>
      )}
      {cfg.appreciation && cfg.recent.length > 0 && (
        <details>
          <summary>{t("Donasi terbaru", "Latest donations")}</summary>
          {cfg.recent.map((g) => (
            <p key={g.id}>
              {g.name} · {money(g.amount)}
            </p>
          ))}
        </details>
      )}
      <dialog
        ref={dialog}
        data-lenis-prevent=""
        aria-labelledby="gift-title"
        onCancel={(e) => {
          if (lock.current) e.preventDefault();
        }}
        onClose={() => {
          stored("sof_gift_" + scope.current + "_current", "");
          setView("");
        }}
      >
        <header>
          <h2 id="gift-title">{view === "new" ? donate : mine}</h2>
          <button
            disabled={busy}
            aria-label={t("Tutup", "Close")}
            onClick={() => dialog.current?.close()}
          >
            <X size={20} />
          </button>
        </header>
        <form hidden={view !== "new"} onSubmit={submit} autoComplete="off">
          <label>
            {t("Nama yang ingin ditampilkan", "Display name")}
            <input
              name="name"
              maxLength={80}
              minLength={2}
              placeholder={t(
                "Masukkan nama kamu atau nama keluarga",
                "Your name or family name",
              )}
              required
            />
          </label>
          <label>
            {t("Email aktif", "Email address")}
            <input
              name="email"
              type="email"
              required
              placeholder={t("Masukkan email kamu", "Enter your email")}
            />
          </label>
          <p>
            {t(
              "Pastikan emailnya benar, ya. Konfirmasi dan bukti donasi akan dikirim ke email ini.",
              "Use your ticket email. We’ll send confirmation and your receipt there.",
            )}
          </p>
          {[10000, 25000, 50000, 100000, 250000, 500000]
            .filter((n) => validAmount(n, cfg.min, cfg.max))
            .map((n) => (
              <button
                type="button"
                key={n}
                aria-pressed={amount === String(n)}
                onClick={() => setAmount(String(n))}
              >
                {money(n)}
              </button>
            ))}
          <label>
            {t("Atau masukkan nominal sendiri", "Or enter your own amount")}
            <input
              inputMode="numeric"
              pattern="[1-9][0-9]*"
              required
              value={amount}
              onChange={(e) => setAmount(normalizeGiftInput(e.target.value))}
            />
          </label>
          <p>
            {money(cfg.min)} – {money(cfg.max)}
          </p>
          <p>
            {t(
              "Nama dan nominal donasimu akan muncul setelah pembayaran dikonfirmasi panitia, kecuali kamu memilih untuk berdonasi anonim.",
              "With your permission, your name and amount will appear after confirmation unless you donate anonymously.",
            )}
          </p>
          <label>
            <input
              type="checkbox"
              checked={anonymous}
              onChange={(e) => {
                hide(e.target.checked);
                allow(false);
              }}
            />
            {t("Sembunyikan nama saya", "Hide my name")}
          </label>
          {!anonymous && (
            <label>
              <input
                type="checkbox"
                required
                checked={consent}
                onChange={(e) => allow(e.target.checked)}
              />
              {t(
                "Saya setuju nama dan nominal ditampilkan",
                "Share my name and donation amount",
              )}
            </label>
          )}
          <button className="give" disabled={busy || !cfg.live}>
            {busy ? "…" : t("Lanjut ke pembayaran", "Continue to payment")}{" "}
            {validAmount(amount) && money(+amount)}
          </button>
        </form>
        {view && view !== "new" && (
          <>
            {view !== "mine" && (
              <button onClick={() => open("mine", page)}>{mine}</button>
            )}
            {!history && !error && (
              <p role="status">{t("Memuat…", "Loading…")}</p>
            )}
            {history && view === "mine" && (
              <>
                <p>
                  {t("Total dikonfirmasi", "Confirmed total")} ·{" "}
                  {money(history.total)}
                </p>
                {!history.items.length && (
                  <p>
                    {page
                      ? t("Halaman kosong.", "Empty page.")
                      : t("Belum ada donasi.", "No donations yet.")}
                  </p>
                )}
                <p ref={historyPosition} tabIndex={-1} aria-live="polite">
                  {t("Halaman", "Page")} {page + 1}
                </p>
                {history.items.map((item) => (
                  <button
                    className="past"
                    key={item.id}
                    onClick={() => open(item.id, page)}
                  >
                    {money(item.amount)} · {statuses[item.status]}
                    <br />
                    {givingTime(item.created_at, locale)}
                  </button>
                ))}
                {page > 0 && (
                  <button
                    aria-label={t("Halaman sebelumnya", "Previous page")}
                    onClick={() => open("mine", page - 1)}
                  >
                    ←
                  </button>
                )}
                {history.more && (
                  <button
                    aria-label={t("Halaman berikutnya", "Next page")}
                    onClick={() => open("mine", page + 1)}
                  >
                    →
                  </button>
                )}
              </>
            )}
            {d && (
              <>
                <h3>
                  {d.donor_name} · {money(d.amount)}
                </h3>
                <p role="status">{statuses[d.status]}</p>
                {d.reason && <p>{d.reason}</p>}
                {["PENDING", "REJECTED", "EXPIRED"].includes(d.status) && (
                  <DonationPayment
                    key={d.id}
                    id={d.id}
                    deadline={d.expires_at}
                    now={history!.serverNow}
                    en={locale === "en"}
                    closed={
                      d.status === "EXPIRED" ||
                      (d.status === "REJECTED" && d.rejections >= 3)
                    }
                    help={d.help_status}
                    number={d.help_ref}
                    headers={() => ({
                      "x-gift-scope": scope.current,
                      ...(access.current
                        ? { "x-gift-access": access.current }
                        : {}),
                    })}
                  >
                    <form onSubmit={submit}>
                      {d.status === "PENDING" && !d.help_status ? (
                        <QrisPayment
                          locale={locale}
                          amount={Number(d.amount)}
                          testMode={cfg.uat}
                        />
                      ) : (
                        <p>
                          {t(
                            "Jangan transfer lagi. Unggah bukti yang benar.",
                            "Do not pay again. Upload the correct proof.",
                          )}
                        </p>
                      )}
                      <label>
                        {t(
                          "Kalau sudah bayar, unggah bukti pembayarannya di sini, ya.",
                          "Upload proof of payment here once you’ve paid.",
                        )}
                        <input
                          name="proof"
                          type="file"
                          required
                          accept="image/png,image/jpeg,image/webp"
                        />
                      </label>
                      <button disabled={busy} className="give">
                        {busy
                          ? "…"
                          : t("Ajukan verifikasi", "Submit for review")}
                      </button>
                    </form>
                  </DonationPayment>
                )}
                {d.status === "VERIFIED" && d.has_receipt && (
                  <button
                    disabled={busy}
                    onClick={() =>
                      void act(async () => {
                        const link = document.createElement("a");
                        link.href = URL.createObjectURL(
                          await (await call("?receipt=" + d.id)).blob(),
                        );
                        link.download = "donasi.pdf";
                        link.click();
                        setTimeout(() => URL.revokeObjectURL(link.href), 30000);
                      })
                    }
                  >
                    {t("Unduh bukti donasi", "Download receipt")}
                  </button>
                )}
              </>
            )}
            {cfg.live && (
              <button disabled={busy} onClick={() => open("new")}>
                {t("Mau berdonasi lagi?", "Donate again?")}
              </button>
            )}
          </>
        )}
        {error && (
          <p role="alert">
            {errors[error] ||
              t(
                "Belum berhasil. Coba lagi atau cek Donasi saya.",
                "Please try again or check My donations.",
              )}
          </p>
        )}
        {view === "new" && (
          <button type="button" onClick={() => open("mine")}>
            {mine}
          </button>
        )}
      </dialog>
    </section>
  );
}

import { schedule } from "@/lib/schedule";

type Details = {
  locale: string;
  name: string;
  amount: string | number;
  id: string;
  expires_at?: Date;
  items?: string;
  quantity?: number;
  released_units?: number;
  contribution_tier?: string | null;
  source?: string;
  publish?: boolean;
  anonymous?: boolean;
  moderated?: boolean;
  lastReminder?: boolean;
  rejected?: boolean;
  rejectionCount?: number;
  reasonCode?: "BLUR" | "AMOUNT" | "DUPLICATE";
};
export function paymentMail(
  topic: string,
  d: Details,
  origin: string,
  url?: string,
) {
  if (
    new URL(origin).origin !== origin ||
    !origin.startsWith("https://") ||
    (url && (!url.startsWith(origin + "/") || new URL(url).origin !== origin))
  )
    throw Error("Invalid delivery origin");
  const en = d.locale === "en";
  const t = (id: string, english: string) => (en ? english : id);
  const clean = (s: string) =>
    s.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").trim();
  const amount = "Rp" + Number(d.amount).toLocaleString("id-ID");
  const ref = d.id.slice(0, 8).toUpperCase();
  const deadline = d.expires_at
    ? new Intl.DateTimeFormat(en ? "en-GB" : "id-ID", {
        dateStyle: "long",
        timeStyle: "short",
        timeZone: "Asia/Jakarta",
      }).format(d.expires_at) + " WIB"
    : "";
  const custom = d.contribution_tier === "Persembahan Sukacita";
  const gift = custom ? t("persembahan", "offering") : t("donasi", "donation");
  const again = t(
    "Kalau sudah membayar, jangan bayar lagi. Hubungi panitia agar pembayaran sebelumnya dapat diperiksa.",
    "If you have already paid, please do not pay again. Contact the committee so we can check your payment.",
  );
  const pay = t("Lanjutkan pembayaran", "Continue payment");
  const lines = [
    t("Halo", "Hello") + (d.name ? ", " + clean(d.name) : "") + "!",
  ];
  const links: Array<[string, string]> = [];
  const link = (label: string) => {
    if (url) links.push([label, url]);
    else
      lines.push(
        t(
          "Gunakan tautan pribadi awal atau hubungi panitia.",
          "Use your original private link or contact the committee.",
        ),
      );
  };
  let subject: string;
  switch (topic) {
    case "CHECKOUT":
      subject = t(
        "Pesanan tiket Symphony of Faith berhasil dibuat",
        "Your Symphony of Faith ticket order has been created",
      );
      lines.push(
        t(
          "Terima kasih sudah memesan tiket Symphony of Faith.",
          "Thank you for ordering Symphony of Faith tickets.",
        ),
        t("Nomor pesanan", "Order number") +
          ": " +
          ref +
          "\n" +
          t("Jenis tiket", "Tickets") +
          ": " +
          clean(d.items || "") +
          "\n" +
          t("Jumlah", "Quantity") +
          ": " +
          d.quantity +
          "\nTotal: " +
          amount,
        t(
          "Silakan bayar dalam waktu 24 jam dan unggah bukti sebelum " +
            deadline +
            ". Jika belum mengajukan verifikasi saat waktunya habis, reservasi ditutup dan tiket kembali ke stok.",
          "Pay within 24 hours and upload proof before " +
            deadline +
            ". If you have not submitted proof by then, your reservation will close and the tickets will return to stock.",
        ),
        t(
          "Kalau sudah membayar, jangan lupa unggah buktinya, ya.",
          "Already paid? Remember to upload your proof.",
        ),
      );
      link(pay);
      break;
    case "REMINDER":
      subject = d.lastReminder
        ? t(
            "Waktu pembayaran tiketmu hampir habis",
            "Your ticket payment deadline is near",
          )
        : t(
            "Jangan lupa selesaikan pembayaran tiketmu",
            "Remember to complete your ticket payment",
          );
      lines.push(
        d.rejected
          ? t(
              "Silakan unggah bukti yang sesuai sebelum " +
                deadline +
                ". " +
                again,
              "Please upload corrected proof before " + deadline + ". " + again,
            )
          : t(
              "Pesanan tiket Symphony of Faith kamu masih menunggu pembayaran. Silakan bayar dan unggah bukti sebelum " +
                deadline +
                ". Kalau sudah bayar, jangan lupa ajukan verifikasi, ya.",
              "Your Symphony of Faith ticket order is awaiting payment. Pay and upload proof before " +
                deadline +
                ". Already paid? Submit your proof for verification.",
            ),
      );
      if (d.lastReminder)
        lines.push(
          t(
            "Kalau waktunya habis, tiket akan dikembalikan ke stok.",
            "Tickets return to stock when the reservation expires.",
          ),
        );
      link(d.rejected ? t("Unggah bukti", "Upload proof") : pay);
      break;
    case "ORDER_EXPIRED":
      subject = t(
        "Waktu pembayaran tiketmu sudah habis",
        "Your ticket payment deadline has passed",
      );
      lines.push(
        t(
          "Waktu pembayaran pesanan tiket Symphony of Faith kamu sudah habis. Kalau belum membayar, kamu bisa memesan ulang selama stok tersedia.",
          "Your Symphony of Faith ticket reservation has expired. If you have not paid, you can order again while tickets are available.",
        ),
      );
      if (d.released_units)
        lines.push(
          t("Unit tiket yang dilepas", "Ticket units released") +
            ": " +
            d.released_units,
        );
      lines.push(again);
      link(
        t("Belum bayar? Pesan tiket lagi", "Haven’t paid? Order tickets again"),
      );
      if (url)
        link(
          t(
            "Sudah bayar? Minta bantuan panitia",
            "Already paid? Request payment help",
          ),
        );
      break;
    case "ORDER_PROOF":
      subject = t(
        "Bukti pembayaran tiket sudah diterima",
        "We received your ticket payment proof",
      );
      lines.push(
        t(
          "Panitia sedang memeriksa bukti pembayaranmu. Tiket tetap dicadangkan selama pemeriksaan. Tidak perlu membayar ulang, ya. Kami akan memberikan kabar setelah pembayaran dikonfirmasi.",
          "The committee is checking your proof. Your tickets remain reserved during review. Please do not pay again. We will let you know when payment is confirmed.",
        ),
      );
      break;
    case "HELP":
      subject = t(
        "Permintaan bantuan pembayaran sudah diterima",
        "We received your payment help request",
      );
      lines.push(
        t(
          "Panitia akan memeriksa pembayaran dan ketersediaan tiket untuk pesanan " +
            ref +
            ". Jika sudah membayar, jangan bayar lagi, ya.",
          "The committee will check payment and ticket availability for order " +
            ref +
            ". If you have paid, please do not pay again.",
        ),
      );
      break;
    case "RESTORED":
      subject = t(
        "Pesanan tiketmu sudah dibuka kembali",
        "Your ticket order has been reopened",
      );
      lines.push(
        t(
          "Reservasi tiket Symphony of Faith kamu sudah dipulihkan. Buka pesanan sebelum " +
            deadline +
            " dan ikuti instruksi verifikasi. Jika sudah membayar, jangan bayar lagi.",
          "Your Symphony of Faith reservation has been restored. Open your order before " +
            deadline +
            " and follow the verification instructions. If you have paid, do not pay again.",
        ),
      );
      link(t("Lihat pesanan", "View order"));
      break;
    case "DONATION_CREATED":
      subject = custom
        ? t(
            "Terima kasih atas niatmu memberi persembahan!",
            "Thank you for planning an offering!",
          )
        : t(
            "Terima kasih sudah ingin berdonasi!",
            "Thank you for planning a donation!",
          );
      lines.push(
        t(
          "Terima kasih sudah mau mendukung Symphony of Faith. Kami mencatat " +
            gift +
            " kamu sebesar " +
            amount +
            " dan masih menunggu pembayaran. Silakan bayar melalui QRIS di halaman donasi. Kalau sudah membayar, unggah bukti sebelum " +
            deadline +
            ".",
          "Thank you for supporting Symphony of Faith. Your " +
            gift +
            " of " +
            amount +
            " is awaiting payment. Pay via QRIS on the donation page. Once paid, upload proof before " +
            deadline +
            ".",
        ),
      );
      link(t("Lihat donasi", "View donation"));
      break;
    case "DONATION_PROOF":
      subject = t(
        "Bukti " + gift + " kamu sudah diterima",
        "We received proof of your " + gift,
      );
      lines.push(
        t(
          "Bukti pembayaran sebesar " +
            amount +
            " sudah kami terima. Panitia sedang memeriksanya. Tidak perlu bayar lagi, ya. Kami akan mengirimkan kabar melalui email setelah selesai diperiksa. Terima kasih atas dukungannya!",
          "We received proof of payment for " +
            amount +
            ". The committee is reviewing it. Please do not pay again. We will email you after review. Thank you for your support!",
        ),
      );
      break;
    case "DONATION_FULFILLMENT":
      subject = custom
        ? t("Terima kasih atas persembahanmu!", "Thank you for your offering!")
        : t("Terima kasih atas donasimu!", "Thank you for your donation!");
      lines.push(
        t(
          "Panitia Symphony of Faith sudah mengonfirmasi " +
            gift +
            " kamu sebesar " +
            amount +
            ". Terima kasih sudah menjadi bagian dari konser ini. Dukunganmu sangat berarti bagi kami. Semoga menjadi berkat.",
          "The Symphony of Faith committee has confirmed your " +
            gift +
            " of " +
            amount +
            ". Thank you for being part of this concert. Your support means so much to us. May it be a blessing.",
        ),
      );
      if (d.source === "LIVE" && d.publish && !d.anonymous && !d.moderated)
        lines.push(
          t(
            "Nama kamu dapat ditampilkan dalam apresiasi selama siaran.",
            "Your name may appear in acknowledgments during the livestream.",
          ),
        );
      link(t("Lihat bukti donasi (7 hari)", "View receipt (7 days)"));
      break;
    case "ORDER_REJECTED":
    case "DONATION_REJECTED": {
      const order = topic === "ORDER_REJECTED";
      subject = order
        ? t(
            "Bukti pembayaran tiket perlu diperiksa kembali",
            "Please check your ticket payment proof",
          )
        : t(
            "Bukti " + gift + " perlu diperiksa kembali",
            "Please check your " + gift + " proof",
          );
      lines.push(
        t(
          "Mohon maaf, panitia belum dapat mencocokkan bukti dengan catatan pembayaran.",
          "We could not match your proof to our payment records.",
        ),
        again,
      );
      const reason =
        d.reasonCode === "BLUR"
          ? t("Gambar bukti kurang jelas.", "The image is unclear.")
          : d.reasonCode === "AMOUNT"
            ? t(
                "Nominal perlu diperiksa lagi.",
                "The amount needs to be checked.",
              )
            : d.reasonCode === "DUPLICATE"
              ? t(
                  "Referensi pembayaran sudah digunakan.",
                  "The payment reference was already used.",
                )
              : order
                ? t(
                    "Bukti belum cocok dengan catatan pembayaran.",
                    "The proof does not match our payment records.",
                  )
                : t(
                    "Bukti belum cocok dengan riwayat pembayaran. Cek rinciannya di halaman donasi.",
                    "The proof does not match our records. See the donation page for details.",
                  );
      lines.push(t("Alasan: ", "Reason: ") + reason);
      if ((d.rejectionCount ?? 0) < 3) {
        lines.push(
          t(
            "Periksa kembali dan unggah bukti yang sesuai sebelum " +
              deadline +
              ".",
            "Check and upload corrected proof before " + deadline + ".",
          ),
        );
        link(t("Unggah ulang bukti", "Upload corrected proof"));
      } else if (order) {
        lines.push(
          t(
            "Batas unggahan tercapai. Batas waktu reservasi " + deadline + ".",
            "Upload limit reached. Reservation deadline " + deadline + ".",
          ),
        );
        link(t("Minta bantuan panitia", "Request payment help"));
      }
      break;
    }
    case "DONATION_EXPIRED":
      subject = t(
        "Waktu pembayaran " + gift + " sudah habis",
        "Your " + gift + " payment deadline has passed",
      );
      lines.push(
        t(
          "Kalau belum membayar, kamu bisa membuat donasi baru.",
          "If you have not paid, you can start a new donation.",
        ),
        again,
      );
      break;
    default:
      throw Error("Unknown payment mail");
  }
  if (d.source === "LIVE" && links.length && topic !== "DONATION_FULFILLMENT")
    lines.push(
      t(
        "Masuk ke livestream dengan email pembelian, lalu buka Donasi saya.",
        "Sign in to the livestream with your purchase email, then open My donations.",
      ),
    );
  lines.push(
    t("Jadwal konser", "Concert schedule") +
      ": " +
      schedule.date[en ? "en" : "id"] +
      " · " +
      schedule.time,
  );
  if (d.contribution_tier) lines.push("Program: " + clean(d.contribution_tier));
  const escape = (s: string) =>
    s
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  return {
    subject,
    locale: en ? "en" : "id",
    template: "",
    variables: [] as string[],
    text: [
      "Symphony of Faith",
      subject,
      ...lines,
      ...links.map(([label, href]) => label + ": " + href),
    ].join("\n\n"),
    html:
      lines
        .map((s) => "<p>" + escape(s).replaceAll("\n", "<br>") + "</p>")
        .join("") +
      links
        .map(
          ([label, href]) =>
            '<p><a style="color:#8b0000;font-weight:bold" href="' +
            escape(href) +
            '">' +
            escape(label) +
            "</a></p>",
        )
        .join(""),
  };
}

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useRouter } from "next/navigation";
import { Camera, ScanLine } from "lucide-react";
import type { Locale } from "@/lib/i18n";
import { createCameraQrReader } from "@/lib/qr-camera";

const results: Record<string, [string, string]> = {
  SUCCESS: ["Check-in berhasil. Tiket diterima.", "Check-in complete. Ticket accepted."],
  INVALID: ["Kode tiket tidak dikenal.", "Ticket code not found."],
  ALREADY_USED: ["Tiket sudah digunakan untuk masuk.", "This ticket has already been used."],
  DENIED: ["Tiket tidak memiliki pesanan aktif.", "This ticket has no active order."],
  SERVICE_UNAVAILABLE: ["Koneksi data sementara terganggu. Periksa riwayat sebelum memindai ulang.", "The data connection is temporarily unavailable. Check the history before scanning again."],
  FORBIDDEN: ["Akses ditolak.", "Access denied."],
  CHECK_IN_CLOSED: ["Di luar jadwal check-in. Periksa waktu buka dan tutup dalam WIB.", "Outside the check-in window. Check the opening and closing times in WIB."],
  INVALID_INPUT: ["Kode tiket tidak valid. Masukkan 3–512 karakter.", "Invalid ticket code. Enter 3–512 characters."],
  PAYLOAD_TOO_LARGE: ["Permintaan terlalu besar. Masukkan kode tiket saja.", "Request too large. Enter only the ticket code."],
  RATE_LIMITED: ["Terlalu banyak permintaan. Tunggu sebentar lalu coba lagi.", "Too many requests. Wait briefly and try again."],
};

export function DemoCheckIn({ locale, demo = true }: { locale: Locale; demo?: boolean }) {
  const en = locale === "en";
  const router = useRouter();
  const [barcode, setBarcode] = useState("");
  const [message, setMessage] = useState("");
  const [camera, setCamera] = useState(false);
  const [pending, setPending] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const submitting = useRef(false);
  const stopCamera = useCallback(() => {
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
    setCamera(false);
  }, []);

  const validate = useCallback(async (value: string) => {
    if (submitting.current) return;
    if (value.trim().length < 3 || value.trim().length > 512) {
      setMessage(results.INVALID_INPUT[en ? 1 : 0]);
      return;
    }
    submitting.current = true;
    setPending(true);
    setMessage(en ? "Validating." : "Memvalidasi.");
    try {
      const response = await fetch("/api/admin/check-in", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ barcode: value }),
      });
      const result = await response.json();
      const feedback = results[result.code]?.[en ? 1 : 0] ?? (en ? "Could not validate this ticket." : "Tiket tidak berhasil diperiksa.");
      setMessage(feedback);
      if (response.ok && result.code === "SUCCESS") toast.success(feedback, { id: "checkin-result" });
      else toast.error(feedback, { id: "checkin-result" });
      if (response.status === 503) stopCamera();
      if (response.ok && result.code === "SUCCESS") {
        setBarcode("");
        router.refresh();
      }
    } catch {
      setMessage(en ? "Network error. Try again." : "Koneksi bermasalah. Coba lagi.");
    } finally {
      setPending(false);
      submitting.current = false;
    }
  }, [en, router, stopCamera]);

  async function startCamera() {
    if (!navigator.mediaDevices?.getUserMedia) {
      setMessage(en ? "Camera scanning is not supported in this browser. Use manual entry." : "Browser ini tidak mendukung pemindaian kamera. Masukkan kode secara manual.");
      return;
    }
    try {
      stream.current = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
      setCamera(true);
    } catch {
      setMessage(en ? "Camera unavailable. Allow camera access or enter the code manually." : "Kamera tidak tersedia. Izinkan akses kamera atau masukkan kode secara manual.");
    }
  }

  useEffect(() => {
    if (!camera || !video.current || !stream.current) return;
    video.current.srcObject = stream.current;
    const reader = createCameraQrReader();
    let active = true;
    let detecting = false;
    void reader.catch(() => {
      if (active) {
        setMessage(en ? "Camera reader unavailable. Enter the code manually." : "Pembaca kamera tidak tersedia. Masukkan kode secara manual.");
        stopCamera();
      }
    });
    const timer = window.setInterval(async () => {
      if (!active || detecting || !video.current) return;
      detecting = true;
      const found = await reader.then(read=>read(video.current!)).catch(() => null);
      detecting = false;
      if (active && found) {
        active = false;
        setBarcode(found);
        stopCamera();
        await validate(found);
      }
    }, 500);
    return () => { active = false; window.clearInterval(timer); };
  }, [camera, stopCamera, validate, en]);

  useEffect(() => () => stream.current?.getTracks().forEach((track) => track.stop()), []);

  return (
    <form className="panel admin-form demo-checkin" data-demo-checkin={demo || undefined} onSubmit={(event) => { event.preventDefault(); void validate(barcode); }}>
      <label>
        {demo ? (en ? "Demo QR code or ticket code" : "Kode QR atau kode tiket demo") : (en ? "QR or ticket code" : "Kode QR atau kode tiket")}
        <input name="barcode" value={barcode} onChange={(event) => setBarcode(event.target.value)} autoComplete="off" required minLength={3} maxLength={512} />
      </label>
      <div className="demo-payment-actions">
        <button type="submit" disabled={pending || barcode.trim().length < 3}>
          <ScanLine aria-hidden size={17} /> {en ? "Validate check-in" : "Validasi check-in"}
        </button>
        <button type="button" className="secondary-button" disabled={pending} onClick={camera ? stopCamera : startCamera}>
          <Camera aria-hidden size={17} /> {camera ? (en ? "Stop camera" : "Tutup kamera") : (en ? "Scan with camera" : "Pindai dengan kamera")}
        </button>
      </div>
      {camera && <video ref={video} autoPlay muted playsInline className="checkin-camera" aria-label={en ? "Camera preview" : "Pratinjau kamera"} />}
      {message && <p role="status" className="demo-checkin-result">{message}</p>}
    </form>
  );
}

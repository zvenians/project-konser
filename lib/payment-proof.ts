import sharp from "sharp";

export const MAX_PROOF_BYTES = 4_000_000;
const supportedProofTypes = new Set(["image/jpeg", "image/png", "image/webp"]);

export async function validatePaymentProof(value: FormDataEntryValue | null) {
  if (!(value instanceof File) || value.size === 0) throw new Error("Bukti pembayaran wajib diunggah.");
  if (!supportedProofTypes.has(value.type)) throw new Error("Bukti pembayaran harus berupa JPG, PNG, atau WebP.");
  if (value.size > MAX_PROOF_BYTES) throw new Error("Ukuran bukti pembayaran maksimal 4 MB.");
  const bytes = new Uint8Array(await value.slice(0, 12).arrayBuffer());
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const png = bytes.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, index) => bytes[index] === byte);
  const webp = bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP";
  if ((value.type === "image/jpeg" && !jpeg) || (value.type === "image/png" && !png) || (value.type === "image/webp" && !webp)) throw new Error("Isi file bukti pembayaran tidak sesuai format gambar.");
  try {
    // Force decoding, keeping the original bytes for Finance.
    const image = sharp(Buffer.from(await value.arrayBuffer()), {
      failOn: "warning", limitInputPixels: 50_000_000,
    });
    const meta = await image.metadata();
    if (meta.format !== value.type.slice(6) || (meta.pages ?? 1) > 1) throw Error();
    await image.resize(32, 32, { fit: "inside" }).raw().toBuffer();
  } catch {
    throw new Error("Gambar tidak bisa dibaca. Unggah ulang foto atau tangkapan layar yang jelas.");
  }
  return value;
}

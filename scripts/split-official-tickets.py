"""Split the 7727 print sheets into private, individually validated tickets."""
import argparse
import csv
import hashlib
from io import BytesIO
from collections import defaultdict
from pathlib import Path
import re

import pymupdf as pdf
from PIL import Image
import zxingcpp


CAPACITY = {"VVIP": 77, "VIP": 77, "GOLD": 177, "SILVER": 277, "REGULER": 377}
LABEL = re.compile(r"(VVIP|VIP|GOLD|SILVER|REGULER)-(\d+)")
SCALE = 4


def render(page, clip=None):
    framed = page.get_pixmap(matrix=pdf.Matrix(SCALE, SCALE), clip=clip, alpha=False)
    return Image.frombytes("RGB", (framed.width, framed.height), framed.samples)


def codes(image):
    return zxingcpp.read_barcodes(image, formats=zxingcpp.BarcodeFormat.QRCode)


def run(source, output):
    with pdf.open(source) as sheets:
        if len(sheets) != 85:
            raise ValueError("Expected 85 source pages")
        output.mkdir()
        rows = defaultdict(list)
        numbers = defaultdict(set)
        seen_codes = set()
        seen_hashes = set()
        for page in sheets:
            if not (594 < page.rect.width < 596 and 841 < page.rect.height < 843):
                raise ValueError(f"Unexpected page geometry on page {page.number + 1}")
            labels = {}
            for x0, y0, x1, y1, word, *_ in page.get_text("words"):
                found = LABEL.fullmatch(word)
                if not found:
                    continue
                col = round(((x0+x1)/2-119.055)/178.583)
                row = round(((y0+y1)/2-174.2)/198.425)
                if not (0 <= col < 3 and 0 <= row < 4) or (row,col) in labels:
                    raise ValueError(f"Ambiguous ticket position on page {page.number + 1}")
                labels[row,col] = found.group(1), int(found.group(2))
            for row in range(4):
                for col in range(3):
                    x = 32.5 + col * 178.583
                    y = 26.8 + row * 198.425
                    clip = pdf.Rect(x, y, x+173.1, y+193)
                    original = render(page, clip)
                    qrs = codes(original)
                    if (row,col) not in labels:
                        if qrs:
                            raise ValueError(f"Unlabelled QR on source page {page.number+1}")
                        continue
                    category, serial = labels[row,col]
                    if len(qrs) != 1 or not 1 <= serial <= CAPACITY[category] or serial in numbers[category]:
                        raise ValueError(f"Invalid QR or serial for {category}-{serial}")
                    qr = qrs[0]
                    if qr.bytes in seen_codes or qr.text.encode("utf-8") != qr.bytes:
                        raise ValueError(f"Duplicate or unsupported payload for {category}-{serial}")
                    # Copy only the visible ticket pixels. A crop box or a clipped
                    # form can retain the other eleven tickets as extractable objects.
                    image_bytes = BytesIO()
                    original.save(image_bytes, format="PNG")
                    with pdf.open() as ticket:
                        face = ticket.new_page(width=clip.width, height=clip.height)
                        face.insert_image(face.rect, stream=image_bytes.getvalue(), keep_proportion=False)
                        ticket.set_metadata({"title": f"Symphony of Faith {category}-{serial}"})
                        payload = ticket.tobytes(garbage=4, deflate=True)
                    with pdf.open(stream=payload, filetype="pdf") as ticket:
                        reread = codes(render(ticket[0]))
                        if len(reread) != 1 or reread[0].bytes != qr.bytes:
                            raise ValueError(f"Output QR mismatch for {category}-{serial}")
                    digest = hashlib.sha256(payload).hexdigest()
                    if digest in seen_hashes:
                        raise ValueError(f"Duplicate PDF hash for {category}-{serial}")
                    filename = f"{category}-{serial:03d}.pdf"
                    folder = output / category
                    folder.mkdir(exist_ok=True)
                    (folder / filename).write_bytes(payload)
                    rows[category].append((serial, filename, qr.text, digest, len(payload)))
                    numbers[category].add(serial)
                    seen_codes.add(qr.bytes)
                    seen_hashes.add(digest)
            if (page.number+1) % 10 == 0:
                print(f"Validated {page.number+1}/85 pages", flush=True)
        for category, count in CAPACITY.items():
            if numbers[category] != set(range(1,count+1)):
                raise ValueError(f"Missing or additional tickets in {category}")
            batch, size, index = [], 0, 1
            for _, name, barcode, digest, length in sorted(rows[category]):
                if batch and (len(batch) == 20 or size + length > 3_400_000):
                    write_manifest(output / category, index, batch)
                    batch, size, index = [], 0, index+1
                batch.append((name, barcode, digest))
                size += length
            if batch:
                write_manifest(output / category, index, batch)
    print(f"Validated {len(seen_codes)} tickets across all categories.", flush=True)


def write_manifest(folder, index, rows):
    with (folder / f"manifest-{index:03d}.csv").open("w", newline="", encoding="utf-8") as file:
        writer = csv.writer(file)
        writer.writerow(("filename", "barcode", "sha256"))
        writer.writerows(rows)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("private_output", type=Path)
    args = parser.parse_args()
    if (Path.cwd() == args.private_output.resolve() or Path.cwd() in args.private_output.resolve().parents):
        parser.error("Use a private output directory outside the repository.")
    run(args.source, args.private_output)

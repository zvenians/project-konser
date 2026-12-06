"""Extract the four-up official sheets without embedding neighboring tickets."""
import argparse
import csv
import hashlib
from importlib import import_module
from io import BytesIO
from pathlib import Path

splitter = import_module("split-official-tickets")
pdf = splitter.pdf


def ticket_pdf(image, title):
    split_at = 243 * splitter.SCALE
    artwork = image.crop((0, 0, split_at, image.height))
    stub = image.crop((split_at, 0, image.width, image.height))
    with BytesIO() as jpeg, BytesIO() as png, pdf.open() as ticket:
        artwork.save(jpeg, format="JPEG", quality=95, subsampling=0)
        stub.save(png, format="PNG", compress_level=1)
        face = ticket.new_page(width=332, height=266)
        face.insert_image(pdf.Rect(0, 0, 243, 266), stream=jpeg.getvalue(), keep_proportion=False)
        # The original QR and its entire stub stay lossless.
        face.insert_image(pdf.Rect(243, 0, 332, 266), stream=png.getvalue(), keep_proportion=False)
        ticket.set_metadata({"title": title})
        return ticket.tobytes(garbage=4, deflate=True)


def extract(source, previous, destination):
    expected = {}
    for manifest in previous.glob("*/*.csv"):
        with manifest.open(encoding="utf-8", newline="") as file:
            for row in csv.DictReader(file):
                expected[row["filename"]] = row["barcode"]
    if len(expected) != sum(splitter.CAPACITY.values()):
        raise ValueError("Previous manifest must cover all 985 official tickets")
    destination.mkdir()
    seen_codes, seen_hashes = set(), set()
    for category, capacity in splitter.CAPACITY.items():
        folder = destination / category
        folder.mkdir()
        count, batch, size, index = 0, [], 0, 1
        filename = f"Symphony_of_Faith_5x4_Landscape_{category}.pdf"
        with pdf.open(source / filename) as sheets:
            for page in sheets:
                if (round(page.rect.width), round(page.rect.height)) != (842, 595):
                    raise ValueError(f"Unexpected sheet dimensions in {category}")
                for y in (18, 294):
                    for x in (79, 431):
                        clip = pdf.Rect(x, y, x + 332, y + 266)
                        labels = set(splitter.LABEL.findall(page.get_text(clip=clip)))
                        image = splitter.render(page, clip)
                        barcodes = splitter.codes(image)
                        if not labels and not barcodes:
                            continue
                        if len(labels) != 1 or len(barcodes) != 1:
                            raise ValueError(f"Ambiguous ticket on {category} page {page.number + 1}")
                        count += 1
                        label, serial = labels.pop()
                        name = f"{category}-{count:03d}.pdf"
                        qr = barcodes[0].bytes
                        if (label, int(serial)) != (category, count) or qr in seen_codes or expected.get(name, "").encode() != qr:
                            raise ValueError(f"Unexpected serial or QR for {name}")
                        payload = ticket_pdf(image, f"Symphony of Faith {category}-{count}")
                        with pdf.open(stream=payload, filetype="pdf") as ticket:
                            reread = splitter.codes(splitter.render(ticket[0]))
                        digest = hashlib.sha256(payload).hexdigest()
                        if len(reread) != 1 or reread[0].bytes != qr or digest in seen_hashes:
                            raise ValueError(f"Output QR or hash verification failed for {name}")
                        if len(payload) > 3_400_000:
                            raise ValueError(f"PDF exceeds the upload limit for {name}")
                        seen_codes.add(qr)
                        seen_hashes.add(digest)
                        (folder / name).write_bytes(payload)
                        if batch and (len(batch) == 20 or size + len(payload) > 3_400_000):
                            splitter.write_manifest(folder, index, batch)
                            batch, size, index = [], 0, index + 1
                        batch.append((name, barcodes[0].text, digest))
                        size += len(payload)
        if count != capacity:
            raise ValueError(f"Expected {capacity} tickets for {category}, found {count}")
        if batch:
            splitter.write_manifest(folder, index, batch)
        print(f"{category}: {count} matching and verified", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("source_directory", type=Path)
    parser.add_argument("previous_manifest_directory", type=Path)
    parser.add_argument("private_output", type=Path)
    args = parser.parse_args()
    if args.private_output.resolve().is_relative_to(Path.cwd()):
        parser.error("Use a private output directory outside the repository.")
    extract(args.source_directory, args.previous_manifest_directory, args.private_output)

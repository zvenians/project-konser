"""Validate a private ticket archive without changing the official sources."""
import argparse
from collections import Counter
import csv
import hashlib
from io import BytesIO
import json
from pathlib import Path, PurePosixPath
import re
import stat
import zipfile

import pymupdf as pdf
from PIL import Image
import zxingcpp

CAPACITY = {"VVIP": 77, "VIP": 77, "GOLD": 177, "SILVER": 277, "REGULER": 377}
LABEL = re.compile(r"(VVIP|VIP|GOLD|SILVER|REGULER)[\s-]*(\d+)")
SCALES = (1, 2, 3, 4)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def codes(image):
    return [b.bytes for b in zxingcpp.read_barcodes(image, formats=zxingcpp.BarcodeFormat.QRCode)]


def render(page, scale):
    pix = page.get_pixmap(matrix=pdf.Matrix(scale, scale), alpha=False)
    return Image.frombytes("RGB", (pix.width, pix.height), pix.samples)


def run(archive, previous, output):
    repo = Path(__file__).resolve().parents[1]
    output = output.resolve()
    if output.is_relative_to(repo) or output.exists():
        raise ValueError("Output must be a new private directory outside the repository")
    expected, manifest_evidence = {}, []
    for manifest in sorted(previous.glob("*/manifest-*.csv")):
        raw = manifest.read_bytes()
        manifest_evidence.append({"path": str(manifest.resolve()), "bytes": len(raw), "sha256": sha(raw)})
        for row in csv.DictReader(raw.decode("utf-8-sig").splitlines()):
            match = re.fullmatch(r"(VVIP|VIP|GOLD|SILVER|REGULER)-(\d+)\.pdf", row["filename"])
            if not match or match[1] != manifest.parent.name:
                raise ValueError("Invalid official manifest filename/category")
            key = (match[1], int(match[2]))
            if key in expected:
                raise ValueError("Duplicate official manifest identity")
            expected[key] = {**row, "manifest_path": str(manifest.resolve())}
    identities = {(c, n) for c, count in CAPACITY.items() for n in range(1, count + 1)}
    if set(expected) != identities or len({r["barcode"] for r in expected.values()}) != 985:
        raise ValueError("Official manifests do not cover 985 unique identities/barcodes")
    with zipfile.ZipFile(archive) as source:
        entries, names, keys = [], set(), set()
        for info in source.infolist():
            name = info.orig_filename
            path = PurePosixPath(name)
            mode = info.external_attr >> 16
            if ("\\" in name or ":" in name or "\x00" in name or path.is_absolute()
                    or any(p in ("", ".", "..") for p in name.rstrip("/").split("/"))
                    or stat.S_ISLNK(mode) or info.flag_bits & 1):
                raise ValueError(f"Unsafe ZIP entry: {name!r}")
            if info.is_dir():
                if len(path.parts) != 1 or path.parts[0] not in CAPACITY:
                    raise ValueError("Unexpected ZIP directory")
                continue
            match = re.fullmatch(r"(VVIP|VIP|GOLD|SILVER|REGULER)/\1-(\d+)\.pdf", name)
            if not match or name.casefold() in names or info.file_size > 10_000_000:
                raise ValueError(f"Unexpected/duplicate/oversized ZIP entry: {name!r}")
            key = (match[1], int(match[2]))
            if key not in expected or key in keys:
                raise ValueError("Unexpected/duplicate ticket identity")
            names.add(name.casefold())
            keys.add(key)
            entries.append((info, key))
        if keys != identities:
            raise ValueError("ZIP has missing ticket identities")
        output.mkdir()
        previews = output / "previews"
        previews.mkdir()
        rows, seen_qr, seen_hash = [], Counter(), Counter()
        for index, (info, key) in enumerate(entries, 1):
            category, serial = key
            official = expected[key]
            data = source.read(info)  # ZipFile checks the CRC while reading.
            target = output / info.filename
            if not target.resolve().is_relative_to(output):
                raise ValueError("ZIP target escapes private output")
            target.parent.mkdir(exist_ok=True)
            with target.open("xb") as file:
                file.write(data)
            old = previous / category / official["filename"]
            old_data = old.read_bytes()
            row = {"zip_path": info.filename, "path": str(target), "category": category,
                   "serial": serial, "bytes": len(data), "sha256": sha(data),
                   "official_manifest": official["manifest_path"], "existing_source_path": str(old.resolve()),
                   "existing_source_bytes": len(old_data), "existing_source_sha256": sha(old_data),
                   "existing_manifest_sha256": official["sha256"],
                   "existing_source_hash_matches_manifest": sha(old_data) == official["sha256"],
                   "same_pdf_as_existing_source": data == old_data,
                   "expected_barcode": official["barcode"]}
            errors, all_full, full_match = [], set(), False
            try:
                with pdf.open(stream=data, filetype="pdf") as document:
                    row["pages"] = len(document)
                    if len(document) != 1 or document.needs_pass:
                        raise ValueError("Expected one unencrypted PDF page")
                    page = document[0]
                    row.update(width_pt=page.rect.width, height_pt=page.rect.height)
                    text_labels = sorted(set((c, int(n)) for c, n in LABEL.findall(page.get_text())))
                    row["text_labels"] = json.dumps(text_labels)
                    row["text_identity_status"] = "match" if text_labels == [key] else "unavailable" if not text_labels else "conflict"
                    if text_labels and text_labels != [key]:
                        errors.append("visible_text_identity_conflict")
                    for scale in SCALES:
                        image = render(page, scale)
                        found = codes(image)
                        all_full.update(found)
                        match = found == [official["barcode"].encode()]
                        full_match |= match
                        row[f"fullpage_{scale}x_status"] = "match" if match else "unreadable" if not found else "conflict"
                        row[f"fullpage_{scale}x_dimensions"] = f"{image.width}x{image.height}"
                        if serial == 1 and scale == 2:
                            image.save(previews / f"{category}-001.png")
                    embedded = set()
                    if not full_match:
                        for xref in {i[0] for i in page.get_images(full=True)}:
                            image_data = document.extract_image(xref)["image"]
                            with Image.open(BytesIO(image_data)) as image:
                                embedded.update(codes(image.convert("RGB")))
                    row["embedded_fallback_status"] = ("not_needed" if full_match else "match" if embedded == {official["barcode"].encode()} else "unreadable" if not embedded else "conflict")
                    decoded = all_full | embedded
                    row["decoded_barcodes"] = json.dumps([b.decode("utf-8", errors="backslashreplace") for b in sorted(decoded)])
                    row["barcode"] = next(iter(decoded)).decode("utf-8", errors="backslashreplace") if len(decoded) == 1 else ""
                    row["barcode_matches_official"] = decoded == {official["barcode"].encode()}
                    row["fullpage_readable"] = full_match
                    if not row["barcode_matches_official"]:
                        errors.append("barcode_conflict_or_unreadable")
                    if not full_match:
                        errors.append("fullpage_unreadable_at_all_scales")
                    for value in decoded:
                        seen_qr[value] += 1
            except Exception as error:
                errors.append(f"pdf_error:{type(error).__name__}:{error}")
            if not row["existing_source_hash_matches_manifest"]:
                errors.append("existing_source_hash_conflict")
            seen_hash[row["sha256"]] += 1
            row["errors"] = ";".join(errors)
            rows.append(row)
            if index % 25 == 0 or index == len(entries):
                print(f"Validated {index}/{len(entries)}; full-page matches {sum(bool(r.get('fullpage_readable')) for r in rows)}", flush=True)
    for row in rows:
        if seen_hash[row["sha256"]] > 1:
            row["errors"] += ";duplicate_pdf_hash"
        if row.get("barcode") and seen_qr[row["barcode"].encode()] > 1:
            row["errors"] += ";duplicate_barcode"
        row["status"] = "pass" if not row["errors"] else "fail"
    fields = list(dict.fromkeys(k for row in rows for k in row))
    manifest_path = output / "validation-manifest.csv"
    with manifest_path.open("x", encoding="utf-8", newline="") as file:
        writer = csv.DictWriter(file, fieldnames=fields)
        writer.writeheader()
        writer.writerows(rows)
    summary = {"archive_path": str(archive.resolve()), "archive_bytes": archive.stat().st_size,
               "archive_sha256": sha(archive.read_bytes()), "private_output": str(output),
               "render_scales": list(SCALES), "dpi": [s * 72 for s in SCALES],
               "official_manifest_evidence": manifest_evidence, "total": len(rows),
               "passed": sum(r["status"] == "pass" for r in rows),
               "barcode_matches": sum(bool(r.get("barcode_matches_official")) for r in rows),
               "fullpage_matches": sum(bool(r.get("fullpage_readable")) for r in rows),
               "embedded_fallback_matches": sum(r.get("embedded_fallback_status") == "match" for r in rows),
               "fullpage_scale_counts": {str(s): dict(Counter(r.get(f"fullpage_{s}x_status", "error") for r in rows)) for s in SCALES},
               "duplicate_barcode_count": sum(n > 1 for n in seen_qr.values()),
               "duplicate_pdf_hash_count": sum(n > 1 for n in seen_hash.values()),
               "categories": {}, "conflicts": [{"path": r["path"], "errors": r["errors"]} for r in rows if r["status"] != "pass"],
               "manifest_path": str(manifest_path), "manifest_bytes": manifest_path.stat().st_size,
               "manifest_sha256": sha(manifest_path.read_bytes())}
    for category in CAPACITY:
        group = [r for r in rows if r["category"] == category]
        summary["categories"][category] = {"count": len(group), "passed": sum(r["status"] == "pass" for r in group),
            "barcode_matches": sum(bool(r.get("barcode_matches_official")) for r in group),
            "fullpage_matches": sum(bool(r.get("fullpage_readable")) for r in group),
            "bytes_total": sum(r["bytes"] for r in group), "bytes_min": min(r["bytes"] for r in group),
            "bytes_max": max(r["bytes"] for r in group), "existing_bytes_total": sum(r["existing_source_bytes"] for r in group),
            "same_pdf_as_existing": sum(r["same_pdf_as_existing_source"] for r in group),
            "text_identity_status": dict(Counter(r.get("text_identity_status", "error") for r in group))}
    (output / "validation-summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({k: v for k, v in summary.items() if k not in ("official_manifest_evidence", "conflicts")}, indent=2))
    return 0 if summary["passed"] == 985 else 1


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("official_directory", type=Path)
    parser.add_argument("private_output", type=Path)
    args = parser.parse_args()
    raise SystemExit(run(args.archive, args.official_directory, args.private_output))

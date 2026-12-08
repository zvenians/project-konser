import { openPrivateObject } from "@/lib/private-storage";
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireFinance } from "@/lib/auth";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const privateHeaders = {
    "Cache-Control": "private, no-store",
    "Referrer-Policy": "no-referrer",
  };
  try {
    await requireFinance();
  } catch {
    return NextResponse.json(
      { error: "Akses ditolak." },
      { status: 403, headers: privateHeaders },
    );
  }
  const id = z.uuid().safeParse((await params).id);
  if (!id.success)
    return NextResponse.json(
      { error: "Bukti tidak ditemukan." },
      { status: 404, headers: privateHeaders },
    );
  try {
    const demo = demoModeEnabled();
    const [proof] =
      await db()`SELECT p.receipt_file_key,p.receipt_name,p.receipt_mime FROM payment_submissions p
      WHERE p.id=${id.data} AND ((p.source_type='ORDER' AND EXISTS(SELECT 1 FROM orders o WHERE o.id=p.source_id AND o.is_demo=${demo})) OR (p.source_type='DONATION' AND EXISTS(SELECT 1 FROM donations d WHERE d.id=p.source_id AND d.is_demo=${demo})))`;
    if (!proof)
      return NextResponse.json(
        { error: "Bukti tidak ditemukan." },
        { status: 404, headers: privateHeaders },
      );
    const object = await openPrivateObject(proof.receipt_file_key, request.signal);
    if (!object?.stream)
      return NextResponse.json(
        { error: "File bukti tidak tersedia." },
        { status: 404, headers: privateHeaders },
      );
    return new Response(object.stream, {
      headers: {
        "Content-Type": proof.receipt_mime,
        "Content-Disposition": `inline; filename="${String(proof.receipt_name).replace(/[^A-Za-z0-9._-]/g, "-")}"`,
        ...privateHeaders,
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return NextResponse.json(
      { error: "Penyimpanan bukti sementara tidak tersedia." },
      { status: 503, headers: { ...privateHeaders, "Retry-After": "5" } },
    );
  }
}

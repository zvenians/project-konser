import Link from "next/link";
import { staffPage } from "@/lib/admin-access";
import { getLocale } from "@/lib/i18n";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { recordPaymentException,resolvePaymentException } from "@/lib/payment-exception-actions";

export default async function Reconciliation({searchParams}:{searchParams:Promise<{q?:string;status?:string;page?:string}>}) {
  await staffPage("finance");
  const en=(await getLocale())==="en";
  const query=await searchParams;const q=(query.q??"").trim().slice(0,100);const status=query.status==="RESOLVED"?"RESOLVED":"OPEN";
  const page=/^[1-9][0-9]{0,3}$/.test(query.page??"")?Number(query.page):1;const demo=demoModeEnabled();
  const rows=await db()`SELECT p.*,u.name AS actor FROM payment_exceptions p LEFT JOIN users u ON u.id=p.created_by WHERE p.status=${status} AND (p.reason ILIKE ${'%'+q+'%'} OR p.source_id::text ILIKE ${'%'+q+'%'})
    AND ((p.source_type='ORDER' AND EXISTS(SELECT 1 FROM orders o WHERE o.id=p.source_id AND o.is_demo=${demo})) OR(p.source_type='DONATION' AND EXISTS(SELECT 1 FROM donations d WHERE d.id=p.source_id AND d.is_demo=${demo}))) ORDER BY p.created_at DESC LIMIT 25 OFFSET ${(page-1)*25}`;
  const stale=await db()`SELECT id,buyer_name,created_at,extract(epoch FROM now()-created_at)/3600 AS hours FROM orders WHERE status='PAYMENT_REVIEW' AND is_demo=${demo} AND created_at<now()-interval '24 hours' ORDER BY created_at LIMIT 25`;
  const audit=await db()`SELECT a.id,a.action,a.resource_id,a.created_at,u.name FROM audit_logs a JOIN users u ON u.id=a.actor_id WHERE (a.action ILIKE ${'%'+q+'%'} OR a.resource_id ILIKE ${'%'+q+'%'}) AND u.is_demo=${demo} ORDER BY a.id DESC LIMIT 30`;
  const kinds={UNDERPAID:en?"Underpaid":"Kurang bayar",OVERPAID:en?"Overpaid":"Lebih bayar",LATE:en?"Late payment":"Terlambat",REFUND:en?"Refund review":"Peninjauan refund",REVIEW_STALE:en?"Overdue verification":"Verifikasi tertahan"};
  return <main className="ops-page"><h1>{en?"Payment reconciliation":"Rekonsiliasi pembayaran"}</h1>
    <p>{en?"Case records do not transfer money, approve payments, release inventory or issue tickets. Finance must verify merchant evidence before a separate payment decision.":"Pencatatan kasus tidak memindahkan uang, menyetujui pembayaran, melepas stok, atau menerbitkan tiket. Finance wajib mencocokkan bukti merchant sebelum keputusan pembayaran terpisah."}</p>
    <form method="get" className="panel"><label>{en?"Search case / audit":"Cari kasus / audit"}<input name="q" defaultValue={q} maxLength={100}/></label><label>Status<select name="status" defaultValue={status}><option value="OPEN">{en?"Open":"Terbuka"}</option><option value="RESOLVED">{en?"Resolved":"Selesai"}</option></select></label><button>{en?"Filter":"Terapkan"}</button></form>
    <section className="panel"><h2>{en?"Record a payment case":"Catat kasus pembayaran"}</h2><form action={recordPaymentException}>
      <label>{en?"Transaction type":"Jenis transaksi"}<select name="sourceType"><option value="ORDER">{en?"Order":"Pesanan"}</option><option value="DONATION">{en?"Donation":"Donasi"}</option></select></label>
      <label>{en?"Transaction ID":"ID transaksi"}<input name="sourceId" required/></label><label>{en?"Case":"Kasus"}<select name="kind">{Object.entries(kinds).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
      <label>{en?"Actual amount received":"Nominal aktual diterima"}<input name="receivedAmount" type="number" min={0} max={1000000000} required/></label><label>{en?"Reason and evidence reference":"Alasan dan referensi bukti"}<textarea name="reason" minLength={12} maxLength={1000} required/></label><button>{en?"Record case":"Catat kasus"}</button></form></section>
    <section className="panel"><h2>{en?"Cases":"Daftar kasus"}</h2>{!rows.length&&<p>{en?"No matching cases.":"Tidak ada kasus yang sesuai."}</p>}{rows.map(row=><details key={row.id}><summary>{kinds[row.kind as keyof typeof kinds]} · {row.source_id} · {row.status}</summary><p>{row.reason}</p><p>{row.actor} · {new Date(row.created_at).toLocaleString(en?"en-GB":"id-ID",{timeZone:"Asia/Jakarta"})} WIB</p>{row.status==="OPEN"?<form action={resolvePaymentException}><input type="hidden" name="id" value={row.id}/><label>{en?"Resolution and merchant reference":"Penyelesaian dan referensi merchant"}<textarea name="resolution" required minLength={20} maxLength={1000}/></label><label><input type="checkbox" name="confirmed" required/>{en?"Evidence reviewed; no refund is sent by this action.":"Bukti diperiksa; tindakan ini tidak mengirim refund."}</label><button>{en?"Resolve record":"Selesaikan catatan"}</button></form>:<p>{row.resolution}</p>}</details>)}
    <Link href={`?q=${encodeURIComponent(q)}&status=${status}&page=${Math.max(1,page-1)}`}>{en?"Previous":"Sebelumnya"}</Link> · <Link href={`?q=${encodeURIComponent(q)}&status=${status}&page=${page+1}`}>{en?"Next":"Berikutnya"}</Link></section>
    <section className="panel"><h2>{en?"Verification older than 24 hours":"Verifikasi lebih dari 24 jam"}</h2><p>{en?"Stock remains held until Finance reviews the evidence.":"Stok tetap ditahan sampai Finance memeriksa bukti."}</p>{stale.map(row=><p key={row.id}><Link href={'/admin/transactions/'+row.id}>{row.buyer_name} · {row.id.slice(0,8)}</Link> · {Math.floor(Number(row.hours))} {en?"hours":"jam"}</p>)}</section>
    <section className="panel"><h2>{en?"Recent matching audit records":"Audit terbaru sesuai pencarian"}</h2><div className="table-scroll"><table><thead><tr><th>{en?"Action":"Tindakan"}</th><th>{en?"Staff":"Panitia"}</th><th>{en?"Resource":"Referensi"}</th></tr></thead><tbody>{audit.map(row=><tr key={row.id}><td>{row.action}</td><td>{row.name??"System"}</td><td>{row.resource_id}</td></tr>)}</tbody></table></div></section>
  </main>;
}

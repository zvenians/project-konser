import "server-only";
import { createHash, randomUUID } from "node:crypto";
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import type { TransactionSql } from "postgres";
import { db } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { isUatMode } from "@/lib/uat-policy";
import { venueClasses } from "@/lib/event";
import { createUatPdf } from "@/lib/uat-ticket-pdf";

export type UatRefillProgress = {
  runId: string | null;
  verified: number;
  total: number;
  reserve: number;
  ready: boolean;
};
const chunkSize = 5;
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

export async function requireUatAdmin() {
  if (!isUatMode()) throw new Error("UAT_TARGET_REFUSED");
  const user = await requireAdmin();
  if (user.role !== "ADMIN" || user.is_demo)
    throw new Error("UAT_ADMIN_REQUIRED");
  return { id: String(user.id), role: "ADMIN" as const };
}

export async function assertUatDatabase(tx: TransactionSql, actor: string) {
  const [target] = await tx`SELECT current_database()='sof_uat_dec9'
    AND EXISTS (SELECT 1 FROM site_settings WHERE key='uat_environment'
      AND value @> '{"database":"sof_uat_dec9","bucket":"symphony-of-faith-preview","prefix":"uat/"}'::jsonb) AS valid`;
  if (!target.valid) throw new Error("UAT_TARGET_REFUSED");
  const [admin] =
    await tx`SELECT id FROM users WHERE id=${actor}::uuid AND role='ADMIN' AND NOT is_demo FOR SHARE`;
  if (!admin) throw new Error("UAT_ADMIN_REQUIRED");
}

async function lockStock(tx: TransactionSql, actor: string) {
  await tx`SET LOCAL lock_timeout='3s'`;
  await tx`SET LOCAL statement_timeout='15s'`;
  await tx`SELECT pg_advisory_xact_lock(hashtext('sof-uat-stock'))`;
  await assertUatDatabase(tx, actor);
}

async function catalog(tx: TransactionSql) {
  const classes = await tx`SELECT c.id,c.name,c.price,c.capacity,
    (SELECT count(*)::int FROM uat_stock_reserve r WHERE r.class_id=c.id AND r.activated_at IS NULL) AS reserve
    FROM ticket_classes c WHERE c.mode='VENUE' ORDER BY c.name`;
  if (
    classes.length !== venueClasses.length ||
    classes.some(
      (row) =>
        !venueClasses.some(
          (tier) =>
            row.name === tier.name &&
            Number(row.price) === tier.price &&
            row.capacity === tier.capacity,
        ),
    )
  )
    throw new Error("UAT_CATALOG_REFUSED");
  return classes;
}

export async function readUatRefillProgress(
  tx: TransactionSql,
): Promise<UatRefillProgress> {
  const classes = await catalog(tx);
  const [run] = await tx`SELECT r.id,count(i.id)::int AS total,
    count(i.id) FILTER (WHERE i.verified_at IS NOT NULL)::int AS verified
    FROM uat_refill_runs r JOIN uat_refill_items i ON i.run_id=r.id
    WHERE r.status='PREPARING' GROUP BY r.id`;
  return {
    runId: run?.id ?? null,
    total: run?.total ?? 0,
    verified: run?.verified ?? 0,
    reserve: classes.reduce((sum, row) => sum + row.reserve, 0),
    ready: classes.every((row) => row.reserve >= row.capacity),
  };
}

function privateUatStorage() {
  if (
    !isUatMode() ||
    !/^[a-f0-9]{32}$/i.test(process.env.R2_ACCOUNT_ID ?? "") ||
    !process.env.R2_ACCESS_KEY_ID?.trim() ||
    !process.env.R2_SECRET_ACCESS_KEY?.trim()
  )
    throw new Error("UAT_PRIVATE_STORAGE_REQUIRED");
  return {
    bucket: process.env.R2_PREVIEW_BUCKET_NAME!,
    client: new S3Client({
      region: "auto",
      endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
      },
      maxAttempts: 1,
    }),
  };
}

async function verifyUpload(
  storage: ReturnType<typeof privateUatStorage>,
  id: string,
  bytes: Buffer,
  hash: string,
) {
  const key = `uat/${id}.pdf`;
  const deadline = AbortSignal.timeout(20_000);
  const download = async () => {
    try {
      const object = await storage.client.send(
        new GetObjectCommand({ Bucket: storage.bucket, Key: key }),
        { abortSignal: deadline },
      );
      if (
        !object.Body ||
        object.ContentType !== "application/pdf" ||
        !object.ContentLength ||
        object.ContentLength > 1024 * 1024
      )
        throw new Error("UAT_PRIVATE_PDF_INVALID");
      const remote = await object.Body.transformToByteArray();
      if (remote.length > 1024 * 1024 || digest(remote) !== hash)
        throw new Error("UAT_REMOTE_HASH_MISMATCH_NO_OVERWRITE");
      return true;
    } catch (error) {
      const failure = error as {
        name?: string;
        $metadata?: { httpStatusCode?: number };
      };
      if (
        failure.name === "NoSuchKey" ||
        failure.$metadata?.httpStatusCode === 404
      )
        return false;
      throw error;
    }
  };
  if (await download()) return;
  try {
    await storage.client.send(
      new PutObjectCommand({
        Bucket: storage.bucket,
        Key: key,
        Body: bytes,
        ContentType: "application/pdf",
        CacheControl: "private, no-store",
        IfNoneMatch: "*",
        Metadata: { sha256: hash, purpose: "synthetic-uat" },
      }),
      { abortSignal: deadline },
    );
  } catch (error) {
    if (
      (error as { $metadata?: { httpStatusCode?: number } }).$metadata
        ?.httpStatusCode !== 412
    )
      throw error;
  }
  if (!(await download())) throw new Error("UAT_PRIVATE_PDF_MISSING");
}

/** One bounded request. Only explicit admin actions call this; never page rendering or a timer. */
export async function refillUatReserveChunk(): Promise<UatRefillProgress> {
  const actor = await requireUatAdmin();
  const storage = privateUatStorage();
  const lease = randomUUID();
  const work = await db().begin(async (tx) => {
    await lockStock(tx, actor.id);
    const classes = await catalog(tx);
    let [run] =
      await tx`SELECT id FROM uat_refill_runs WHERE status='PREPARING' FOR UPDATE`;
    if (!run && classes.every((row) => row.reserve >= row.capacity)) return [];
    if (!run) {
      [run] =
        await tx`INSERT INTO uat_refill_runs(actor_id) VALUES (${actor.id}::uuid) RETURNING id`;
      for (const tier of classes) {
        await tx`INSERT INTO uat_refill_items(run_id,class_id)
          SELECT ${run.id}::uuid,${tier.id}::uuid FROM generate_series(1,${Math.max(0, tier.capacity - tier.reserve)}::int)`;
      }
    }
    return tx`WITH picked AS (
      SELECT id FROM uat_refill_items WHERE run_id=${run.id}::uuid AND verified_at IS NULL
        AND (lease_until IS NULL OR lease_until<now()) ORDER BY id LIMIT ${chunkSize} FOR UPDATE SKIP LOCKED
    ), leased AS (
      UPDATE uat_refill_items i SET lease_id=${lease}::uuid,lease_until=now()+interval '2 minutes'
      FROM picked p WHERE i.id=p.id RETURNING i.*
    ) SELECT i.*,c.name,c.price FROM leased i JOIN ticket_classes c ON c.id=i.class_id`;
  });

  const results = await Promise.allSettled(
    work.map(async (item) => {
      const bytes = await createUatPdf({
        id: item.id,
        barcode: `SOF-UAT:${item.id}`,
        name: item.name,
        price: Number(item.price),
      });
      const hash = digest(bytes);
      if (item.file_hash && item.file_hash !== hash)
        throw new Error("UAT_LOCAL_HASH_MISMATCH");
      // Commit the hash before any R2 write; a retry must verify the same immutable object.
      const claimed = await db().begin(async (tx) => {
        await assertUatDatabase(tx, actor.id);
        return tx`UPDATE uat_refill_items SET file_hash=${hash} WHERE id=${item.id}::uuid
        AND lease_id=${lease}::uuid AND lease_until>now() AND verified_at IS NULL
        AND (file_hash IS NULL OR file_hash=${hash}) RETURNING id`;
      });
      if (!claimed.length) throw new Error("UAT_REFILL_LEASE_LOST");
      await verifyUpload(storage, item.id, bytes, hash);
      await db().begin(async (tx) => {
        await assertUatDatabase(tx, actor.id);
        await tx`UPDATE uat_refill_items SET verified_at=now(),lease_id=NULL,lease_until=NULL
        WHERE id=${item.id}::uuid AND lease_id=${lease}::uuid AND lease_until>now() AND file_hash=${hash}`;
      });
    }),
  );

  const progress = await db().begin(async (tx) => {
    await lockStock(tx, actor.id);
    await tx`UPDATE uat_refill_items SET lease_id=NULL,lease_until=NULL WHERE lease_id=${lease}::uuid`;
    const [run] =
      await tx`SELECT r.id FROM uat_refill_runs r WHERE r.status='PREPARING'
      AND EXISTS (SELECT 1 FROM uat_refill_items WHERE run_id=r.id)
      AND NOT EXISTS (SELECT 1 FROM uat_refill_items WHERE run_id=r.id AND verified_at IS NULL) FOR UPDATE`;
    if (run) {
      // Register the entire verified batch together. SQL 037 alone activates it into inventory.
      await tx`INSERT INTO uat_stock_reserve(id,class_id,file_key,file_hash,barcode,original_name,verified_at)
        SELECT i.id,i.class_id,'r2:uat/'||i.id::text||'.pdf',i.file_hash,'SOF-UAT:'||i.id::text,
          'Symphony-of-Faith-'||c.name||'-UAT-'||i.id::text||'.pdf',i.verified_at
        FROM uat_refill_items i JOIN ticket_classes c ON c.id=i.class_id WHERE i.run_id=${run.id}::uuid`;
      await tx`UPDATE uat_refill_runs SET status='READY',completed_at=now() WHERE id=${run.id}::uuid`;
      await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details)
        VALUES (${actor.id}::uuid,'UAT_REFILL',${run.id},'{"result":"PASS","check":"private-pdf-reserve"}'::jsonb)`;
    }
    return readUatRefillProgress(tx);
  });
  if (results.some((result) => result.status === "rejected"))
    throw new Error("UAT_REFILL_CHUNK_FAILED");
  if (!work.length && !progress.ready && progress.runId)
    throw new Error("UAT_REFILL_BUSY");
  return progress;
}

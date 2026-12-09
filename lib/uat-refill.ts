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
const chunkSize = 20;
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
  requestDeadline: AbortSignal,
) {
  const key = `uat/${id}.pdf`;
  const deadline = AbortSignal.any([
    requestDeadline,
    AbortSignal.timeout(20_000),
  ]);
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
      ) {
        (object.Body as { destroy?: () => void } | undefined)?.destroy?.();
        throw new Error("UAT_PRIVATE_PDF_INVALID");
      }
      const body = object.Body;
      const remote = await new Promise<Uint8Array>((resolve, reject) => {
        const abort = () => {
          (body as typeof body & { destroy?: () => void }).destroy?.();
          reject(new Error("UAT_STORAGE_TIMEOUT"));
        };
        if (deadline.aborted) return abort();
        deadline.addEventListener("abort", abort, { once: true });
        body
          .transformToByteArray()
          .then(resolve, reject)
          .finally(() => deadline.removeEventListener("abort", abort));
      });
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
  const deadline = AbortSignal.timeout(45_000);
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

  const prepared = await Promise.all(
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
      return { id: String(item.id), bytes, hash };
    }),
  );
  if (prepared.length)
    await db().begin(async (tx) => {
      await assertUatDatabase(tx, actor.id);
      const manifest = prepared.map(({ id, hash }) => ({ id, hash }));
      const claimed = await tx`UPDATE uat_refill_items i SET file_hash=p.hash
      FROM jsonb_to_recordset(${tx.json(manifest)}::jsonb) AS p(id uuid,hash text)
      WHERE i.id=p.id AND i.lease_id=${lease}::uuid AND i.lease_until>now() AND i.verified_at IS NULL
      AND (i.file_hash IS NULL OR i.file_hash=p.hash) RETURNING i.id`;
      if (claimed.length !== prepared.length)
        throw new Error("UAT_REFILL_LEASE_LOST");
    });
  // Checkpoints are durable before R2 writes. Four workers bound network pressure on every request.
  const verified: { id: string; hash: string }[] = [];
  let cursor = 0,
    failed = false;
  await Promise.all(
    Array.from({ length: Math.min(4, prepared.length) }, async () => {
      while (cursor < prepared.length) {
        const item = prepared[cursor++];
        if (deadline.aborted) {
          failed = true;
          break;
        }
        try {
          await verifyUpload(storage, item.id, item.bytes, item.hash, deadline);
          verified.push({ id: item.id, hash: item.hash });
        } catch {
          failed = true;
        }
      }
    }),
  );

  const progress = await db().begin(async (tx) => {
    await lockStock(tx, actor.id);
    if (verified.length) {
      const saved =
        await tx`UPDATE uat_refill_items i SET verified_at=now(),lease_id=NULL,lease_until=NULL
        FROM jsonb_to_recordset(${tx.json(verified)}::jsonb) AS p(id uuid,hash text)
        WHERE i.id=p.id AND i.lease_id=${lease}::uuid AND i.lease_until>now() AND i.file_hash=p.hash RETURNING i.id`;
      if (saved.length !== verified.length)
        throw new Error("UAT_REFILL_LEASE_LOST");
    }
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
  if (failed) throw new Error("UAT_REFILL_CHUNK_FAILED");
  if (!work.length && !progress.ready && progress.runId)
    throw new Error("UAT_REFILL_BUSY");
  return progress;
}

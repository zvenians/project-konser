import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { createHash } from "node:crypto";

// Node scripts import this module too, so use a runtime guard instead of server-only.
if (typeof window !== "undefined")
  throw new Error("Private storage requires Node.js");

type StorageEnv = Record<string, string | undefined>;
type PrivateObject = {
  stream: ReadableStream<Uint8Array>;
  size: number;
  contentType: string;
};
type LegacyGet = typeof import("@vercel/blob").get;
const operationTimeoutMs = 60_000;
const maxUploadBytes = 64 * 1024 * 1024;

export class PrivateStorageError extends Error {
  readonly code: "CONFLICT" | "TIMEOUT" | "UNAVAILABLE";
  readonly retryable: boolean;
  constructor(
    message: string,
    code: "CONFLICT" | "TIMEOUT" | "UNAVAILABLE",
    retryable: boolean,
  ) {
    super(message);
    this.name = "PrivateStorageError";
    this.code = code;
    this.retryable = retryable;
  }
}

function storageFailure(
  operation: string,
  error: unknown,
  signal: AbortSignal,
) {
  const failure = error as {
    name?: string;
    $metadata?: { httpStatusCode?: number };
    code?: string;
  } | null;
  const status = failure?.$metadata?.httpStatusCode;
  const conflict = status === 412 || failure?.name === "PreconditionFailed";
  const timeout =
    signal.aborted ||
    ["TimeoutError", "RequestTimeout"].includes(failure?.name ?? "");
  const retryable =
    !conflict &&
    (timeout ||
      status === 429 ||
      (status !== undefined && status >= 500) ||
      ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN"].includes(
        failure?.code ?? "",
      ));
  return new PrivateStorageError(
    `Private storage ${operation} failed`,
    conflict ? "CONFLICT" : timeout ? "TIMEOUT" : "UNAVAILABLE",
    retryable,
  );
}

function configuration(env: StorageEnv) {
  if (env.STORAGE_PROVIDER !== "r2") return null;
  const account = env.R2_ACCOUNT_ID ?? "";
  let bucket = env.R2_BUCKET_NAME ?? "";
  if (env.VERCEL_ENV === "preview" && env.R2_TEST_ENDPOINT === undefined) {
    const previewBucket = env.R2_PREVIEW_BUCKET_NAME;
    if (!previewBucket || previewBucket === bucket) return null;
    bucket = previewBucket;
  }
  const accessKeyId = env.R2_ACCESS_KEY_ID ?? "";
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY ?? "";
  if (
    !/^[a-f0-9]{32}$/i.test(account) ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
    !accessKeyId.trim() ||
    !secretAccessKey.trim()
  )
    return null;
  let endpoint = `https://${account}.r2.cloudflarestorage.com`;
  if (env.R2_TEST_ENDPOINT !== undefined) {
    if (
      env.VERCEL_ENV === "production" ||
      env.REAL_TRANSACTIONS_ENABLED !== "false" ||
      (env.NODE_ENV !== "test" && env.VERCEL_ENV !== "preview")
    )
      return null;
    try {
      const url = new URL(env.R2_TEST_ENDPOINT);
      if (
        !["http:", "https:"].includes(url.protocol) ||
        !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
        url.username ||
        url.password ||
        url.pathname !== "/" ||
        url.search ||
        url.hash
      )
        return null;
      endpoint = url.origin;
    } catch {
      return null;
    }
  }
  return { endpoint, bucket, accessKeyId, secretAccessKey };
}

export function storageConfigured(env: StorageEnv = process.env): boolean {
  return configuration(env) !== null;
}

function objectPath(key: string): string {
  if (
    typeof key !== "string" ||
    !key ||
    Buffer.byteLength(key, "utf8") > 1024 ||
    /[\u0000-\u001f\u007f\\:%?#]/.test(key) ||
    key.split("/").some((part) => !part || part === "." || part === "..") ||
    key.trim() !== key
  )
    throw new Error("Invalid private object key");
  return key;
}

function legacyReference(key: string): string {
  if (key.startsWith("https://")) {
    const url = new URL(key);
    if (
      !/^[a-z0-9-]+\.private\.blob\.vercel-storage\.com$/.test(url.hostname) ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error("Invalid legacy storage reference");
    objectPath(decodeURIComponent(url.pathname.slice(1)));
    return key;
  }
  return objectPath(key);
}

function deadline(caller?: AbortSignal) {
  const controller = new AbortController();
  const timer = setTimeout(
    () =>
      controller.abort(
        new DOMException("Storage deadline exceeded", "TimeoutError"),
      ),
    operationTimeoutMs,
  );
  timer.unref();
  return {
    signal: caller
      ? AbortSignal.any([caller, controller.signal])
      : controller.signal,
    dispose: () => clearTimeout(timer),
  };
}

function boundedStream(
  source: ReadableStream<Uint8Array>,
  size: number,
  operation: ReturnType<typeof deadline>,
) {
  const reader = source.getReader();
  let received = 0;
  let finished = false;
  let abort: () => void;
  const cleanup = () => {
    finished = true;
    operation.dispose();
    operation.signal.removeEventListener("abort", abort);
  };
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        abort = () => {
          if (finished) return;
          cleanup();
          controller.error(operation.signal.reason);
          void reader.cancel(operation.signal.reason).catch(() => {});
        };
        operation.signal.addEventListener("abort", abort, { once: true });
        if (operation.signal.aborted) abort();
      },
      async pull(controller) {
        try {
          const result = await reader.read();
          if (finished) return;
          if (result.done) {
            if (received !== size) throw new Error("Incomplete private object");
            cleanup();
            reader.releaseLock();
            controller.close();
          } else {
            received += result.value.byteLength;
            if (received > size) throw new Error("Invalid private object size");
            controller.enqueue(result.value);
          }
        } catch {
          if (finished) return;
          cleanup();
          controller.error(new Error("Private storage stream failed"));
          void reader.cancel().catch(() => {});
        }
      },
      async cancel(reason) {
        cleanup();
        await reader.cancel(reason);
        reader.releaseLock();
      },
    },
    { highWaterMark: 0 },
  );
}

/** Separate instances let migration scripts and tests supply isolated configuration. */
export function createPrivateStorage({
  env = process.env,
  client,
  legacyGet,
}: { env?: StorageEnv; client?: S3Client; legacyGet?: LegacyGet } = {}) {
  const config = configuration(env);
  let r2 = client;
  function connection() {
    if (!config) throw new Error("Private R2 storage is not configured");
    r2 ??= new S3Client({
      endpoint: config.endpoint,
      region: "auto",
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
      forcePathStyle: true,
      maxAttempts: 3,
      retryMode: "standard",
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      requestHandler: {
        connectionTimeout: 5_000,
        requestTimeout: 20_000,
        throwOnRequestTimeout: true,
      },
    });
    return { sdk: r2, bucket: config.bucket };
  }

  async function putPrivateObject(
    key: string,
    bytes: Uint8Array | ArrayBuffer | Blob,
    { contentType }: { contentType: string },
  ): Promise<{ key: string }> {
    const path = objectPath(key.startsWith("r2:") ? key.slice(3) : key);
    if (
      typeof contentType !== "string" ||
      contentType.length > 256 ||
      !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:;[\x20-\x7e]+)?$/i.test(
        contentType,
      )
    )
      throw new Error("Invalid private object content type");
    const size = bytes instanceof Blob ? bytes.size : bytes.byteLength;
    if (!Number.isSafeInteger(size) || size < 0 || size > maxUploadBytes)
      throw new Error("Private object exceeds upload limit");
    const { sdk, bucket } = connection();
    const body =
      bytes instanceof Blob
        ? new Uint8Array(await bytes.arrayBuffer())
        : bytes instanceof ArrayBuffer
          ? new Uint8Array(bytes.slice(0))
          : Uint8Array.from(bytes);
    const operation = deadline();
    try {
      await sdk.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: path,
          Body: body,
          ContentLength: size,
          ContentType: contentType,
          CacheControl: "private, no-store",
          StorageClass: "STANDARD",
          IfNoneMatch: "*",
          Metadata: { sha256: createHash("sha256").update(body).digest("hex") },
        }),
        { abortSignal: operation.signal },
      );
      return { key: `r2:${path}` };
    } catch (error) {
      throw storageFailure("upload", error, operation.signal);
    } finally {
      operation.dispose();
    }
  }

  async function openPrivateObject(
    key: string,
    signal?: AbortSignal,
  ): Promise<PrivateObject | null> {
    const isR2 = key.startsWith("r2:");
    if (!isR2 && env.ALLOW_LEGACY_BLOB_READS !== "true")
      throw new Error("Legacy Blob reads are disabled");
    const path = isR2 ? objectPath(key.slice(3)) : legacyReference(key);
    const operation = deadline(signal);
    try {
      operation.signal.throwIfAborted();
      let stream: ReadableStream<Uint8Array>;
      let size: number | undefined;
      let contentType: string | undefined;
      if (isR2) {
        const { sdk, bucket } = connection();
        const object = await sdk.send(
          new GetObjectCommand({ Bucket: bucket, Key: path }),
          { abortSignal: operation.signal },
        );
        if (!object.Body) throw new Error("Missing private object body");
        stream =
          object.Body.transformToWebStream() as ReadableStream<Uint8Array>;
        size = object.ContentLength;
        contentType = object.ContentType;
      } else {
        const get = legacyGet ?? (await import("@vercel/blob")).get;
        const object = await get(path, {
          access: "private",
          abortSignal: operation.signal,
          token: env.BLOB_READ_WRITE_TOKEN,
        });
        if (!object) {
          operation.dispose();
          return null;
        }
        if (object.statusCode !== 200)
          throw new Error("Unexpected legacy response");
        stream = object.stream;
        size = object.blob.size;
        contentType = object.blob.contentType;
      }
      if (size === undefined || !Number.isSafeInteger(size) || size < 0) {
        await stream.cancel();
        throw new Error("Invalid private object metadata");
      }
      return {
        stream: boundedStream(stream, size, operation),
        size,
        contentType: contentType || "application/octet-stream",
      };
    } catch (error) {
      operation.dispose();
      if (operation.signal.aborted) throw operation.signal.reason;
      const name = error instanceof Error ? error.name : "";
      if (
        (isR2 && name === "NoSuchKey") ||
        (!isR2 && name === "BlobNotFoundError")
      )
        return null;
      throw storageFailure("read", error, operation.signal);
    }
  }

  async function deletePrivateObject(key: string): Promise<void> {
    if (!key.startsWith("r2:"))
      throw new Error("Only R2 objects may be deleted");
    const path = objectPath(key.slice(3));
    const { sdk, bucket } = connection();
    const operation = deadline();
    try {
      await sdk.send(new DeleteObjectCommand({ Bucket: bucket, Key: path }), {
        abortSignal: operation.signal,
      });
    } catch (error) {
      throw storageFailure("delete", error, operation.signal);
    } finally {
      operation.dispose();
    }
  }

  return { putPrivateObject, openPrivateObject, deletePrivateObject };
}

let storage: ReturnType<typeof createPrivateStorage> | undefined;
function defaultStorage() {
  return (storage ??= createPrivateStorage());
}
export const putPrivateObject = (
  ...args: Parameters<
    ReturnType<typeof createPrivateStorage>["putPrivateObject"]
  >
) => defaultStorage().putPrivateObject(...args);
export const openPrivateObject = (
  ...args: Parameters<
    ReturnType<typeof createPrivateStorage>["openPrivateObject"]
  >
) => defaultStorage().openPrivateObject(...args);
export const deletePrivateObject = (
  ...args: Parameters<
    ReturnType<typeof createPrivateStorage>["deletePrivateObject"]
  >
) => defaultStorage().deletePrivateObject(...args);

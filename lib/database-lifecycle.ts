import { channel, tracingChannel } from "node:diagnostics_channel";
import { waitUntil } from "@vercel/functions";

type PoolEvent = {
  event?: string;
  host?: string;
  database?: string;
  stats?: { idle: number };
};
type ConnectEvent = {
  host?: string;
  database?: string;
  error?: { code?: unknown };
};

export function registerDatabaseLifecycle(url: string, idleSeconds: number) {
  if (!process.env.VERCEL_REGION) return () => {};
  const target = new URL(url);
  const matches = (event: { host?: string; database?: string }) =>
    Boolean(event) &&
    event.host === target.hostname &&
    event.database === decodeURIComponent(target.pathname.slice(1));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let release: (() => void) | undefined;
  const idle = (message: unknown) => {
    const event = message as PoolEvent;
    if (!matches(event) || event.event !== "idle" || !event.stats?.idle) return;
    if (timer) clearTimeout(timer);
    release?.();
    // Postgres.js closes its idle sockets itself. Keep Fluid Compute awake until that timer runs.
    const pending = new Promise<void>((resolve) => {
      release = resolve;
      timer = setTimeout(resolve, idleSeconds * 1000 + 150);
    });
    waitUntil(pending);
  };
  const started = new WeakMap<object, number>();
  const begin = (message: unknown) => {
    if (matches(message as ConnectEvent))
      started.set(message as object, performance.now());
  };
  const failed = (message: unknown) => {
    const event = message as ConnectEvent;
    if (!matches(event)) return;
    const code =
      typeof event.error?.code === "string" &&
      /^[A-Z0-9_]{1,40}$/.test(event.error.code)
        ? event.error.code
        : "DB_CONNECTION_ERROR";
    console.warn(
      JSON.stringify({
        event: "database_connect_failed",
        code,
        durationMs: Math.round(
          performance.now() -
            (started.get(message as object) ?? performance.now()),
        ),
        environment: process.env.VERCEL_ENV ?? "unknown",
      }),
    );
  };
  const pool = channel("postgres:pool"),
    connect = tracingChannel("postgres:connect");
  pool.subscribe(idle);
  connect.start.subscribe(begin);
  connect.error.subscribe(failed);
  return () => {
    pool.unsubscribe(idle);
    connect.start.unsubscribe(begin);
    connect.error.unsubscribe(failed);
    if (timer) clearTimeout(timer);
    release?.();
  };
}

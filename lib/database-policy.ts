type Environment = Record<string, string | undefined>;

function seconds(env: Environment, key: string, fallback: number, max: number) {
  const value = env[key] === undefined ? fallback : Number(env[key]);
  if (!Number.isInteger(value) || value < 1 || value > max)
    throw new Error(`${key} must be an integer from 1 to ${max}`);
  return value;
}

export function databasePoolOptions(
  url: string,
  env: Environment = process.env,
) {
  const neon = new URL(url).hostname.endsWith(".neon.tech");
  const max = seconds(env, "DB_POOL_MAX", env.VERCEL ? 2 : 10, 10);
  return {
    max,
    min: 0,
    prepare: false,
    idle_timeout: seconds(env, "DB_IDLE_TIMEOUT_SECONDS", 5, 30),
    connect_timeout: seconds(env, "DB_CONNECT_TIMEOUT_SECONDS", 30, 60),
    queue_timeout: seconds(env, "DB_QUEUE_TIMEOUT_SECONDS", 30, 60),
    query_timeout: seconds(env, "DB_QUERY_TIMEOUT_SECONDS", 30, 120),
    cancel_timeout: 5,
    keep_alive: 5,
    max_lifetime: 300,
    ...(neon ? { sslnegotiation: "direct" as const } : {}),
  };
}

export function isDatabaseUnavailable(error: unknown) {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? error.code
      : undefined;
  return (
    typeof code === "string" &&
    [
      "CONNECT_TIMEOUT",
      "CONNECTION_CLOSED",
      "CONNECTION_DESTROYED",
      "QUEUE_TIMEOUT",
      "QUERY_TIMEOUT",
      "ECONNRESET",
      "ETIMEDOUT",
      "EHOSTUNREACH",
      "ENETUNREACH",
      "53300",
      "57P01",
    ].includes(code)
  );
}

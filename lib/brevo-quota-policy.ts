export function brevoQuotaConfiguration(env: Record<string, string | undefined> = process.env) {
  const integer = (key: string, fallback: number, min: number, max: number) => {
    const raw = env[key]?.trim();
    const value = raw ? Number(raw) : fallback;
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${key}`);
    return value;
  };
  const dailyLimit = integer("BREVO_DAILY_LIMIT", 300, 1, 100_000);
  const otpReserve = integer("BREVO_OTP_RESERVE", Math.min(30, dailyLimit - 1), 0, dailyLimit - 1);
  return { dailyLimit, otpReserve };
}

import { createHash, randomBytes } from "node:crypto";
import type { StreamingProviderName } from "@/lib/providers";

export const broadcastStates = [
  "NOT_STARTED",
  "WAITING",
  "LIVE",
  "INTERRUPTED",
  "ENDED",
] as const;
export type BroadcastState = (typeof broadcastStates)[number];
export type StreamConfig = {
  provider: StreamingProviderName;
  state: BroadcastState;
  viewerAccess: boolean;
  videoId?: string;
  scheduledStart: string;
  scheduledEnd: string;
  sessionLimit: number;
  maintenanceMessage?: string;
  sampleUrl?: string;
  targetsPendingConfirmation?: boolean;
};

export type ViewerStreamConfig = Pick<
  StreamConfig,
  "state" | "scheduledStart" | "scheduledEnd" | "maintenanceMessage"
>;

export const defaultStreamConfig: StreamConfig = {
  provider: "simulation",
  state: "NOT_STARTED",
  viewerAccess: false,
  scheduledStart: "2027-02-07T19:00:00+07:00",
  scheduledEnd: "2027-02-07T22:00:00+07:00",
  sessionLimit: 1,
  maintenanceMessage: "",
  targetsPendingConfirmation: true,
};

export function normalizeStreamConfig(value: unknown): StreamConfig {
  if (!value || typeof value !== "object") return defaultStreamConfig;
  const input = value as Partial<StreamConfig>;
  const provider =
    input.provider === "youtube" || input.provider === "cloudflare"
      ? input.provider
      : "simulation";
  const start =
    typeof input.scheduledStart === "string"
      ? Date.parse(input.scheduledStart)
      : NaN;
  const end =
    typeof input.scheduledEnd === "string"
      ? Date.parse(input.scheduledEnd)
      : NaN;
  const datesValid = Number.isFinite(start) && end > start;
  return {
    provider,
    state: broadcastStates.includes(input.state as BroadcastState)
      ? input.state!
      : "NOT_STARTED",
    videoId: parseStreamVideoSource(
      provider,
      typeof input.videoId === "string" ? input.videoId : "",
    ),
    scheduledStart: datesValid
      ? input.scheduledStart!
      : defaultStreamConfig.scheduledStart,
    scheduledEnd: datesValid
      ? input.scheduledEnd!
      : defaultStreamConfig.scheduledEnd,
    sessionLimit: Math.min(
      5,
      Math.max(1, Math.floor(Number(input.sessionLimit)) || 1),
    ),
    viewerAccess: input.viewerAccess === true,
    maintenanceMessage:
      typeof input.maintenanceMessage === "string"
        ? input.maintenanceMessage.slice(0, 300)
        : "",
    sampleUrl:
      typeof input.sampleUrl === "string" ? input.sampleUrl : undefined,
    targetsPendingConfirmation: input.targetsPendingConfirmation !== false,
  };
}

export function parseStreamVideoSource(
  provider: StreamingProviderName,
  source: string,
): string | undefined {
  const value = source.trim();
  if (provider === "cloudflare")
    return /^[a-fA-F0-9]{32}$/.test(value) ? value : undefined;
  if (provider !== "youtube") return undefined;
  if (/^[A-Za-z0-9_-]{11}$/.test(value)) return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:") return undefined;
  const host = url.hostname.toLowerCase();
  let id: string | null | undefined;
  if (host === "youtu.be") id = url.pathname.slice(1);
  else if (
    [
      "youtube.com",
      "www.youtube.com",
      "m.youtube.com",
      "www.youtube-nocookie.com",
      "youtube-nocookie.com",
    ].includes(host)
  )
    id =
      url.pathname === "/watch"
        ? url.searchParams.get("v")
        : url.pathname.match(/^\/(?:embed|live)\/([^/]+)\/?$/)?.[1];
  return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : undefined;
}

export function playbackAllowed(
  config: StreamConfig,
  now = Date.now(),
  rehearsal = false,
) {
  return (
    config.viewerAccess &&
    config.state === "LIVE" &&
    (rehearsal ||
      (now >= Date.parse(config.scheduledStart) &&
        now < Date.parse(config.scheduledEnd)))
  );
}

export function viewerStreamConfig(
  config: StreamConfig,
  now = Date.now(),
  rehearsal = false,
): ViewerStreamConfig {
  const { state, scheduledStart, scheduledEnd, maintenanceMessage } = config;
  const viewerState =
    !rehearsal && now >= Date.parse(scheduledEnd) ? "ENDED" : state;
  return {
    state: viewerState,
    scheduledStart,
    scheduledEnd,
    maintenanceMessage,
  };
}

export const streamToken = () => randomBytes(32).toString("base64url");

// The existing adapter accepts 60–900 seconds; keep renewal well below its cap.
export function streamPlaybackTtl(
  config: StreamConfig,
  now = Date.now(),
  rehearsal = false,
) {
  return rehearsal
    ? 300
    : Math.max(
        60,
        Math.min(
          300,
          Math.floor((Date.parse(config.scheduledEnd) - now) / 1000),
        ),
      );
}

export const streamTokenHash = (token: string) =>
  createHash("sha256").update(token).digest("hex");

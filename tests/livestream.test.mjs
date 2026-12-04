import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeStreamConfig,
  parseStreamVideoSource,
  playbackAllowed,
  viewerStreamConfig,
} from "../lib/streaming.ts";

const base = normalizeStreamConfig({
  provider: "youtube",
  state: "LIVE",
  viewerAccess: true,
  videoId: "dQw4w9WgXcQ",
});
const start = Date.parse(base.scheduledStart);
const end = Date.parse(base.scheduledEnd);

test("real playback requires both operator permission and the concert window", () => {
  assert.equal(playbackAllowed(base, start - 1), false);
  assert.equal(playbackAllowed(base, start), true);
  assert.equal(playbackAllowed(base, end - 1), true);
  assert.equal(playbackAllowed(base, end), false);
  assert.equal(
    playbackAllowed({ ...base, state: "INTERRUPTED" }, start),
    false,
  );
  assert.equal(playbackAllowed({ ...base, viewerAccess: false }, start), false);
  assert.equal(playbackAllowed(base, start - 1, true), true);
});

test("waiting and ended responses never include provider source configuration", () => {
  assert.equal(viewerStreamConfig(base, end).state, "ENDED");
  assert.equal(viewerStreamConfig(base, start).state, "LIVE");
  assert.equal(viewerStreamConfig(base, end, true).state, "LIVE");
  assert.equal("videoId" in viewerStreamConfig(base), false);
  assert.equal("sampleUrl" in viewerStreamConfig(base), false);
});

test("accepts real provider source formats but never lookalike hosts", () => {
  assert.equal(
    parseStreamVideoSource(
      "youtube",
      "https://www.youtube.com/watch?a=1&v=dQw4w9WgXcQ",
    ),
    base.videoId,
  );
  assert.equal(
    parseStreamVideoSource("youtube", "https://youtu.be/dQw4w9WgXcQ?si=abc"),
    base.videoId,
  );
  assert.equal(
    parseStreamVideoSource(
      "youtube",
      "https://evilyoutube.com/watch?v=dQw4w9WgXcQ",
    ),
    undefined,
  );
  assert.equal(
    parseStreamVideoSource(
      "youtube",
      "http://www.youtube.com/watch?v=dQw4w9WgXcQ",
    ),
    undefined,
  );
  assert.equal(
    parseStreamVideoSource("cloudflare", "7ed51a3328bf454b25de4af7ea055e5c"),
    "7ed51a3328bf454b25de4af7ea055e5c",
  );
  assert.equal(parseStreamVideoSource("cloudflare", "../x"), undefined);
});

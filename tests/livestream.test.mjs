import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { databasePoolOptions } from "../lib/database-policy.ts";
import { localAdminUrl } from "../scripts/livestream-load.mjs";
import {
  normalizeStreamConfig,
  parseStreamVideoSource,
  playbackAllowed,
  viewerStreamConfig,
  streamPlaybackTtl,
} from "../lib/streaming.ts";

const base = normalizeStreamConfig({
  provider: "youtube",
  state: "LIVE",
  viewerAccess: true,
  videoId: "dQw4w9WgXcQ",
});

test("signed access renewal stays short and respects the adapter minimum", () => {
  assert.equal(streamPlaybackTtl(base, start), 300);
  assert.equal(streamPlaybackTtl(base, end - 90_000), 90);
  assert.equal(streamPlaybackTtl(base, end - 1), 60);
  assert.equal(streamPlaybackTtl(base, end, true), 300);
  assert.equal(end - start, 3 * 60 * 60 * 1000);
  assert.equal(playbackAllowed(base, end), false);
});

test("load harness rejects remote and ambiguous database targets", () => {
  for (const url of [
    undefined,
    "postgres://x@example.com/postgres",
    "postgres://x@localhost/postgres",
    "postgres://x@127.0.0.1/production",
    "postgres://x@127.0.0.1/postgres?host=example.com",
  ])
    assert.throws(() => localAdminUrl(url));
  assert.equal(
    localAdminUrl("postgres://x@127.0.0.1:5439/postgres").hostname,
    "127.0.0.1",
  );
});

function roomHarness(fetcher, online = true) {
  const states = [],
    refs = [],
    effects = [],
    timers = new Map(),
    storage = new Map();
  let stateIndex = 0,
    refIndex = 0,
    load,
    clock = Date.now(),
    timerId = 0;
  const navigator = { onLine: online };
  const react = {
    useState(initial) {
      const i = stateIndex++;
      if (!(i in states)) states[i] = initial;
      return [
        states[i],
        (value) => {
          states[i] = value;
        },
      ];
    },
    useRef(initial) {
      const i = refIndex++;
      return (refs[i] ??= { current: initial });
    },
    useCallback(fn) {
      load = fn;
      return fn;
    },
    useEffect(fn) {
      effects.push(fn);
    },
  };
  const module = { exports: {} };
  const output = ts.transpileModule(
    readFileSync(
      new URL("../components/stream-viewing-room.tsx", import.meta.url),
      "utf8",
    ),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    },
  ).outputText;
  runInNewContext(output, {
    module,
    exports: module.exports,
    require: (name) =>
      name === "react"
        ? react
        : name === "react/jsx-runtime"
          ? {
              jsx: (type, props) => ({ type, props }),
              jsxs: (type, props) => ({ type, props }),
            }
          : { default: () => null },
    Date: class extends Date {
      static now() {
        return clock;
      }
    },
    fetch: fetcher,
    AbortController,
    navigator,
    sessionStorage: {
      getItem: (key) => storage.get(key),
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
    setTimeout: (fn, delay) => {
      timers.set(++timerId, { fn, delay });
      return timerId;
    },
    clearTimeout: (id) => timers.delete(id),
    setInterval: () => 0,
    clearInterval: () => {},
    window: { addEventListener() {}, removeEventListener() {} },
    document: {
      visibilityState: "visible",
      addEventListener() {},
      removeEventListener() {},
    },
  });
  function render() {
    stateIndex = refIndex = 0;
    return module.exports.StreamViewingRoom({ locale: "en" });
  }
  render();
  return {
    navigator,
    states,
    timers,
    effects,
    render,
    advance: (ms) => {
      clock += ms;
    },
    load: (reason) => load(reason),
  };
}

const sessionToken = "a".repeat(43);
const livePayload = () => ({
  session: sessionToken,
  config: {
    state: "LIVE",
    scheduledStart: base.scheduledStart,
    scheduledEnd: base.scheduledEnd,
  },
  accessExpiresAt: Date.now() + 30_000,
  playback: {
    provider: "cloudflare",
    iframeUrl: "https://example.invalid/iframe",
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  },
});

function roomNodes(node) {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap(roomNodes);
  return [node, ...roomNodes(node.props?.children)];
}

test("offline entry ends loading and reconnect obtains playback", async () => {
  let calls = 0;
  const room = roomHarness(async () => {
    calls++;
    return { ok: true, json: async () => livePayload() };
  }, false);
  await room.load("auto");
  assert.equal(calls, 0);
  assert.equal(room.states[1], "OFFLINE");
  assert.equal(room.states[2], false);
  room.navigator.onLine = true;
  await room.load("auto");
  assert.equal(calls, 1);
  assert.equal(room.states[1], "");
  assert.ok(roomNodes(room.render()).some(n => n.type === "iframe"));
});

test("operator interruption removes playback and shows notice; LIVE resumes automatically", async () => {
  let payload = livePayload();
  const room = roomHarness(async () => ({ ok: true, json: async () => payload }));
  await room.load("auto");
  assert.ok(roomNodes(room.render()).some(n => n.type === "iframe"));
  room.advance(15000);
  payload = { ...livePayload(), retainPlayback: true, playback: null,
    config: { ...livePayload().config, state: "INTERRUPTED", maintenanceMessage: "Operator update" } };
  await room.load("auto");
  const interrupted = roomNodes(room.render());
  assert.equal(interrupted.some(n => n.type === "iframe"), false);
  assert.equal(interrupted.find(n => n.props?.className === "stream-operator-message")?.props.children, "Operator update");
  room.advance(15000);
  payload = { ...livePayload(), config: { ...livePayload().config, maintenanceMessage: "Back on air" } };
  await room.load("auto");
  const resumed = roomNodes(room.render());
  assert.ok(resumed.some(n => n.type === "iframe"));
  assert.equal(resumed.find(n => n.props?.className === "stream-operator-message")?.props.children, "Back on air");
});

test("expired access is not labelled verified and ended streams remove playback", async () => {
  let payload = livePayload();
  const room = roomHarness(async () => ({ ok: true, json: async () => payload }));
  await room.load("auto");
  room.states[3] = payload.accessExpiresAt;
  const status = roomNodes(room.render()).find(n => n.props?.className === "stream-status-line");
  assert.ok(roomNodes(status).some(n => n.type === "span" && n.props.children === "Reconnecting"));
  room.advance(15000);
  payload = { ...livePayload(), config: { ...livePayload().config, state: "ENDED" } };
  await room.load("auto");
  const ended = roomNodes(room.render());
  assert.equal(ended.some(n => n.type === "iframe"), false);
  assert.ok(ended.some(n => n.type === "span" && n.props.children === "Session complete"));
});

test("client retains playback on transient failure, retries without takeover and bounds fetch lifetime", async () => {
  const calls = [];
  let fail = false;
  const room = roomHarness(async (_url, init) => {
    calls.push(init);
    if (fail) throw new Error("offline");
    return { ok: true, json: async () => livePayload() };
  });
  await room.load("auto");
  const previous = room.states[0];
  room.advance(15000);
  fail = true;
  await room.load("auto");
  assert.equal(room.states[0], previous);
  assert.equal(room.states[1], "PLAYBACK_UNAVAILABLE");
  assert.deepEqual(JSON.parse(calls[1].body), {
    session: sessionToken,
    takeover: false,
    refreshPlayback: false,
  });
  assert.equal(room.timers.size, 0);

  let signal;
  const hanging = roomHarness(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        signal = init.signal;
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  );
  const request = hanging.load("auto");
  assert.equal(hanging.timers.size, 1);
  assert.equal([...hanging.timers.values()][0].delay, 10000);
  await hanging.load("auto");
  assert.equal(hanging.timers.size, 1);
  [...hanging.timers.values()][0].fn();
  await request;
  assert.equal(signal.aborted, true);
  assert.equal(hanging.states[2], false);
});

test("terminal ownership errors stop automatic polling and unmount aborts requests", async () => {
  let calls = 0;
  const room = roomHarness(async () => {
    calls++;
    return {
      ok: false,
      status: 409,
      json: async () => ({ error: "SESSION_ENDED" }),
    };
  });
  await room.load("auto");
  room.advance(15000);
  await room.load("auto");
  assert.equal(calls, 1);
  await room.load("retry");
  assert.equal(calls, 2);

  let signal;
  const pending = roomHarness(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        signal = init.signal;
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  );
  const cleanup = pending.effects[0]();
  const request = pending.load("auto");
  cleanup();
  await request;
  assert.equal(signal.aborted, true);
  assert.equal(pending.states[1], "");
});

test("playback disappears at the access lease boundary", async () => {
  const payload = livePayload();
  const room = roomHarness(async () => ({
    ok: true,
    json: async () => payload,
  }));
  await room.load("auto");
  const containsIframe = (node) => {
    if (!node || typeof node !== "object") return false;
    if (Array.isArray(node)) return node.some(containsIframe);
    return node.type === "iframe" || containsIframe(node.props?.children);
  };
  room.states[3] = payload.accessExpiresAt - 1;
  assert.equal(containsIframe(room.render()), true);
  room.states[3] = payload.accessExpiresAt;
  assert.equal(containsIframe(room.render()), false);
});

test("pool survives module reloads, limits serverless connections and rejects target changes", () => {
  const output = ts.transpileModule(
    readFileSync(new URL("../lib/db.ts", import.meta.url), "utf8"),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
      },
    },
  ).outputText;
  const calls = [];
  const env = { VERCEL: "1", DATABASE_URL: "postgres://localhost/test" };
  const context = {
    exports: {},
    process: { env },
    require: (name) =>
      name === "postgres"
        ? (url, options) => {
            calls.push({ url, options });
            return { pool: true };
          }
        : name === "@/lib/database-policy"
          ? { databasePoolOptions }
          : name === "@/lib/database-lifecycle"
            ? { registerDatabaseLifecycle() {} }
            : { resolveDatabaseUrl: (value) => value.DATABASE_URL },
  };
  runInNewContext(`(() => { ${output} })()`, context);
  const first = context.exports.db();
  assert.equal(calls[0].options.max, 2);
  assert.equal(calls[0].options.prepare, false);
  assert.equal(calls[0].options.idle_timeout, 5);
  context.exports = {};
  runInNewContext(`(() => { ${output} })()`, context);
  assert.equal(context.exports.db(), first);
  assert.equal(calls.length, 1);
  env.DATABASE_URL = "postgres://localhost/another";
  assert.throws(() => context.exports.db(), /target/);
  for (const max of ["0", "11", "1.5", "oops"]) {
    const invalid = {
      ...context,
      streamDatabasePool: undefined,
      exports: {},
      process: { env: { DB_POOL_MAX: max, DATABASE_URL: "postgres://localhost/test" } },
    };
    runInNewContext(`(() => { ${output} })()`, invalid);
    assert.throws(() => invalid.exports.db(), /DB_POOL_MAX/);
  }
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

import test from "node:test";
import assert from "node:assert/strict";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import * as catalog from "../lib/event.ts";
import { isolatedModule } from "./helpers/isolated-module.mjs";

const flush = () => new Promise((resolve) => setImmediate(resolve));
function setup(t, event = false) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const window = Object.assign(new EventTarget(), {
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
  });
  const document = Object.assign(new EventTarget(), {
    hidden: false,
    querySelectorAll: () => [],
  });
  const navigator = { onLine: true };
  const start = Date.parse(catalog.event.startsAt);
  const stats = { elapsed: 0, calls: 0, refresh: 0, files: [], fail: false };
  let effect,
    i = 0;
  const states = [];
  const react = {
    useEffect(fn) {
      effect = fn;
    },
    useState(value) {
      const n = i++;
      if (!(n in states))
        states[n] = typeof value === "function" ? value() : value;
      return [
        states[n],
        (v) => {
          states[n] = typeof v === "function" ? v(states[n]) : v;
        },
      ];
    },
    useRef(value) {
      const n = i++;
      return (states[n] ??= { current: value });
    },
  };
  const router = {
    refresh() {
      stats.refresh++;
      if (stats.fail) throw Error("offline");
    },
  };
  const root = {
    querySelectorAll: () => stats.files,
    querySelector: () => stats.files[0],
  };
  document.querySelectorAll = root.querySelectorAll;
  const mod = isolatedModule(
    event
      ? "../components/event-countdown.tsx"
      : "../components/reservation-countdown.tsx",
    {
      react,
      "react/jsx-runtime": jsx,
      "next/navigation": { useRouter: () => router },
      "@/lib/event": catalog,
    },
    {
      document,
      window,
      navigator,
      performance: { now: () => stats.elapsed },
      setInterval,
      clearInterval,
      setTimeout,
      clearTimeout,
      fetch: async () => {
        stats.calls++;
        const now = start - 1000 + stats.elapsed;
        return Response.json(event ? { now, live: false } : now);
      },
    },
  );
  function render() {
    i = 0;
    const tree = event
      ? mod.EventCountdown({ initialNow: start - 1000, locale: "en" })
      : mod.ReservationCountdown({
          expiresAt: new Date(start + 601000).toISOString(),
          serverNow: start - 1000,
          locale: "en",
        });
    if (tree.props.ref) tree.props.ref.current = { closest: () => root };
    return tree;
  }
  render();
  t.after(effect());
  return {
    stats,
    window,
    document,
    navigator,
    render,
    html: () => renderToStaticMarkup(render()),
    tick(ms) {
      stats.elapsed += ms;
      t.mock.timers.tick(ms);
    },
  };
}

test("bank app resume syncs even with serverNow, protects draft at zero and offers a status check", async (t) => {
  const h = setup(t);
  await flush();
  h.document.hidden = true;
  h.document.dispatchEvent(new Event("visibilitychange"));
  h.stats.elapsed += 600000;
  h.stats.files = [{ files: [{}], form: { dataset: {} } }];
  h.document.hidden = false;
  h.document.dispatchEvent(new Event("visibilitychange"));
  await flush();
  assert.equal(h.stats.calls, 2);
  assert.match(h.html(), /00:00:02/);
  h.tick(2000);
  await flush();
  assert.equal(h.stats.refresh, 0);
  assert.match(h.html(), /file|proof/i);
  assert.match(h.html(), /type="button"/);
});

test("offline at zero, reconnect and stalled refresh have bounded status retry", async (t) => {
  const h = setup(t);
  await flush();
  h.navigator.onLine = false;
  h.window.dispatchEvent(new Event("offline"));
  h.tick(602000);
  assert.equal(h.stats.refresh, 0);
  assert.match(h.html(), /offline|reconnect/i);
  h.navigator.onLine = true;
  h.window.dispatchEvent(new Event("online"));
  await flush();
  assert.equal(h.stats.refresh, 1);
  h.tick(12000);
  assert.match(h.html(), /type="button"/);
  assert.doesNotMatch(h.html(), /Checking reservation|NaN/);
});

test("concert clock coalesces repeated focus and skips hidden tabs", async (t) => {
  const h = setup(t, true);
  await flush();
  for (let i = 0; i < 5; i++) {
    h.window.dispatchEvent(new Event("focus"));
    await flush();
  }
  assert.equal(h.stats.calls, 1);
  h.tick(1000);
  await flush();
  assert.equal(h.stats.calls, 2);
  assert.match(h.html(), /scheduled/);
  h.document.hidden = true;
  h.document.dispatchEvent(new Event("visibilitychange"));
  h.tick(120000);
  await flush();
  assert.equal(h.stats.calls, 2);
});

import test from "node:test";
import assert from "node:assert/strict";
import { isolatedModule } from "./helpers/isolated-module.mjs";

for (const name of ["delivery", "expire"]) {
  test(
    name + " records only authenticated runs and exposes sanitized failures",
    async () => {
      const runs = [];
      let fail = false;
      const secret = "fixture".repeat(5);
      const route = isolatedModule(
        "../app/api/cron/" + name + "/route.ts",
        {
          "next/server": { NextResponse: Response },
          "@/lib/delivery-events": { matchesWebhookSecret: (a, b) => a === b },
          "@/lib/delivery-monitor": {
            recordCronRun: async (...args) => runs.push(args),
          },
          "@/lib/orders": {
            expireReservations: async () => {
              if (fail) throw Error("private diagnostic");
              return 3;
            },
          },
          "@/lib/delivery-worker": {
            processDeliveryJobs: async () => ({ disabled: true, processed: 0 }),
            schedulePaymentMail: async () => 0,
          },
          "@/lib/notifications": {
            processNotifications: async () => ({ processed: 0 }),
          },
          "@/lib/uat-delivery-reconciliation": {
            reconcileUatDeliveries: async () => {},
          },
          "@/lib/diagnostic-policy": {},
          "@/lib/delivery-diagnostics": {},
        },
        { process: { env: { CRON_SECRET: secret } } },
      );
      const request = (token) =>
        route.GET(
          new Request("https://example.test", {
            headers: { authorization: "Bearer " + token },
          }),
        );
      assert.equal((await request("bad")).status, 401);
      assert.equal(runs.length, 0);
      assert.equal((await request(secret)).status, 200);
      assert.equal(runs.length, 1);
      assert.equal(runs[0][0], name);
      assert.equal(runs[0][1].status, 200);
      assert.equal(runs[0][1].disabled, name === "delivery");
      assert.ok(runs[0][1].durationMs >= 0);
      fail = true;
      const response = await request(secret);
      assert.equal(response.status, 503);
      assert.equal(runs[1][1].status, 503);
      assert.doesNotMatch(
        (await response.text()) + JSON.stringify(runs),
        /private diagnostic|fixture/,
      );
    },
  );
}

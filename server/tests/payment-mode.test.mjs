import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";

const production = {
  NODE_ENV: "production",
  CLIENT_URL: "https://kiosk.example.com",
  CORS_ORIGIN: "https://kiosk.example.com",
  DATABASE_URL: "postgresql://localhost/unused",
  JWT_SECRET: randomUUID(),
  RAZORPAY_KEY_ID: "",
  RAZORPAY_KEY_SECRET: "",
  RAZORPAY_WEBHOOK_SECRET: "",
};

test("production requires payment credentials by default and always checks JWT and HTTPS", () => {
  const config = new URL("../dist/config/env.js", import.meta.url);
  function check(settings, error) {
    const env = { ...process.env, ...production };
    delete env.PAYMENTS_ENABLED;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `import "${config.href}"`], {
      env: { ...env, ...settings }, encoding: "utf8"
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, error);
  }
  check({}, /Razorpay credentials/);
  check({ PAYMENTS_ENABLED: "false", JWT_SECRET: "x".repeat(24) }, /JWT secret/);
  check({ PAYMENTS_ENABLED: "false", CLIENT_URL: "http://kiosk.example.com" }, /matching HTTPS/);
});

test("disabled payments block checkout, webhooks and refunds without bypassing admin auth", async (t) => {
  Object.assign(process.env, production, { PAYMENTS_ENABLED: "false" });
  const { createApp } = await import("../dist/app.js");
  const { refundPayment, razorpay } = await import("../dist/services/paymentService.js");
  assert.equal(razorpay, null);
  await assert.rejects(refundPayment("unused"), /Payments are disabled/);
  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port + "/api/";
  for (const path of ["create", "verify", "qr-status", "qr-cancel", "webhook"]) {
    const result = await fetch(base + "payments/" + path, { method: "POST" });
    assert.equal(result.status, 503, path);
  }
  for (const path of ["auth/me", "admin/orders", "super-admin/restaurants"]) {
    assert.equal((await fetch(base + path)).status, 401, path);
  }
});

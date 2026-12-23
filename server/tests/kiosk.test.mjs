import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { once } from "node:events";

test("Captured orders print once per acknowledgement and stay with their kiosk", async (t) => {
  assert.ok(process.env.TEST_DATABASE_URL, "Set TEST_DATABASE_URL to a disposable PostgreSQL database");
  const url = new URL(process.env.TEST_DATABASE_URL);
  const schema = "food_test_" + randomUUID().replaceAll("-", "");
  url.searchParams.set("schema", schema);
  Object.assign(process.env, {
    DATABASE_URL: url.href,
    PAYMENTS_ENABLED: "true",
    JWT_SECRET: randomUUID(),
    RAZORPAY_KEY_ID: "test",
    RAZORPAY_KEY_SECRET: randomUUID(),
    RAZORPAY_WEBHOOK_SECRET: randomUUID(),
  });
  const require = createRequire(import.meta.url);
  execFileSync(process.execPath, [
    require.resolve("prisma/build/index.js"),
    "migrate",
    "deploy",
    "--schema",
    path.resolve(import.meta.dirname, "../prisma/schema.prisma"),
  ]);
  const { prisma } = await import("../dist/config/prisma.js");
  const { createApp } = await import("../dist/app.js");
  const { razorpay } = await import("../dist/services/paymentService.js");
  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await prisma.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
    await prisma.$disconnect();
  });
  const base = "http://127.0.0.1:" + server.address().port + "/api";
  async function post(route, body, key, code = 200, headers = {}) {
    const r = await fetch(base + route, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-kiosk-key": key,
        ...headers,
      },
      body: JSON.stringify(body),
    });
    assert.equal(r.status, code, route);
    return code === 204 ? null : r.json();
  }
  await t.test("Setup probe requires a signature on the unchanged body and performs no payment", async () => {
    const health = await (await fetch(base + "/health")).json();
    assert.equal(health.paymentMode, "test");
    const probe = { event: "food_kiosk.setup_check", nonce: randomUUID() };
    const signature = createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
      .update(JSON.stringify(probe)).digest("hex");
    const headers = { "x-razorpay-signature": signature };
    await post("/payments/webhook", { ...probe, nonce: "different" }, "", 401, headers);
    assert.deepEqual(await post("/payments/webhook", probe, "", 200, headers),
      { verified: true, nonce: probe.nonce });
    await post("/payments/create", {}, "", 401);
    assert.equal(await prisma.order.count(), 0);
  });
  const devices = [];
  for (const name of ["Cafe A", "Cafe B"]) {
    const key = randomUUID();
    const tenant = await prisma.restaurant.create({
      data: {
        name,
        kiosks: {
          create: {
            name,
            keyHash: createHash("sha256").update(key).digest("hex"),
          },
        },
        categories: { create: { name: "Food" } },
      },
      include: { categories: true },
    });
    const product = await prisma.menuItem.create({
      data: {
        restaurantId: tenant.id,
        categoryId: tenant.categories[0].id,
        name: "Soup",
        description: "Tomato soup",
        price: 100,
        imageUrl: "/soup.jpg",
      },
    });
    devices.push({ key, product });
  }
  const [a, b] = devices;
  const payload = {
    orderType: "dine_in",
    paymentMethod: "upi",
    items: [{ menuItemId: a.product.id, quantity: 1 }],
  };
  await post("/devices/heartbeat", { issue: "Printer issue" }, a.key);
  await post("/payments/create", payload, a.key, 409);
  await post("/devices/heartbeat", { issue: null }, a.key);
  await post("/devices/heartbeat", { issue: null }, b.key);
  await post("/payments/create", payload, b.key, 404);
  await post(
    "/payments/create",
    { ...payload, paymentMethod: "cash" },
    a.key,
    400,
  );

  // Substitute only the remote gateway. Pricing, signatures, settlement, storage and queue are real.
  await post(
    "/payments/create",
    { ...payload, paymentMethod: "card" },
    a.key,
    400,
  );
  let qr,
    serial = 0;
  let items = [];
  razorpay.qrCode.create = async (data) =>
    (qr = {
      ...data,
      id: "qr_fixture" + ++serial,
      image_url: "https://rzp.io/i/example",
      status: "active",
      payments_count_received: 0,
    });
  razorpay.qrCode.fetchAllPayments = async (id) => {
    assert.equal(id, qr.id);
    return { items };
  };
  razorpay.qrCode.fetch = async () => qr;
  razorpay.qrCode.close = async () => ({
    ...qr,
    status: "closed",
    close_reason: "on_demand",
  });
  const create = () => post("/payments/create", payload, a.key);
  await t.test(
    "Takeaway pricing, coupon release, stock and QR gateway outages",
    async () => {
      const promo = await prisma.promoCode.create({
        data: {
          restaurantId: a.product.restaurantId,
          code: "LUNCH",
          discountType: "PERCENTAGE",
          discountValue: 10,
          minOrder: 150,
          maxUses: 1,
          validFrom: new Date(Date.now() - 60000),
          validTo: new Date(Date.now() + 3600000),
        },
      });
      const usage = async () =>
        (await prisma.promoCode.findUniqueOrThrow({ where: { id: promo.id } }))
          .usedCount;
      const lunch = {
        ...payload,
        orderType: "takeaway",
        items: [{ menuItemId: a.product.id, quantity: 2 }],
      };
      assert.deepEqual(await post("/payments/quote", lunch, a.key), {
        subtotal: 200,
        tax: 0,
        discount: 0,
        packagingCharge: 0,
        total: 200,
      });
      await post(
        "/payments/quote",
        { ...lunch, promoCode: "lunch" },
        a.key,
        400,
      );
      await post(
        "/payments/quote",
        { ...lunch, promoCode: "missing" },
        a.key,
        400,
      );
      await prisma.menuItem.update({
        where: { id: a.product.id },
        data: { isAvailable: false },
      });
      await post("/payments/create", lunch, a.key, 409);
      await prisma.menuItem.update({
        where: { id: a.product.id },
        data: { isAvailable: true },
      });
      const issue = razorpay.qrCode.create;
      razorpay.qrCode.create = async () => {
        throw Error("Simulated Razorpay downtime");
      };
      try {
        await post("/payments/create", lunch, a.key, 502);
        assert.equal(await usage(), 0);
      } finally {
        razorpay.qrCode.create = issue;
      }
      await post("/payments/create", { ...lunch, promoCode: "LUNCH" }, a.key, 400);
      assert.equal(await usage(), 0);
      // A legacy reservation that existed before coupons were removed can still be cancelled.
      const { createOrder } = await import("../dist/services/orderService.js");
      const { issueQr } = await import("../dist/services/upiQr.js");
      const { placeOrderSchema } = await import("../dist/validators/order.js");
      const kiosk = await prisma.kiosk.findFirstOrThrow({ where: { restaurantId: a.product.restaurantId } });
      const legacy = await createOrder(a.product.restaurantId,
        placeOrderSchema.parse({ ...lunch, restaurantId: a.product.restaurantId, promoCode: "LUNCH" }),
        { kioskId: kiosk.id });
      const attempt = await issueQr(legacy);
      assert.equal(attempt.amount, 18000);
      assert.equal(await usage(), 1);
      await post("/payments/create", { ...lunch, promoCode: "LUNCH" }, a.key, 400);
      for (let i = 0; i < 2; i++)
        await post("/payments/qr-cancel", { id: attempt.id }, a.key);
      assert.equal(await usage(), 0);
      assert.equal(
        (await post("/devices/heartbeat", { issue: null }, a.key)).ticket,
        null,
      );
    },
  );
  const cancelled = await create();
  assert.equal(
    (await post("/payments/qr-cancel", { id: cancelled.id }, a.key)).status,
    "closed",
  );
  const expired = await create();
  await prisma.order.update({
    where: { razorpayQrId: expired.id },
    data: { qrExpiresAt: new Date(0) },
  });
  qr.status = "closed";
  assert.equal(
    (await post("/payments/qr-status", { id: expired.id }, a.key)).status,
    "closed",
  );

  const beforeChangedPrice = await prisma.order.count();
  await post("/payments/create", { ...payload, expectedAmount: 9999 }, a.key, 409);
  assert.equal(await prisma.order.count(), beforeChangedPrice);
  const checkout = await post("/payments/create", { ...payload, expectedAmount: 10000 }, a.key);
  assert.equal(checkout.checkoutKeyId, undefined);
  const savedPrice = await prisma.order.findUniqueOrThrow({ where: { razorpayQrId: checkout.id } });
  assert.deepEqual([savedPrice.tax, savedPrice.packagingCharge, savedPrice.total].map(Number), [0,0,100]);

  assert.equal(qr.type, "upi_qr");
  assert.equal(qr.usage, "single_use");
  assert.equal(qr.fixed_amount, true);
  assert.equal(qr.payment_amount, 10000);
  assert.equal(checkout.amount, 10000);
  assert.equal(checkout.imageUrl, qr.image_url);
  assert.ok(checkout.expiresAt > Date.now() + 120000);
  const query = { id: checkout.id };
  const status = () => post("/payments/qr-status", query, a.key);
  await post("/payments/qr-status", query, b.key, 404);
  await post("/payments/qr-status", { ...query, waitForCapture: true }, b.key, 404);
  await post("/payments/qr-cancel", query, b.key, 404);
  const payment = {
    id: "pay_fixture",
    amount: 10000,
    currency: "INR",
    status: "captured",
    method: "upi",
    captured: true,
  };
  for (const wrong of [
    { amount: 100 },
    { method: "card" },
    { currency: "USD" },
    { captured: false },
    { status: "authorized" },
  ]) {
    items = [{ ...payment, ...wrong }];
    assert.equal((await status()).status, "pending");
  }
  assert.equal(
    (await post("/devices/heartbeat", { issue: null }, a.key)).ticket,
    null,
  );
  await t.test("A missing webhook falls back to the QR payments API without treating authorization as capture", async () => {
    items = [{ ...payment, captured: false, status: "authorized" }];
    const reader = razorpay.qrCode.fetchAllPayments;
    let lookups = 0;
    razorpay.qrCode.fetchAllPayments = async (...args) => {
      lookups++;
      return reader(...args);
    };
    try {
      const r = await post("/payments/qr-status", { ...query, waitForCapture: true }, a.key);
      assert.equal(r.status, "pending");
      assert.equal(lookups, 1);
    } finally {
      razorpay.qrCode.fetchAllPayments = reader;
    }
  });
  const event = {
    event: "qr_code.credited",
    payload: {
      qr_code: { entity: { id: checkout.id } },
      payment: { entity: { id: payment.id } },
    },
  };
  const webhookSignature = createHmac(
    "sha256",
    process.env.RAZORPAY_WEBHOOK_SECRET,
  )
    .update(JSON.stringify(event))
    .digest("hex");
  await post("/payments/webhook", event, "", 401, {
    "x-razorpay-signature": "bad",
  });
  // A signed delivery alone cannot mark an unrelated, underpaid or unconfirmed transaction paid.
  items = [{ ...payment, id: "pay_other" }];
  await post("/payments/webhook", event, "", 503, { "x-razorpay-signature": webhookSignature });
  items = [{ ...payment, amount: 1 }];
  await post("/payments/webhook", event, "", 503, { "x-razorpay-signature": webhookSignature });
  items = [];
  assert.equal((await status()).status, "pending");
  const watching = post("/payments/qr-status", { ...query, waitForCapture: true }, a.key);
  await new Promise(resolve => setTimeout(resolve, 125));
  items = [payment];
  for (let attempt = 0; attempt < 2; attempt++)
    await post("/payments/webhook", event, "", 204, {
      "x-razorpay-signature": webhookSignature,
    });
  const delivered = await Promise.race([
    watching,
    new Promise((_, reject) => setTimeout(() => reject(new Error("Missed webhook notification")), 2500).unref()),
  ]);
  assert.equal(delivered.status, "paid");
  const { order } = await status();
  assert.equal(delivered.order.id, order.id);
  assert.equal((await status()).order.id, order.id);
  assert.equal(order.paymentStatus, "paid");
  assert.equal(
    (await post("/devices/heartbeat", { issue: null }, b.key)).ticket,
    null,
  );
  assert.equal(
    (await post("/devices/heartbeat", { issue: null }, a.key)).ticket.id,
    order.id,
  );
  await post("/devices/printed/" + order.id, {}, a.key, 204);
  assert.equal(
    (await post("/devices/heartbeat", { issue: null }, a.key)).ticket,
    null,
  );
  const { signAccessToken } = await import("../dist/middleware/auth.js");
  const tokens = [];
  for (const restaurantId of [
    a.product.restaurantId,
    b.product.restaurantId,
    null,
  ]) {
    const user = await prisma.user.create({
      data: {
        name: "Tester",
        restaurantId,
        email: randomUUID() + "@test.local",
        passwordHash: "unused",
        role: restaurantId ? "ADMIN" : "SUPER_ADMIN",
      },
    });
    tokens.push(signAccessToken({ ...user, role: user.role.toLowerCase() }));
  }
  await t.test("Only a scoped Super Admin can skip preparation to collect a paid order", async () => {
    const restaurantId = a.product.restaurantId;
    const manager = await prisma.user.create({
      data: { name: "Manager", role: "MANAGER", restaurantId, email: randomUUID() + "@test.local", passwordHash: "unused" },
    });
    const managerToken = signAccessToken({ ...manager, role: "manager" });
    const superToken = tokens[2];
    const change = async (token, status, expected, { client = restaurantId, override = true, id = order.id } = {}) => {
      const response = await fetch(base + "/admin/orders/" + id + "/status", {
        method: "PUT",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "x-client-id": client },
        body: JSON.stringify({ status, override }),
      });
      const result = await response.json();
      assert.equal(response.status, expected, result.message);
      return result;
    };

    await change(tokens[0], "collected", 403);
    await change(managerToken, "collected", 409);
    await change(superToken, "collected", 400, { client: "" });
    await change(superToken, "collected", 404, { client: b.product.restaurantId });
    await change(superToken, "collected", 409, { override: false });
    const collected = await change(superToken, "collected", 200);
    assert.equal(collected.order.status, "collected");
    assert.equal(collected.order.paymentStatus, "paid");
    assert.equal(collected.order.total, order.total);
    await change(superToken, "new", 409);
    const saved = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(saved.status, "COLLECTED");
    assert.equal(saved.paymentStatus, "PAID");
    assert.ok(saved.printedAt);
    const log = await prisma.staffActivityLog.findFirstOrThrow({ where: { action: "order.status_update" } });
    assert.deepEqual(log.meta, { orderId: order.id, from: "new", to: "collected", override: true });

    const pending = await prisma.order.create({ data: {
      restaurantId, tokenNumber: 5001, orderType: "TAKEAWAY", subtotal: 100, tax: 0, total: 100, paymentMethod: "UPI",
    } });
    const rejected = await change(superToken, "collected", 409, { id: pending.id });
    assert.equal(rejected.message, "Payment required");
    const second = { id: pending.id };
    await prisma.order.update({ where: second, data: { paymentStatus: "PAID" } });
    await change(managerToken, "preparing", 200, second);
    await change(managerToken, "collected", 409, second);
    await change(superToken, "collected", 200, second);
    await change(superToken, "cancelled", 409, second);
  });
  await t.test(
    "Super Admin can create missing client logins and reset only the selected client's admin",
    async () => {
      const headers = { Authorization: "Bearer " + tokens[2] };
      const client = await prisma.restaurant.create({
        data: { name: "Existing cafe" },
      });
      const admin = {
        name: "Cafe manager",
        email: "cafe.owner@example.invalid",
        password: randomUUID(),
      };
      const edit = async (id, changes, status, token = tokens[2]) => {
        const result = await fetch(base + "/super-admin/restaurants/" + id, {
          method: "PUT",
          headers: {
            Authorization: "Bearer " + token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(changes),
        });
        assert.equal(result.status, status);
        const data = await result.json();
        assert(!JSON.stringify(data).includes("passwordHash"));
        return data;
      };
      const login = (password, status = 200) =>
        post(
          "/auth/login",
          { email: admin.email.toUpperCase(), password },
          "",
          status,
        );
      const me = async (token) =>
        (
          await fetch(base + "/auth/me", {
            headers: { Authorization: "Bearer " + token },
          })
        ).status;
      await edit(client.id, { admin }, 403, tokens[0]);
      await edit(client.id, { admin: { ...admin, password: undefined } }, 400);
      await edit(client.id, { admin: { ...admin, password: "     x" } }, 400);
      await edit(
        client.id,
        { admin: { ...admin, password: "é".repeat(37) } },
        400,
      );
      assert.equal((await edit(client.id, { admin }, 200)).passwordSaved, true);
      const first = await login(admin.password);
      assert.equal(first.user.role, "admin");
      assert.equal(first.user.restaurantId, client.id);
      await edit(
        client.id,
        { admin: { ...admin, email: "other@example.invalid" } },
        409,
      );
      const account = {
        id: first.user.id,
        name: admin.name,
        email: admin.email,
      };
      await edit(client.id, { name: "Rebranded cafe", admin: account }, 200);
      assert.equal(await me(first.token), 200);
      const newPassword = randomUUID();
      const reset = { admin: { id: account.id, password: newPassword } };
      await edit(a.product.restaurantId, reset, 404);
      assert.equal(await me(first.token), 200);
      assert.equal((await edit(client.id, reset, 200)).passwordSaved, true);
      assert.equal(await me(first.token), 401);
      await login(admin.password, 401);
      assert.equal((await login(newPassword)).user.id, account.id);
      const userCount = await prisma.user.count({
        where: { restaurantId: client.id },
      });
      assert.equal(userCount, 1);
      const restaurant = (
        await post(
          "/super-admin/restaurants",
          {
            restaurant: { name: "New cafe" },
            admin: { ...admin, email: "second@example.invalid" },
          },
          "",
          201,
          headers,
        )
      ).restaurant;
      assert.equal(restaurant.users[0].email, "second@example.invalid");
      assert(!JSON.stringify(restaurant).includes("passwordHash"));
      await edit(
        client.id,
        {
          name: "Do not save",
          admin: { ...account, email: restaurant.users[0].email },
        },
        409,
      );
      assert.equal(
        (
          await prisma.restaurant.findUniqueOrThrow({
            where: { id: client.id },
          })
        ).name,
        "Rebranded cafe",
      );
      await edit(
        client.id,
        { isActive: false, sessionSeconds: 120, kioskHeading: "Garden" },
        200,
      );
      const suspended = await edit(
        client.id,
        { admin: { ...account, password: admin.password } },
        200,
      );
      assert.equal(suspended.restaurant.isActive, false);
      assert.equal(suspended.restaurant.sessionSeconds, 120);
      assert.equal(suspended.restaurant.kioskHeading, "Garden");
      await login(admin.password, 403);
    },
  );
  await prisma.order.update({
    where: { id: order.id },
    data: { createdAt: new Date("2026-03-31T18:30:00Z") },
  });
  async function report(index, params = "", status = 200) {
    const r = await fetch(
      base + "/reports?from=2026-04-01&to=2026-04-01" + params,
      { headers: { Authorization: "Bearer " + tokens[index] } },
    );
    const result = await r.json();
    assert.equal(r.status, status, JSON.stringify(result));
    return result;
  }
  const daily = await report(0, "&q=pay_fixture");
  const command = "/devices/" + daily.kiosks[0].id + "/check-update";
  await post(command, {}, "", 403, { Authorization: "Bearer " + tokens[0] });
  await post(command, {}, "", 204, { Authorization: "Bearer " + tokens[2] });
  const version = {
    issue: null,
    agentVersion: "1.0.0",
    updateStatus: "Current",
  };
  assert.equal(
    (await post("/devices/heartbeat", version, b.key)).checkForUpdate,
    false,
  );
  assert.equal(
    (await post("/devices/heartbeat", version, a.key)).checkForUpdate,
    true,
  );
  assert.equal(
    (await post("/devices/heartbeat", version, a.key)).checkForUpdate,
    false,
  );
  assert.equal(daily.summary.revenue, 100);
  assert.equal((await report(0, "&method=UPI")).count, 1);
  assert.equal((await report(0, "&method=CARD")).count, 0);
  assert.equal(daily.rows[0].IST, "2026-04-01 00:00:00");
  assert.equal((await report(1)).count, 0);
  await report(1, "&clientId=" + a.product.restaurantId, 403);
  await report(1, "&kioskId=" + daily.kiosks[0].id, 403);
  assert.equal((await report(2, "&view=dishes&download=1")).rows[0].Gross, 100);
  assert.equal((await report(2, "&view=analytics")).trend[0].value, 100);
  assert.equal(
    (await report(2, "&clientId=" + b.product.restaurantId)).count,
    0,
  );
  items = [];
  const polled = await create();
  items = [{ ...payment, id: "pay_poll" }];
  const confirmation = await post(
    "/payments/qr-status",
    { id: polled.id },
    a.key,
  );
  assert.equal(confirmation.status, "paid");
  assert.equal(confirmation.order.paymentMethod, "upi");
  await t.test("A client manages its own catalog without changing another client's menu or order history", async () => {
    async function write(path, method, body, expected = 200, account = 0) {
      const response = await fetch(base + "/admin/" + path, {
        method,
        headers: {
          Authorization: "Bearer " + tokens[account],
          "x-client-id": b.product.restaurantId,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(body)
      });
      assert.equal(response.status, expected, method + " " + path);
      if (expected !== 204) return response.json();
    }
    const {category} = await write("menu/categories", "POST", {name:"Wraps"}, 201);
    assert.equal(category.restaurantId, a.product.restaurantId);
    const input = {
      categoryId: category.id, name: "Paneer wrap", price: 110.5, isVeg: true,
      imageUrl: "https://example.com/wrap.jpg", allergens:["Milk"],
      variants: [{label:"Regular",priceDelta:0}], addons:[{label:"Cheese",price:10}]
    };
    const {item} = await write("menu/items","POST",input,201);
    const path = "menu/items/"+item.id;
    const cat = "menu/categories/"+category.id;
    await write(path,"PUT",{price:1},404,1);
    await write(path,"DELETE",undefined,404,1);
    await write(cat,"PUT",{name:"Another client"},404,1);
    await write(path,"PUT",{categoryId:b.product.categoryId},404);
    await write(path,"PUT",{imageUrl:"data:text/html,hello"},400);
    await write(path,"PUT",{price:0},400);
    await write("staff","POST",{},403);
    await write("menu/items/"+a.product.id,"DELETE",undefined,409);
    await write(cat,"DELETE",undefined,409);
    const photo = Buffer.from("/9j/4AAQSkZJRgABAQEASABIAAD/2wBDACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIP/Z","base64");
    await write(path,"PUT",{price:129.95,imageUrl:"data:image/jpeg;base64,"+photo.toString("base64")});
    await write(path,"PUT",{isAvailable:false});
    const getMenu = async () => (await (await fetch(base+"/menu/items?restaurantId="+a.product.restaurantId)).json()).items;
    const product = (await getMenu()).find(row=>row.id===item.id);
    assert.equal(product.price,129.95);
    assert.equal(product.isAvailable,false);
    assert.deepEqual(product.allergens,["Milk"]);
    assert.equal(product.variants.length,1);
    assert.equal(product.addons.length,1);
    const image = await fetch(base+product.imageUrl);
    assert.equal(image.headers.get("content-type"),"image/jpeg");
    assert.deepEqual(Buffer.from(await image.arrayBuffer()),photo);
    assert.equal((await fetch(base+product.imageUrl.replace(a.product.restaurantId,b.product.restaurantId))).status,404);
    await write(cat,"PUT",{isActive:false});
    assert.ok(!(await getMenu()).some(row=>row.id===item.id));
    await write(path,"PUT",{imageUrl:input.imageUrl});
    assert.equal((await fetch(base+product.imageUrl)).status,404);
    await write(path,"DELETE",undefined,204);
    await write(cat,"DELETE",undefined,204);
  });
  async function notify(event, entity, code = 204, orderId) {
    const body = { event, payload: {
      payment: { entity },
      ...(orderId ? { order: { entity: { id: orderId } } } : {}),
    }};
    const signature = createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
      .update(JSON.stringify(body)).digest("hex");
    return post("/payments/webhook", body, "", code, { "x-razorpay-signature": signature });
  }

  await t.test("Direct QR capture without order ID or qr_code.credited wakes only the matching order", async () => {
    await post("/devices/heartbeat", { issue: null }, a.key);
    const { id } = await create();
    const capture = { ...payment, id:"pay_direct", order_id:null };
    const failed = { ...capture, id:"pay_failed", captured:false, status:"failed" };
    const current = () => prisma.order.findUniqueOrThrow({where:{razorpayQrId:id}});
    const mapping = async ({payment_id}) => {
      assert.ok([capture.id,failed.id].includes(payment_id));
      return {items:[{id}]};
    };
    items = [failed];
    razorpay.qrCode.all = mapping;
    await notify("payment.failed",failed);
    assert.equal((await current()).paymentStatus,"PENDING");
    razorpay.qrCode.all = async () => { throw Error("gateway unavailable") };
    await notify("payment.captured",capture,503);
    for (const matches of [[],[{id:"qr_foreign"}],[{id},{id:"qr_other"}]]) {
      razorpay.qrCode.all = async () => ({items:matches});
      await notify("payment.captured",{...capture,notes:{food_order:String((await current()).id)}});
    }
    razorpay.qrCode.all = mapping;
    for (const invalid of [{...capture,id:"pay_someoneElse"},{...capture,amount:1},{...capture,captured:false}]) {
      items = [invalid];
      await notify("payment.captured",capture,503);
      assert.equal((await current()).paymentStatus,"PENDING");
    }
    items = [];
    const listening = post("/payments/qr-status",{id,waitForCapture:true},a.key);
    await new Promise(resolve=>setTimeout(resolve,100));
    items = [capture];
    await notify("payment.captured",capture);
    const result=await Promise.race([
      listening,
      new Promise((_,reject)=>setTimeout(()=>reject(Error("Missing direct capture")),2500).unref()),
    ]);
    assert.equal(result.status,"paid");
    assert.equal(result.order.id,(await current()).id);
    await notify("payment.captured",capture);
    await notify("payment.failed",failed);
    assert.equal((await current()).paymentStatus,"PAID");
    assert.equal((await current()).razorpayPaymentId,capture.id);
    assert.equal(await prisma.order.count({where:{razorpayPaymentId:capture.id}}),1);
  });

  await t.test("order.paid verifies a legacy checkout and ignores repeated captures or later failures", async () => {
    const {id}=await create();
    const orderId="order_checkout";
    const row=await prisma.order.update({
      where:{razorpayQrId:id},data:{razorpayQrId:null,razorpayOrderId:orderId,qrExpiresAt:null},
    });
    const entity={...payment,id:"pay_checkout",order_id:orderId};
    let calls=0;
    razorpay.payments.fetch=async pid=>{
      calls++;
      assert.equal(pid,entity.id);
      return {...entity,amount:calls===1 ? 1 : entity.amount};
    };
    await notify("payment.failed",{...entity,status:"failed",captured:false});
    await notify("order.paid",entity,400,"order_another");
    await notify("order.paid",entity,409,orderId);
    assert.equal((await prisma.order.findUniqueOrThrow({where:{id:row.id}})).paymentStatus,"PENDING");
    await notify("order.paid",entity,204,orderId);
    await notify("payment.captured",entity);
    await notify("payment.failed",{...entity,status:"failed",captured:false});
    assert.equal(calls,2);
    const result=await prisma.order.findUniqueOrThrow({where:{id:row.id}});
    assert.equal(result.paymentStatus,"PAID");
    assert.equal(result.razorpayPaymentId,entity.id);
  });
  await t.test("Simultaneous checkouts reserve distinct tokens", async () => {
    const pending = await Promise.all([create(), create(), create()]);
    const orders = await prisma.order.findMany({
      where: { razorpayQrId: { in: pending.map(qr => qr.id) } },
      select: { tokenNumber: true },
    });
    assert.equal(new Set(orders.map(o => o.tokenNumber)).size, pending.length);
  });

  await t.test("Kiosk health distinguishes disabled, missing check-in, offline and printer faults", async () => {
    const id = daily.kiosks[0].id;
    const status = async () => {
      const response = await fetch(base + "/devices", {
        headers: { Authorization: "Bearer " + tokens[0] },
      });
      assert.equal(response.status, 200);
      return (await response.json()).devices.find(d => d.id === id).status;
    };
    const set = data => prisma.kiosk.update({ where: { id }, data });
    await set({ lastSeen: null });
    assert.equal(await status(), "No check-in");
    await post("/devices/heartbeat", { issue: "Printer issue" }, a.key);
    assert.equal(await status(), "Printer issue");
    await set({ lastSeen: new Date(Date.now() - 61000) });
    assert.equal(await status(), "Offline");
    await set({ enabled: false });
    assert.equal(await status(), "Disabled");
    await set({ enabled: true });
    await post("/devices/heartbeat", { issue: null }, a.key);
    assert.equal(await status(), "Online");
  });

  await t.test("Report and analytics agree on IST boundaries, kiosk IDs and paid amounts", async () => {
    const restaurantId = a.product.restaurantId;
    const kiosk = daily.kiosks[0];
    const other = await prisma.kiosk.create({
      data: { restaurantId, name: kiosk.name, keyHash: randomUUID() },
    });
    const makeOrder = async (time, paymentStatus, kioskId = kiosk.id) => {
      await prisma.order.create({data:{
        restaurantId, kioskId, paymentStatus, paymentMethod: "CASH",
        orderType: "DINE_IN", tokenNumber: 42, subtotal: 21, tax: 1.05,
        total: 22.05, createdAt: new Date(time),
        items: {create: {menuItemId:a.product.id,quantity:2,unitPrice:10.5,customisations:{}}},
      }});
    };
    await makeOrder("2024-03-31T18:29:59.999Z","PAID");
    await makeOrder("2024-03-31T18:30:00.000Z","PAID");
    await makeOrder("2024-08-31T18:30:00.000Z","PENDING");
    await makeOrder("2024-09-01T00:00:00.000Z","REFUNDED");
    await makeOrder("2024-11-01T00:00:00.000Z","FAILED");
    await makeOrder("2025-03-31T18:29:59.999Z","PAID");
    await makeOrder("2025-03-31T18:29:59.999Z","PAID",other.id);
    await makeOrder("2025-03-31T18:30:00.000Z","PAID");
    const query = async (view,filter="&kioskId="+kiosk.id) => {
      const r=await fetch(base+"/reports?from=2024-04-01&to=2025-03-31&method=CASH&view="+view+filter,
        {headers:{Authorization:"Bearer "+tokens[0]}});
      assert.equal(r.status,200);
      return r.json();
    };
    const report=await query("transactions");
    const charts=await query("analytics");
    assert.equal(report.count,2);
    assert.equal(report.summary.revenue,44.1);
    assert.equal(charts.summary.revenue,report.summary.revenue);
    assert.deepEqual(charts.trend,[{name:"2024-04",value:22.05},{name:"2025-03",value:22.05}]);
    assert.equal(charts.summary.gross,42);
    assert.equal(charts.summary.units,4);
    assert.equal((await query("dishes")).rows[0].Gross,42);
    assert.equal((await query("payments")).count,5);
    assert.equal((await query("analytics","")).fleet.length,2);
    assert.equal((await query("transactions","&q=kiosk-"+String(kiosk.number).padStart(2,"0"))).count,2);
  });
  await t.test("One-use activation, client branding, assigned menu and checkout isolation", async()=>{
    const headers={Authorization:"Bearer "+tokens[2]};
    const restaurantId=a.product.restaurantId;
    const project=await post("/super-admin/projects",{restaurantId,name:"Station"},"",201,headers);
    const input={restaurantId,projectId:project.id,name:"Express",kioskCode:"desk-12",passcode:"0123456789",
      allProducts:false,productIds:[a.product.id]};
    const scoped=async (path,method,body,index,expected)=>{
      const r=await fetch(base+path,{method,headers:{Authorization:"Bearer "+tokens[index],"Content-Type":"application/json"},body:JSON.stringify(body)});
      assert.equal(r.status,expected,path);
      return expected===204 ? null : r.json();
    };
    await post("/devices",{...input,productIds:[b.product.id]},"",400,headers);
    for (const invalid of [{ kioskCode: "" }, { passcode: "123" }, { passcode: undefined }, { passcode: "123456789A" }])
      await post("/devices", { ...input, ...invalid }, "", 400, headers);
    const setup=await post("/devices/register",input,"",201,headers);
    await post("/devices/register",input,"",409,headers);
    const {kioskCode,id}=setup;
    const {passcode}=input;
    assert.equal(setup.passcode, undefined);
    assert.equal(kioskCode,"DESK-12");
    assert.ok(!setup.key && !setup.setupHash);
    await post("/devices/pair",{kioskCode,passcode:"0000000000"},"",403);
    const {key}=await post("/devices/pair",{kioskCode,passcode},"");
    assert.match(key,/^[a-f0-9]{64}$/);
    await post("/devices/resume",{kioskCode},"",401);
    await post("/devices/resume",{kioskCode},b.key,403);
    await post("/devices/resume",{kioskCode:"WRONG-ID"},key,403);
    assert.deepEqual(await post("/devices/resume",{kioskCode},key),{resumed:true,kioskCode});
    await post("/devices/pair",{kioskCode,passcode},"",403);
    const heartbeat=await post("/devices/heartbeat",{issue:null},key);
    assert.equal(heartbeat.kioskId,id);
    const listed=await scoped("/devices","GET",undefined,0,200);
    assert.ok(!JSON.stringify(listed).includes(passcode));
    assert.ok(!JSON.stringify(listed).includes("setupHash"));
    const path="/devices/"+id;
    await scoped(path,"PATCH",{name:"Other restaurant"},1,403);
    await scoped(path,"PATCH",{enabled:false},0,403);
    await scoped(path,"PATCH",{name:"Pickup",allProducts:false,productIds:[]},0,204);
    const display={name:"Test shop",kioskHeading:"Counter",kioskDescription:"Order here",logoUrl:"https://example.org/logo.webp",idleMediaMode:"images",
      idleImageUrls:["https://example.org/special.webp"],sessionSeconds:90,idleTimeoutSeconds:15};
    await scoped("/devices/display","PUT",{...display,logoUrl:"javascript:invalid"},0,400);
    await scoped("/devices/display","PUT",{...display,idleVideoUrl:"malformed"},0,400);
    await scoped("/devices/display","PUT",{...display,sessionSeconds:2},0,400);
    const image="data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";
    const uploaded=await scoped("/devices/images","POST",{image},0,201);
    const img=await fetch(base+uploaded.url);
    assert.equal(img.headers.get("content-type"),"image/webp");
    assert.equal(Buffer.from(await img.arrayBuffer()).toString("base64"),image.split(",")[1]);
    display.logoUrl=uploaded.url;
    await scoped("/devices/display","PUT",display,0,204);
    assert.equal((await scoped("/admin/settings","GET",undefined,0,200)).settings.kioskIdleTimeoutSeconds,90);
    const menu="/menu/items?restaurantId="+restaurantId+"&kioskId="+id;
    const brand=(await scoped(menu.replace("items","categories"),"GET",undefined,0,200)).brand;
    assert.deepEqual([brand.name,brand.kioskName,brand.sessionSeconds,brand.logoUrl],["Test shop","Pickup",90,display.logoUrl]);
    assert.equal((await scoped(menu,"GET",undefined,0,200)).items.length,0);
    await scoped(menu.replace(restaurantId,b.product.restaurantId),"GET",undefined,0,404);
    await post("/payments/quote",payload,key,409);
    await post("/payments/create",payload,key,409);
    await scoped(path,"PATCH",{allProducts:false,productIds:[a.product.id]},0,204);
    assert.deepEqual((await scoped(menu,"GET",undefined,0,200)).items.map(i=>i.id),[a.product.id]);
    const reissue={kioskCode:"DESK-13",passcode:"0123456788"};
    await scoped(path+"/setup","POST",reissue,0,403);
    await post(path+"/setup",reissue,"",409,headers);
    await post("/devices/heartbeat",{issue:null},key);
    await prisma.kiosk.update({where:{id},data:{lastSeen:null}});
    const reset=await post(path+"/setup",reissue,"",200,headers);
    assert.equal(reset.kioskCode,reissue.kioskCode);
    assert.ok(!reset.passcode && !reset.key && !reset.setupHash);
    await post("/devices/heartbeat",{issue:null},key,403);
    await post("/devices/resume",{kioskCode},key,403);
    await prisma.kiosk.update({where:{id},data:{setupExpires:new Date(0)}});
    await post("/devices/pair",reissue,"",403);
    const fresh={...reissue,passcode:"9876543210"};
    await post(path+"/setup",fresh,"",200,headers);
    await post("/devices/pair",reissue,"",403);
    const renewed=await post("/devices/pair",fresh,"");
    await post("/devices/pair",fresh,"",403);
    await post("/devices/heartbeat",{issue:null},renewed.key);
    await scoped(path, "PATCH", {enabled:false}, 2, 204);
    await post("/devices/resume",{kioskCode:fresh.kioskCode},renewed.key,403);
    await post(path+"/setup",fresh,"",409,headers);
    await scoped(path, "PATCH", {enabled:true}, 2, 204);
    await prisma.kiosk.update({where:{id},data:{lastSeen:new Date(Date.now()-60000)}});
    // The same ID and digits can be reissued without replacing the kiosk or its menu.
    await post(path+"/setup",fresh,"",200,headers);
    await post("/devices/resume",{kioskCode:fresh.kioskCode},renewed.key,403);
    await prisma.kiosk.update({where:{id},data:{setupExpires:new Date(0)}});
    await post("/devices/pair",fresh,"",403);
    await post(path+"/setup",fresh,"",200,headers);
    const again=await post("/devices/pair",fresh,"");
    assert.notEqual(again.key,renewed.key);
    assert.equal((await post("/devices/heartbeat",{issue:null},again.key)).kioskId,id);
    assert.deepEqual((await scoped(menu,"GET",undefined,0,200)).items.map(i=>i.id),[a.product.id]);
    await post("/devices/pair",fresh,"",403);
  });
  await t.test("Project isolation, suspension and signed update checks", async()=>{
    const headers={Authorization:"Bearer "+tokens[2],"Content-Type":"application/json"};
    const restaurantId=a.product.restaurantId;
    const data={restaurantId,name:"North"};
    await post("/super-admin/projects",data,"",403,{Authorization:"Bearer "+tokens[0]});
    const project=await post("/super-admin/projects",data,"",201,headers);
    const device={...data,projectId:project.id,kioskCode:"NORTH-ONE",passcode:"1234567890"};
    await post("/devices",data,"",400,headers);
    await post("/devices",{...device,restaurantId:b.product.restaurantId},"",400,headers);
    const registration=await post("/devices",device,"",201,headers);
    const paired={...registration,...await post("/devices/pair",device,"")};
    await post("/devices/heartbeat",version,paired.key);
    const url=base+"/super-admin/projects/"+project.id;
    assert.equal((await fetch(url,{method:"DELETE",headers})).status,409);
    for(const isActive of [false,true]){
      assert.equal((await fetch(url,{method:"PUT",headers,body:JSON.stringify({name:"West",isActive})})).status,200);
      await post("/devices/heartbeat",version,paired.key,isActive?200:403);
    }
    const {generateKeyPairSync,sign}=await import("node:crypto");
    const {privateKey,publicKey}=generateKeyPairSync("ed25519");
    process.env.FOOD_RELEASE_PUBLIC_KEY=publicKey.export({type:"spki",format:"der"}).toString("base64");
    const signature=sign(null,Buffer.from("food-kiosk:1.2.3"),privateKey).toString("base64");
    const ids=[paired.id];
    await post("/devices/updates",{ids,release:{version:"1.2.4",signature}},"",400,headers);
    await post("/devices/updates",{ids,release:{version:"1.2.3",signature}},"",204,headers);
    assert.equal((await post("/devices/heartbeat",version,paired.key)).checkForUpdate,true);
    await post("/devices/heartbeat",{...version,agentVersion:"1.2.3"},paired.key);
    const history=await (await fetch(base+"/devices/updates",{headers})).json();
    assert.equal(history.history[0].status,"Version reported");
    await post("/devices/rc/publish",{ids,release:{version:"1.2.3"}},"",400,headers);
    if(process.env.TEST_RC_FILE){
      const release=JSON.parse((await import("node:fs")).readFileSync(process.env.TEST_RC_FILE,"utf8"));
      const rc=require("../dist/services/rc-protocol.cjs");
      const info=rc.validate(release);
      const identity={version:info.from,hash:info.baseHash};
      const publish=(body={ids,release},status=204)=>post("/devices/rc/publish",body,"",status,headers);
      const beat=(agentVersion,key=paired.key)=>post("/devices/heartbeat",{agentVersion,issue:null,updateStatus:"Current"},key);
      const poll=(report,identityOverride=identity,key=paired.key)=>post("/devices/rc/poll",{...identityOverride,report},key);
      await post("/devices/rc/publish",{ids,release},"",403,{Authorization:"Bearer "+tokens[0]});
      await publish({ids,release:{...release,notes:"modified"}},400);
      await publish(undefined,409);
      await beat(info.from);
      await poll();
      await publish();
      await publish(undefined,409);
      await beat(info.from,b.key);
      assert.equal((await poll(undefined,identity,b.key)).offer,null);
      const {offer}=await poll();
      assert.deepEqual(offer.release,release);
      const id=offer.id;
      const control=(action,status=204)=>post("/devices/rc/control",{id,action},"",status,headers);
      const claim=async(key=paired.key)=>(await post("/devices/rc/claim",{id,...identity},key)).granted;
      assert.equal(await claim(),false);
      await poll({id,status:"Ready"});
      assert.equal(await claim(b.key),false);
      await control("pause");
      assert.equal((await poll()).offer,null);
      assert.equal(await claim(),false);
      await control("resume");
      await poll({id,status:"Ready"});
      const order=await prisma.order.create({data:{restaurantId,kioskId:paired.id,tokenNumber:95187,orderType:"DINE_IN",subtotal:100,tax:0,total:100,paymentMethod:"UPI"}});
      assert.equal(await claim(),false);
      await prisma.order.update({where:{id:order.id},data:{paymentStatus:"PAID"}});
      assert.equal(await claim(),false);
      await post("/devices/printed/"+order.id,{},paired.key,204);
      assert.equal(await claim(),true);
      assert.equal(await claim(),false);
      await control("pause",409);
      await poll({id,status:"Deferred"});
      assert.equal(await claim(),true);
      await poll({id,status:"Rolled back"});
      assert.equal((await prisma.updateCheck.findUnique({where:{id}})).status,"Rolled back");
      await publish();
      const next=(await poll()).offer;
      await poll({id:next.id,status:"Ready"});
      assert((await post("/devices/rc/claim",{id:next.id,...identity},paired.key)).granted);
      await beat(info.version);
      await poll({id:next.id,status:"Installed"},{version:info.version,hash:info.hash});
      const result=await (await fetch(base+"/devices/updates",{headers})).json();
      assert.equal(result.history.find(r=>r.id===next.id).status,"Installed");
      assert.equal(JSON.stringify(result).includes("main.cjs"),false);
      await publish(undefined,409);
    }
    assert.equal((await fetch(base+"/devices/"+paired.id,{method:"DELETE",headers})).status,409);
  });
  await t.test("No new Checkout forms, but previously issued orders can still settle", async () => {
    const { env } = await import("../dist/config/env.js");
    const key = randomUUID();
    const restaurant = await prisma.restaurant.create({
      data: {
        name: "Checkout kiosk",
        kiosks: { create: { name: "Cashless", keyHash: createHash("sha256").update(key).digest("hex") } },
        categories: { create: { name: "Food" } },
      }, include: { categories: true },
    });
    const product = await prisma.menuItem.create({ data: {
      name: "Cheese toast", price: 100, description: "", imageUrl: "/toast.jpg",
      categoryId: restaurant.categories[0].id, restaurantId: restaurant.id,
    }});
    env.RAZORPAY_FLOW = "checkout_qr";
    const input = { ...payload, items: [{ menuItemId: product.id, quantity: 1 }] };
    let created = 0;
    const order = async () => {
      const id = "order_Food" + ++created;
      const device = await prisma.kiosk.findFirstOrThrow({where:{restaurantId:restaurant.id}});
      await prisma.order.create({data:{
        restaurantId: restaurant.id, kioskId:device.id, tokenNumber:created,
        orderType:"DINE_IN", subtotal:100, tax:0, total:100, paymentMethod:"UPI",
        razorpayOrderId:id, qrExpiresAt:new Date(Date.now()+180000),
      }});
      return {id};
    };
    const ticket = async () => (await post("/devices/heartbeat", {issue:null}, key)).ticket;
    const state = (id, action = "qr-status") => post("/payments/" + action, { id }, key);
    const capture = (id) => ({ ...payment, order_id: id, id: "pay_" + id });
    let list = [];
    razorpay.orders.fetchPayments = async () => ({ items: list });
    assert.equal(await ticket(), null);
    await post("/payments/create", input, key, 503);
    await post("/payments/create", {...input,checkoutQr:true}, key, 503);
    assert.equal(await prisma.order.count({where:{restaurantId:restaurant.id}}),0);
    const { id } = await order();
    for (const route of ["qr-status", "qr-cancel"])
      await post("/payments/" + route, { id }, b.key, 404);
    const paid = capture(id);
    list = [{...paid, captured:false, status:"authorized"}];
    assert.equal((await state(id)).status, "pending");
    for (const wrong of [{method:"card"},{currency:"USD"},{amount:1},{order_id:"order_other"},{captured:false}]) {
      razorpay.payments.fetch = async () => ({...paid,...wrong});
      await notify("payment.captured", paid, 409);
    }
    assert.equal(await ticket(), null);
    const waiting = post("/payments/qr-status", {id,waitForCapture:true},key);
    await new Promise(r => setTimeout(r,120));
    razorpay.payments.fetch = async () => paid;
    await Promise.all([notify("order.paid",paid,204,id), notify("payment.captured",paid)]);
    const result = await waiting;
    assert.equal(result.status, "paid");
    assert.equal((await ticket()).id, result.order.id);
    await post("/devices/printed/" + result.order.id, {}, key, 204);
    await notify("payment.captured",paid);
    assert.equal(await ticket(), null);

    const next = await order();
    list = [capture(next.id)];
    const fallback = await state(next.id);
    assert.equal(fallback.status, "paid");
    await post("/devices/printed/" + fallback.order.id, {}, key, 204);
    const abandoned = await order();
    list = [{ ...capture(abandoned.id), captured: false, status: "created" }];
    assert.equal((await state(abandoned.id, "qr-cancel")).status, "pending");
    await prisma.order.update({
      where: { razorpayOrderId: abandoned.id },
      data: { qrExpiresAt: new Date(Date.now() - 20000) },
    });
    list[0].status = "authorized";
    assert.equal((await state(abandoned.id)).status, "pending");
    list[0].status = "created";
    assert.equal((await state(abandoned.id)).status, "closed");
    assert.equal(await ticket(), null);
    const cancel = await order();
    list = [];
    assert.equal((await state(cancel.id,"qr-cancel")).status, "closed");
    assert.equal(await ticket(), null);
    const late = capture(cancel.id);
    razorpay.payments.fetch = async () => late;
    await notify("payment.captured", late);
    assert.equal((await ticket()).id, (await state(cancel.id)).order.id);
    const pending = await order();
    const proof = { razorpay_order_id: pending.id, razorpay_payment_id: "pay_good",
      razorpay_signature: createHmac("sha256",env.RAZORPAY_KEY_SECRET).update(pending.id + "|pay_good").digest("hex") };
    await post("/payments/verify",{...proof,razorpay_signature:"bad"},key,400);
    await post("/payments/verify",proof,b.key,404);
    razorpay.payments.fetch = async () => ({...capture(pending.id),id:"pay_good"});
    assert.equal((await post("/payments/verify",proof,key)).order.paymentStatus,"paid");
    env.RAZORPAY_FLOW = "direct_qr";
  });
});

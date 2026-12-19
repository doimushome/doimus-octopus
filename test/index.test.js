"use strict";

const test = require("node:test");
const assert = require("node:assert");

const plugin = require("../src/index");

function makeFakeApi() {
  const logs = [];
  const updates = [];
  return {
    logs,
    updates,
    log(level, msg) {
      logs.push({ level, msg });
    },
    getConfig() {
      return {};
    },
    onAction() {
      return () => {};
    },
    registerDevice(device) {
      this.registered = device;
    },
    updateDeviceState(id, state) {
      updates.push({ id, state });
    },
  };
}

// One fake client for every test: the defaults below plus whatever the test
// overrides — `accountNumberError` (a thrown auth failure), `supply`,
// `measurements` (latest readings), `monthReadings` (the month window) or a
// full `getMeasurements` replacement.
function fakeClientFactory(overrides = {}) {
  return function factory(market, email, password) {
    return {
      setLogger() {},
      async getAccountNumber() {
        if (overrides.accountNumberError) throw overrides.accountNumberError;
        return overrides.accountNumber || "ACC-1";
      },
      async getSupplyPoint(accountNumber) {
        return (
          overrides.supply || {
            propertyId: "prop-1",
            pod: "IT0000000012345",
            productName: "Tariffa",
            tariffPricePerKwh: 0.25,
          }
        );
      },
      async getLatestBill() {
        if (overrides.latestBillError) throw overrides.latestBillError;
        return overrides.latestBill || null;
      },
      async getMeasurements(propertyId, pod, opts = {}) {
        if (overrides.getMeasurements) {
          return overrides.getMeasurements(propertyId, pod, opts);
        }
        if (opts.last != null) {
          return (
            overrides.measurements || [
              { value: 100.0, unit: "kWh", readAt: "2026-07-01T00:00:00Z", source: "SMART_METER" },
              { value: 100.5, unit: "kWh", readAt: "2026-08-01T00:00:00Z", source: "SMART_METER" },
            ]
          );
        }
        if (overrides.monthReadings) {
          return overrides.monthReadings(propertyId, pod, opts);
        }
        return [
          { value: 100.5, unit: "kWh", readAt: "2026-08-01T00:00:00Z", source: "SMART_METER" },
          { value: 110.0, unit: "kWh", readAt: "2026-08-13T00:00:00Z", source: "SMART_METER" },
        ];
      },
    };
  };
}

test("start registers a meter device and polls", async () => {
  const api = makeFakeApi();
  plugin.__setClientFactory(fakeClientFactory());

  await plugin.start({ market: "it", email: "a@b.c", password: "pwd" }, api);

  assert.ok(api.registered, "device was registered");
  assert.strictEqual(api.registered.type, "meter");
  assert.ok(api.registered.capabilities.includes("energy"));

  // The initial poll runs immediately (startPolling → pollOnce).
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(api.updates.length >= 1, "expected at least one state update");

  const last = api.updates[api.updates.length - 1];
  assert.strictEqual(last.id, "octopus-energy");
  assert.strictEqual(last.state.energy, 100.5);
  assert.strictEqual(last.state.tariff_price_per_kwh, 0.25);

  plugin.stop();
});

test("start with a captured token only registers and polls", async () => {
  const api = makeFakeApi();
  let capturedToken = null;
  plugin.__setClientFactory((market, email, password, token) => {
    capturedToken = token;
    return fakeClientFactory()(market, email, password);
  });

  await plugin.start({ market: "it", token: "captured-token" }, api);
  await new Promise((r) => setTimeout(r, 50));

  assert.strictEqual(capturedToken, "captured-token");
  assert.ok(api.registered, "device was registered");
  assert.ok(api.updates.length >= 1, "expected a state update");
  plugin.stop();
});

test("missing required config logs error and does not poll", async () => {
  const api = makeFakeApi();
  plugin.__setClientFactory(fakeClientFactory());

  await plugin.start({ market: "it", email: "a@b.c" }, api);

  assert.ok(
    api.logs.some((l) => l.level === "error" && l.msg.includes("required")),
    "expected missing-credentials error log",
  );
  assert.ok(!api.registered, "no device should be registered");
  plugin.stop();
});

test("permanent auth error stops polling and does not emit state", async () => {
  const api = makeFakeApi();

  plugin.__setClientFactory(fakeClientFactory({
    accountNumberError: Object.assign(new Error("authentication failed"), {
      permanent: true,
      name: "KrakenError",
    }),
  }));

  await plugin.start({ market: "it", email: "a@b.c", password: "pwd" }, api);
  await new Promise((r) => setTimeout(r, 50));

  assert.ok(api.updates.length === 0, "no state update on auth failure");
  assert.ok(
    api.logs.some((l) => l.level === "error" && l.msg.includes("stopping polling")),
    "expected permanent-error log",
  );
  plugin.stop();
});

test("only emits when cumulative reading changes", async () => {
  const api = makeFakeApi();
  plugin.__setClientFactory(fakeClientFactory({
    getMeasurements(propertyId, pod, opts = {}) {
      if (opts.last != null) {
        // Same reading both times.
        return [{ value: 100.5, unit: "kWh", readAt: "2026-08-01T00:00:00Z" }];
      }
      return [
        { value: 100.5, unit: "kWh", readAt: "2026-08-01T00:00:00Z" },
        { value: 110.0, unit: "kWh", readAt: "2026-08-13T00:00:00Z" },
      ];
    },
  }));

  await plugin.start({ market: "it", email: "a@b.c", password: "pwd", pollInterval: 15 }, api);
  await new Promise((r) => setTimeout(r, 30));
  await plugin.__pollOnce();
  await plugin.__pollOnce();

  assert.strictEqual(
    api.updates.filter((u) => u.state.energy !== undefined).length,
    1,
    "duplicate readings should only emit the cumulative reading once",
  );
  plugin.stop();
});

test("publishes month-to-date and daily usage from Kraken readings", async () => {
  const api = makeFakeApi();
  plugin.__setClientFactory(fakeClientFactory({
    measurements: [{ value: 109.5, unit: "kWh", readAt: "2026-08-13T12:00:00Z", source: "SMART_METER" }],
    monthReadings: () => [
      { value: 100.5, unit: "kWh", readAt: "2026-08-01T00:00:00Z", source: "SMART_METER" },
      { value: 102.5, unit: "kWh", readAt: "2026-08-02T00:00:00Z", source: "SMART_METER" },
      { value: 105.5, unit: "kWh", readAt: "2026-08-05T00:00:00Z", source: "SMART_METER" },
      { value: 109.5, unit: "kWh", readAt: "2026-08-13T00:00:00Z", source: "SMART_METER" },
    ],
  }));

  await plugin.start({ market: "it", email: "a@b.c", password: "pwd" }, api);
  await new Promise((r) => setTimeout(r, 50));

  const energyUpdate = api.updates.find((u) => u.state.energy !== undefined);
  assert.strictEqual(energyUpdate.state.energy, 109.5);

  const monthUpdate = api.updates.find((u) => u.state.month_to_date_kwh !== undefined);
  assert.ok(monthUpdate, "expected a month-data state update");
  // 109.5 - 100.5 = 9 kWh month-to-date
  assert.strictEqual(monthUpdate.state.month_to_date_kwh, 9);
  const daily = JSON.parse(monthUpdate.state.month_daily_kwh);
  assert.deepStrictEqual(daily, [
    { day: "2026-08-01", kwh: 2 },
    { day: "2026-08-02", kwh: 3 },
    { day: "2026-08-05", kwh: 4 },
  ]);
  assert.strictEqual(monthUpdate.state.data_as_of, "2026-08-13T00:00:00Z");
  plugin.stop();
});

test("refetches month data when a newer reading appears intraday", async () => {
  const api = makeFakeApi();
  let poll = 0;
  plugin.__setClientFactory(fakeClientFactory({
    getMeasurements(propertyId, pod, opts = {}) {
      if (opts.last != null) {
        if (poll === 0) {
          return [{ value: 110.0, unit: "kWh", readAt: "2026-08-13T00:00:00Z" }];
        }
        return [
          { value: 110.0, unit: "kWh", readAt: "2026-08-13T00:00:00Z" },
          { value: 112.0, unit: "kWh", readAt: "2026-08-13T12:00:00Z" },
        ];
      }
      if (poll === 0) {
        return [
          { value: 100.5, unit: "kWh", readAt: "2026-08-01T00:00:00Z" },
          { value: 110.0, unit: "kWh", readAt: "2026-08-13T00:00:00Z" },
        ];
      }
      return [
        { value: 100.5, unit: "kWh", readAt: "2026-08-01T00:00:00Z" },
        { value: 110.0, unit: "kWh", readAt: "2026-08-13T00:00:00Z" },
        { value: 112.0, unit: "kWh", readAt: "2026-08-13T12:00:00Z" },
      ];
    },
  }));

  await plugin.start({ market: "it", email: "a@b.c", password: "pwd" }, api);
  await new Promise((r) => setTimeout(r, 30));
  poll = 1;
  await plugin.__pollOnce();

  const monthUpdates = api.updates.filter((u) => u.state.month_to_date_kwh !== undefined);
  assert.strictEqual(monthUpdates.length, 2, "month data re-emitted when a newer reading appears");
  assert.strictEqual(monthUpdates[0].state.month_to_date_kwh, 9.5);
  assert.strictEqual(monthUpdates[1].state.month_to_date_kwh, 11.5);
  assert.strictEqual(monthUpdates[1].state.data_as_of, "2026-08-13T12:00:00Z");
  plugin.stop();
});

test("emits month data even when cumulative reading is unchanged", async () => {
  const api = makeFakeApi();
  let monthReads = [];
  plugin.__setClientFactory(fakeClientFactory({
    getMeasurements(propertyId, pod, opts = {}) {
      if (opts.last != null) {
        return [{ value: 100.5, unit: "kWh", readAt: "2026-08-13T00:00:00Z" }];
      }
      return monthReads;
    },
  }));

  await plugin.start({ market: "it", email: "a@b.c", password: "pwd" }, api);
  await new Promise((r) => setTimeout(r, 30));

  // First poll: the month window has a single reading, so no month data yet —
  // only the cumulative energy reading is emitted.
  let monthUpdates = api.updates.filter((u) => u.state.month_to_date_kwh !== undefined);
  assert.strictEqual(monthUpdates.length, 0, "no month data with a single month reading");
  assert.strictEqual(
    api.updates.filter((u) => u.state.energy !== undefined).length,
    1,
    "first poll emits the energy reading",
  );

  // Second poll: the cumulative reading is unchanged, but the supplier now
  // exposes the full month — month data must still be pushed.
  monthReads = [
    { value: 100.5, unit: "kWh", readAt: "2026-08-01T00:00:00Z" },
    { value: 110.0, unit: "kWh", readAt: "2026-08-13T00:00:00Z" },
  ];
  await plugin.__pollOnce();

  monthUpdates = api.updates.filter((u) => u.state.month_to_date_kwh !== undefined);
  assert.strictEqual(monthUpdates.length, 1, "month data emitted on unchanged energy");
  assert.strictEqual(monthUpdates[0].state.month_to_date_kwh, 9.5);
  assert.strictEqual(monthUpdates[0].state.data_as_of, "2026-08-13T00:00:00Z");
  assert.strictEqual(
    api.updates.filter((u) => u.state.energy !== undefined).length,
    1,
    "cumulative energy is not re-emitted when unchanged",
  );
  plugin.stop();
});

test("publishes the all-in price derived from the last issued bill", async () => {
  const api = makeFakeApi();
  plugin.__setClientFactory(fakeClientFactory({
    supply: {
      propertyId: "prop-1",
      pod: "IT0000000012345",
      productName: "Tariffa",
      tariffPricePerKwh: 0.1199,
    },
    latestBill: {
      fromDate: "2026-10-01",
      toDate: "2026-10-31",
      issuedDate: "2026-11-08",
      grossEur: 86.36,
    },
    getMeasurements(propertyId, pod, opts = {}) {
      if (opts.last != null) {
        return [{ value: 100.5, unit: "kWh", readAt: "2026-11-26T00:00:00Z" }];
      }
      if (opts.startOn === "2026-10-01") {
        return [
          { value: 5327.918, readAt: "2026-10-01T00:00:00Z" },
          { value: 5624.049, readAt: "2026-11-01T00:00:00Z" },
          { value: 5643.06, readAt: "2026-11-03T00:00:00Z" },
        ];
      }
      return [
        { value: 5624.049, readAt: "2026-11-01T00:00:00Z" },
        { value: 5630.049, readAt: "2026-11-26T00:00:00Z" },
      ];
    },
  }));

  await plugin.start({ market: "it", email: "a@b.c", password: "pwd" }, api);
  await new Promise((r) => setTimeout(r, 50));

  const update = api.updates.find((u) => u.state.tariff_price_per_kwh !== undefined);
  assert.ok(update, "expected a price update");
  // The November 3 reading is outside the bill window and must not be counted.
  const expected = Math.round((86.36 / 296.131) * 100000) / 100000;
  assert.strictEqual(update.state.tariff_price_per_kwh, expected);
  assert.ok(
    api.logs.some((l) => l.level === "info" && l.msg.includes("Effective price from bill")),
    "expected a log naming the bill-derived price",
  );
  plugin.stop();
});

test("falls back to the supplier unit price when the bill cannot be read", async () => {
  const api = makeFakeApi();
  plugin.__setClientFactory(fakeClientFactory({
    latestBillError: new Error("bills unavailable"),
  }));

  await plugin.start({ market: "it", email: "a@b.c", password: "pwd" }, api);
  await new Promise((r) => setTimeout(r, 50));

  const update = api.updates.find((u) => u.state.tariff_price_per_kwh !== undefined);
  assert.ok(update);
  assert.strictEqual(update.state.tariff_price_per_kwh, 0.25);
  assert.strictEqual(update.state.bill_cost_eur, undefined);
  plugin.stop();
});

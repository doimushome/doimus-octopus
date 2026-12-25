"use strict";

const { KrakenClient, KrakenError } = require("./kraken");

const DEFAULT_POLL_MIN = 60;
const MIN_POLL_MIN = 15;
const DEVICE_ID = "octopus-energy";

let log = null;
let savedApi = null;
let pollTimer = null;
let client = null;
let lastEnergy = null;
let lastExtra = null;
let billCache = null;
let pluginConfig = {};
let createClient = (market, email, password, token) =>
  new KrakenClient(market, email, password, token);

function hasCredentials(cfg) {
  return Boolean(cfg.token || (cfg.email && cfg.password));
}

// The four credential fields a config carries — one reader for the three
// places that need them (testConfig, start, setConfig).
function credentialsOf(config) {
  const cfg = config || {};
  return { market: cfg.market, email: cfg.email, password: cfg.password, token: cfg.token };
}

// Emits when the cumulative reading or its price metadata changes — a new
// bill can arrive on a poll where the register itself did not move.
function emitEnergy(api, energyKwh, extra) {
  if (energyKwh == null || !isFinite(energyKwh)) {
    log("warn", "Ignoring invalid energy reading: " + energyKwh);
    return;
  }
  const extraSnapshot = JSON.stringify(extra || {});
  const energyChanged =
    lastEnergy === null || Math.abs(energyKwh - lastEnergy) >= 0.001;
  if (!energyChanged && extraSnapshot === lastExtra) return;
  const state = { energy: energyKwh, ...extra };
  api.updateDeviceState(DEVICE_ID, state);
  lastEnergy = energyKwh;
  lastExtra = extraSnapshot;
  log("debug", "Emitting energy state: " + JSON.stringify(state));
}

// Returns "YYYY-MM-DD" for a Date (UTC).
function dateKey(d) {
  return d.toISOString().slice(0, 10);
}

// The month widget's single cache: the usage fetched from Kraken plus the
// snapshot last emitted, so we neither re-fetch within a day nor push an
// unchanged figure twice.
let monthCache = null; // { key: "YYYY-MM-DD", monthToDateKwh, daily, dataAsOf, emitted }

// Fetches the current month's register readings from Kraken and derives both
// the month-to-date total and a per-day breakdown. The Kraken API holds the
// full month history, so this is authoritative even when the hub only started
// accumulating deltas mid-month (e.g. right after install). The window spans
// the whole current month so the latest published reading is always included,
// regardless of the hub's own timezone/clock. Cached per day so we don't
// re-fetch the whole month on every poll.
async function computeMonthUsage(client, supply) {
  const now = new Date();
  const key = dateKey(now);
  if (monthCache && monthCache.key === key) return monthCache;

  const firstOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const lastOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0));
  const startOn = firstOfMonth.toISOString().slice(0, 10);
  const endOn = lastOfMonth.toISOString().slice(0, 10);
  let readings;
  try {
    readings = await client.getMeasurements(supply.propertyId, supply.pod, {
      startOn,
      endOn,
    });
  } catch (err) {
    log("warn", `Month usage fetch failed: ${err.message}`);
    return monthCache || null;
  }
  log("debug", `Month window ${startOn} → ${endOn}: ${readings ? readings.length : 0} readings`);
  if (!readings || readings.length < 2) {
    log("warn", "Month usage unavailable: expected at least 2 register readings");
    return monthCache || null;
  }

  const sorted = [...readings].sort((a, b) => a.readAt.localeCompare(b.readAt));
  const first = sorted[0].value;
  const last = sorted[sorted.length - 1].value;
  const monthToDateKwh = Math.max(0, last - first);

  // Attribute each delta to the day the consumption actually happened. The
  // readings are midnight register snapshots (e.g. 2026-08-12T00:00:00+02:00),
  // so the interval between the previous reading and this one is the previous
  // reading's day. Using the reading's own date (from the ISO string) keeps the
  // label correct regardless of the hub's timezone.
  const daily = {};
  let prev = null;
  for (const r of sorted) {
    if (prev != null) {
      const delta = Math.max(0, r.value - prev.value);
      const day = prev.readAt.slice(0, 10);
      daily[day] = (daily[day] || 0) + delta;
    }
    prev = r;
  }

  monthCache = {
    key,
    monthToDateKwh,
    daily,
    dataAsOf: sorted[sorted.length - 1].readAt,
    emitted: monthCache ? monthCache.emitted : null,
  };
  log(
    "info",
    `Month usage: ${monthToDateKwh} kWh from ${sorted[0].readAt} to ${sorted[sorted.length - 1].readAt} (${sorted.length} readings)`,
  );
  log("debug", "Per-day kWh: " + JSON.stringify(daily));
  return monthCache;
}

// Derives the all-in €/kWh from the last issued bill: the gross electricity
// amount includes grid charges, fixed and power quotas, excise and VAT, while
// the register delta gives the kWh that amount was charged for. Cached per day
// so an hourly poll does not re-fetch the bill and a whole meter window.
async function computeBlendedPrice(client, accountNumber, supply) {
  const now = new Date();
  const key = dateKey(now);
  if (billCache && billCache.key === key) return billCache;

  let bill = null;
  try {
    bill = await client.getLatestBill(accountNumber);
  } catch (err) {
    log("warn", `Bill lookup failed: ${err.message}`);
    return billCache || null;
  }
  if (!bill) {
    log("warn", "No billed electricity cost found — using the supplier's unit price");
    return billCache || null;
  }

  // A statement for 1–31 October is metered from 1 Oct to 1 Nov.
  const endOn = /^\d{4}-\d{2}-\d{2}$/.test(bill.toDate)
    ? new Date(Date.parse(bill.toDate + "T00:00:00Z") + 86400000).toISOString().slice(0, 10)
    : null;
  if (!endOn) {
    log("warn", "Unusable bill period — using the supplier's unit price");
    return billCache || null;
  }

  let readings;
  try {
    readings = await client.getMeasurements(supply.propertyId, supply.pod, {
      startOn: bill.fromDate,
      endOn,
    });
  } catch (err) {
    log("warn", `Bill-period readings failed: ${err.message}`);
    return billCache || null;
  }

  const sorted = (readings || [])
    .filter((r) => r && r.readAt && r.readAt.slice(0, 10) >= bill.fromDate && r.readAt.slice(0, 10) <= endOn)
    .sort((a, b) => a.readAt.localeCompare(b.readAt));
  if (sorted.length < 2) {
    log("warn", "Bill-period readings unavailable — using the supplier's unit price");
    return billCache || null;
  }

  const kwh = sorted[sorted.length - 1].value - sorted[0].value;
  if (!isFinite(kwh) || kwh <= 0) {
    log("warn", "Invalid bill-period consumption — using the supplier's unit price");
    return billCache || null;
  }

  const price = Math.round((bill.grossEur / kwh) * 100000) / 100000;
  billCache = {
    key,
    price,
    grossEur: bill.grossEur,
    kwh,
    fromDate: bill.fromDate,
    toDate: bill.toDate,
    issuedDate: bill.issuedDate,
    source: "bill",
  };
  log(
    "info",
    `Effective price from bill ${bill.fromDate} → ${bill.toDate}: ${bill.grossEur} € / ${kwh} kWh = ${price} €/kWh`,
  );
  return billCache;
}

// Publishes supplier-backed month-to-date + per-day usage. Unlike the
// cumulative `energy` reading (which only changes when the register ticks),
// this is refreshed whenever the data actually changes — e.g. once a new daily
// reading is published — so the app's "this month" card and daily list stay
// correct even on polls where the register value is unchanged. The `data_as_of`
// key lets the app surface how fresh the figure is. `monthUsage` is the cache
// itself, so the snapshot marker is written straight back into it.
function emitMonthData(api, monthUsage) {
  if (!monthUsage || monthUsage.monthToDateKwh == null) return;
  const monthToDateKwh = Math.round(monthUsage.monthToDateKwh * 100) / 100;
  const daily = JSON.stringify(
    Object.entries(monthUsage.daily)
      .map(([day, kwh]) => ({ day, kwh: Math.round(kwh * 100) / 100 }))
      .sort((a, b) => a.day.localeCompare(b.day)),
  );
  const snapshot = JSON.stringify({
    monthToDateKwh,
    daily,
    dataAsOf: monthUsage.dataAsOf || null,
  });
  if (snapshot === monthUsage.emitted) return;
  monthUsage.emitted = snapshot;

  const state = { month_to_date_kwh: monthToDateKwh, month_daily_kwh: daily };
  if (monthUsage.dataAsOf) state.data_as_of = monthUsage.dataAsOf;
  api.updateDeviceState(DEVICE_ID, state);
  log("debug", "Emitting month state: " + JSON.stringify(state));
}

async function pollOnce() {
  try {
    const accountNumber = await client.getAccountNumber();
    const supply = await client.getSupplyPoint(accountNumber);
    const effectivePrice = await computeBlendedPrice(client, accountNumber, supply);
    const measurements = await client.getMeasurements(supply.propertyId, supply.pod, {
      last: 2,
    });

    if (!measurements || measurements.length === 0) {
      log("warn", "No electricity measurements returned by Kraken API");
      return;
    }

    // Measurements are cumulative register readings; the latest one is the
    // total kWh so far, which feeds Doimus energy delta accumulation.
    const latest = measurements[measurements.length - 1];
    log(
      "info",
      `Reading ${latest.value} ${latest.unit} at ${latest.readAt} (source=${latest.source || "n/a"})`,
    );

    const extra = {};
    if (supply.productName) extra.product_name = supply.productName;
    if (supply.productCode) extra.product_code = supply.productCode;
    if (effectivePrice) {
      extra.tariff_price_per_kwh = effectivePrice.price;
    } else if (supply.tariffPricePerKwh != null && isFinite(supply.tariffPricePerKwh)) {
      extra.tariff_price_per_kwh = supply.tariffPricePerKwh;
    }

    // Current and upcoming applicable rates from the agreement. Fixed tariffs
    // answer the same rate for every instant; time-of-use tariffs can differ
    // between now and the next half-hour slot.
    if (supply.agreementId) {
      try {
        const nowIso = new Date().toISOString();
        const nextSlot = Math.ceil((Date.now() + 1) / 1800000) * 1800000;
        const currentRates = await client.getAgreementRates(supply.agreementId, nowIso);
        const nextRates = await client.getAgreementRates(
          supply.agreementId,
          new Date(nextSlot).toISOString(),
        );
        log("debug", "Agreement rates current: " + JSON.stringify(currentRates));
        log("debug", "Agreement rates next: " + JSON.stringify(nextRates));
        const current = currentRates[0] || null;
        const next = nextRates[0] || current;
        if (current) {
          extra.price_current = current.price;
          extra.price_unit = current.unitDisplay || current.unit || "";
          if (current.category) extra.price_category = current.category;
          if (current.validTo) extra.price_valid_until = current.validTo;
        }
        if (next) extra.price_next = next.price;
        const slots = [];
        const seen = new Set();
        for (const rate of [...currentRates, ...nextRates]) {
          const slot = {
            start: rate.validFrom,
            end: rate.validTo,
            price: rate.price,
            name: rate.name,
            category: rate.category,
            unit: rate.unitDisplay || rate.unit,
          };
          const key = JSON.stringify(slot);
          if (!seen.has(key)) {
            seen.add(key);
            slots.push(slot);
          }
        }
        extra.price_slots = JSON.stringify(slots);
        extra.price_updated_at = nowIso;
      } catch (err) {
        log("debug", `Agreement rates unavailable: ${err.message}`);
      }
    }
    if (extra.price_current === undefined) {
      const price = extra.tariff_price_per_kwh;
      if (price != null && isFinite(price)) extra.price_current = price;
    }

    // Month-to-date + per-day usage straight from the supplier. The hub only
    // accumulates energy deltas from when this plugin starts polling, so right
    // after install the current month would look almost empty; Kraken has the
    // full month, which we surface via these state keys for the app to use.
    // Emitted independently of the cumulative-reading guard so the "this month"
    // figure refreshes as soon as a new daily reading is published. If a newer
    // reading appeared since the last month fetch (e.g. published intraday),
    // drop the cached usage so the month total includes it — the emitted
    // marker survives, so an unchanged figure is still not pushed twice.
    if (monthCache && Date.parse(latest.readAt) > Date.parse(monthCache.dataAsOf)) {
      monthCache.key = null;
    }
    const monthUsage = await computeMonthUsage(client, supply);
    emitMonthData(savedApi, monthUsage);

    emitEnergy(savedApi, latest.value, extra);
  } catch (err) {
    const permanent =
      err && (err instanceof KrakenError || err.permanent === true);
    if (permanent) {
      log(
        "error",
        `Permanent Kraken API error: ${err.message} — stopping polling to avoid account lockout`,
      );
      stopPolling();
    } else {
      log("warn", `Kraken API error: ${err.message}`);
    }
  }
}

function startPolling() {
  if (pollTimer) return;
  const config = pluginConfig;
  const pollMin = Math.max(config.pollInterval || DEFAULT_POLL_MIN, MIN_POLL_MIN);
  const pollMs = pollMin * 60 * 1000;
  log("info", `Polling Octopus Energy every ${pollMin} minute(s)`);
  pollTimer = setInterval(() => pollOnce(), pollMs);
  pollTimer.unref();
  pollOnce();
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

module.exports = {
  async start(config, api) {
    savedApi = api;
    log = (level, msg) => api.log(level, `[Octopus] ${msg}`);
    pluginConfig = config || {};
    lastEnergy = null;
    lastExtra = null;
    billCache = null;
    monthCache = null;

    // Setup-time connection test: obtains a Kraken token and reads the account's
    // supply point. A wrong password is reported here with the vendor's own words
    // instead of surfacing later as "no readings".
    api.onAction(async (action) => {
      if (action !== "testConfig") return undefined;
      const creds = credentialsOf(api.getConfig());
      if (!creds.market || !hasCredentials(creds)) {
        return {
          ok: false,
          message: "Choose your market, then sign in above or enter your Octopus Energy email and password.",
        };
      }
      try {
        const probe = createClient(creds.market, creds.email, creds.password, creds.token);
        probe.setLogger(log);
        const accountNumber = await probe.getAccountNumber();
        await probe.getSupplyPoint(accountNumber);
        return { ok: true, message: "Signed in — 1 device" };
      } catch (err) {
        return { ok: false, message: err.message || String(err) };
      }
    });

    const creds = credentialsOf(config);

    if (!creds.market || !hasCredentials(creds)) {
      log("error", "market and either a sign-in token or email and password are required.");
      return;
    }

    log(
      "info",
      `Starting Octopus Energy plugin for market ${creds.market}`,
    );

    try {
      client = createClient(creds.market, creds.email, creds.password, creds.token);
      client.setLogger(log);
    } catch (err) {
      log("error", err.message);
      return;
    }

    const name = "Octopus Energy " + creds.market.toUpperCase();
    api.registerDevice({
      id: DEVICE_ID,
      name,
      type: "meter",
      capabilities: ["energy"],
      state: {},
      metadata: { icon: "electric" },
    });
    log("info", "Registered meter device: " + name);

    startPolling();
  },

  stop() {
    stopPolling();
  },

  // Called by the sandbox when the user edits the plugin config live.
  setConfig(config) {
    pluginConfig = config || {};
    const creds = credentialsOf(config);
    if (creds.market && hasCredentials(creds)) {
      client = createClient(creds.market, creds.email, creds.password, creds.token);
      if (log) client.setLogger(log);
      billCache = null;
      monthCache = null;
      log("info", "Octopus configuration updated — restarting polling");
      stopPolling();
      startPolling();
    }
  },
};

// Test-only hooks. Exposed under the `__`-prefixed seam convention used by the
// scaffold so tests can inject a fake client and drive a single poll without
// touching the production lifecycle exports.
module.exports.__setClientFactory = function (factory) {
  createClient = factory;
};
module.exports.__pollOnce = pollOnce;

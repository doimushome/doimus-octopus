"use strict";

const test = require("node:test");
const assert = require("node:assert");

const {
  KrakenClient,
  KrakenError,
  MARKET_BASE_URIS,
} = require("../src/kraken");

// Builds a fake transport that answers requests based on the query string.
function fakeTransport(handlers) {
  return async (baseUri, query, variables, token) => {
    for (const h of handlers) {
      if (query.includes(h.marker)) {
        return h.handler(baseUri, query, variables, token);
      }
    }
    throw new Error("no handler for query: " + query.slice(0, 60));
  };
}

function tokenResponse() {
  return { data: { obtainKrakenToken: { token: "jwt-token", payload: { exp: 9999999999 } } } };
}

test("market base URIs exist for EU markets", () => {
  assert.ok(MARKET_BASE_URIS.it.includes("oeit-kraken.energy"));
  assert.ok(MARKET_BASE_URIS.de.includes("oeg-kraken.energy"));
  assert.ok(MARKET_BASE_URIS.fr);
  assert.ok(MARKET_BASE_URIS.es);
});

test("unsupported market throws permanent KrakenError", () => {
  assert.throws(
    () => new KrakenClient("xx", "a@b.c", "pwd"),
    (err) => err instanceof KrakenError && err.permanent,
  );
});

test("getAccountNumber returns first account", async () => {
  const client = new KrakenClient("it", "a@b.c", "pwd", fakeTransport([
    {
      marker: "krakenTokenAuthentication",
      handler: () => tokenResponse(),
    },
    {
      marker: "viewer",
      handler: () => ({
        data: { viewer: { accounts: [{ number: "ACC-1" }, { number: "ACC-2" }] } },
      }),
    },
  ]));
  const account = await client.getAccountNumber();
  assert.strictEqual(account, "ACC-1");
});

test("getAccountNumber without accounts throws", async () => {
  const client = new KrakenClient("it", "a@b.c", "pwd", fakeTransport([
    {
      marker: "krakenTokenAuthentication",
      handler: () => tokenResponse(),
    },
    {
      marker: "viewer",
      handler: () => ({ data: { viewer: { accounts: [] } } }),
    },
  ]));
  await assert.rejects(() => client.getAccountNumber(), /no Octopus accounts/);
});

test("bad credentials surfaces permanent auth error", async () => {
  const client = new KrakenClient("it", "a@b.c", "bad", fakeTransport([
    {
      marker: "krakenTokenAuthentication",
      handler: () => ({
        errors: [
          {
            message: "invalid credentials",
            extensions: { errorCode: "KT-CT-1138" },
          },
        ],
      }),
    },
  ]));
  await assert.rejects(
    () => client.getAccountNumber(),
    (err) => err instanceof KrakenError && err.permanent && err.code === "KT-CT-1138",
  );
});

test("getSupplyPoint returns active agreement prices and POD", async () => {
  const client = new KrakenClient("it", "a@b.c", "pwd", fakeTransport([
    {
      marker: "krakenTokenAuthentication",
      handler: () => tokenResponse(),
    },
    {
      marker: "account(accountNumber",
      handler: () => ({
        data: {
          account: {
            properties: [
              {
                id: "prop-1",
                electricitySupplyPoints: [
                  {
                    id: "sp-1",
                    pod: "IT0000000012345",
                    isSmartMeter: true,
                    status: "ACTIVE",
                    product: {
                      __typename: "ElectricityProductType",
                      code: "E-PRODUCT",
                      displayName: "Tariffa Luce",
                      prices: {
                        productType: "ELECTRICITY",
                        consumptionCharge: "0.25",
                        consumptionChargeUnits: "kWh",
                      },
                    },
                    agreements: {
                      edges: [
                        {
                          node: {
                            id: "agr-1",
                            isActive: true,
                            validFrom: "2026-01-01",
                            validTo: null,
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          },
        },
      }),
    },
  ]));
  const supply = await client.getSupplyPoint("ACC-1");
  assert.strictEqual(supply.propertyId, "prop-1");
  assert.strictEqual(supply.pod, "IT0000000012345");
  assert.strictEqual(supply.tariffPricePerKwh, 0.25);
  assert.strictEqual(supply.productCode, "E-PRODUCT");
  assert.strictEqual(supply.agreementId, "agr-1");
});

test("getAgreementRates parses applicable rate periods", async () => {
  const client = new KrakenClient("it", "a@b.c", "pwd", fakeTransport([
    {
      marker: "krakenTokenAuthentication",
      handler: () => tokenResponse(),
    },
    {
      marker: "agreementRates",
      handler: () => ({
        data: {
          agreementRates: {
            edges: [
              {
                node: {
                  name: "Octopus Fissa",
                  pricePerUnit: "0.25",
                  unit: "KWH",
                  unitDisplay: "€/kWh",
                  currency: "EUR",
                  category: "STANDARD_UNIT_RATE",
                  validityPeriod: { start: "2026-01-01T00:00:00Z", end: "2026-12-31T23:59:59Z" },
                },
              },
            ],
          },
        },
      }),
    },
  ]));
  const rates = await client.getAgreementRates("agr-1", "2026-06-01T00:00:00Z");
  assert.strictEqual(rates.length, 1);
  assert.strictEqual(rates[0].price, 0.25);
  assert.strictEqual(rates[0].unitDisplay, "€/kWh");
  assert.strictEqual(rates[0].validTo, "2026-12-31T23:59:59Z");
});

test("getSupplyPoint without active supply point throws", async () => {
  const client = new KrakenClient("it", "a@b.c", "pwd", fakeTransport([
    {
      marker: "krakenTokenAuthentication",
      handler: () => tokenResponse(),
    },
    {
      marker: "account(accountNumber",
      handler: () => ({ data: { account: { properties: [] } } }),
    },
  ]));
  await assert.rejects(() => client.getSupplyPoint("ACC-1"), /no active electricity supply/);
});

test("getLatestBill returns the electricity gross in euros", async () => {
  const client = new KrakenClient("it", "a@b.c", "pwd", fakeTransport([
    {
      marker: "krakenTokenAuthentication",
      handler: () => tokenResponse(),
    },
    {
      marker: "LatestBill",
      handler: () => ({
        data: {
          account: {
            bills: {
              edges: [
                {
                  node: {
                    __typename: "PeriodBasedDocumentType",
                    billType: "STATEMENT",
                    fromDate: "2026-10-01",
                    toDate: "2026-10-31",
                    issuedDate: "2026-11-08",
                    transactions: {
                      edges: [
                        {
                          node: {
                            title: "Electricity",
                            amounts: { gross: 8636, net: 7851, tax: 785 },
                          },
                        },
                        {
                          node: {
                            title: "Television fee",
                            amounts: { gross: 900, net: 900, tax: 0 },
                          },
                        },
                      ],
                    },
                  },
                },
              ],
            },
          },
        },
      }),
    },
  ]));
  const bill = await client.getLatestBill("ACC-1");
  assert.deepStrictEqual(bill, {
    fromDate: "2026-10-01",
    toDate: "2026-10-31",
    issuedDate: "2026-11-08",
    grossEur: 86.36,
  });
});

test("getLatestBill without an electricity charge returns null", async () => {
  const client = new KrakenClient("it", "a@b.c", "pwd", fakeTransport([
    {
      marker: "krakenTokenAuthentication",
      handler: () => tokenResponse(),
    },
    {
      marker: "LatestBill",
      handler: () => ({
        data: {
          account: {
            bills: {
              edges: [
                {
                  node: {
                    billType: "STATEMENT",
                    fromDate: "2026-10-01",
                    toDate: "2026-10-31",
                    transactions: {
                      edges: [
                        {
                          node: {
                            title: "Television fee",
                            amounts: { gross: 900, net: 900, tax: 0 },
                          },
                        },
                      ],
                    },
                  },
                },
              ],
            },
          },
        },
      }),
    },
  ]));
  assert.strictEqual(await client.getLatestBill("ACC-1"), null);
});

test("date-range query defaults pagination to first", async () => {
  let captured = null;
  const client = new KrakenClient("it", "a@b.c", "pwd", fakeTransport([
    {
      marker: "krakenTokenAuthentication",
      handler: () => tokenResponse(),
    },
    {
      marker: "property(id:",
      handler: (_baseUri, _q, variables) => {
        captured = variables;
        return { data: { property: { measurements: { edges: [] } } } };
      },
    },
  ]));
  const readings = await client.getMeasurements("prop-1", "IT0000000012345", {
    startOn: "2026-08-01",
    endOn: "2026-08-31",
  });
  assert.deepStrictEqual(readings, []);
  assert.strictEqual(captured.first, 1000, "date-range query defaults to first: 1000");
  assert.strictEqual(captured.last, null);
  assert.strictEqual(captured.startOn, "2026-08-01");
});

test("latest-readings query keeps requested pagination", async () => {
  let captured = null;
  const client = new KrakenClient("it", "a@b.c", "pwd", fakeTransport([
    {
      marker: "krakenTokenAuthentication",
      handler: () => tokenResponse(),
    },
    {
      marker: "property(id:",
      handler: (_baseUri, _q, variables) => {
        captured = variables;
        return { data: { property: { measurements: { edges: [] } } } };
      },
    },
  ]));
  const readings = await client.getMeasurements("prop-1", "IT0000000012345", { last: 2 });
  assert.deepStrictEqual(readings, []);
  assert.strictEqual(captured.first, null, "explicit last keeps first unset");
  assert.strictEqual(captured.last, 2);
});

test("getMeasurements returns parsed readings", async () => {
  const client = new KrakenClient("it", "a@b.c", "pwd", fakeTransport([
    {
      marker: "krakenTokenAuthentication",
      handler: () => tokenResponse(),
    },
    {
      marker: "property(id:",
      handler: () => ({
        data: {
          property: {
            measurements: {
              edges: [
                {
                  node: { value: "1234.5", unit: "kWh", readAt: "2026-07-01T00:00:00Z", source: "SMART_METER" },
                },
                {
                  node: { value: "1238.7", unit: "kWh", readAt: "2026-08-01T00:00:00Z", source: "SMART_METER" },
                },
              ],
            },
          },
        },
      }),
    },
  ]));
  const readings = await client.getMeasurements("prop-1", "IT0000000012345", { last: 2 });
  assert.strictEqual(readings.length, 2);
  assert.strictEqual(readings[1].value, 1238.7);
  assert.strictEqual(readings[1].unit, "kWh");
});

test("expired token (KT-CT-1124) triggers one re-auth and retry", async () => {
  let tokenCalls = 0;
  const client = new KrakenClient("it", "a@b.c", "pwd", fakeTransport([
    {
      marker: "krakenTokenAuthentication",
      handler: () => {
        tokenCalls += 1;
        return tokenResponse();
      },
    },
    {
      marker: "viewer",
      handler: (_baseUri, _q, _v, token) => {
        if (!token) throw new Error("missing token");
        if (tokenCalls === 1) {
          return {
            errors: [
              { message: "token expired", extensions: { errorCode: "KT-CT-1124" } },
            ],
          };
        }
        return { data: { viewer: { accounts: [{ number: "ACC-1" }] } } };
      },
    },
  ]));
  const account = await client.getAccountNumber();
  assert.strictEqual(account, "ACC-1");
  assert.strictEqual(tokenCalls, 2);
});

test("captured token is used without an obtainKrakenToken mutation", async () => {
  let seenToken = null;
  let authCalls = 0;
  const client = new KrakenClient(
    "it",
    "a@b.c",
    "pwd",
    fakeTransport([
      {
        marker: "krakenTokenAuthentication",
        handler: () => {
          authCalls += 1;
          return tokenResponse();
        },
      },
      {
        marker: "viewer",
        handler: (_baseUri, _query, _variables, token) => {
          seenToken = token;
          return {
            data: { viewer: { accounts: [{ number: "ACC-1" }] } },
          };
        },
      },
    ]),
    "captured-token",
  );

  const account = await client.getAccountNumber();
  assert.strictEqual(account, "ACC-1");
  assert.strictEqual(seenToken, "captured-token");
  assert.strictEqual(authCalls, 0, "captured token must skip the password mutation");
});

test("expired captured token without a password is a permanent error", async () => {
  const client = new KrakenClient(
    "it",
    null,
    null,
    fakeTransport([
      {
        marker: "viewer",
        handler: () => ({
          errors: [
            { message: "token expired", extensions: { errorCode: "KT-CT-1124" } },
          ],
        }),
      },
    ]),
    "expired-token",
  );

  await assert.rejects(
    () => client.getAccountNumber(),
    (err) => err instanceof KrakenError && err.permanent && /sign in again/i.test(err.message),
  );
});

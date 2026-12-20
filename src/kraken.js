"use strict";

const MARKET_BASE_URIS = {
  it: "https://api.oeit-kraken.energy/v1/graphql/",
  de: "https://api.oeg-kraken.energy/v1/graphql/",
  fr: "https://api.oefr-kraken.energy/v1/graphql/",
  es: "https://api.oees-kraken.energy/v1/graphql/",
};

const GRAPHQL_TIMEOUT_MS = 15000;

const OBTAIN_TOKEN_QUERY = `
mutation krakenTokenAuthentication($email: String!, $password: String!) {
  obtainKrakenToken(input: { email: $email, password: $password }) {
    token
    payload
  }
}
`;

const ACCOUNT_DISCOVERY_QUERY = `
query {
  viewer {
    accounts {
      number
    }
  }
}
`;

const COMPREHENSIVE_QUERY = `
query ComprehensiveDataQuery($accountNumber: String!) {
  account(accountNumber: $accountNumber) {
    properties {
      id
      electricitySupplyPoints {
        id
        pod
        product {
          __typename
          ... on ElectricityProductType {
            code
            displayName
            prices {
              consumptionCharge
            }
          }
        }
        agreements(first: 10) {
          edges {
            node {
              id
              isActive
              validFrom
              validTo
            }
          }
        }
      }
    }
  }
}
`;

const AGREEMENT_RATES_QUERY = `
query AgreementRates($agreementId: ID!, $activeAt: DateTime) {
  agreementRates(agreementId: $agreementId, activeAt: $activeAt) {
    edges {
      node {
        name
        pricePerUnit
        unit
        unitDisplay
        currency
        category
        validityPeriod {
          start
          end
        }
      }
    }
  }
}
`;

const LATEST_BILL_QUERY = `
query LatestBill($accountNumber: String!) {
  account(accountNumber: $accountNumber) {
    bills(first: 1) {
      edges {
        node {
          __typename
          billType
          fromDate
          toDate
          issuedDate
          ... on PeriodBasedDocumentType {
            transactions(first: 50) {
              edges {
                node {
                  title
                  amounts {
                    gross
                    net
                    tax
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
`;

const ELECTRICITY_MEASUREMENTS_QUERY = `
query ElectricityMeasurements(
  $propertyId: ID!
  $pod: String!
  $startOn: Date
  $endOn: Date
  $first: Int
  $last: Int
) {
  property(id: $propertyId) {
    measurements(
      startOn: $startOn
      endOn: $endOn
      first: $first
      last: $last
      utilityFilters: [
        {
          electricityFilters: {
            marketSupplyPointId: $pod
            readingFrequencyType: POINT_IN_TIME
            readingDirection: CONSUMPTION
          }
        }
      ]
    ) {
      edges {
        node {
          value
          unit
          readAt
          source
        }
      }
    }
  }
}
`;

// Error codes returned by the Kraken API that map to permanent vs transient states.
const AUTH_ERROR_CODES = new Set(["KT-CT-1138", "KT-CT-1124"]);

class KrakenError extends Error {
  constructor(message, opts = {}) {
    super(message);
    this.name = "KrakenError";
    this.code = opts.code || null;
    this.permanent = opts.permanent || false;
  }
}

async function gqlRequest(baseUri, query, variables, token) {
  const body = JSON.stringify({ query, variables });

  const headers = {
    "Content-Type": "application/json",
    "User-Agent": "doimus-octopus/0.1.0",
  };
  if (token) headers["Authorization"] = token;

  let res;
  try {
    res = await fetch(baseUri, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(GRAPHQL_TIMEOUT_MS),
    });
  } catch (err) {
    if (err.name === "TimeoutError") {
      throw new KrakenError("request timed out");
    }
    throw new KrakenError("network error: " + (err.cause?.message || err.message));
  }

  if (res.status !== 200) {
    throw new KrakenError("Kraken API HTTP " + res.status, {
      permanent: res.status === 401 || res.status === 403,
    });
  }
  try {
    return await res.json();
  } catch {
    throw new KrakenError("invalid JSON response");
  }
}

function extractGraphQLErrors(response) {
  if (response && Array.isArray(response.errors) && response.errors.length > 0) {
    const first = response.errors[0] || {};
    const code =
      (first.extensions && first.extensions.errorCode) || null;
    return { code, message: first.message || "unknown error" };
  }
  return null;
}

class KrakenClient {
  constructor(market, email, password, tokenOrTransport = null, transportOrToken = null) {
    this.baseUri = MARKET_BASE_URIS[market];
    if (!this.baseUri) {
      throw new KrakenError("unsupported market: " + market, { permanent: true });
    }
    let token = tokenOrTransport;
    let transport = transportOrToken;
    if (typeof tokenOrTransport === "function") {
      transport = tokenOrTransport;
      token = transportOrToken;
    }
    this.email = email;
    this.password = password;
    this.hasPassword = Boolean(email && password);
    this.token = token || null;
    this.log = null;
    this._transport = transport || gqlRequest;
  }

  setLogger(log) {
    this.log = log;
  }

  _debug(msg) {
    if (this.log) this.log("debug", msg);
  }

  async _obtainToken() {
    const response = await this._transport(
      this.baseUri,
      OBTAIN_TOKEN_QUERY,
      { email: this.email, password: this.password },
      null,
    );

    const gqlError = extractGraphQLErrors(response);
    if (gqlError) {
      const permanent = AUTH_ERROR_CODES.has(gqlError.code);
      throw new KrakenError(
        "authentication failed: " + gqlError.message,
        { code: gqlError.code, permanent },
      );
    }

    const token =
      response &&
      response.data &&
      response.data.obtainKrakenToken &&
      response.data.obtainKrakenToken.token;

    if (!token) {
      throw new KrakenError("no token in response");
    }

    this.token = token;
    return token;
  }

  // Drops the stale token and fetches a fresh one — the shared step behind
  // both token-expiry retries (HTTP 401 and the KT-CT-1124 GraphQL error).
  async _reAuth() {
    this.token = null;
    if (!this.hasPassword) {
      throw new KrakenError(
        "Kraken sign-in token expired — sign in again to Octopus to capture a new one",
        { permanent: true },
      );
    }
    await this._obtainToken();
  }

  async _query(query, variables, retryOnExpired = true) {
    if (!this.token) {
      if (!this.hasPassword) {
        throw new KrakenError(
          "No Kraken token — sign in to Octopus or enter an email and password",
          { permanent: true },
        );
      }
      await this._obtainToken();
    }

    let response;
    try {
      response = await this._transport(this.baseUri, query, variables, this.token);
    } catch (err) {
      if (
        retryOnExpired &&
        err.permanent &&
        err.message.includes("HTTP 401")
      ) {
        await this._reAuth();
        response = await this._transport(this.baseUri, query, variables, this.token);
      } else {
        throw err;
      }
    }

    const gqlError = extractGraphQLErrors(response);
    if (gqlError) {
      if (
        retryOnExpired &&
        gqlError.code === "KT-CT-1124"
      ) {
        await this._reAuth();
        return this._query(query, variables, false);
      }
      throw new KrakenError(gqlError.message, {
        code: gqlError.code,
        permanent: AUTH_ERROR_CODES.has(gqlError.code),
      });
    }

    return response;
  }

  async getAccountNumber() {
    const response = await this._query(ACCOUNT_DISCOVERY_QUERY, {});
    const accounts =
      response &&
      response.data &&
      response.data.viewer &&
      response.data.viewer.accounts;
    if (!accounts || accounts.length === 0) {
      throw new KrakenError("no Octopus accounts found for this user");
    }
    return accounts[0].number;
  }

  async getSupplyPoint(accountNumber) {
    const response = await this._query(
      COMPREHENSIVE_QUERY,
      { accountNumber },
    );

    const account = response && response.data && response.data.account;
    const properties = (account && account.properties) || [];
    for (const property of properties) {
      const supplyPoints = (property && property.electricitySupplyPoints) || [];
      if (supplyPoints.length > 0) {
        const sp = supplyPoints[0];
        const prices = (sp.product && sp.product.prices) || {};
        const agreements = ((sp.agreements && sp.agreements.edges) || []).map(
          (edge) => edge && edge.node,
        ).filter(Boolean);
        const activeAgreement =
          agreements.find((agreement) => agreement.isActive) || agreements[0] || null;
        return {
          propertyId: property.id,
          pod: sp.pod,
          productCode: (sp.product && sp.product.code) || null,
          productName: (sp.product && sp.product.displayName) || null,
          tariffPricePerKwh: parseFloat(prices.consumptionCharge),
          agreementId: activeAgreement ? activeAgreement.id : null,
        };
      }
    }

    throw new KrakenError("no active electricity supply point found");
  }

  // Applicable unit rates for an agreement at a point in time. Time-of-use
  // tariffs return the rates active at `activeAt`; a fixed tariff returns one
  // rate whose validity period covers the requested instant.
  async getAgreementRates(agreementId, activeAt = null) {
    const variables = { agreementId };
    if (activeAt) variables.activeAt = activeAt;
    const response = await this._query(AGREEMENT_RATES_QUERY, variables);
    const edges =
      (response &&
        response.data &&
        response.data.agreementRates &&
        response.data.agreementRates.edges) ||
      [];
    return edges
      .map((edge) => edge && edge.node)
      .filter((node) => node && node.pricePerUnit !== null && node.pricePerUnit !== undefined)
      .map((node) => ({
        name: node.name || "",
        price: parseFloat(node.pricePerUnit),
        unit: node.unit || "",
        unitDisplay: node.unitDisplay || "",
        currency: node.currency || "",
        category: node.category || "",
        validFrom: (node.validityPeriod && node.validityPeriod.start) || null,
        validTo: (node.validityPeriod && node.validityPeriod.end) || null,
      }))
      .filter((rate) => Number.isFinite(rate.price));
  }

  // Kraken bill amounts are in minor units (cents). TV fees and ledger
  // transfers sit alongside electricity on the same statement, so only the
  // electricity transaction is used for the effective price.
  async getLatestBill(accountNumber) {
    const response = await this._query(LATEST_BILL_QUERY, { accountNumber });
    const bills = response?.data?.account?.bills?.edges ?? [];
    for (const { node: bill } of bills) {
      if (!bill?.fromDate || !bill?.toDate) continue;
      const electricity = bill.transactions?.edges
        ?.map((edge) => edge?.node)
        .find((t) => /electricity/i.test(t?.title ?? ""));
      const gross = parseFloat(electricity?.amounts?.gross);
      if (!isFinite(gross) || gross <= 0) continue;
      return {
        fromDate: bill.fromDate,
        toDate: bill.toDate,
        issuedDate: bill.issuedDate ?? null,
        grossEur: gross / 100,
      };
    }
    return null;
  }

  // Fetches POINT_IN_TIME register readings. Without a date range this returns
  // the most recent `last` readings; with startOn/endOn it returns every reading
  // in the window so the plugin can reconstruct month-to-date and per-day usage
  // directly from the supplier (the hub only accumulates from plugin install).
  async getMeasurements(propertyId, pod, { startOn = null, endOn = null, last = null } = {}) {
    // The Kraken API rejects date-range queries without a pagination parameter
    // ("Pagination parameters not provided"). When a range is given and no
    // pagination was requested, fetch from the start of the window.
    let first = null;
    if ((startOn || endOn) && last == null) {
      first = 1000;
    }
    this._debug(`measurements request: startOn=${startOn} endOn=${endOn} first=${first} last=${last}`);
    const response = await this._query(
      ELECTRICITY_MEASUREMENTS_QUERY,
      {
        propertyId,
        pod,
        startOn,
        endOn,
        first,
        last,
      },
    );

    const property = response && response.data && response.data.property;
    const measurements =
      (property && property.measurements && property.measurements.edges) || [];

    const readings = measurements
      .map((edge) => edge && edge.node)
      .filter((node) => node && node.value != null && node.readAt)
      .map((node) => ({
        value: parseFloat(node.value),
        unit: node.unit || "kWh",
        readAt: node.readAt,
        source: node.source || null,
      }));

    this._debug("measurements response: " + JSON.stringify(readings));
    return readings;
  }
}

module.exports = {
  KrakenClient,
  KrakenError,
  MARKET_BASE_URIS,
};

"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const schema = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "config.schema.json"), "utf8"),
);
const script = schema.schema.properties.signInIt.extractScript;
const jwt = [
  Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url"),
  Buffer.from(JSON.stringify({ exp: 9999999999, sub: "octopus-user" })).toString("base64url"),
  "c2lnbmF0dXJl",
].join(".");

function store(entries) {
  const keys = Object.keys(entries);
  return {
    length: keys.length,
    key(i) {
      return keys[i];
    },
    getItem(k) {
      return Object.prototype.hasOwnProperty.call(entries, k) ? entries[k] : null;
    },
  };
}

function runCapture({ local = {}, session = {}, cookie = "" } = {}) {
  const context = {
    window: { localStorage: store(local), sessionStorage: store(session) },
    document: { cookie },
    atob,
    JSON,
    decodeURIComponent,
  };
  return vm.runInNewContext(script, context);
}

test("capture script finds a Kraken token in localStorage", () => {
  const result = runCapture({ local: { krakenToken: jwt, theme: "dark" } });
  assert.deepStrictEqual(JSON.parse(result), { token: jwt });
});

test("capture script finds a wrapped token in sessionStorage", () => {
  const result = runCapture({ session: { authState: JSON.stringify({ access_token: jwt }) } });
  assert.deepStrictEqual(JSON.parse(result), { token: jwt });
});

test("capture script finds a token in a non-HttpOnly cookie", () => {
  const result = runCapture({ cookie: `kraken_token=${jwt}; theme=dark` });
  assert.deepStrictEqual(JSON.parse(result), { token: jwt });
});

test("capture script returns null before sign-in and ignores unrelated values", () => {
  assert.strictEqual(runCapture(), null);
  assert.strictEqual(
    runCapture({ local: { theme: "dark", analytics: "not-a-jwt" } }),
    null,
  );
});

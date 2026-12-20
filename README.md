# doimus-octopus

Doimus plugin for **Octopus Energy** (EU). Reads your electricity consumption from the supplier via the official **Kraken GraphQL API** and registers a `meter` device whose cumulative `energy` (kWh) counter feeds Doimus energy monitoring, daily + monthly accumulation, and cost display.

> The plugin can use a Kraken token captured from your customer portal, or sign in with your portal email/password. Credentials are stored encrypted by your Doimus hub.

## Setup

1. Install the plugin (via the Doimus app or `POST /api/v1/plugins/install` with `"package": "doimushome/doimus-octopus", "native": true`).
2. Choose your **market** (IT/FR/ES/DE), then either:
   - tap the **Sign in with Octopus** button shown for your market, sign in in the browser and save — Doimus captures the Kraken token automatically; or
   - enter your **customer-portal email + password** (this is the fallback, and the only option for France at the moment).
3. Save the form: the app verifies the token/credentials against your market's Kraken API and shows the result before closing it.
4. The plugin registers a `meter` device named "Octopus Energy <MARKET>".

Browser sign-in needs no password stored. The token is scoped to the market portal it came from, so a token captured under one market will not work for another. If the token expires, sign in again; without a stored password the plugin will report the expired token rather than silently re-authenticating.

## Config

| Field | Type | Default | Description |
|---|---|---|---|
| `market` | string | `it` | One of `it`, `fr`, `es`, `de` — selects the Kraken API domain |
| `signInIt`/`signInEs`/`signInDe` | UI action | — | Browser sign-in button for the selected market; fills `token` |
| `token` | string | — | Kraken token from browser sign-in (hidden; filled automatically) |
| `email` | string | — | Customer portal login email — only for manual sign-in |
| `password` | string | — | Customer portal login password — only for manual sign-in |
| `pollInterval` | int | 60 | Poll interval in minutes (min 15) |

## Devices

| Device | Type | Capabilities |
|---|---|---|
| Octopus Energy <MARKET> | `meter` | `energy` (kWh, cumulative) |

## Price

`tariff_price_per_kwh` is the **all-in** €/kWh derived from the last issued bill: the gross electricity amount (grid charges, oneri, fixed and power quotas, excise and VAT) divided by the register consumption over that bill's period. The app's cost estimate then matches the real bill instead of only the supplier's commodity rate. The figures used are logged on each refresh. If the bill or its readings are unavailable, the plugin falls back to the supplier's `consumptionCharge`.

## License

MIT — see [LICENSE.md](./LICENSE.md).

## Unit price keys

The meter publishes `price_current` (supplier unit price fallback), and when
the Kraken agreement-rate API is available for the account, `price_next`,
`price_unit`, `price_category`, `price_valid_until`, `price_slots` (JSON
applicable-rate periods) and `price_updated_at`.

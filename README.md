# OpenRouter Cost Guard

A dot before the composer's model name that warns when OpenRouter routed a call
to a provider that costs at least twice the cheapest comparable provider for the
same model.

- **Green, filled** — the last priced call cost less than twice the cheapest
  comparable provider.
- **Red, donut** — the last priced call cost at least twice that baseline. The
  white inner ring keeps the state readable without relying on colour alone.
- **Grey, hollow** — no priced call is known yet (new session, no API key,
  BYOK call, or prices unavailable).

Hovering the dot shows the provider, the ratio, the call cost versus the cheapest
route (with the baseline provider's name), and when that call happened.

## Why

OpenRouter's default provider routing balances price and latency. Occasionally
it picks a provider several times more expensive than a cheaper, healthy
alternative, and nothing in the conversation says so. The guard makes that
visible after the fact. It never changes routing, retries a call, or blocks
anything.

## How the verdict is computed

Every completed `assistant/message` produced by the `openrouter` route is
inspected. The pi-ai adapter stores OpenRouter's generation id (`gen-…`) in the
message's replay state, so the Host can read:

1. `GET /api/v1/generation?id=…` — the provider that served the call
   (`provider_name`), what it cost (`total_cost`), and the provider-native token
   counts (prompt, cached, completion).
2. `GET /api/v1/models/{author}/{slug}/endpoints` — the per-provider prices for
   that model, cached for ten minutes.

The baseline is the cheapest endpoint that **could have served this call**: it
must be available (non-negative status, non-zero 24-hour uptime), fit the prompt
in its context window, advertise tool support, and be priced on the same native
token mix (cache hits at the cache-read price). Free endpoints are excluded,
because doubling zero would make every paid call red.

Availability matters: OpenRouter keeps unavailable providers out of its Standard
routing pool while still listing their price. On 2026-12-07, Sail Research was
the cheapest row in the raw endpoint list ($0.02/$0.20) but was flagged
`status: -5`, 0% uptime, and absent from the model page's Standard routing list;
including it made every legitimate Pearl Research call look 2.6× too expensive.
The guard now skips those rows, so it compares against providers OpenRouter
would actually route to.

`ratio = total_cost / baseline`. The dot is green when `ratio < 2` (configurable)
and red otherwise.

### Timing

OpenRouter publishes generation metadata a little after the call finishes —
about one to two minutes in practice. The Host keeps the read pending through a
retry schedule and the Client keeps polling while a call is pending, so the dot
turns as soon as the record exists. The tooltip's "last call" time makes a
stale verdict visible. A verdict is never invented from list prices alone.

## Install

The plugin is a bundle in a DSH profile. From the profile directory
(`$DSH_HOME/profiles/<name>`, normally `~/.dsh/profiles/desktop`):

1. Link the package and add it to the profile's bundles in `package.json`:

   ```jsonc
   {
     "dependencies": {
       "dsh-openrouter-cost-guard": "link:C:/path/to/OpenRouter Cost Gard"
     },
     "dsh": {
       "profile": {
         "bundles": [
           // …
           "dsh-openrouter-cost-guard"
         ]
       }
     }
   }
   ```

2. Install the link:

   ```sh
   pnpm install
   ```

3. Reload the profile. With HMR enabled the composition applies live; otherwise
   restart DSH. The plugin appears in the Plugins list as **OpenRouter Cost
   Guard**.

The API key is read through the credential seam under `apiKeyEnv` (default
`OPENROUTER_API_KEY`), then from the launch environment. The value never reaches
the browser, the logs, or this plugin's answer.

## Configuration

The bundle patch inserts the row with `config: {}`; override the row in the
profile patch to change it:

```yaml
- id: openrouter-cost-guard
  config:
    threshold: 2
```

| Field | Default | Meaning |
|---|---|---|
| `baseUrl` | `https://openrouter.ai/api/v1` | OpenRouter API root. |
| `apiKeyEnv` | `OPENROUTER_API_KEY` | Credential reference used for the generation read. |
| `providers` | `["openrouter"]` | DSH provider routes whose calls are read. |
| `threshold` | `2` | The dot is red when the call costs at least this multiple of the cheapest route. |
| `priceTtlMs` | `600000` | Endpoint-price cache lifetime (60 s – 24 h). |
| `requestTimeoutMs` | `8000` | Deadline for one OpenRouter read. |
| `seedWindow` | `5000` | Trailing session events scanned for a call made before the plugin loaded. |

## What it is not

- **Not preventive.** The money is already spent when the dot turns red.
  Blocking would mean changing the request (`provider.max_price`, explicit
  sorting), which this plugin deliberately does not do.
- **Not live.** OpenRouter's call metadata is published with a delay; the dot
  reflects the last priced call.
- **Not a spend total.** The dot compares one call's provider price. Token
  count, context growth, and reasoning tokens are separate cost drivers.
- **OpenRouter only.** Calls on other routes, and BYOK calls, stay grey.
- **Not a badge.** The label slot replaces the model name and badge; this
  contribution renders the name itself (the built-in badge is not reproduced).
- **Long-context tiers** advertised as prompt-length overrides are not modelled;
  the base per-token prices are used.

The read route (`GET /openrouter-cost-guard/state?sessionId=…`) is same-origin
and local to the DSH Web server. It returns provider names and costs, never the
API key.

## Development

```sh
node --test
```

The suite covers price parsing and eligibility (including unavailable providers),
the exact cost arithmetic on real recorded calls (including cache hits), the
verdict boundary at 2×, config validation, and a Host integration run with
OpenRouter stubbed at the fetch boundary (event → state → route).

## Uninstall

Remove `dsh-openrouter-cost-guard` from the profile's `dsh.profile.bundles`
(and its dependency), then run `pnpm install` or use the Plugins list.

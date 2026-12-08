# OpenRouter Cost Guard

A dot before the composer's model name that warns when OpenRouter routed a call
to a provider that costs at least twice the cheapest comparable provider for the
same model.

![The dot before the model name: green, red and grey states](assets/states.png)

- **Green, filled** — the last priced call cost less than twice the cheapest
  comparable provider.
- **Red, donut** — the last priced call cost at least twice that baseline. The
  white inner ring keeps the state readable without relying on colour alone.
- **Grey, hollow** — no priced call is known yet (new session, no API key,
  BYOK call, or prices unavailable).

Hovering the dot shows the provider, the ratio, the call cost versus the cheapest
route (with the baseline provider's name), and when that call happened.

## The problem

OpenRouter routes one model across many providers, and its default (Standard)
routing balances price, latency and availability. Most of the time that works
out — in the session this plugin was built in, a 136k-token
`deepseek/deepseek-v4.1-flash-1017` call was served by Pearl Research at
`$0.00062338`, while the cheapest healthy endpoint (Tenstorrent) would have
charged `$0.00046699` for the same tokens: 1.34×, entirely reasonable.

Occasionally it does not work out. The same model, same routing, a call served at
almost three times the cheapest route — a difference that never shows up in the
conversation:

| | Prompt | Completion | Cost |
|---|---|---|---|
| Cheapest comparable endpoint | 27,267 tok | 1,087 tok | `$0.00076274` |
| The call that actually ran | 27,267 tok | 1,087 tok | `$0.00196212` |

That is 2.57× for identical work. On a chat turn it is fractions of a cent; over
a working day of long contexts and reasoning tokens it is the difference between
a bill you expected and one you did not. Nothing in the composer says which
provider served the last call, so the only signal is the invoice at the end of
the month — after the money is gone.

Both comparisons are arithmetic on calls recorded from this project's own
sessions and fixtures; the test suite asserts those exact ratios, so the numbers
in this README cannot drift away from the code that produces them.

There is a second, quieter problem: the naive comparison is *wrong*. OpenRouter
keeps unavailable providers in its price list. On 2026-12-07 Sail Research was
the cheapest row for this model (`$0.02`/`$0.20` per million tokens) while
carrying `status: -5`, 0% twenty-four-hour uptime and no seat in the Standard
routing table. Comparing against it made every legitimate call look 2.6× too
expensive. A guard that cries wolf on healthy calls is worse than no guard, so
the baseline is filtered before it is used (below).

## The solution

One marker, read-only, that answers a single question after every call: **did
this call cost about as little as the cheapest route that could have served it?**

The guard reads what OpenRouter already reports about the call, computes the
ratio, and colours the dot. It never changes routing, never retries, and never
blocks a request: it makes the bill visible while the conversation is still open,
which is when you can still act on it.

![How the verdict is computed](assets/verdict.png)

### How the verdict is computed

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

Availability is what separates this from a price-list diff: OpenRouter keeps
unavailable providers out of its Standard routing pool while still listing their
price. Skipping those rows is why a healthy call stays green.

`ratio = total_cost / baseline`. The dot is green when `ratio < 2` (configurable)
and red otherwise. Every state carries the numbers it was built from, so the
tooltip can always explain itself.

### Timing

OpenRouter publishes generation metadata a little after the call finishes —
about one to two minutes in practice. The Host keeps the read pending through a
retry schedule and the Client keeps polling while a call is pending, so the dot
turns as soon as the record exists. The tooltip's "last call" time makes a
stale verdict visible. A verdict is never invented from list prices alone.

## Routing modes

The model menu gains a **Routing** row. It selects how OpenRouter picks the
provider for this session, and the choice is saved per session on the Host.
**Auto is the default**: a session starts on OpenRouter's routing and moves to
Floor as soon as the last priced call comes back red.

| Choice | What the request asks OpenRouter for | What actually changes | Dot |
|---|---|---|---|
| **Standard** | nothing: no `provider` field at all | OpenRouter default routing, which weighs cache-adjusted effective price, time to first token, throughput, reliability and 429s over the last ~30 minutes. The cheapest provider is not necessarily chosen: a provider 1.3× more expensive but faster can win. | green / red |
| **Nitro** | `sort: "throughput"`, `require_parameters: true`, `allow_fallbacks: true` | every request is served by the highest-throughput endpoint, whatever it costs — often several times the cheapest route. Tools and the rest of the request are still supported. | hidden |
| **Floor** | `sort: "price"`, `require_parameters: true`, `allow_fallbacks: true` | every request is served by the cheapest capable endpoint; on failure OpenRouter retries down the same price order, so a dead cheapest provider costs a retry, not the call. | hidden |
| **Cap** | `max_price: { prompt, completion }` in dollars per million tokens, no sort | default routing inside a ceiling: no provider priced above it can be picked. The ceiling starts at cheapest × `threshold`, widens to the cheapest candidate that still leaves `minCandidates` providers, and is not applied at all when the catalog cannot supply that many. A `404` (nothing fits) or `429` (the only candidate did not answer) is retried once without the ceiling. | hidden |
| **Auto** | Standard while the last verdict is green, Floor while it is red | the routing follows the dot: one red call moves the next request to the cheapest provider, the first green call moves it back. Mode changes apply from the next call; there is no cooldown, so a provider that is red on Standard one minute and healthy the next can alternate. | green / red |

The mode is stored per session, so two conversations can run different
routing at the same time — the Host attaches the session to the outgoing request
through the `llm/stream` waterfall, not through a global switch.

The dot disappears in the modes the person chose: a price verdict there would
judge a deliberate choice (Nitro buys speed, Floor is already the cheapest).
Auto keeps it, because that dot is what drives the switch.

Every request the plugin routes also opts into
`X-OpenRouter-Metadata: enabled`, so OpenRouter returns its decision with the
response (`selected` provider, the eligible endpoints, the attempt number).

The shapes it writes, exactly:

```jsonc
// Floor
"provider": { "sort": "price", "require_parameters": true, "allow_fallbacks": true }

// Nitro
"provider": { "sort": "throughput", "require_parameters": true, "allow_fallbacks": true }

// Cap — no sort, so default routing still balances speed inside the ceiling
"provider": {
  "require_parameters": true,
  "allow_fallbacks": true,
  "max_price": { "prompt": 0.06, "completion": 0.3 }   // $ per million tokens
}

// Standard, and Auto while green
// (no "provider" field: the request leaves the Host exactly as it was built)
```

### How the choice reaches the request

DSH has no routing field in the call contract — a loop-built request is
deep-frozen before adapters see it, and pi-ai's `openRouterRouting` compat field
is withheld from profile config. The Host therefore applies the mode through one
narrow fetch wrapper: it only touches URLs under the configured `baseUrl` that
end in `/chat/completions`, only rewrites a JSON string body, and hands every
other request through untouched. The session/model of the call in flight comes
from the `llm/stream` waterfall through an `AsyncLocalStorage`, which is what
lets two sessions run with different modes at the same time.

The ceiling is taken from the same endpoint adverts the dot compares against:
the cheapest comparable endpoint times the threshold, widened to the cheapest
candidate that leaves at least three comparable providers — a ceiling that
admits a single provider turns a cheap call into a failed one when that provider
rate-limits. A request rejected with `404` (nothing fits the ceiling) or `429`
(the only candidate did not answer) is retried once without the ceiling.

Two limits worth knowing: switching provider invalidates the provider-side
prompt cache, so on a long conversation Floor/Auto can cost more than the routing
saves; and this seam depends on the request format, which is why `routing: false`
turns it off completely and leaves every call on OpenRouter's default.

One caveat measured on live agent sessions: with tools in the request, OpenRouter
may try the cheapest advertised endpoint and fall back when it does not answer in
time — Sail Research is frequently throttled on its shared pool, and two
identical requests minutes apart selected Sail once and Wafer the other time. The
call then really costs what Wafer charges, so a red dot under Floor or Auto is
reporting a fallback, not a price-list mismatch. The baseline is restricted to
endpoints that advertise every parameter the request carried, so a provider that
cannot accept the request never sets it; a provider that accepts the request but
fails to answer is invisible to `/generation` and only shows up as the fallback
price.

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
   Guard**, not as its package name: the label comes from `meta.title` in
   `locale/<language>.json`, and the row icon from the package's `icon` field
   (or its exported `./icon`). That is why both are exported in `package.json`
   and the locale files carry a `meta` block; without them DSH falls back to the
   technical package name.

Requires DSH `>=0.2.2-rc.1 <0.3.0-0` and the Web GUI (the dot lives in the
composer's model label). Node.js 20 or newer.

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
| `providers` | `["openrouter"]` | DSH provider routes whose calls are read and whose model labels carry the dot. |
| `threshold` | `2` | The dot is red when the call costs at least this multiple of the cheapest route. |
| `priceTtlMs` | `600000` | Endpoint-price cache lifetime (60 s – 24 h). |
| `requestTimeoutMs` | `8000` | Deadline for one OpenRouter read. |
| `seedWindow` | `5000` | Trailing session events scanned for a call made before the plugin loaded. |
| `minCandidates` | `3` | Fewest comparable providers the price ceiling must leave; below this the ceiling is not applied. |

Every key above is editable from **Settings → Plugins → OpenRouter Cost Guard**:
the Host projects the plugin's `Config` schema into a form. The routing mode is
not a plugin setting — it belongs to the session and lives in the composer's
model menu.
| `routing` | `true` | Apply the selected routing mode to OpenRouter requests; `false` keeps every call on OpenRouter's default routing. |

## What it is not

- **Not preventive in Standard.** The money is already spent when the dot turns
  red. Only the `cap` and `floor` modes change the request, and only because you
  selected them.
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

## Market listing

The plugin is listed in the community registry that DSH's plugin market reads,
[awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin):
one entry file per plugin, picked up by
[dshmarket.com](https://dshmarket.com) and
[awesome-dsh-plugin.com](https://awesome-dsh-plugin.com) automatically.

The storefront screenshots are declared in `screenshots.json` at the repository
root, so they can be updated by pushing here instead of by a pull request to the
registry.

## Development

```sh
node --test
```

The suite covers price parsing and eligibility (including unavailable providers),
the exact cost arithmetic on real recorded calls (including cache hits), the
verdict boundary at 2×, config validation, the display metadata the GUI reads,
the routing modes and their request preferences, the price ceiling widening and
its refusal when too few candidates exist, the fetch seam (metadata header,
provider injection, pass-through, and the 404/429 ceiling retry), and a Host
integration run with OpenRouter stubbed at the fetch boundary
(event → state → route → mode persistence).

The figures in `assets/` are generated from their sibling HTML files with a
headless Chromium, so they can be re-rendered after a change:

```sh
chrome --headless=new --hide-scrollbars --force-device-scale-factor=2 \
  --window-size=1400,745 --screenshot=assets/states.png assets/states.html
chrome --headless=new --hide-scrollbars --force-device-scale-factor=2 \
  --window-size=1400,640 --screenshot=assets/verdict.png assets/verdict.html
```

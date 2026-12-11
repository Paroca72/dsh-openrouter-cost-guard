/**
 * Routing modes and the per-request OpenRouter preferences they produce.
 *
 * The mode is the person's choice, stored per Session by the Host. A mode turns
 * into a `provider` object for the request body (OpenRouter's provider routing
 * preferences); `standard` produces none, which is OpenRouter's own default.
 *
 * The price ceiling (`cap`) is derived from the same per-model endpoint adverts
 * the guard already prices calls with: it must leave at least a few candidates,
 * because a ceiling that admits a single provider turns a cheap call into a
 * failed one (a rate-limited cheapest route has nowhere to fall back to).
 *
 * @module dsh-openrouter-cost-guard/routing
 */
import { endpointFits, endpointSupportsParams, endpointSupportsTools, toPrice } from './pricing.js'

/** Every selectable mode, in menu order. */
export const MODES = ['standard', 'nitro', 'floor', 'cap', 'auto']

/** The mode a Session uses until it selects another one. */
export const DEFAULT_MODE = 'auto'

/** How many providers the `floor` pin lists, best first. */
export const ORDER_LIMIT = 3

/**
 * Normalize a stored or submitted mode.
 *
 * @param value - Raw value.
 * @returns One of {@link MODES}, or the default when the value is unknown.
 */
export function normalizeMode(value) {
  return MODES.includes(value) ? value : DEFAULT_MODE
}

/**
 * How long `auto` keeps the floor pin after a red call, in milliseconds.
 *
 * Without a hold the mode flips on every single call, because consecutive calls
 * of one session hit different cache states and land on different verdicts. The
 * hold makes the correction a decision rather than a reflex: entering the floor
 * is immediate, leaving it waits for the deadline to pass.
 */
export const AUTO_HOLD_MS = 90000

/**
 * The mode a call actually uses, resolving `auto`.
 *
 * `auto` follows the guard's own verdict for this model: a call that came back
 * red moves the next one to the cheapest provider, and it returns to
 * OpenRouter's default routing only once the verdict is green again and the
 * hold has expired.
 *
 * @param mode - The selected mode.
 * @param verdict - The last priced call's verdict for this session/model.
 * @param hold - Deadline (epoch ms) until which the floor pin is kept; set by
 *   the Host when a red call arms the switch.
 * @param now - Clock to compare the deadline against, in epoch milliseconds.
 * @returns The effective mode (never `auto`).
 */
export function effectiveMode(mode, verdict, hold = 0, now = 0) {
  const selected = normalizeMode(mode)
  if (selected !== 'auto') return selected
  if (verdict === 'expensive') return 'floor'
  if (Number.isFinite(hold) && hold > now) return 'floor'
  return 'standard'
}

/**
 * OpenRouter provider preferences for one effective mode.
 *
 * `require_parameters` keeps the routed pool to providers that accept the whole
 * request (tools included), and `allow_fallbacks` lets OpenRouter retry inside
 * the same constraints instead of failing on one bad endpoint.
 *
 * `floor` also carries an explicit `order` when the caller computed one: the
 * router's own `sort: price` ranks on the prompt price and keeps a warm prompt
 * cache where it is, so an input-cheap route outranks a route that is cheaper
 * for the whole call (a 3x cheaper completion price is invisible to it). The
 * order pins the call to the provider that is cheapest on the observed mix.
 *
 * @param mode - Effective mode.
 * @param cap - Price ceiling from {@link capFor}, used by `cap` only.
 * @param order - Provider names from {@link orderFor}, used by `floor` only.
 * @returns A `provider` object, or undefined for OpenRouter's default routing.
 */
export function preferencesFor(mode, cap, order) {
  if (mode === 'floor') {
    const prefs = { sort: 'price', require_parameters: true, allow_fallbacks: true }
    if (Array.isArray(order) && order.length > 0) prefs.order = order.slice(0, ORDER_LIMIT)
    return prefs
  }
  if (mode === 'nitro') return { sort: 'throughput', require_parameters: true, allow_fallbacks: true }
  if (mode === 'cap') {
    return cap === undefined ? undefined : { require_parameters: true, allow_fallbacks: true, max_price: cap }
  }
  return undefined
}

/**
 * Rank providers for the `floor` pin by what the whole call costs on them.
 *
 * The ranking prices the same prompt and completion tokens the last call of this
 * session/model burned, and it prices the prompt at the full rate: a pin moves
 * the call away from wherever the prompt cache is warm, so counting a cache hit
 * the pinned provider does not have would make the input price lie.
 *
 * That is exactly the ranking `sort: price` cannot express: it compares the
 * prompt price alone and therefore prefers a provider that is input-cheap and
 * output-expensive. On an output-heavy call the pinned provider wins even
 * though it forfeits the cache.
 *
 * @param endpoints - Endpoint adverts from the model's endpoints route.
 * @param tokens - Token counts of the last priced call.
 * @param requiredParams - Parameter names the request carries; a provider that
 *   cannot accept them is not a route.
 * @param limit - How many providers to return, best first.
 * @returns Provider names, cheapest whole-call route first; empty when the
 *   catalog cannot rank anything.
 */
export function orderFor(endpoints, tokens, requiredParams, limit = ORDER_LIMIT) {
  const promptTokens = Math.max(0, Math.trunc(tokens?.prompt ?? 0))
  const completionTokens = Math.max(0, Math.trunc(tokens?.completion ?? 0))
  const sized = promptTokens + completionTokens > 0
  const rows = []
  for (const endpoint of Array.isArray(endpoints) ? endpoints : []) {
    if (endpoint === null || typeof endpoint !== 'object') continue
    if (!endpointFits(endpoint, sized ? { prompt: promptTokens, completion: completionTokens } : { prompt: 0, completion: 0 })) continue
    if (!endpointSupportsTools(endpoint)) continue
    if (!endpointSupportsParams(endpoint, requiredParams)) continue
    const name = endpoint.provider_name
    if (typeof name !== 'string' || name === '') continue
    const prompt = toPrice(endpoint.pricing?.prompt)
    const completion = toPrice(endpoint.pricing?.completion)
    if (prompt === undefined || completion === undefined) continue
    // A free route cannot be a paid pin: routing to it is a different product.
    if (prompt === 0 && completion === 0) continue
    // Without a known mix, fall back to the advertised sum; with one, price the
    // whole call.
    const cost = sized ? promptTokens * prompt + completionTokens * completion : prompt + completion
    const seen = rows.find(row => row.name === name)
    // One provider can advertise several endpoints (different quantizations or
    // service tiers); only its cheapest route is a candidate for the pin.
    if (seen === undefined) rows.push({ name, cost })
    else if (cost < seen.cost) seen.cost = cost
  }
  rows.sort((a, b) => a.cost - b.cost)
  return rows.slice(0, Math.max(1, Math.floor(limit))).map(row => row.name)
}

/** Dollars per million tokens, the unit OpenRouter's `max_price` takes. */
function perMillion(row) {
  return { prompt: row.prompt * 1e6, completion: row.completion * 1e6 }
}

/**
 * A price ceiling that still leaves a usable pool.
 *
 * The ceiling starts at the cheapest comparable endpoint times the threshold.
 * When that admits fewer than `minProviders` endpoints, it widens to the
 * cheapest candidate that does admit them: the ceiling protects the wallet, it
 * must not leave the request one outage away from failing.
 *
 * @param endpoints - Endpoint adverts from the model's endpoints route.
 * @param threshold - Multiple of the cheapest route the ceiling allows.
 * @param minProviders - Fewest candidates the widened ceiling must admit.
 * @param requiredParams - Parameter names the request carries; a provider that
 *   cannot accept them is not a candidate for the ceiling either.
 * @returns `max_price` in dollars per million tokens, or undefined when the
 *   catalog cannot supply that many candidates at all (no ceiling is applied).
 */
export function capFor(endpoints, threshold, minProviders = 3, requiredParams) {
  const rows = []
  for (const endpoint of Array.isArray(endpoints) ? endpoints : []) {
    if (endpoint === null || typeof endpoint !== 'object') continue
    if (!endpointFits(endpoint, { prompt: 0, completion: 0 })) continue
    if (!endpointSupportsTools(endpoint)) continue
    if (!endpointSupportsParams(endpoint, requiredParams)) continue
    const prompt = toPrice(endpoint.pricing?.prompt)
    const completion = toPrice(endpoint.pricing?.completion)
    if (prompt === undefined || completion === undefined) continue
    // A free route cannot anchor a paid ceiling: everything would look expensive.
    if (prompt === 0 && completion === 0) continue
    rows.push({ prompt, completion })
  }
  const wanted = Math.max(1, Math.floor(minProviders))
  if (rows.length < wanted) return undefined
  const admits = (prompt, completion) => rows.filter(row => row.prompt <= prompt && row.completion <= completion).length
  const cheapest = rows.reduce((a, b) => (a.prompt + a.completion <= b.prompt + b.completion ? a : b))
  const limit = Number.isFinite(threshold) && threshold > 1 ? threshold : 2
  const start = { prompt: cheapest.prompt * limit, completion: cheapest.completion * limit }
  if (admits(start.prompt, start.completion) >= wanted) return perMillion(start)
  const ordered = [...rows].sort((a, b) => (a.prompt + a.completion) - (b.prompt + b.completion))
  for (const row of ordered) {
    if (admits(row.prompt, row.completion) >= wanted) return perMillion(row)
  }
  return perMillion(ordered[ordered.length - 1])
}

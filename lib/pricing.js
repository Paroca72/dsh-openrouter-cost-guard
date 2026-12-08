/**
 * Pure OpenRouter price arithmetic: endpoint eligibility, per-endpoint cost of
 * one call's token mix, the cheapest comparable provider, and the verdict.
 *
 * OpenRouter reports endpoint prices in dollars per token (as strings), so the
 * guard never converts to a display unit. Costs are compared for the SAME token
 * mix the provider actually burned, which is what makes a ratio between
 * providers meaningful when prompt and completion prices differ.
 *
 * @module dsh-openrouter-cost-guard/pricing
 */

/**
 * Parse one OpenRouter price value.
 *
 * OpenRouter omits prices, encodes them as strings, and uses -1 for router
 * models whose price depends on the model they pick; all of those read as
 * "unknown", never as a negative price.
 *
 * @param value - Raw price from the API.
 * @returns A finite, non-negative per-token price, or undefined.
 */
export function toPrice(value) {
  if (value === null || value === undefined || value === '') return undefined
  const price = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(price) && price >= 0 ? price : undefined
}

/**
 * Split an OpenRouter model id into the path segments the endpoints route takes.
 *
 * Handles the catalog's alias prefix (`~`) and a routing suffix (`:free`,
 * `:nitro`), neither of which names a different endpoint list.
 *
 * @param modelId - Model id such as `deepseek/deepseek-v4.1-flash`.
 * @returns Author and slug, or undefined when the id is not a two-part model id.
 */
export function splitModelId(modelId) {
  if (typeof modelId !== 'string') return undefined
  const aliasFree = modelId.startsWith('~') ? modelId.slice(1) : modelId
  const base = aliasFree.split(':', 1)[0]
  const slash = base.indexOf('/')
  if (slash <= 0 || slash === base.length - 1) return undefined
  return { author: base.slice(0, slash), slug: base.slice(slash + 1) }
}

/**
 * Cost of one call's token mix on one endpoint.
 *
 * @param pricing - The endpoint's `pricing` object.
 * @param tokens - Provider-native token counts of the call.
 * @param tokens.prompt - Prompt tokens, cache hits included.
 * @param tokens.completion - Completion tokens.
 * @param tokens.cached - Prompt tokens that hit the provider's cache.
 * @returns The cost in dollars, or undefined when this endpoint cannot be priced.
 */
export function endpointCost(pricing, tokens) {
  const prompt = toPrice(pricing?.prompt)
  const completion = toPrice(pricing?.completion)
  if (prompt === undefined || completion === undefined) return undefined
  // A free endpoint is not a comparable paid route: doubling zero would make
  // every paid call red, which is not what the guard is for.
  if (prompt === 0 && completion === 0) return undefined
  const promptTokens = Math.max(0, (tokens.prompt ?? 0) - (tokens.cached ?? 0))
  const cachedTokens = Math.min(Math.max(0, tokens.prompt ?? 0), Math.max(0, tokens.cached ?? 0))
  const cachePrice = toPrice(pricing?.input_cache_read) ?? prompt
  return promptTokens * prompt + cachedTokens * cachePrice + Math.max(0, tokens.completion ?? 0) * completion
}

/**
 * Whether an endpoint's advertised limits and health admit this call.
 *
 * Routing skips endpoints whose context window cannot hold the prompt, and
 * OpenRouter also keeps unavailable providers out of its Standard routing pool.
 * The price baseline must do the same: an advert can be cheap and still be a
 * route the request could never take. A negative `status` or a 0% 24-hour
 * uptime marks such a provider (Sail Research reports -5 / 0% while its cheap
 * price is still listed).
 *
 * @param endpoint - One endpoint advert from /models/{author}/{slug}/endpoints.
 * @param tokens - Provider-native token counts of the call.
 * @returns True when the endpoint could have served the call.
 */
export function endpointFits(endpoint, tokens) {
  const prompt = tokens.prompt ?? 0
  const completion = tokens.completion ?? 0
  if (typeof endpoint.status === 'number' && endpoint.status < 0) return false
  if (typeof endpoint.uptime_last_1d === 'number' && endpoint.uptime_last_1d === 0) return false
  if (typeof endpoint.context_length === 'number' && endpoint.context_length < prompt) return false
  if (typeof endpoint.max_prompt_tokens === 'number' && endpoint.max_prompt_tokens < prompt) return false
  if (typeof endpoint.max_completion_tokens === 'number' && completion > endpoint.max_completion_tokens) return false
  return true
}

/**
 * Whether an endpoint advertises every parameter the request actually sent.
 *
 * OpenRouter's `require_parameters` drops a provider that lacks any of them, so
 * such a provider is not a route this call could have taken — most visibly when
 * an agent request carries tools and the cheapest listed endpoint does not
 * really accept them.
 *
 * @param endpoint - One endpoint advert.
 * @param params - OpenRouter parameter names the request carried.
 * @returns False only when the advert lists its parameters and one is missing.
 */
export function endpointSupportsParams(endpoint, params) {
  if (!Array.isArray(params) || params.length === 0) return true
  const advertised = endpoint?.supported_parameters
  if (!Array.isArray(advertised)) return true
  return params.every(name => advertised.includes(name))
}

/**
 * Whether an endpoint advertises tool support.
 *
 * Agent-loop calls always carry tool schemas, so an endpoint that cannot accept
 * tools was never a candidate. An advert that omits `supported_parameters`
 * stays in the pool: absence is unknown, not a refusal.
 *
 * @param endpoint - One endpoint advert.
 * @returns False only when the advert explicitly lacks the `tools` parameter.
 */
export function endpointSupportsTools(endpoint) {
  return !Array.isArray(endpoint.supported_parameters)
    || endpoint.supported_parameters.includes('tools')
}

/**
 * The cheapest endpoint that could have served this call.
 *
 * Tool-capable endpoints win when at least one is priced, because the request
 * carried tools; if none advertises tools, every priced endpoint competes so an
 * incomplete catalog still yields a baseline.
 *
 * @param endpoints - Endpoint adverts from the model's endpoints route.
 * @param tokens - Provider-native token counts of the call.
 * @param requiredParams - Parameter names the request carried; endpoints that
 *   advertise their parameter list without all of them are not comparable.
 * @returns The cheapest comparable endpoint and its cost, or undefined.
 */
export function cheapestEndpoint(endpoints, tokens, requiredParams) {
  if (!Array.isArray(endpoints)) return undefined
  const comparable = []
  const priced = []
  for (const endpoint of endpoints) {
    if (!endpoint || typeof endpoint !== 'object') continue
    if (!endpointFits(endpoint, tokens)) continue
    const cost = endpointCost(endpoint.pricing, tokens)
    if (cost === undefined) continue
    priced.push({ cost, endpoint })
    if (!endpointSupportsParams(endpoint, requiredParams)) continue
    comparable.push({ cost, endpoint })
  }
  // When the adverts cannot name any provider that supports the request, the
  // catalog is incomplete about a call that did run: fall back rather than
  // reporting "no comparable price".
  const candidates = comparable.length > 0 ? comparable : priced
  if (candidates.length === 0) return undefined
  const toolAware = candidates.filter(candidate => endpointSupportsTools(candidate.endpoint))
  const pool = toolAware.length > 0 ? toolAware : candidates
  let best = pool[0]
  for (const candidate of pool) {
    if (candidate.cost < best.cost) best = candidate
  }
  return best
}

/**
 * Green/red decision for one call.
 *
 * @param usedCost - What the call actually cost (OpenRouter `total_cost`).
 * @param baselineCost - What the same tokens would have cost on the cheapest comparable endpoint.
 * @param threshold - Multiple of the baseline at or above which the dot turns red.
 * @returns The verdict: `ok`, `expensive`, or `unknown` when either side is missing.
 */
export function verdictOf(usedCost, baselineCost, threshold) {
  if (typeof usedCost !== 'number' || typeof baselineCost !== 'number') return 'unknown'
  if (baselineCost <= 0) return usedCost > 0 ? 'expensive' : 'ok'
  return usedCost < baselineCost * threshold ? 'ok' : 'expensive'
}

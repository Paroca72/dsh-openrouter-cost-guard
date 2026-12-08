/**
 * Turn one OpenRouter generation record plus the model's endpoint adverts into
 * the state the composer dot renders.
 *
 * The comparison is deliberately between the call's own cost and the cheapest
 * comparable provider priced on the SAME provider-native token mix: the point is
 * "how much more did this call cost than the cheapest route would have", not how
 * two list prices differ in the abstract.
 *
 * @module dsh-openrouter-cost-guard/guard
 */
import { cheapestEndpoint, verdictOf } from './pricing.js'

/** Read an integer token count, tolerating absent and malformed values. */
function tokenCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined
}

/** Read a non-negative dollar amount. */
function dollarAmount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** Keep wire state compact and stable through JSON. */
function roundCost(value) {
  return Math.round(value * 1e10) / 1e10
}

/**
 * Build the unknown state for one model: the dot stays grey and the tooltip
 * names why no verdict exists.
 *
 * @param model - Requested model id.
 * @param reason - Stable reason code rendered through the client dictionary.
 * @param at - Completion time of the call, in epoch milliseconds.
 * @returns One wire-safe state object.
 */
export function unknownState(model, reason, at) {
  return {
    model,
    providerName: null,
    tokensPrompt: 0,
    tokensCompletion: 0,
    cachedTokens: 0,
    usedCost: null,
    baselineCost: null,
    baselineProvider: null,
    ratio: null,
    verdict: 'unknown',
    reason,
    at,
  }
}

/**
 * Build the state for one priced call.
 *
 * @param input - One call's evidence.
 * @param input.generation - OpenRouter generation record.
 * @param input.endpoints - Endpoint adverts for the model that served the call.
 * @param input.threshold - Multiple of the cheapest cost at or above which the dot is red.
 * @param input.requestedModel - Model id the session asked for (the dot's key).
 * @param input.requiredParams - Parameter names the request carried, so the
 *   baseline skips providers OpenRouter would have filtered out.
 * @param input.eligible - Provider names OpenRouter considered for the request
 *   (from the router metadata); absent when the response carried none.
 * @param input.attempt - Attempt number that served the call; above 1 means the
 *   cheaper first choice did not answer.
 * @param input.at - Completion time of the call, in epoch milliseconds.
 * @returns One wire-safe state object.
 */
export function buildGuardState(input) {
  const { generation, endpoints, threshold, requestedModel, at, requiredParams, eligible, attempt } = input
  const tokens = {
    prompt: tokenCount(generation.native_tokens_prompt) ?? tokenCount(generation.tokens_prompt) ?? 0,
    completion: tokenCount(generation.native_tokens_completion) ?? tokenCount(generation.tokens_completion) ?? 0,
    cached: tokenCount(generation.native_tokens_cached) ?? 0,
  }
  const providerName = typeof generation.provider_name === 'string' && generation.provider_name !== ''
    ? generation.provider_name
    : null
  const usedCost = dollarAmount(generation.total_cost)
  // The router's own candidate list is authoritative: a provider it never
  // considered is not a route this call could have taken.
  const pool = Array.isArray(eligible) && eligible.length > 0 && Array.isArray(endpoints)
    ? endpoints.filter(endpoint => eligible.includes(endpoint?.provider_name))
    : endpoints
  const cheapest = cheapestEndpoint(pool !== undefined && pool.length > 0 ? pool : endpoints, tokens, requiredParams)
  const state = {
    model: requestedModel,
    providerName,
    tokensPrompt: tokens.prompt,
    tokensCompletion: tokens.completion,
    cachedTokens: tokens.cached,
    usedCost: usedCost === undefined ? null : roundCost(usedCost),
    baselineCost: cheapest === undefined ? null : roundCost(cheapest.cost),
    baselineProvider: cheapest === undefined || typeof cheapest.endpoint.provider_name !== 'string'
      ? null
      : cheapest.endpoint.provider_name,
    ratio: null,
    verdict: 'unknown',
    reason: undefined,
    at,
    ...typeof attempt === 'number' ? { attempt } : {},
    ...typeof attempt === 'number' && attempt > 1 ? { fallback: true } : {},
  }
  if (generation.is_byok === true) return { ...state, reason: 'byok' }
  if (usedCost === undefined) return { ...state, reason: 'cost-unavailable' }
  if (cheapest === undefined) return { ...state, reason: 'no-endpoints' }
  const ratio = cheapest.cost > 0 ? usedCost / cheapest.cost : usedCost > 0 ? Infinity : 0
  return {
    ...state,
    ratio: Number.isFinite(ratio) ? Math.round(ratio * 1000) / 1000 : null,
    verdict: verdictOf(usedCost, cheapest.cost, threshold),
  }
}

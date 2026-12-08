/**
 * The Host's request seam: one fetch wrapper that adds OpenRouter routing
 * preferences and the router-metadata opt-in to the calls this plugin routes.
 *
 * Why a wrapper: DSH hands the adapter a deep-frozen request (no routing field,
 * and `openRouterRouting` is withheld from profile config), so a plugin cannot
 * express routing through the public call contract. The wrapper is deliberately
 * narrow: it only touches URLs the caller recognises, only rewrites a JSON
 * string body, and hands the request through untouched when anything is
 * unexpected. A ceiling that OpenRouter rejects (404) or that leaves the request
 * without a fallback (429) is retried once without the ceiling, so routing can
 * never turn a cheap call into a lost one.
 *
 * @module dsh-openrouter-cost-guard/wire
 */

/** Header that makes OpenRouter return its routing decision on the response. */
export const METADATA_HEADER = 'x-openrouter-metadata'

/**
 * Build the wrapper.
 *
 * @param options - Wiring inputs.
 * @param options.als - AsyncLocalStorage carrying the session/model of the call in flight.
 * @param options.matches - Whether a URL belongs to the guarded OpenRouter endpoint.
 * @param options.resolve - Resolves the routing plan (`{ prefs }`) for one in-flight call.
 * @param options.fetchImpl - Explicit fetch to wrap; defaults to the one captured at install.
 * @returns The request function and an installer that patches `globalThis.fetch`.
 */
export function createWire({ als, matches, resolve, fetchImpl, observe }) {
  if (als === undefined || typeof als.getStore !== 'function') throw new Error('createWire needs an AsyncLocalStorage')
  if (typeof matches !== 'function') throw new Error('createWire needs a URL matcher')
  if (typeof resolve !== 'function') throw new Error('createWire needs a plan resolver')
  /** The fetch the wrapper dispatches to; install() freezes it before patching. */
  let dispatch = typeof fetchImpl === 'function' ? fetchImpl : undefined

  /**
   * Request-body keys that map onto OpenRouter's advertised parameter names.
   * Only the ones that can actually exclude a provider are listed: a provider's
   * `supported_parameters` decides whether it is a route for this call.
   */
  function requestParams(parsed) {
    const mapping = {
      tools: 'tools',
      tool_choice: 'tool_choice',
      parallel_tool_calls: 'parallel_tool_calls',
      reasoning: 'reasoning',
      reasoning_effort: 'reasoning',
      response_format: 'response_format',
      structured_outputs: 'structured_outputs',
      logprobs: 'logprobs',
      top_logprobs: 'top_logprobs',
      seed: 'seed',
      stop: 'stop',
      verbosity: 'verbosity',
    }
    const names = []
    for (const [key, name] of Object.entries(mapping)) {
      const value = parsed[key]
      if (value !== undefined && value !== null && value !== false) names.push(name)
    }
    return [...new Set(names)]
  }

  /** Clone one request with the metadata header and, when given, provider preferences. */
  function prepare(init, prefs) {
    if (init === undefined || init === null || typeof init !== 'object') return undefined
    const next = { ...init }
    const headers = new Headers(next.headers ?? {})
    headers.set(METADATA_HEADER, 'enabled')
    next.headers = headers
    const result = { init: next, ceiling: false, applied: false, params: [], bodyModel: '', bodyKeys: '', bodyProvider: '' }
    // A body this wrapper cannot read is left alone: headers still ride along.
    if (typeof next.body !== 'string' || next.body === '') return result
    let parsed
    try {
      parsed = JSON.parse(next.body)
    } catch {
      return result
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return result
    result.params = requestParams(parsed)
    result.bodyModel = typeof parsed.model === 'string' ? parsed.model : ''
    result.bodyKeys = Object.keys(parsed).slice(0, 24).join(',')
    if (prefs === undefined) return result
    parsed.provider = prefs
    next.body = JSON.stringify(parsed)
    result.applied = true
    result.ceiling = prefs.max_price !== undefined
    result.bodyProvider = JSON.stringify(parsed.provider).slice(0, 160)
    return result
  }

  /** One dispatch with the plugin's additions, or the untouched request. */
  async function run(call, input, init) {
    const store = als.getStore()
    const url0 = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
    observe?.({ kind: 'enter', url: typeof url0 === 'string' ? url0 : '', hasStore: store !== undefined, sessionId: store?.sessionId, model: store?.model })
    if (store === undefined) return call(input, init)
    // A Request object carries its own body; rewriting it is out of scope.
    if (init === undefined || init === null) return call(input, init)
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
    if (typeof url !== 'string' || !matches(url)) return call(input, init)
    let plan
    try {
      plan = await resolve(store)
    } catch {
      plan = undefined
    }
    const primary = prepare(init, plan?.prefs)
    if (primary === undefined) return call(input, init)
    observe?.({ kind: 'planned', prefs: plan?.prefs !== undefined, applied: primary.applied, ceiling: primary.ceiling, bodyKind: typeof init.body, sessionId: store?.sessionId, model: store?.model, params: primary.params, prefsJson: plan?.prefs === undefined ? '' : JSON.stringify(plan.prefs).slice(0, 200), bodyModel: primary.bodyModel, bodyKeys: primary.bodyKeys, bodyProvider: primary.bodyProvider })
    const response = await call(input, primary.init)
    observe?.({ kind: 'response', status: response.status })
    if (!primary.ceiling || (response.status !== 404 && response.status !== 429)) return response
    // No endpoint fit the ceiling, or the only one did not answer: try without it.
    try {
      await response.body?.cancel?.()
    } catch {
      // A body that cannot be cancelled is still discarded by the retry.
    }
    const retry = prepare(init, { ...plan.prefs, max_price: undefined })
    return call(input, retry === undefined ? init : retry.init)
  }

  return {
    /**
     * Dispatch one request through the wrapper.
     * @param input - Fetch input.
     * @param init - Fetch init.
     * @returns The fetch response.
     */
    request(input, init) {
      return run(dispatch ?? globalThis.fetch, input, init)
    },
    /**
     * Patch the process fetch for the lifetime of the plugin.
     * @returns A disposer restoring the previous fetch.
     */
    install() {
      const previous = globalThis.fetch
      dispatch = typeof fetchImpl === 'function' ? fetchImpl : previous
      const installed = (input, init) => run(dispatch, input, init)
      globalThis.fetch = installed
      return () => {
        if (globalThis.fetch === installed) globalThis.fetch = previous
      }
    },
  }
}
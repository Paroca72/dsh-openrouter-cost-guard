/**
 * OpenRouter Cost Guard — bundle entry (Host half).
 *
 * OpenRouter's default provider routing balances price and latency, but it can
 * pick a provider that costs several times the cheapest comparable one for the
 * same model, and nothing in the conversation says so. This plugin reads the
 * provider and cost of every finished call from OpenRouter's generation
 * metadata, compares that call with the cheapest endpoint priced on the SAME
 * token mix, and publishes one verdict per session/model over a same-origin
 * route. The Client half draws it as a dot before the composer's model name.
 *
 * The guard never adds model-visible content. When the person selects a routing
 * mode other than `standard`, the Host adds OpenRouter's own provider
 * preferences (and a price ceiling for `cap`) to the outgoing request through
 * a narrow fetch wrapper; `standard` sends the request exactly as it is. Every
 * guarded call also opts into OpenRouter's router metadata so the verdict can be
 * read from the response instead of waiting for the generation record.
 *
 * @module dsh-openrouter-cost-guard
 */
import { AsyncLocalStorage } from 'node:async_hooks'
// [DEBUG-a4f2] temporary request journal for the routing verification.
import { appendFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildGuardState, unknownState } from './lib/guard.js'
import { fetchGeneration, fetchModelEndpoints } from './lib/openrouter.js'
import { splitModelId } from './lib/pricing.js'
import { AUTO_HOLD_MS, DEFAULT_MODE, MODES, capFor, effectiveMode, normalizeMode, orderFor, preferencesFor } from './lib/routing.js'
import { createWire } from './lib/wire.js'

/** Loader row name; the patch inserts this plugin under the same id. */
export const name = 'openrouter-cost-guard'

/**
 * Hard dependencies. Sessions are the event source and the place the guard
 * state is keyed; the Web server serves the Client half's read route.
 */
export const inject = ['webServer', 'sessions']

/** Same-origin read route the Client half polls. */
const ROUTE = '/openrouter-cost-guard/state'

/** Same-origin write route the routing row uses to persist one session's mode. */
const MODE_ROUTE = '/openrouter-cost-guard/mode'

/** Largest accepted mode body: one session id and one mode name. */
const MODE_BODY_LIMIT = 4096

/** Shape an OpenRouter generation id may have before it is sent back to the API. */
const GENERATION_ID = /^gen-[0-9A-Za-z-]+$/

/**
 * OpenRouter publishes a generation's provider and cost a little after the call
 * completes (observed around one to two minutes). The guard keeps the read
 * pending through this schedule instead of giving up after the first 404, so the
 * dot turns as soon as the record exists.
 */
const GENERATION_RETRY_DELAYS_MS = [2000, 5000, 10000, 20000, 30000, 45000, 60000, 60000]

/** Transient metadata failures retry briefly; they are not a publication delay. */
const TRANSIENT_RETRY_DELAYS_MS = [1000, 3000]
const TRANSIENT_STATUS = new Set([429, 500, 502, 503, 504, 529])

const DEFAULT_CONFIG = {
  /** OpenRouter API root. */
  baseUrl: 'https://openrouter.ai/api/v1',
  /** Credential reference resolved per read, so a rotated key applies immediately. */
  apiKeyEnv: 'OPENROUTER_API_KEY',
  /** Provider routes whose calls the guard reads (pi-ai route keys). */
  providers: ['openrouter'],
  /** The dot is red when the call costs at least this multiple of the cheapest route. */
  threshold: 2,
  /** How long one model's endpoint prices stay cached, in milliseconds. */
  priceTtlMs: 600000,
  /** Deadline for one OpenRouter read, in milliseconds. */
  requestTimeoutMs: 8000,
  /** How many trailing session events the first read scans for an existing call. */
  seedWindow: 5000,
  /** Whether selected routing modes reach OpenRouter; false keeps every call on its default routing. */
  routing: true,
  /** Fewest comparable providers the price ceiling must leave before it is applied. */
  minCandidates: 3,
  /** How many providers the floor pin lists, best whole-call cost first. */
  orderLimit: 3,
  /** How long `auto` keeps the floor pin after a red call, in milliseconds. */
  autoHoldMs: AUTO_HOLD_MS,
}

/**
 * Normalize the row's config, rejecting unknown keys and out-of-range values.
 *
 * @param value - Raw config from the patch row.
 * @returns The complete configuration.
 */
export function normalizeConfig(value) {
  const raw = value === undefined || value === null ? {} : value
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('config must be a mapping')
  const known = new Set(Object.keys(DEFAULT_CONFIG))
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) throw new Error(`unknown config key "${key}"`)
  }
  const config = { ...DEFAULT_CONFIG }
  if (raw.baseUrl !== undefined && raw.baseUrl !== null) {
    if (typeof raw.baseUrl !== 'string' || !/^https?:\/\//.test(raw.baseUrl)) {
      throw new Error('baseUrl must be an absolute http(s) URL')
    }
    config.baseUrl = raw.baseUrl
  }
  if (raw.apiKeyEnv !== undefined && raw.apiKeyEnv !== null) {
    if (typeof raw.apiKeyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(raw.apiKeyEnv)) {
      throw new Error('apiKeyEnv must be an environment-variable name')
    }
    config.apiKeyEnv = raw.apiKeyEnv
  }
  if (raw.providers !== undefined && raw.providers !== null) {
    if (!Array.isArray(raw.providers) || raw.providers.length === 0
      || raw.providers.some(entry => typeof entry !== 'string' || entry === '')) {
      throw new Error('providers must be a non-empty list of provider route keys')
    }
    config.providers = [...raw.providers]
  }
  if (raw.threshold !== undefined && raw.threshold !== null) {
    if (typeof raw.threshold !== 'number' || !Number.isFinite(raw.threshold) || raw.threshold <= 1) {
      throw new Error('threshold must be a number greater than 1')
    }
    config.threshold = raw.threshold
  }
  if (raw.priceTtlMs !== undefined && raw.priceTtlMs !== null) {
    if (!Number.isInteger(raw.priceTtlMs) || raw.priceTtlMs < 60000 || raw.priceTtlMs > 86400000) {
      throw new Error('priceTtlMs must be an integer from 60000 to 86400000')
    }
    config.priceTtlMs = raw.priceTtlMs
  }
  if (raw.requestTimeoutMs !== undefined && raw.requestTimeoutMs !== null) {
    if (!Number.isInteger(raw.requestTimeoutMs) || raw.requestTimeoutMs < 1000 || raw.requestTimeoutMs > 30000) {
      throw new Error('requestTimeoutMs must be an integer from 1000 to 30000')
    }
    config.requestTimeoutMs = raw.requestTimeoutMs
  }
  if (raw.seedWindow !== undefined && raw.seedWindow !== null) {
    if (!Number.isInteger(raw.seedWindow) || raw.seedWindow < 0 || raw.seedWindow > 50000) {
      throw new Error('seedWindow must be an integer from 0 to 50000')
    }
    config.seedWindow = raw.seedWindow
  }
  if (raw.routing !== undefined && raw.routing !== null) {
    if (typeof raw.routing !== 'boolean') throw new Error('routing must be a boolean')
    config.routing = raw.routing
  }
  if (raw.minCandidates !== undefined && raw.minCandidates !== null) {
    if (!Number.isInteger(raw.minCandidates) || raw.minCandidates < 1 || raw.minCandidates > 20) {
      throw new Error('minCandidates must be an integer from 1 to 20')
    }
    config.minCandidates = raw.minCandidates
  }
  if (raw.orderLimit !== undefined && raw.orderLimit !== null) {
    if (!Number.isInteger(raw.orderLimit) || raw.orderLimit < 1 || raw.orderLimit > 10) {
      throw new Error('orderLimit must be an integer from 1 to 10')
    }
    config.orderLimit = raw.orderLimit
  }
  if (raw.autoHoldMs !== undefined && raw.autoHoldMs !== null) {
    if (!Number.isInteger(raw.autoHoldMs) || raw.autoHoldMs < 0 || raw.autoHoldMs > 3600000) {
      throw new Error('autoHoldMs must be an integer from 0 to 3600000')
    }
    config.autoHoldMs = raw.autoHoldMs
  }
  return config
}

/**
 * Harness schemastery, when this deployment ships it.
 *
 * The plugin settings page can only draw a form for a native schemastery graph
 * (the Host projects it into JSON Schema); a hand-written Standard Schema
 * validates but draws nothing. The import is optional so the plugin also loads
 * in a deployment that does not have the package — it then keeps the plain
 * validator and its parameters stay editable through the profile patch.
 */
let schemastery
let schemasteryError
try {
  // Resolved synchronously: the package ships a CJS build, and a top-level await
  // would make this Host module asynchronous for every loader that imports it.
  const loaded = createRequire(import.meta.url)('@deepseek-ai/schemastery')
  const factory = typeof loaded?.object === 'function'
    ? loaded
    : loaded?.default !== null && typeof loaded?.default?.object === 'function' ? loaded.default : undefined
  schemastery = factory
  if (factory === undefined) schemasteryError = 'schemastery loaded without a schema factory'
} catch (error) {
  schemastery = undefined
  schemasteryError = error instanceof Error ? error.message : String(error)
}

/** How the Host can read this plugin's configuration: a form, or values only. */
export const configSchemaKind = schemastery === undefined ? 'plain' : 'native'

/** Validator used when the Harness carries no schemastery. */
const PLAIN_CONFIG = {
  '~standard': {
    version: 1,
    vendor: 'openrouter-cost-guard',
    validate(value) {
      try {
        return { value: normalizeConfig(value) }
      } catch (error) {
        return { issues: [{ message: error instanceof Error ? error.message : String(error) }] }
      }
    },
  },
}

/** Every editable parameter, with the default {@link normalizeConfig} applies. */
export const Config = schemastery === undefined ? PLAIN_CONFIG : schemastery.object({
  threshold: schemastery.number().default(DEFAULT_CONFIG.threshold).min(1.0001)
    .description('The dot turns red when the last call costs at least this multiple of the cheapest comparable route.'),
  minCandidates: schemastery.number().default(DEFAULT_CONFIG.minCandidates).min(1).max(20).step(1),
  orderLimit: schemastery.number().default(DEFAULT_CONFIG.orderLimit).min(1).max(10).step(1),
  autoHoldMs: schemastery.number().default(DEFAULT_CONFIG.autoHoldMs).min(0).max(3600000).step(1000)
    .description('Fewest comparable providers the price ceiling must leave; below this the ceiling is not applied.'),
  routing: schemastery.boolean().default(DEFAULT_CONFIG.routing)
    .description('Apply the selected routing mode to OpenRouter requests. Off keeps every call on OpenRouter default routing.'),
  baseUrl: schemastery.string().default(DEFAULT_CONFIG.baseUrl).pattern(/^https?:\/\//)
    .description('OpenRouter API root.'),
  apiKeyEnv: schemastery.string().default(DEFAULT_CONFIG.apiKeyEnv)
    .description('Credential reference used to read generation metadata (never sent to the browser).'),
  providers: schemastery.array(schemastery.string()).default(DEFAULT_CONFIG.providers)
    .description('DSH provider routes whose calls are read and whose model labels carry the dot.'),
  priceTtlMs: schemastery.number().default(DEFAULT_CONFIG.priceTtlMs).min(60000).max(86400000).step(1000)
    .description('How long one model endpoint-price list stays cached, in milliseconds.'),
  requestTimeoutMs: schemastery.number().default(DEFAULT_CONFIG.requestTimeoutMs).min(1000).max(30000).step(500)
    .description('Deadline for one OpenRouter read, in milliseconds.'),
  seedWindow: schemastery.number().default(DEFAULT_CONFIG.seedWindow).min(0).max(50000).step(500)
    .description('Trailing session events scanned for a call made before the plugin loaded.'),
}).description('OpenRouter cost guard')

/**
 * Plugin entry: read every finished OpenRouter call and publish one verdict per
 * session/model for the Client half.
 *
 * @param ctx - Plugin context.
 * @param rawConfig - Row config, validated by {@link Config} and normalized again here.
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)

  /** sessionId → modelId → guard state, newest call wins. */
  const states = new Map()
  /** modelId → { at, endpoints, error } endpoint-price cache. */
  const prices = new Map()
  /** generationId → in-flight evaluation promise, so a re-delivered event reads once. */
  const inflight = new Map()
  /** Sessions whose history was already scanned for a pre-install call. */
  const seeded = new Set()
  /** sessionId → number of calls still waiting for OpenRouter's metadata. */
  const pending = new Map()
  /** sessionId → selected routing mode (absent means {@link DEFAULT_MODE}). */
  const modes = new Map()
  /** `sessionId\u0000model` → deadline until which `auto` keeps the floor pin. */
  const autoHold = new Map()
  /** sessionId → model → parameter names the last request carried. */
  const seenParams = new Map()
  /** sessionId → model → router metadata of the last routed call. */
  const routerMeta = new Map()
  /** Carries the session/model of the call in flight down to the fetch wrapper. */
  const als = new AsyncLocalStorage()

  const log = (message) => {
    try {
      ctx.logger?.warn?.(`[openrouter-cost-guard] ${message}`)
    } catch {
      // A diagnostic must never fail the read.
    }
  }

  /** Resolve the account key through the credential seam, then the launch environment. */
  async function resolveApiKey() {
    const credentials = ctx.get('credentials')
    if (credentials !== undefined && credentials !== null && typeof credentials.resolve === 'function') {
      try {
        const hit = await credentials.resolve(config.apiKeyEnv)
        if (hit !== null && typeof hit === 'object' && typeof hit.value === 'string' && hit.value !== '') {
          return hit.value
        }
      } catch {
        // Fall through to the plain environment.
      }
    }
    const fromEnv = process.env[config.apiKeyEnv]
    return typeof fromEnv === 'string' && fromEnv !== '' ? fromEnv : undefined
  }

  /** Read one generation record, waiting for OpenRouter's metadata to be published. */
  async function readGeneration(generationId, apiKey) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await fetchGeneration({
          baseUrl: config.baseUrl,
          apiKey,
          generationId,
          timeoutMs: config.requestTimeoutMs,
        })
      } catch (error) {
        const delay = error?.status === 404
          ? GENERATION_RETRY_DELAYS_MS[attempt]
          : TRANSIENT_STATUS.has(error?.status) ? TRANSIENT_RETRY_DELAYS_MS[attempt] : undefined
        if (delay !== undefined) {
          await new Promise(resolve => setTimeout(resolve, delay))
          continue
        }
        throw error
      }
    }
  }

  /** Read one model's endpoint prices through the cache. */
  async function readEndpoints(modelId) {
    const cached = prices.get(modelId)
    if (cached !== undefined) {
      const age = Date.now() - cached.at
      const ttl = cached.error !== undefined ? Math.min(60000, config.priceTtlMs) : config.priceTtlMs
      if (age < ttl) {
        if (cached.error !== undefined) throw cached.error
        return cached.endpoints
      }
    }
    const parts = splitModelId(modelId)
    if (parts === undefined) throw new Error(`model "${modelId}" is not an author/slug id`)
    try {
      const endpoints = await fetchModelEndpoints({
        baseUrl: config.baseUrl,
        author: parts.author,
        slug: parts.slug,
        timeoutMs: config.requestTimeoutMs,
      })
      prices.set(modelId, { at: Date.now(), endpoints })
      return endpoints
    } catch (error) {
      prices.set(modelId, { at: Date.now(), endpoints: [], error })
      throw error
    }
  }

  /** Track whether a session still has a call waiting for OpenRouter metadata. */
  function bumpPending(sessionId, delta) {
    const next = (pending.get(sessionId) ?? 0) + delta
    if (next > 0) pending.set(sessionId, next)
    else pending.delete(sessionId)
  }

  /** Publish one state unless a newer call already wrote that model. */
  function store(sessionId, state) {
    let byModel = states.get(sessionId)
    if (byModel === undefined) {
      byModel = new Map()
      states.set(sessionId, byModel)
    }
    const previous = byModel.get(state.model)
    if (previous !== undefined && previous.at > state.at) return
    byModel.set(state.model, state)
  }

  /** Describe one call: provider, cost, cheapest comparable cost, verdict. */
  async function evaluate(sessionId, modelId, generationId, at) {
    bumpPending(sessionId, 1)
    try {
      let apiKey
      try {
        apiKey = await resolveApiKey()
      } catch {
        apiKey = undefined
      }
      if (apiKey === undefined) {
        store(sessionId, unknownState(modelId, 'no-key', at))
        return
      }
      let generation
      try {
        generation = await readGeneration(generationId, apiKey)
      } catch {
        store(sessionId, unknownState(modelId, 'generation-unavailable', at))
        return
      }
      const pricedModel = typeof generation.model === 'string' && generation.model !== '' ? generation.model : modelId
      const candidates = pricedModel === modelId ? [modelId] : [pricedModel, modelId]
      let endpoints
      for (const candidate of candidates) {
        try {
          endpoints = await readEndpoints(candidate)
          break
        } catch {
          endpoints = undefined
        }
      }
      if (endpoints === undefined) {
        store(sessionId, unknownState(modelId, 'pricing-unavailable', at))
        return
      }
      const state = buildGuardState({
        generation,
        endpoints,
        threshold: config.threshold,
        requestedModel: modelId,
        requiredParams: paramsOf(sessionId, modelId),
        eligible: routerMetaOf(sessionId, modelId)?.available,
        attempt: routerMetaOf(sessionId, modelId)?.attempt,
        at,
      })
      if (state.verdict === 'expensive') armAutoHold(sessionId, modelId, Date.now())
      store(sessionId, state)
    } finally {
      bumpPending(sessionId, -1)
    }
  }

  /** Read one assistant message of a provider route this guard covers. */
  function handleEvent(session, event) {
    if (event === null || typeof event !== 'object' || event.type !== 'assistant/message') return
    const data = event.data
    if (data === null || typeof data !== 'object') return
    const message = typeof data.message === 'object' ? data.message : undefined
    const source = message !== null && typeof message === 'object' ? message.source : undefined
    if (source === null || typeof source !== 'object' || source.kind !== 'model') return
    if (!config.providers.includes(source.provider)) return
    if (data.interrupted === true) return
    const at = typeof event.time === 'number' ? event.time : Date.now()
    const replay = source.replayState
    const response = replay !== null && typeof replay === 'object' ? replay.response : undefined
    const generationId = response !== null && typeof response === 'object' ? response.responseId : undefined
    if (typeof generationId !== 'string' || !GENERATION_ID.test(generationId)) {
      store(session.id, unknownState(source.model, 'no-generation-id', at))
      return
    }
    if (inflight.has(generationId)) return
    const job = evaluate(session.id, source.model, generationId, at)
      .catch(() => {
        store(session.id, unknownState(source.model, 'generation-unavailable', at))
      })
      .finally(() => {
        inflight.delete(generationId)
      })
    inflight.set(generationId, job)
  }

  /**
   * On the first read for a session, price its most recent call per model: the
   * dot reflects the call that produced the visible answer instead of staying
   * grey until the next turn.
   */
  function seed(sessionId) {
    if (seeded.has(sessionId)) return
    seeded.add(sessionId)
    if (config.seedWindow === 0) return
    const session = ctx.sessions.get(sessionId)
    if (session === undefined || typeof session.snapshotEvents !== 'function') return
    let events
    try {
      events = session.snapshotEvents()
    } catch {
      return
    }
    const seen = new Set()
    const start = Math.max(0, events.length - config.seedWindow)
    for (let index = events.length - 1; index >= start; index -= 1) {
      const event = events[index]
      if (event === null || typeof event !== 'object' || event.type !== 'assistant/message') continue
      const source = event.data?.message?.source
      if (source === null || typeof source !== 'object' || source.kind !== 'model') continue
      if (!config.providers.includes(source.provider) || seen.has(source.model)) continue
      seen.add(source.model)
      handleEvent(session, event)
    }
  }

  /** Record the parameter names one request carried, per session and model. */
  function rememberParams(sessionId, model, params) {
    if (typeof sessionId !== 'string' || typeof model !== 'string' || model === '') return
    if (!Array.isArray(params)) return
    let byModel = seenParams.get(sessionId)
    if (byModel === undefined) {
      byModel = new Map()
      seenParams.set(sessionId, byModel)
    }
    byModel.set(model, params.filter(name => typeof name === 'string'))
  }

  /** Record the router's decision facts for the next verdict. */
  function rememberRouterMeta(sessionId, model, metadata) {
    if (typeof sessionId !== 'string' || typeof model !== 'string' || model === '') return
    if (metadata === null || typeof metadata !== 'object') return
    let byModel = routerMeta.get(sessionId)
    if (byModel === undefined) {
      byModel = new Map()
      routerMeta.set(sessionId, byModel)
    }
    byModel.set(model, metadata)
  }

  /** The router's decision facts for this session/model, when the response carried them. */
  function routerMetaOf(sessionId, model) {
    return routerMeta.get(sessionId)?.get(model)
  }

  /** The parameter names the last request for this session/model carried. */
  function paramsOf(sessionId, model) {
    return seenParams.get(sessionId)?.get(model)
  }

  /** The mode a session currently routes with. */
  function modeOf(sessionId) {
    return normalizeMode(modes.get(sessionId))
  }

  /** Key one session/model pair into the `auto` hold map. */
  function autoKey(sessionId, model) {
    return `${sessionId}\u0000${model}`
  }

  /** Deadline until which `auto` keeps the floor pin for this session/model. */
  function autoHoldUntil(sessionId, model) {
    const deadline = autoHold.get(autoKey(sessionId, model))
    return typeof deadline === 'number' ? deadline : 0
  }

  /**
   * Arm the `auto` hold after a red call.
   *
   * Entering the floor is immediate; leaving it waits for this deadline and for
   * a green verdict, so one expensive call cannot flip the mode back and forth
   * on every message of the same session.
   */
  function armAutoHold(sessionId, model, now) {
    if (!(config.autoHoldMs > 0)) return
    const key = autoKey(sessionId, model)
    const deadline = autoHold.get(key)
    if (typeof deadline === 'number' && deadline > now) return
    autoHold.set(key, now + config.autoHoldMs)
  }

  /** Whether one absolute URL is the guarded OpenRouter chat endpoint. */
  function matchesGuarded(url) {
    try {
      const target = new URL(url)
      const base = new URL(config.baseUrl)
      return target.host === base.host && target.pathname.endsWith('/chat/completions')
    } catch {
      return false
    }
  }

  /**
   * Resolve the routing plan for the call in flight.
   *
   * The plan is read here, not at selection time, because `auto` depends on the
   * last verdict and `cap` on prices that may still be loading.
   */
  async function planFor(store) {
    if (!config.routing) return undefined
    const state = states.get(store.sessionId)?.get(store.model)
    const mode = effectiveMode(
      modeOf(store.sessionId),
      state?.verdict,
      autoHoldUntil(store.sessionId, store.model),
      Date.now(),
    )
    if (mode === 'standard') return undefined
    if (mode === 'cap') {
      let endpoints
      try {
        endpoints = await readEndpoints(store.model)
      } catch {
        return undefined
      }
      const prefs = preferencesFor('cap', capFor(endpoints, config.threshold, config.minCandidates, paramsOf(store.sessionId, store.model)))
      return prefs === undefined ? undefined : { prefs }
    }
    if (mode === 'floor') {
      // The pin needs the current catalog; without it the router's own price
      // sort is still better than no constraint at all.
      let order
      try {
        order = orderFor(
          await readEndpoints(store.model),
          {
            prompt: state?.tokensPrompt ?? 0,
            completion: state?.tokensCompletion ?? 0,
            cached: state?.cachedTokens ?? 0,
          },
          paramsOf(store.sessionId, store.model),
          config.orderLimit,
        )
      } catch {
        order = undefined
      }
      return { prefs: preferencesFor('floor', undefined, order) }
    }
    const prefs = preferencesFor(mode)
    return prefs === undefined ? undefined : { prefs }
  }

  /**
   * [DEBUG-a4f2] Journal of the last few dispatched bodies and the routing
   * decision each one received. Removed when the diagnosis is closed.
   */
  const JOURNAL = join(tmpdir(), 'dsh-cost-guard-journal.jsonl')
  const journalIds = new Set()
  const journalLimit = 6
  try {
    writeFileSync(JOURNAL, '')
  } catch {
    // A journal that cannot be created only costs the diagnosis.
  }
  function journal(record) {
    try {
      appendFileSync(JOURNAL, JSON.stringify(record) + '\n')
    } catch {
      // Diagnostics never break a call.
    }
  }

  /** Last observed request-seam activity, published on the state route for diagnosis. */
  const wireStats = { entered: 0, planned: 0, withPrefs: 0, metadata: 0, lastBodyKind: '', statuses: {}, lastUrl: '', lastAt: 0, bySession: {} }
  const wire = createWire({
    als,
    matches: matchesGuarded,
    resolve: planFor,
    observe(event) {
      try {
        if (event.kind === 'enter') {
          wireStats.entered += 1
          wireStats.lastUrl = event.url.slice(0, 140)
          wireStats.lastAt = Date.now()
          if (typeof event.sessionId === 'string' && event.url.endsWith('/chat/completions')) {
            const row = wireStats.bySession[event.sessionId] ?? { calls: 0, injected: 0, lastPrefs: '', models: {} }
            row.calls += 1
            row.models[String(event.model)] = (row.models[String(event.model)] ?? 0) + 1
            if (Array.isArray(event.params)) row.lastParams = event.params
            wireStats.bySession[event.sessionId] = row
          }
        } else if (event.kind === 'planned') {
          wireStats.planned += 1
          // [DEBUG-a4f2] Keep the exact body that leaves the process.
          if (journalIds.size < journalLimit && event.applied === true && typeof event.body === 'string' && event.body !== '') {
            journalIds.add(String(event.callId))
            journal({ k: 'req', callId: event.callId, ts: Date.now(), sessionId: event.sessionId, model: event.model, applied: event.applied, prefs: event.prefsJson, keys: event.bodyKeys, body: event.body.slice(0, 400000) })
          }
          rememberParams(event.sessionId, event.model, event.params)
          wireStats.lastBodyKind = String(event.bodyKind)
          wireStats.lastPrefs = event.prefs === true
          wireStats.lastApplied = event.applied === true
          if (event.applied === true) {
            wireStats.withPrefs += 1
            const row = wireStats.bySession[event.sessionId]
            if (row !== undefined) {
              row.injected += 1
              row.lastPrefs = String(event.prefsJson ?? '')
              row.lastBodyKeys = String(event.bodyKeys ?? '')
              row.lastBodyModel = String(event.bodyModel ?? '')
              row.lastBodyProvider = String(event.bodyProvider ?? '')
            }
          }
        } else if (event.kind === 'response') {
          wireStats.statuses[event.status] = (wireStats.statuses[event.status] ?? 0) + 1
        } else if (event.kind === 'metadata') {
          wireStats.metadata += 1
          // [DEBUG-a4f2] Pair the decision with the body sent for that call.
          if (journalIds.has(String(event.callId))) {
            journal({ k: 'meta', callId: event.callId, ts: Date.now(), genId: event.generationId, sessionId: event.sessionId, selected: event.metadata?.selected, attempt: event.metadata?.attempt, availableCount: event.metadata?.available?.length, available: event.metadata?.available, raw: JSON.stringify(event.raw ?? null).slice(0, 6000) })
          }
          rememberRouterMeta(event.sessionId, event.model, event.metadata)
        }
      } catch {
        // A diagnostic must never break the request.
      }
    },
  })
  ctx.effect(() => wire.install(), 'openrouter-cost-guard: request seam')

  /**
   * Run one adapter stream inside the request context, so the fetch wrapper can
   * tell which session and model the outgoing call belongs to.
   */
  function wrapStream(store, stream) {
    const iterator = stream[Symbol.asyncIterator]()
    return {
      [Symbol.asyncIterator]() {
        return {
          next: () => als.run(store, () => iterator.next()),
          return: (value) => als.run(store, () => (iterator.return === undefined
            ? Promise.resolve({ done: true, value })
            : iterator.return(value))),
          throw: (error) => als.run(store, () => (iterator.throw === undefined
            ? Promise.reject(error)
            : iterator.throw(error))),
        }
      },
    }
  }

  /** Mark one guarded model call with its session, then delegate unchanged. */
  function handleStream(options, next) {
    if (options === null || typeof options !== 'object') return next()
    if (!config.routing || !config.providers.includes(options.provider)) return next()
    const sessionId = options.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') return next()
    const model = typeof options.model === 'string' ? options.model : ''
    try {
      return wrapStream({ sessionId, model }, next())
    } catch (error) {
      log(`request context failed: ${error instanceof Error ? error.message : String(error)}`)
      return next()
    }
  }

  ctx.on('llm/stream', handleStream)

  /** Read and validate one mode-change body. */
  async function readModeBody(req) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > MODE_BODY_LIMIT) throw new Error('body too large')
      chunks.push(chunk)
    }
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('body must be an object')
    const { sessionId, mode } = parsed
    if (typeof sessionId !== 'string' || sessionId === '' || sessionId.length > 200) throw new Error('"sessionId" is required')
    if (!MODES.includes(mode)) throw new Error(`"mode" must be one of ${MODES.join(', ')}`)
    return { sessionId, mode }
  }

  /** Serialize one session's states as plain JSON. */
  function statesOf(sessionId) {
    const byModel = states.get(sessionId)
    if (byModel === undefined) return {}
    return Object.fromEntries(byModel)
  }

  /** Answer one route request. */
  function send(res, status, payload) {
    const body = JSON.stringify(payload)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    })
    res.end(body)
  }

  ctx.on('session/event', handleEvent)
  ctx.on('session/disposed', (session) => {
    states.delete(session.id)
    seeded.delete(session.id)
    pending.delete(session.id)
    modes.delete(session.id)
    seenParams.delete(session.id)
    routerMeta.delete(session.id)
  })

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE,
    handler: (req, res) => {
      try {
        if (req.method !== 'GET') {
          send(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'GET is the supported method' } })
          return
        }
        const url = new URL(typeof req.url === 'string' ? req.url : ROUTE, 'http://127.0.0.1')
        const sessionId = url.searchParams.get('sessionId')
        if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 200) {
          send(res, 400, { ok: false, error: { code: 'bad-request', message: '"sessionId" is required' } })
          return
        }
        if ((states.get(sessionId)?.size ?? 0) === 0) seed(sessionId)
        send(res, 200, {
          ok: true,
          value: {
            sessionId,
            states: statesOf(sessionId),
            pending: (pending.get(sessionId) ?? 0) > 0,
            providers: [...config.providers],
            mode: modeOf(sessionId),
            modes: [...MODES],
            configSchema: configSchemaKind,
            wire: { ...wireStats, statuses: { ...wireStats.statuses } },
            ...schemasteryError === undefined ? {} : { configDiagnostic: schemasteryError },
          },
        })
      } catch (error) {
        log(`state route failed: ${error instanceof Error ? error.message : String(error)}`)
        send(res, 500, { ok: false, error: { code: 'internal', message: 'the guard state could not be read' } })
      }
    },
  }), 'openrouter-cost-guard: state route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: MODE_ROUTE,
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') {
          send(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'POST is the supported method' } })
          return
        }
        const { sessionId, mode } = await readModeBody(req)
        modes.set(sessionId, mode)
        send(res, 200, { ok: true, value: { sessionId, mode } })
      } catch (error) {
        send(res, 400, {
          ok: false,
          error: { code: 'bad-request', message: error instanceof Error ? error.message : 'invalid mode request' },
        })
      }
    },
  }), 'openrouter-cost-guard: mode route')
}

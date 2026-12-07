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
 * The Host reads only: the plugin never alters a request, a route, or a model
 * call. It adds no model-visible content.
 *
 * @module dsh-openrouter-cost-guard
 */
import { buildGuardState, unknownState } from './lib/guard.js'
import { fetchGeneration, fetchModelEndpoints } from './lib/openrouter.js'
import { splitModelId } from './lib/pricing.js'

/** Loader row name; the patch inserts this plugin under the same id. */
export const name = 'openrouter-cost-guard'

/**
 * Hard dependencies. Sessions are the event source and the place the guard
 * state is keyed; the Web server serves the Client half's read route.
 */
export const inject = ['webServer', 'sessions']

/** Same-origin read route the Client half polls. */
const ROUTE = '/openrouter-cost-guard/state'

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
  return config
}

/** Cordis accepts a Standard Schema; this hand-written one needs no dependency. */
export const Config = {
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
      store(sessionId, buildGuardState({
        generation,
        endpoints,
        threshold: config.threshold,
        requestedModel: modelId,
        at,
      }))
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
          },
        })
      } catch (error) {
        log(`state route failed: ${error instanceof Error ? error.message : String(error)}`)
        send(res, 500, { ok: false, error: { code: 'internal', message: 'the guard state could not be read' } })
      }
    },
  }), 'openrouter-cost-guard: state route')
}

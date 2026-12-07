/**
 * OpenRouter HTTP reads used by the guard: one generation's request metadata
 * (which provider served it and what it cost) and one model's per-provider
 * endpoint adverts (the price baseline).
 *
 * Both are reads of the account the API key belongs to; neither changes
 * routing, retries a model call, or writes anything.
 *
 * @module dsh-openrouter-cost-guard/openrouter
 */

/** A failed OpenRouter read, with the HTTP status when one was received. */
export class OpenRouterRequestError extends Error {
  /**
   * @param message - Operator-facing summary; never contains the API key.
   * @param options - Optional HTTP status.
   * @param options.status - Status returned by OpenRouter.
   */
  constructor(message, options = {}) {
    super(message)
    this.name = 'OpenRouterRequestError'
    if (options.status !== undefined) this.status = options.status
  }
}

const DEFAULT_TIMEOUT_MS = 8000

/** Join a base URL and a path without doubling or dropping the slash. */
function urlOf(baseUrl, path) {
  return `${String(baseUrl).replace(/\/+$/, '')}${path}`
}

/**
 * Read one JSON document from OpenRouter.
 *
 * @param url - Absolute request URL.
 * @param options - Request options.
 * @param options.apiKey - Bearer token, when the route needs one.
 * @param options.timeoutMs - Abort deadline for the whole read.
 * @returns The parsed JSON body.
 * @throws {OpenRouterRequestError} On transport failure, timeout, or a non-2xx reply.
 */
async function readJson(url, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      headers: {
        accept: 'application/json',
        ...(typeof options.apiKey === 'string' && options.apiKey !== ''
          ? { authorization: `Bearer ${options.apiKey}` }
          : {}),
      },
      signal: controller.signal,
    })
    const text = await response.text()
    if (!response.ok) {
      throw new OpenRouterRequestError(`OpenRouter answered ${response.status} on ${new URL(url).pathname}`, {
        status: response.status,
      })
    }
    try {
      return JSON.parse(text)
    } catch {
      throw new OpenRouterRequestError('OpenRouter answered with malformed JSON')
    }
  } catch (error) {
    if (error instanceof OpenRouterRequestError) throw error
    const aborted = error !== null && typeof error === 'object' && error.name === 'AbortError'
    throw new OpenRouterRequestError(aborted ? 'OpenRouter read timed out' : 'OpenRouter read failed')
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Read one generation's request metadata.
 *
 * @param options - Generation read options.
 * @param options.baseUrl - API root, such as https://openrouter.ai/api/v1.
 * @param options.apiKey - Account key that owns the generation.
 * @param options.generationId - OpenRouter generation id (`gen-…`).
 * @param options.timeoutMs - Abort deadline.
 * @returns The generation record (provider_name, total_cost, native token counts, …).
 * @throws {OpenRouterRequestError} When OpenRouter has no usable record yet.
 */
export async function fetchGeneration(options) {
  const body = await readJson(
    urlOf(options.baseUrl, `/generation?id=${encodeURIComponent(options.generationId)}`),
    { apiKey: options.apiKey, timeoutMs: options.timeoutMs },
  )
  const data = body !== null && typeof body === 'object' ? body.data : undefined
  if (data === null || typeof data !== 'object') {
    throw new OpenRouterRequestError('OpenRouter generation answer has no data')
  }
  return data
}

/**
 * Read every provider endpoint advertised for one model.
 *
 * @param options - Endpoint read options.
 * @param options.baseUrl - API root.
 * @param options.author - Model author segment.
 * @param options.slug - Model slug segment.
 * @param options.timeoutMs - Abort deadline.
 * @returns The endpoint adverts.
 * @throws {OpenRouterRequestError} When the model has no endpoint list.
 */
export async function fetchModelEndpoints(options) {
  const body = await readJson(
    urlOf(options.baseUrl, `/models/${encodeURIComponent(options.author)}/${encodeURIComponent(options.slug)}/endpoints`),
    { timeoutMs: options.timeoutMs },
  )
  const data = body !== null && typeof body === 'object' ? body.data : undefined
  const endpoints = data !== null && typeof data === 'object' ? data.endpoints : undefined
  if (!Array.isArray(endpoints)) {
    throw new OpenRouterRequestError('OpenRouter endpoint answer has no endpoint list')
  }
  return endpoints
}

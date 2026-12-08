import test from 'node:test'
import assert from 'node:assert/strict'
import {
  cheapestEndpoint, endpointCost, endpointFits, endpointSupportsTools, splitModelId, toPrice, verdictOf,
} from '../lib/pricing.js'

const tokens = { prompt: 1000, completion: 100, cached: 0 }
const pricing = (prompt, completion, cacheRead) => ({
  prompt: String(prompt),
  completion: String(completion),
  ...(cacheRead === undefined ? {} : { input_cache_read: String(cacheRead) }),
})

test('toPrice accepts non-negative finite numbers only', () => {
  assert.equal(toPrice('0.00000002'), 0.00000002)
  assert.equal(toPrice(0), 0)
  assert.equal(toPrice('-1'), undefined)
  assert.equal(toPrice('nope'), undefined)
  assert.equal(toPrice(null), undefined)
  assert.equal(toPrice(''), undefined)
})

test('splitModelId strips the alias prefix and routing suffix', () => {
  assert.deepEqual(splitModelId('deepseek/deepseek-v4.1-flash'), { author: 'deepseek', slug: 'deepseek-v4.1-flash' })
  assert.deepEqual(splitModelId('~deepseek/deepseek-v4-flash-latest'), { author: 'deepseek', slug: 'deepseek-v4-flash-latest' })
  assert.deepEqual(splitModelId('meta-llama/llama-3.1-8b-instruct:nitro'), { author: 'meta-llama', slug: 'llama-3.1-8b-instruct' })
  assert.equal(splitModelId('no-slash'), undefined)
  assert.equal(splitModelId('/leading'), undefined)
  assert.equal(splitModelId('trailing/'), undefined)
})

test('endpointCost prices cache hits at the cache rate', () => {
  const cache = { prompt: 1000, completion: 100, cached: 800 }
  const cost = endpointCost(pricing(0.000001, 0.000002, 0.0000001), cache)
  assert.equal(cost, 200 * 0.000001 + 800 * 0.0000001 + 100 * 0.000002)
})

test('endpointCost falls back to the prompt price when no cache rate exists', () => {
  const cost = endpointCost(pricing(0.000001, 0.000002), { prompt: 1000, completion: 100, cached: 800 })
  assert.equal(cost, 1000 * 0.000001 + 100 * 0.000002)
})

test('a free endpoint is not a comparable baseline', () => {
  assert.equal(endpointCost(pricing(0, 0), tokens), undefined)
})

test('endpointFits respects context and completion limits', () => {
  assert.equal(endpointFits({ context_length: 999 }, tokens), false)
  assert.equal(endpointFits({ context_length: 1000 }, tokens), true)
  assert.equal(endpointFits({ max_prompt_tokens: 999 }, tokens), false)
  assert.equal(endpointFits({ max_completion_tokens: 99 }, tokens), false)
  assert.equal(endpointFits({}, tokens), true)
})

test('an unavailable provider is not a routable baseline', () => {
  assert.equal(endpointFits({ status: -5 }, tokens), false)
  assert.equal(endpointFits({ uptime_last_1d: 0 }, tokens), false)
  assert.equal(endpointFits({ status: 0, uptime_last_1d: 100 }, tokens), true)
})

test('cheapestEndpoint ignores a cheap but unavailable provider', () => {
  const endpoints = [
    { provider_name: 'Sail Research', status: -5, uptime_last_1d: 0, context_length: 100000, supported_parameters: ['tools'], pricing: pricing(0.00000002, 0.0000002) },
    { provider_name: 'Ambient', status: 0, uptime_last_1d: 100, context_length: 100000, supported_parameters: ['tools'], pricing: pricing(0.000000045, 0.00000025) },
  ]
  assert.equal(cheapestEndpoint(endpoints, tokens).endpoint.provider_name, 'Ambient')
})

test('endpointSupportsTools treats an absent roster as unknown', () => {
  assert.equal(endpointSupportsTools({}), true)
  assert.equal(endpointSupportsTools({ supported_parameters: ['tools'] }), true)
  assert.equal(endpointSupportsTools({ supported_parameters: ['temperature'] }), false)
})

test('cheapestEndpoint prefers tool-capable endpoints over a cheaper bare one', () => {
  const endpoints = [
    { provider_name: 'Bare', context_length: 10000, pricing: pricing(0.000001, 0.000001), supported_parameters: ['temperature'] },
    { provider_name: 'Tools', context_length: 10000, pricing: pricing(0.000002, 0.000002), supported_parameters: ['tools'] },
  ]
  const best = cheapestEndpoint(endpoints, tokens)
  assert.equal(best.endpoint.provider_name, 'Tools')
})

test('cheapestEndpoint skips endpoints the call could not fit', () => {
  const endpoints = [
    { provider_name: 'Small', context_length: 10, pricing: pricing(0.000001, 0.000001), supported_parameters: ['tools'] },
    { provider_name: 'Large', context_length: 100000, pricing: pricing(0.000002, 0.000002), supported_parameters: ['tools'] },
  ]
  assert.equal(cheapestEndpoint(endpoints, tokens).endpoint.provider_name, 'Large')
})

test('verdictOf is green below the threshold and red at it', () => {
  assert.equal(verdictOf(1.99, 1, 2), 'ok')
  assert.equal(verdictOf(2, 1, 2), 'expensive')
  assert.equal(verdictOf(3, 1, 2), 'expensive')
  assert.equal(verdictOf(undefined, 1, 2), 'unknown')
  assert.equal(verdictOf(1, undefined, 2), 'unknown')
})

test('the baseline skips an endpoint that cannot accept the request parameters', () => {
  const bare = [
    { provider_name: 'Sail', status: 0, uptime_last_1d: 100, supported_parameters: ['tools'], pricing: { prompt: '0.00000002', completion: '0.0000002' } },
    { provider_name: 'Wafer', status: 0, uptime_last_1d: 100, supported_parameters: ['tools', 'reasoning'], pricing: { prompt: '0.000000036', completion: '0.0000005' } },
  ]
  const tokens = { prompt: 1000, completion: 100, cached: 0 }
  assert.equal(cheapestEndpoint(bare, tokens).endpoint.provider_name, 'Sail')
  assert.equal(cheapestEndpoint(bare, tokens, ['reasoning']).endpoint.provider_name, 'Wafer')
})

test('an advert with no supported parameters stays comparable', () => {
  const tokens = { prompt: 10, completion: 1, cached: 0 }
  const endpoints = [{ provider_name: 'Unknown', status: 0, pricing: { prompt: '0.00000001', completion: '0.0000001' } }]
  assert.equal(cheapestEndpoint(endpoints, tokens, ['reasoning']).endpoint.provider_name, 'Unknown')
})

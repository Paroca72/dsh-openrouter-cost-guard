import test from 'node:test'
import assert from 'node:assert/strict'
import { AUTO_HOLD_MS, MODES, DEFAULT_MODE, normalizeMode, effectiveMode, preferencesFor, capFor, orderFor } from '../lib/routing.js'
import { endpointCost } from '../lib/pricing.js'

const endpoints = [
  { provider_name: 'A', status: 0, uptime_last_1d: 100, supported_parameters: ['tools'], pricing: { prompt: '0.00000002', completion: '0.0000002' } },
  { provider_name: 'B', status: 0, uptime_last_1d: 100, supported_parameters: ['tools'], pricing: { prompt: '0.000000045', completion: '0.00000025' } },
  { provider_name: 'C', status: 0, uptime_last_1d: 100, supported_parameters: ['tools'], pricing: { prompt: '0.00000006', completion: '0.0000003' } },
  { provider_name: 'D', status: 0, uptime_last_1d: 100, supported_parameters: ['tools'], pricing: { prompt: '0.0000005', completion: '0.000002' } },
]

test('modes normalize to a known value with auto as the default', () => {
  assert.deepEqual(MODES, ['standard', 'nitro', 'floor', 'cap', 'auto'])
  assert.equal(DEFAULT_MODE, 'auto')
  assert.equal(normalizeMode('floor'), 'floor')
  assert.equal(normalizeMode('nope'), 'auto')
  assert.equal(normalizeMode(undefined), 'auto')
})

test('auto resolves from the last verdict and never stays auto', () => {
  assert.equal(effectiveMode('auto', 'expensive'), 'floor')
  assert.equal(effectiveMode('auto', 'ok'), 'standard')
  assert.equal(effectiveMode('auto', 'unknown'), 'standard')
  assert.equal(effectiveMode('auto', undefined), 'standard')
  assert.equal(effectiveMode('floor', 'ok'), 'floor')
})

test('each mode maps to the provider preferences it promises', () => {
  assert.equal(preferencesFor('standard'), undefined)
  assert.deepEqual(preferencesFor('floor'), { sort: 'price', require_parameters: true, allow_fallbacks: true })
  assert.deepEqual(preferencesFor('nitro'), { sort: 'throughput', require_parameters: true, allow_fallbacks: true })
  assert.equal(preferencesFor('cap', undefined), undefined)
  assert.deepEqual(preferencesFor('cap', { prompt: 60, completion: 300 }), {
    require_parameters: true,
    allow_fallbacks: true,
    max_price: { prompt: 60, completion: 300 },
  })
})

test('the ceiling widens until it leaves a usable pool', () => {
  // 2x the cheapest admits only A, so it widens to the cheapest candidate that admits three.
  assert.deepEqual(capFor(endpoints, 2, 3), { prompt: 0.06, completion: 0.3 })
  // With four candidates allowed the ceiling may include D.
  assert.deepEqual(capFor(endpoints, 2, 4), { prompt: 0.5, completion: 2 })
})

test('no ceiling without enough comparable candidates', () => {
  assert.equal(capFor([endpoints[0], endpoints[1]], 2, 3), undefined)
  assert.equal(capFor([], 2, 3), undefined)
  assert.equal(capFor(undefined, 2, 3), undefined)
})

test('unavailable and tool-less endpoints cannot anchor the ceiling', () => {
  const onlyOneHealthy = [
    endpoints[0],
    { ...endpoints[1], status: -5 },
    { ...endpoints[2], uptime_last_1d: 0 },
    { ...endpoints[3], supported_parameters: ['temperature'] },
  ]
  assert.equal(capFor(onlyOneHealthy, 2, 3), undefined)
})

test('the ceiling ignores a provider that cannot accept the request parameters', () => {
  const withoutReasoning = endpoints.map((endpoint, index) => index === 0
    ? { ...endpoint, supported_parameters: ['tools'] }
    : { ...endpoint, supported_parameters: ['tools', 'reasoning'] })
  // Sail/A is excluded, so the widened ceiling has to reach D to leave three.
  assert.deepEqual(capFor(withoutReasoning, 2, 3, ['reasoning']), { prompt: 0.5, completion: 2 })
})

/** One call's real mix from production: 33.7k prompt tokens, 6.6k completion. */
const productionTokens = { prompt: 33716, completion: 6572, cached: 0 }

test('the floor pin ranks providers by the whole call, not the prompt price', () => {
  // PromptCheap is cheaper on input (2.0e-8 vs 2.6e-8) and dearer on output
  // (1.5e-6 vs 2.6e-7): OpenRouter's sort: price picks it, the call does not.
  const catalog = [
    { provider_name: 'PromptCheap', status: 0, uptime_last_1d: 100, supported_parameters: ['tools'], pricing: { prompt: '0.00000002', completion: '0.0000015' } },
    { provider_name: 'Sail', status: 0, uptime_last_1d: 100, supported_parameters: ['tools'], pricing: { prompt: '0.000000026', completion: '0.00000026' } },
  ]
  assert.deepEqual(orderFor(catalog, productionTokens, []), ['Sail', 'PromptCheap'])
  // The observed production cost of this mix, per provider, confirms the order.
  assert.equal(Math.round(endpointCost(catalog[1].pricing, productionTokens) * 1e6) / 1e6, 0.002585)
  assert.equal(Math.round(endpointCost(catalog[0].pricing, productionTokens) * 1e6) / 1e6, 0.010532)
})

test('the pin keeps one entry per provider and honours the limit', () => {
  const catalog = [
    { provider_name: 'Sail', status: 0, uptime_last_1d: 100, supported_parameters: ['tools'], pricing: { prompt: '0.00000009', completion: '0.0000009' } },
    { provider_name: 'Sail', status: 0, uptime_last_1d: 100, supported_parameters: ['tools'], pricing: { prompt: '0.000000026', completion: '0.00000026' } },
    { provider_name: 'Mid', status: 0, uptime_last_1d: 100, supported_parameters: ['tools'], pricing: { prompt: '0.00000004', completion: '0.00000075' } },
    { provider_name: 'Slow', status: 0, uptime_last_1d: 100, supported_parameters: ['tools'], pricing: { prompt: '0.0000002', completion: '0.0000008' } },
  ]
  assert.deepEqual(orderFor(catalog, productionTokens, [], 2), ['Sail', 'Mid'])
  assert.deepEqual(orderFor(catalog, productionTokens, []), ['Sail', 'Mid', 'Slow'])
})

test('the pin drops routes the call cannot use', () => {
  const catalog = [
    { provider_name: 'NoTools', status: 0, uptime_last_1d: 100, supported_parameters: ['temperature'], pricing: { prompt: '0.000000001', completion: '0.00000001' } },
    { provider_name: 'Down', status: -5, uptime_last_1d: 0, supported_parameters: ['tools'], pricing: { prompt: '0.000000002', completion: '0.00000002' } },
    { provider_name: 'NoReasoning', status: 0, uptime_last_1d: 100, supported_parameters: ['tools'], pricing: { prompt: '0.000000003', completion: '0.00000003' } },
    { provider_name: 'Free', status: 0, uptime_last_1d: 100, supported_parameters: ['tools'], pricing: { prompt: '0', completion: '0' } },
    { provider_name: 'Sail', status: 0, uptime_last_1d: 100, supported_parameters: ['tools', 'reasoning'], pricing: { prompt: '0.000000026', completion: '0.00000026' } },
  ]
  assert.deepEqual(orderFor(catalog, productionTokens, ['reasoning']), ['Sail'])
})

test('without a known token mix the pin ranks on the advertised prices', () => {
  const catalog = [
    { provider_name: 'PromptCheap', status: 0, uptime_last_1d: 100, supported_parameters: ['tools'], pricing: { prompt: '0.00000002', completion: '0.0000015' } },
    { provider_name: 'Sail', status: 0, uptime_last_1d: 100, supported_parameters: ['tools'], pricing: { prompt: '0.000000026', completion: '0.00000026' } },
  ]
  assert.deepEqual(orderFor(catalog, undefined, []), ['Sail', 'PromptCheap'])
  assert.deepEqual(orderFor([], productionTokens, []), [])
})

test('auto enters the floor at once and leaves it only after the hold', () => {
  const now = 1_000
  assert.equal(effectiveMode('auto', 'expensive', 0, now), 'floor')
  assert.equal(effectiveMode('auto', 'ok', now + 1, now), 'floor')
  assert.equal(effectiveMode('auto', 'ok', now, now), 'standard')
  assert.equal(effectiveMode('auto', 'unknown', now + 1, now), 'floor')
  assert.equal(effectiveMode('nitro', 'expensive', now + 1, now), 'nitro')
  assert.equal(effectiveMode('standard', 'expensive', 0, now), 'standard')
})

test('the floor pin reaches the preferences and stays within the limit', () => {
  assert.deepEqual(preferencesFor('floor', undefined, ['Sail', 'Mid', 'Slow', 'Extra']), {
    sort: 'price',
    require_parameters: true,
    allow_fallbacks: true,
    order: ['Sail', 'Mid', 'Slow'],
  })
  // No ranking available keeps the previous behaviour: price sort alone.
  assert.deepEqual(preferencesFor('floor', undefined, []), { sort: 'price', require_parameters: true, allow_fallbacks: true })
})

test('the hold window is a real duration', () => {
  assert.equal(AUTO_HOLD_MS, 90000)
})

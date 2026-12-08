import test from 'node:test'
import assert from 'node:assert/strict'
import { MODES, DEFAULT_MODE, normalizeMode, effectiveMode, preferencesFor, capFor } from '../lib/routing.js'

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

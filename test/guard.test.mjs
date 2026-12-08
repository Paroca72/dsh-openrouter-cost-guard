import test from 'node:test'
import assert from 'node:assert/strict'
import { buildGuardState, unknownState } from '../lib/guard.js'

const endpoints = [
  {
    provider_name: 'Pearl Research',
    status: 0,
    uptime_last_1d: 100,
    context_length: 1048576,
    supported_parameters: ['tools', 'temperature'],
    pricing: { prompt: '0.00000006', completion: '0.0000003', input_cache_read: '0.000000003' },
  },
  {
    provider_name: 'Cheap Provider',
    status: 0,
    uptime_last_1d: 100,
    context_length: 1048576,
    supported_parameters: ['tools', 'temperature'],
    pricing: { prompt: '0.00000002', completion: '0.0000002', input_cache_read: '0.000000001' },
  },
]

// The real 2026-12-07 provider set: Sail Research lists the lowest price but is
// unavailable (status -5, 0% uptime) and is absent from Standard routing.
const liveEndpoints = [
  {
    provider_name: 'Sail Research',
    status: -5,
    uptime_last_1d: 0,
    context_length: 1048576,
    supported_parameters: ['tools'],
    pricing: { prompt: '0.00000002', completion: '0.0000002', input_cache_read: '0.000000001' },
  },
  endpoints[0],
  {
    provider_name: 'Ambient',
    status: 0,
    uptime_last_1d: 100,
    context_length: 1048576,
    supported_parameters: ['tools'],
    pricing: { prompt: '0.000000045', completion: '0.00000025', input_cache_read: '0.0000000025' },
  },
]

const generation = {
  model: 'deepseek/deepseek-v4.1-flash-20261017',
  provider_name: 'Pearl Research',
  tokens_prompt: 30098,
  tokens_completion: 1144,
  native_tokens_prompt: 27267,
  native_tokens_completion: 1087,
  native_tokens_cached: 0,
  total_cost: 0.00196212,
  is_byok: false,
}

const close = (actual, expected, epsilon = 1e-9) => {
  assert.ok(Math.abs(actual - expected) < epsilon, `${actual} != ${expected}`)
}

test('a call at ~2.57x the cheapest available endpoint is red and reports both costs', () => {
  const state = buildGuardState({
    generation,
    endpoints,
    threshold: 2,
    requestedModel: 'deepseek/deepseek-v4.1-flash-1017',
    at: 1000,
  })
  const baseline = 27267 * 0.00000002 + 1087 * 0.0000002
  close(state.baselineCost, baseline)
  close(state.usedCost, 0.00196212)
  close(state.ratio, 0.00196212 / baseline, 1e-3)
  assert.equal(state.verdict, 'expensive')
  assert.equal(state.providerName, 'Pearl Research')
  assert.equal(state.model, 'deepseek/deepseek-v4.1-flash-1017')
  assert.equal(state.tokensPrompt, 27267)
  assert.equal(state.tokensCompletion, 1087)
  assert.equal(state.baselineProvider, 'Cheap Provider')
  assert.equal(state.reason, undefined)
})

test('an unavailable cheaper provider does not turn a normal call red', () => {
  const state = buildGuardState({
    generation,
    endpoints: liveEndpoints,
    threshold: 2,
    requestedModel: 'deepseek/deepseek-v4.1-flash-1017',
    at: 1000,
  })
  const ambient = 27267 * 0.000000045 + 1087 * 0.00000025
  close(state.baselineCost, ambient)
  close(state.ratio, 0.00196212 / ambient, 1e-3)
  assert.equal(state.baselineProvider, 'Ambient')
  assert.equal(state.verdict, 'ok')
})

test('cache hits are billed at the cache rate on both sides', () => {
  const state = buildGuardState({
    generation: {
      ...generation,
      native_tokens_prompt: 28389,
      native_tokens_completion: 231,
      native_tokens_cached: 27264,
      total_cost: 0.000218592,
    },
    endpoints,
    threshold: 2,
    requestedModel: 'deepseek/deepseek-v4.1-flash-1017',
    at: 1000,
  })
  const baseline = (28389 - 27264) * 0.00000002 + 27264 * 0.000000001 + 231 * 0.0000002
  close(state.baselineCost, baseline)
  assert.equal(state.verdict, 'expensive')
})

test('a call below twice the baseline stays green', () => {
  const cheapEndpoints = [
    { provider_name: 'Cheap', context_length: 100000, supported_parameters: ['tools'], pricing: { prompt: '0.00000006', completion: '0.0000003' } },
    { provider_name: 'Pearl', context_length: 100000, supported_parameters: ['tools'], pricing: { prompt: '0.00000007', completion: '0.00000035' } },
  ]
  const state = buildGuardState({
    generation,
    endpoints: cheapEndpoints,
    threshold: 2,
    requestedModel: 'deepseek/deepseek-v4.1-flash-1017',
    at: 1000,
  })
  assert.equal(state.verdict, 'ok')
})

test('BYOK, missing cost and missing prices stay unknown', () => {
  const byok = buildGuardState({ generation: { ...generation, is_byok: true }, endpoints, threshold: 2, requestedModel: 'm', at: 1 })
  assert.equal(byok.verdict, 'unknown')
  assert.equal(byok.reason, 'byok')

  const noCost = buildGuardState({
    generation: { ...generation, total_cost: undefined },
    endpoints,
    threshold: 2,
    requestedModel: 'm',
    at: 1,
  })
  assert.equal(noCost.verdict, 'unknown')
  assert.equal(noCost.reason, 'cost-unavailable')

  const noPrices = buildGuardState({ generation, endpoints: [], threshold: 2, requestedModel: 'm', at: 1 })
  assert.equal(noPrices.verdict, 'unknown')
  assert.equal(noPrices.reason, 'no-endpoints')
})

test('unknownState names its reason and keeps the model', () => {
  const state = unknownState('deepseek/deepseek-v4.1-flash-1017', 'no-key', 7)
  assert.equal(state.model, 'deepseek/deepseek-v4.1-flash-1017')
  assert.equal(state.verdict, 'unknown')
  assert.equal(state.reason, 'no-key')
  assert.equal(state.usedCost, null)
  assert.equal(state.at, 7)
})

test('the baseline follows the router candidates and reports a fallback', () => {
  const endpoints = [
    { provider_name: 'Sail Research', status: 0, uptime_last_1d: 100, supported_parameters: ['tools'], pricing: { prompt: '0.00000002', completion: '0.0000002' } },
    { provider_name: 'Wafer', status: 0, uptime_last_1d: 100, supported_parameters: ['tools'], pricing: { prompt: '0.000000036', completion: '0.0000005' } },
  ]
  const generation = {
    model: 'a/b', provider_name: 'Wafer',
    native_tokens_prompt: 1000, native_tokens_completion: 100, native_tokens_cached: 0,
    total_cost: 0.00005, is_byok: false,
  }
  const base = { generation, endpoints, threshold: 2, requestedModel: 'a/b', at: 1 }
  const withSail = buildGuardState({ ...base, eligible: ['Sail Research', 'Wafer'], attempt: 1 })
  assert.equal(withSail.baselineProvider, 'Sail Research')
  assert.equal(withSail.fallback, undefined)
  const fallback = buildGuardState({ ...base, eligible: ['Wafer'], attempt: 2 })
  assert.equal(fallback.baselineProvider, 'Wafer')
  assert.equal(fallback.fallback, true)
  assert.equal(fallback.attempt, 2)
})

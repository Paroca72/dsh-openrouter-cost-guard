import test from 'node:test'
import assert from 'node:assert/strict'
import { Config, normalizeConfig } from '../index.js'

const validate = value => Config['~standard'].validate(value)

test('defaults are complete and valid', () => {
  const result = validate(undefined)
  assert.equal(result.issues, undefined)
  assert.equal(result.value.apiKeyEnv, 'OPENROUTER_API_KEY')
  assert.equal(result.value.threshold, 2)
  assert.equal(result.value.minCandidates, 3)
  assert.equal(result.value.routing, true)
  assert.deepEqual(result.value.providers, ['openrouter'])
})

test('the settings schema rejects a threshold at or below 1', () => {
  assert.ok(validate({ threshold: 1 }).issues)
})

test('normalizeConfig rejects unknown keys and invalid ranges', () => {
  assert.throws(() => normalizeConfig({ nope: true }), /unknown config key/)
  assert.throws(() => normalizeConfig({ threshold: 1 }), /greater than 1/)
  assert.throws(() => normalizeConfig({ threshold: '2' }))
  assert.throws(() => normalizeConfig({ providers: [] }))
  assert.throws(() => normalizeConfig({ requestTimeoutMs: 500 }))
  assert.throws(() => normalizeConfig({ baseUrl: 'ftp://example.com' }))
  assert.throws(() => normalizeConfig({ minCandidates: 0 }), /minCandidates/)
  assert.throws(() => normalizeConfig({ routing: 'yes' }), /routing/)
  assert.equal(normalizeConfig({ threshold: 1.5 }).threshold, 1.5)
})

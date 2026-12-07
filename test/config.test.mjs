import test from 'node:test'
import assert from 'node:assert/strict'
import { Config } from '../index.js'

const validate = value => Config['~standard'].validate(value)

test('defaults are complete and valid', () => {
  const result = validate(undefined)
  assert.equal(result.issues, undefined)
  assert.equal(result.value.apiKeyEnv, 'OPENROUTER_API_KEY')
  assert.equal(result.value.threshold, 2)
  assert.deepEqual(result.value.providers, ['openrouter'])
})

test('unknown keys and invalid ranges are rejected', () => {
  assert.ok(validate({ nope: true }).issues)
  assert.ok(validate({ threshold: 1 }).issues)
  assert.ok(validate({ threshold: '2' }).issues)
  assert.ok(validate({ providers: [] }).issues)
  assert.ok(validate({ requestTimeoutMs: 500 }).issues)
  assert.ok(validate({ baseUrl: 'ftp://example.com' }).issues)
  assert.equal(validate({ threshold: 1.5 }).value.threshold, 1.5)
})

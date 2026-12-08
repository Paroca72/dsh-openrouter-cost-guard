import test from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createWire, METADATA_HEADER } from '../lib/wire.js'

const URL_OK = 'https://openrouter.ai/api/v1/chat/completions'

function harness(plan, responder = () => new Response('{}', { status: 200 })) {
  const calls = []
  const als = new AsyncLocalStorage()
  const fetchImpl = async (input, init) => {
    calls.push({ input, init })
    return responder(calls.length, init)
  }
  const wire = createWire({
    als,
    matches: url => url.startsWith('https://openrouter.ai/'),
    resolve: () => plan,
    fetchImpl,
  })
  return { calls, als, wire }
}

const ok = () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })

function bodyOf(call) {
  return typeof call.init.body === 'string' ? JSON.parse(call.init.body) : undefined
}

test('a guarded call carries the metadata opt-in and the routing preferences', async () => {
  const { calls, als, wire } = harness({ prefs: { sort: 'price', require_parameters: true } })
  const response = await als.run({ sessionId: 's1', model: 'a/b' }, () => wire.request(URL_OK, {
    method: 'POST',
    headers: { authorization: 'Bearer key' },
    body: JSON.stringify({ model: 'a/b', messages: [] }),
  }))
  assert.equal(response.status, 200)
  assert.equal(calls.length, 1)
  assert.equal(new Headers(calls[0].init.headers).get(METADATA_HEADER), 'enabled')
  assert.equal(new Headers(calls[0].init.headers).get('authorization'), 'Bearer key')
  assert.deepEqual(bodyOf(calls[0]).provider, { sort: 'price', require_parameters: true })
  assert.equal(bodyOf(calls[0]).model, 'a/b')
})

test('a call outside the guarded context or endpoint is passed through untouched', async () => {
  const { calls, als, wire } = harness({ prefs: { sort: 'price' } })
  const init = { method: 'POST', body: JSON.stringify({ model: 'a/b' }) }
  await wire.request(URL_OK, init)
  await als.run({ sessionId: 's1' }, () => wire.request('https://api.example.com/chat/completions', init))
  assert.equal(calls.length, 2)
  assert.equal(calls[0].init.body, init.body)
  assert.equal(new Headers(calls[1].init.headers).get(METADATA_HEADER), null)
})

test('an unreadable body still gets the metadata opt-in', async () => {
  const { calls, als, wire } = harness({ prefs: { sort: 'price' } })
  const body = new Uint8Array([1, 2, 3])
  await als.run({ sessionId: 's1' }, () => wire.request(URL_OK, { method: 'POST', body }))
  assert.equal(new Headers(calls[0].init.headers).get(METADATA_HEADER), 'enabled')
  assert.equal(calls[0].init.body, body)
})

test('a ceiling OpenRouter rejects is retried once without it', async () => {
  const { calls, als, wire } = harness(
    { prefs: { sort: 'price', max_price: { prompt: 1, completion: 2 } } },
    attempt => attempt === 1 ? new Response('{}', { status: 404 }) : ok(),
  )
  const response = await als.run({ sessionId: 's1' }, () => wire.request(URL_OK, {
    method: 'POST',
    body: JSON.stringify({ model: 'a/b' }),
  }))
  assert.equal(response.status, 200)
  assert.equal(calls.length, 2)
  assert.deepEqual(bodyOf(calls[0]).provider.max_price, { prompt: 1, completion: 2 })
  assert.equal(bodyOf(calls[1]).provider.max_price, undefined)
  assert.equal(bodyOf(calls[1]).provider.sort, 'price')
})

test('a 429 with a ceiling is retried too, and other failures are not', async () => {
  const limited = harness(
    { prefs: { max_price: { prompt: 1, completion: 2 } } },
    attempt => attempt === 1 ? new Response('{}', { status: 429 }) : ok(),
  )
  const first = await limited.als.run({ sessionId: 's1' }, () => limited.wire.request(URL_OK, { method: 'POST', body: '{"model":"a/b"}' }))
  assert.equal(first.status, 200)
  assert.equal(limited.calls.length, 2)

  const broken = harness({ prefs: { max_price: { prompt: 1, completion: 2 } } }, () => new Response('{}', { status: 500 }))
  const second = await broken.als.run({ sessionId: 's1' }, () => broken.wire.request(URL_OK, { method: 'POST', body: '{"model":"a/b"}' }))
  assert.equal(second.status, 500)
  assert.equal(broken.calls.length, 1)
})

test('install patches the process fetch and its disposer restores it', async () => {
  const previous = globalThis.fetch
  const fake = async () => ok()
  globalThis.fetch = fake
  try {
    const wire = createWire({ als: new AsyncLocalStorage(), matches: () => false, resolve: () => undefined })
    const dispose = wire.install()
    assert.notEqual(globalThis.fetch, fake)
    const response = await globalThis.fetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', body: '{}' })
    assert.equal(response.status, 200)
    dispose()
    assert.equal(globalThis.fetch, fake)
  } finally {
    globalThis.fetch = previous
  }
})

test('a request without routing still reports the parameters it carried', async () => {
  const seen = []
  const als = new AsyncLocalStorage()
  const wire = createWire({
    als,
    matches: () => true,
    resolve: () => undefined,
    fetchImpl: async () => new Response('{}', { status: 200 }),
    observe: event => seen.push(event),
  })
  await als.run({ sessionId: 's1', model: 'a/b' }, () => wire.request('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'a/b', tools: [], reasoning_effort: 'high', temperature: 0.2 }),
  }))
  const planned = seen.find(event => event.kind === 'planned')
  assert.ok(planned, 'the request was observed')
  assert.deepEqual(planned.params.sort(), ['reasoning', 'tools'])
})

test('the router metadata is read from the stream without disturbing it', async () => {
  const seen = []
  const sse = [
    'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
    'data: {"openrouter_metadata":{"attempt":2,"summary":"available=2, selected=Wafer","endpoints":{"available":[{"provider":"Wafer"},{"provider":"Wafer"},{"provider":"Sail Research"}]}}}\n\ndata: [DONE]\n\n',
  ]
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of sse) controller.enqueue(new TextEncoder().encode(chunk))
      controller.close()
    },
  })
  const als = new AsyncLocalStorage()
  const wire = createWire({
    als,
    matches: () => true,
    resolve: () => undefined,
    fetchImpl: async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    observe: event => seen.push(event),
  })
  const response = await als.run({ sessionId: 's1', model: 'a/b' }, () => wire.request('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'a/b' }),
  }))
  const text = await response.text()
  assert.ok(text.includes('openrouter_metadata'), 'the consumer still sees the payload')
  const meta = seen.find(event => event.kind === 'metadata')
  assert.ok(meta, 'metadata was observed')
  assert.equal(meta.metadata.attempt, 2)
  assert.deepEqual(meta.metadata.available, ['Wafer', 'Sail Research'])
})

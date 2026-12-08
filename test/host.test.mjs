import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

const GENERATION = {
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

const ENDPOINTS = [
  {
    provider_name: 'Pearl Research',
    context_length: 1048576,
    supported_parameters: ['tools'],
    pricing: { prompt: '0.00000006', completion: '0.0000003', input_cache_read: '0.000000003' },
  },
  {
    provider_name: 'Sail Research',
    context_length: 1048576,
    supported_parameters: ['tools'],
    pricing: { prompt: '0.00000002', completion: '0.0000002', input_cache_read: '0.000000001' },
  },
]

const ASSISTANT_EVENT = {
  type: 'assistant/message',
  time: 5000,
  data: {
    turn: 1,
    step: 1,
    message: {
      role: 'assistant',
      content: [],
      source: {
        kind: 'model',
        provider: 'openrouter',
        model: 'deepseek/deepseek-v4.1-flash-1017',
        replayState: { kind: 'pi-ai', version: 2, response: { responseId: 'gen-test-1' } },
      },
    },
  },
}

const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

function createContext({ credentials, sessions = [] } = {}) {
  const handlers = new Map()
  const routes = []
  const ctx = {
    logger: { warn() {} },
    on(type, handler) {
      handlers.set(type, handler)
      return () => {}
    },
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      return name === 'credentials' ? credentials : undefined
    },
    sessions: {
      get: id => sessions.find(session => session.id === id),
      list: () => sessions,
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
  }
  return { ctx, handlers, routes }
}

function makeRes() {
  const out = { status: 0, headers: null, body: undefined }
  return {
    out,
    writeHead(status, headers) {
      out.status = status
      out.headers = headers
    },
    end(body) {
      out.body = body
    },
  }
}

function readStates(route, sessionId) {
  const res = makeRes()
  route.handler({ method: 'GET', url: `${route.path}?sessionId=${encodeURIComponent(sessionId)}` }, res)
  assert.equal(res.out.status, 200)
  return JSON.parse(res.out.body)
}

async function waitForState(route, sessionId, modelId) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const payload = readStates(route, sessionId)
    const state = payload.value.states[modelId]
    if (state !== undefined) return state
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('guard state did not appear')
}

const withFetch = async (fn) => {
  const original = globalThis.fetch
  try {
    await fn()
  } finally {
    globalThis.fetch = original
  }
}

test('a finished call becomes a red verdict on the read route', async () => {
  await withFetch(async () => {
    globalThis.fetch = async url => {
      const value = String(url)
      if (value.includes('/generation?id=')) return json({ data: GENERATION })
      if (value.includes('/endpoints')) return json({ data: { endpoints: ENDPOINTS } })
      return new Response('not found', { status: 404 })
    }
    const credentials = { resolve: async () => ({ value: 'sk-test', source: 'test' }) }
    const { ctx, handlers, routes } = createContext({ credentials })
    apply(ctx, {})

    handlers.get('session/event')({ id: 's1' }, ASSISTANT_EVENT)
    const state = await waitForState(routes[0], 's1', 'deepseek/deepseek-v4.1-flash-1017')

    assert.equal(state.verdict, 'expensive')
    assert.equal(state.providerName, 'Pearl Research')
    assert.equal(state.usedCost, 0.00196212)
    assert.ok(Math.abs(state.ratio - 2.572) < 0.01)
    assert.deepEqual(readStates(routes[0], 's1').value.providers, ['openrouter'])
  })
})

test('an unavailable API key yields an explicit unknown state', async () => {
  await withFetch(async () => {
    const previous = process.env.OPENROUTER_API_KEY
    delete process.env.OPENROUTER_API_KEY
    try {
      const credentials = { resolve: async () => undefined }
      const { ctx, handlers, routes } = createContext({ credentials })
      apply(ctx, {})
      handlers.get('session/event')({ id: 's2' }, ASSISTANT_EVENT)
      const state = await waitForState(routes[0], 's2', 'deepseek/deepseek-v4.1-flash-1017')
      assert.equal(state.verdict, 'unknown')
      assert.equal(state.reason, 'no-key')
    } finally {
      if (previous !== undefined) process.env.OPENROUTER_API_KEY = previous
    }
  })
})

test('the first read prices the call already in the session history', async () => {
  await withFetch(async () => {
    globalThis.fetch = async url => {
      const value = String(url)
      if (value.includes('/generation?id=')) return json({ data: GENERATION })
      if (value.includes('/endpoints')) return json({ data: { endpoints: ENDPOINTS } })
      return new Response('not found', { status: 404 })
    }
    const credentials = { resolve: async () => ({ value: 'sk-test', source: 'test' }) }
    const session = { id: 's3', snapshotEvents: () => [ASSISTANT_EVENT] }
    const { ctx, routes } = createContext({ credentials, sessions: [session] })
    apply(ctx, {})

    const state = await waitForState(routes[0], 's3', 'deepseek/deepseek-v4.1-flash-1017')
    assert.equal(state.verdict, 'expensive')
  })
})

test('a canonical generation model falls back to the requested model endpoints', async () => {
  await withFetch(async () => {
    globalThis.fetch = async url => {
      const value = String(url)
      if (value.includes('/generation?id=')) return json({ data: GENERATION })
      if (value.includes('/models/deepseek/deepseek-v4.1-flash-20261017/endpoints')) {
        return new Response('not found', { status: 404 })
      }
      if (value.includes('/models/deepseek/deepseek-v4.1-flash-1017/endpoints')) {
        return json({ data: { endpoints: ENDPOINTS } })
      }
      return new Response('not found', { status: 404 })
    }
    const credentials = { resolve: async () => ({ value: 'sk-test', source: 'test' }) }
    const { ctx, handlers, routes } = createContext({ credentials })
    apply(ctx, {})
    handlers.get('session/event')({ id: 's4' }, ASSISTANT_EVENT)
    const state = await waitForState(routes[0], 's4', 'deepseek/deepseek-v4.1-flash-1017')
    assert.equal(state.verdict, 'expensive')
  })
})

test('the routing mode is read and saved per session', async () => {
  const credentials = { resolve: async () => ({ value: 'sk-test', source: 'test' }) }
  const { ctx, routes } = createContext({ credentials })
  apply(ctx, {})

  const stateRoute = routes.find(route => route.path === '/openrouter-cost-guard/state')
  const modeRoute = routes.find(route => route.path === '/openrouter-cost-guard/mode')
  assert.ok(stateRoute, 'state route registered')
  assert.ok(modeRoute, 'mode route registered')

  const initial = readStates(stateRoute, 's9')
  assert.equal(initial.value.mode, 'auto')
  assert.deepEqual(initial.value.modes, ['standard', 'nitro', 'floor', 'cap', 'auto'])

  const post = async (body) => {
    const req = (async function* () { yield Buffer.from(JSON.stringify(body)) })()
    req.method = 'POST'
    const res = makeRes()
    await modeRoute.handler(req, res)
    return res
  }

  const saved = await post({ sessionId: 's9', mode: 'floor' })
  assert.equal(saved.out.status, 200)
  assert.equal(readStates(stateRoute, 's9').value.mode, 'floor')

  const rejected = await post({ sessionId: 's9', mode: 'turbo' })
  assert.equal(rejected.out.status, 400)
  assert.equal(readStates(stateRoute, 's9').value.mode, 'floor')
})

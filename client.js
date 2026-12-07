/**
 * OpenRouter Cost Guard — Client half.
 *
 * Contributes one non-interactive dot to the composer model label
 * (`conversation.input.model.label`), before the model name:
 *
 *  - green, filled: the last call cost less than twice the cheapest comparable
 *    provider for the same model;
 *  - red, donut: the last call cost at least twice that baseline (the extra
 *    white ring keeps the state readable without relying on colour alone);
 *  - grey, hollow: no priced call is known yet.
 *
 * State comes from the Host route `/openrouter-cost-guard/state` and is polled
 * while this session is running or a call is still waiting for OpenRouter's
 * metadata, so an idle composer with no pending call does no network work. The element stays inside the slot contract: it
 * renders content only, never takes clicks, and leaves search, focus, and the
 * trigger's accessibility text to the model selector.
 *
 * React arrives from the browser module table; no Harness client package is
 * imported directly.
 */
window.__ModuleLoader__.load({
  id: 'dsh-openrouter-cost-guard',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ROUTE = '/openrouter-cost-guard/state'
    const POLL_MS = 2000
    /** Provider routes whose labels carry the dot; the Host reports its configured list. */
    let guardedProviders = ['openrouter']

    const DICTS = {
      en: {
        'dot.cheapest': 'the cheapest available',
        'dot.lastCall': 'last call',
        'dot.unknown': 'Cost guard: no data yet',
        'dot.unknown.no-key': 'Cost guard: no OpenRouter API key',
        'dot.unknown.no-generation-id': 'Cost guard: this call reported no OpenRouter generation id',
        'dot.unknown.generation-unavailable': 'Cost guard: OpenRouter generation details are not available',
        'dot.unknown.pricing-unavailable': 'Cost guard: OpenRouter provider prices are not available',
        'dot.unknown.byok': 'Cost guard: BYOK call, price comparison unavailable',
        'dot.unknown.no-endpoints': 'Cost guard: no comparable provider prices',
        'dot.unknown.cost-unavailable': 'Cost guard: OpenRouter did not report this call cost',
      },
      it: {
        'dot.cheapest': 'il minimo disponibile',
        'dot.lastCall': 'ultima chiamata',
        'dot.unknown': 'Guardia costi: nessun dato',
        'dot.unknown.no-key': 'Guardia costi: chiave API OpenRouter assente',
        'dot.unknown.no-generation-id': 'Guardia costi: la chiamata non ha restituito un id generazione OpenRouter',
        'dot.unknown.generation-unavailable': 'Guardia costi: dettagli della generazione OpenRouter non disponibili',
        'dot.unknown.pricing-unavailable': 'Guardia costi: prezzi dei provider OpenRouter non disponibili',
        'dot.unknown.byok': 'Guardia costi: chiamata BYOK, confronto prezzi non disponibile',
        'dot.unknown.no-endpoints': 'Guardia costi: nessun prezzo comparabile',
        'dot.unknown.cost-unavailable': 'Guardia costi: OpenRouter non ha riportato il costo della chiamata',
      },
    }

    /** Language chosen by the GUI (the locale plugin writes `<html lang>`). */
    function language() {
      const tag = typeof document !== 'undefined' ? String(document.documentElement.lang ?? '') : ''
      const primary = tag.toLowerCase().split('-')[0]
      return DICTS[primary] === undefined ? 'en' : primary
    }

    /** Translate one dot string, falling back to English and then to the key. */
    function t(key) {
      const lang = language()
      return (DICTS[lang] && DICTS[lang][key]) ?? DICTS.en[key] ?? key
    }

    /** One shared store per session: every label instance (trigger, menu, rows) reads the same poll. */
    const stores = new Map()

    function storeFor(sessionId) {
      let store = stores.get(sessionId)
      if (store === undefined) {
        store = {
          sessionId,
          states: undefined,
          pending: false,
          listeners: new Set(),
          pollers: new Set(),
          timer: null,
          inflight: false,
        }
        stores.set(sessionId, store)
      }
      return store
    }

    /**
     * Keep one poll running exactly while a mounted label needs it: the session
     * is running, or a call is still waiting for OpenRouter's metadata.
     */
    function syncTimer(store) {
      const wanted = store.listeners.size > 0 && (store.pollers.size > 0 || store.pending)
      if (wanted && store.timer === null) {
        store.timer = setInterval(() => refresh(store.sessionId), POLL_MS)
      } else if (!wanted && store.timer !== null) {
        clearInterval(store.timer)
        store.timer = null
      }
    }

    /** Read the session's current verdicts; failures keep the last known state. */
    async function refresh(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return
      const store = storeFor(sessionId)
      if (store.inflight) return
      store.inflight = true
      try {
        const response = await fetch(`${ROUTE}?sessionId=${encodeURIComponent(sessionId)}`, {
          headers: { accept: 'application/json' },
          cache: 'no-store',
        })
        if (!response.ok) return
        const body = await response.json()
        if (body === null || typeof body !== 'object' || body.ok !== true || body.value === null || typeof body.value !== 'object') return
        store.states = body.value.states ?? {}
        store.pending = body.value.pending === true
        if (Array.isArray(body.value.providers) && body.value.providers.length > 0) {
          guardedProviders = body.value.providers.filter(provider => typeof provider === 'string' && provider !== '')
        }
        for (const listener of store.listeners) listener(store.states)
      } catch {
        // A transient read failure must not clear a known verdict.
      } finally {
        store.inflight = false
        syncTimer(store)
      }
    }

    /** Subscribe one label instance; `running` drives the shared poll. */
    function useGuardStates(sessionId, running) {
      const store = storeFor(sessionId)
      const [states, setStates] = React.useState(store.states)

      React.useEffect(() => {
        const listener = next => setStates(next)
        store.listeners.add(listener)
        setStates(store.states)
        refresh(sessionId)
        return () => {
          store.listeners.delete(listener)
          syncTimer(store)
        }
      }, [sessionId])

      React.useEffect(() => {
        if (!running) {
          refresh(sessionId)
          syncTimer(store)
          return undefined
        }
        const token = {}
        store.pollers.add(token)
        refresh(sessionId)
        syncTimer(store)
        return () => {
          store.pollers.delete(token)
          syncTimer(store)
        }
      }, [sessionId, running])

      return states
    }

    /** Format a dollar amount small enough to need fractional cents. */
    function money(value) {
      try {
        return new Intl.NumberFormat(language(), {
          style: 'currency',
          currency: 'USD',
          maximumFractionDigits: 8,
        }).format(value)
      } catch {
        return `$${value}`
      }
    }

    /** Format the call time in the reader's language, or nothing for an invalid stamp. */
    function time(at) {
      const date = new Date(at)
      if (Number.isNaN(date.getTime())) return ''
      try {
        return new Intl.DateTimeFormat(language(), { hour: '2-digit', minute: '2-digit' }).format(date)
      } catch {
        return date.toISOString().slice(11, 16)
      }
    }

    /** Tooltip/accessibility text for one state. */
    function describe(state) {
      if (state === undefined) return t('dot.unknown')
      if (state.verdict === 'unknown') {
        const key = `dot.unknown.${state.reason ?? 'generic'}`
        return DICTS[language()]?.[key] ?? DICTS.en[key] ?? t('dot.unknown')
      }
      const ratio = typeof state.ratio === 'number'
        ? `${state.ratio.toFixed(2)}×`
        : '∞×'
      const parts = [state.providerName ?? 'OpenRouter', `${ratio} ${t('dot.cheapest')}`]
      if (typeof state.usedCost === 'number' && typeof state.baselineCost === 'number') {
        const baseline = state.baselineProvider === null || state.baselineProvider === undefined
          ? money(state.baselineCost)
          : `${money(state.baselineCost)} (${state.baselineProvider})`
        parts.push(`${money(state.usedCost)} vs ${baseline}`)
      }
      if (typeof state.at === 'number') {
        const stamp = time(state.at)
        if (stamp !== '') parts.push(`${t('dot.lastCall')} ${stamp}`)
      }
      return parts.join(' · ')
    }

    /** Dot paint; red keeps a white inner ring so the state is not colour-only. */
    function dotStyle(verdict) {
      const base = {
        display: 'inline-block',
        width: 7,
        height: 7,
        borderRadius: '999px',
        marginInlineEnd: 6,
        verticalAlign: 'middle',
        flex: '0 0 auto',
      }
      if (verdict === 'ok') return { ...base, background: '#22c55e' }
      if (verdict === 'expensive') return { ...base, background: '#ef4444', boxShadow: 'inset 0 0 0 1.5px #ffffff' }
      return { ...base, background: 'transparent', boxShadow: 'inset 0 0 0 1.5px #9ca3af' }
    }

    /**
     * The model label contribution: dot + catalog name for this exact model.
     * Only configured provider routes carry the dot; every other provider keeps
     * its plain catalog name.
     */
    function ModelLabel(props) {
      const { provider, model, placement, sessionId, useSession } = props
      const running = typeof useSession === 'function' ? useSession(snapshot => snapshot.running === true) === true : false
      const states = useGuardStates(sessionId, running)
      const name = model !== null && typeof model === 'object' ? model.name ?? '' : ''
      const modelId = model !== null && typeof model === 'object' && typeof model.id === 'string' ? model.id : undefined
      if (typeof modelId !== 'string') return name
      if (provider === null || typeof provider !== 'object' || !guardedProviders.includes(provider.id)) return name
      const state = states !== null && typeof states === 'object' ? states[modelId] : undefined
      // Rows in the model list only earn a dot once a priced call exists for them.
      if (placement === 'option' && state === undefined) return name
      const verdict = state === undefined ? 'unknown' : state.verdict
      const label = describe(state)
      return h(
        React.Fragment,
        null,
        h('span', {
          key: 'dot',
          role: 'img',
          'aria-label': label,
          title: label,
          style: dotStyle(verdict),
        }),
        name,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.model.label', () => ctx.slots.register({
          name: 'conversation.input.model.label',
        }, ModelLabel))
      },
    }
  },
})

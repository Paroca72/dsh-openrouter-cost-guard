/**
 * OpenRouter Cost Guard — Client half.
 *
 * Two contributions to the composer:
 *
 *  - 'conversation.input.model.label': one non-interactive dot before the model
 *    name. Green: the last call cost less than twice the cheapest comparable
 *    provider; red: at least twice; grey: no priced call yet. The dot only
 *    appears while the session routes with 'standard' or 'auto', because in a
 *    mode the person chose (nitro, floor, cap) a price verdict would judge a
 *    deliberate choice.
 *  - 'conversation.input.model.options': the Routing row, which selects the
 *    mode and saves it through the Host.
 *
 * State comes from the Host route '/openrouter-cost-guard/state' and is polled
 * while this session is running or a call is still waiting for OpenRouter's
 * metadata, so an idle composer with no pending call does no network work.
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
    const MODE_ROUTE = '/openrouter-cost-guard/mode'
    const POLL_MS = 2000
    /** Provider routes whose labels carry the dot; the Host reports its configured list. */
    let guardedProviders = ['openrouter']

    const MODES = ['standard', 'nitro', 'floor', 'cap', 'auto']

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
        'dot.fallback': 'fallback',
        'routing.label': 'Routing',
        'routing.hint': 'How OpenRouter picks the provider for this session. Standard is OpenRouter default routing; Floor always takes the cheapest; Cap bounds the price; Auto moves to Floor while the dot is red.',
        'routing.standard': 'Standard (default)',
        'routing.nitro': 'Nitro (throughput)',
        'routing.floor': 'Floor (cheapest)',
        'routing.cap': 'Cap (price ceiling)',
        'routing.auto': 'Auto (switch on red)',
        'routing.failed': 'Routing could not be saved',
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
        'dot.fallback': 'ripiego',
        'routing.label': 'Routing',
        'routing.hint': 'Come OpenRouter sceglie il provider per questa sessione. Standard è il routing predefinito; Floor prende sempre il più economico; Cap mette un tetto al prezzo; Auto passa a Floor finché il pallino è rosso.',
        'routing.standard': 'Standard (predefinito)',
        'routing.nitro': 'Nitro (velocità)',
        'routing.floor': 'Floor (più economico)',
        'routing.cap': 'Cap (tetto di prezzo)',
        'routing.auto': 'Auto (cambia sul rosso)',
        'routing.failed': 'Impossibile salvare il routing',
      },
    }

    /** Language chosen by the GUI (the locale plugin writes html lang). */
    function language() {
      const tag = typeof document !== 'undefined' ? String(document.documentElement.lang ?? '') : ''
      const primary = tag.toLowerCase().split('-')[0]
      return DICTS[primary] === undefined ? 'en' : primary
    }

    /** Translate one string, falling back to English and then to the key. */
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
          mode: 'auto',
          listeners: new Set(),
          pollers: new Set(),
          timer: null,
          inflight: false,
        }
        stores.set(sessionId, store)
      }
      return store
    }

    /** Wake every mounted reader of this store. */
    function notify(store) {
      for (const listener of store.listeners) listener(store)
    }

    /**
     * Keep one poll running exactly while a mounted reader needs it: the session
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

    /** Read the session's current verdicts and mode; failures keep the last known state. */
    async function refresh(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return
      const store = storeFor(sessionId)
      if (store.inflight) return
      store.inflight = true
      try {
        const response = await fetch(ROUTE + '?sessionId=' + encodeURIComponent(sessionId), {
          headers: { accept: 'application/json' },
          cache: 'no-store',
        })
        if (!response.ok) return
        const body = await response.json()
        if (body === null || typeof body !== 'object' || body.ok !== true || body.value === null || typeof body.value !== 'object') return
        store.states = body.value.states ?? {}
        store.pending = body.value.pending === true
        if (typeof body.value.mode === 'string' && MODES.includes(body.value.mode)) store.mode = body.value.mode
        if (Array.isArray(body.value.providers) && body.value.providers.length > 0) {
          guardedProviders = body.value.providers.filter(provider => typeof provider === 'string' && provider !== '')
        }
        notify(store)
      } catch {
        // A transient read failure must not clear a known verdict.
      } finally {
        store.inflight = false
        syncTimer(store)
      }
    }

    /** Save one session's routing mode, updating the composer immediately. */
    async function saveMode(sessionId, mode) {
      if (typeof sessionId !== 'string' || sessionId === '' || !MODES.includes(mode)) return
      const store = storeFor(sessionId)
      const previous = store.mode
      store.mode = mode
      notify(store)
      try {
        const response = await fetch(MODE_ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, mode }),
        })
        if (!response.ok) throw new Error(t('routing.failed'))
      } catch {
        store.mode = previous
        notify(store)
      }
    }

    /** Subscribe one reader; running drives the shared poll. */
    function useGuardStore(sessionId, running) {
      const store = storeFor(sessionId)
      const [, setVersion] = React.useState(0)

      React.useEffect(() => {
        const listener = () => setVersion(current => current + 1)
        store.listeners.add(listener)
        setVersion(current => current + 1)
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

      return store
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
        return '$' + value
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
        const key = 'dot.unknown.' + (state.reason ?? 'generic')
        return DICTS[language()]?.[key] ?? DICTS.en[key] ?? t('dot.unknown')
      }
      const ratio = typeof state.ratio === 'number'
        ? state.ratio.toFixed(2) + '×'
        : '∞×'
      const parts = [state.providerName ?? 'OpenRouter', ratio + ' ' + t('dot.cheapest')]
      if (typeof state.usedCost === 'number' && typeof state.baselineCost === 'number') {
        const baseline = state.baselineProvider === null || state.baselineProvider === undefined
          ? money(state.baselineCost)
          : money(state.baselineCost) + ' (' + state.baselineProvider + ')'
        parts.push(money(state.usedCost) + ' vs ' + baseline)
      }
      if (state.fallback === true) {
        const attempt = typeof state.attempt === 'number' ? ' ' + state.attempt : ''
        parts.push(t('dot.fallback') + attempt)
      }
      if (typeof state.at === 'number') {
        const stamp = time(state.at)
        if (stamp !== '') parts.push(t('dot.lastCall') + ' ' + stamp)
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

    /** Whether a price verdict is meaningful for the selected mode. */
    function dotApplies(mode) {
      return mode === 'standard' || mode === 'auto'
    }

    /**
     * The model label contribution: dot + catalog name for this exact model.
     * Only configured provider routes carry the dot, and only while the session
     * routes with a mode whose price verdict is meaningful.
     */
    function ModelLabel(props) {
      const { provider, model, placement, sessionId, useSession } = props
      const running = typeof useSession === 'function' ? useSession(snapshot => snapshot.running === true) === true : false
      const store = useGuardStore(sessionId, running)
      const states = store.states
      const name = model !== null && typeof model === 'object' ? model.name ?? '' : ''
      const modelId = model !== null && typeof model === 'object' && typeof model.id === 'string' ? model.id : undefined
      if (typeof modelId !== 'string') return name
      if (provider === null || typeof provider !== 'object' || !guardedProviders.includes(provider.id)) return name
      if (!dotApplies(store.mode)) return name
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

    /** The Routing row: a labelled select saved per session. */
    function RoutingRow(props) {
      const { sessionId, locked, setMode, useSession } = props
      const running = typeof useSession === 'function' ? useSession(snapshot => snapshot.running === true) === true : false
      const store = useGuardStore(sessionId, running)
      return h(
        'div',
        {
          title: t('routing.hint'),
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 6,
            boxSizing: 'border-box',
            minWidth: '100%',
            height: 34,
            padding: '0 8px',
            borderRadius: 'var(--dsw-radius-md, 8px)',
            fontSize: 13,
            lineHeight: '20px',
            color: 'var(--dsw-alias-label-primary, inherit)',
          },
        },
        h('span', { key: 'label' }, t('routing.label')),
        h(
          'select',
          {
            key: 'select',
            value: MODES.includes(store.mode) ? store.mode : 'auto',
            disabled: locked === true,
            'aria-label': t('routing.label'),
            onChange: event => { void setMode(event.target.value) },
            style: {
              font: 'inherit',
              padding: '4px 6px',
              borderRadius: 8,
              border: '1px solid rgba(127,127,127,0.35)',
              background: 'transparent',
              color: 'inherit',
              cursor: locked === true ? 'default' : 'pointer',
            },
          },
          MODES.map(mode => h('option', { key: mode, value: mode }, t('routing.' + mode))),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.model.label', () => ctx.slots.register({
          name: 'conversation.input.model.label',
        }, ModelLabel))
        ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
          name: 'conversation.input.model.options',
          id: 'openrouter-routing',
          inject: sessionId => ({ setMode: mode => saveMode(sessionId, mode) }),
        }, RoutingRow))
      },
    }
  },
})

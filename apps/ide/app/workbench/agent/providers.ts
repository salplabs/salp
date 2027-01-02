import { onCleanup } from '@solidjs/signals'
import { mergeLimits } from '@salplabs/agent-host/limits'
import type {
  AgentEffort,
  AgentHostLimits,
  AgentHostStatus,
  AgentLimitWindow,
  AgentProviderId
} from '@salplabs/agent-host/protocol'
import { AGENT_EFFORTS, AGENT_PROVIDERS, errorMessage } from '@salplabs/agent-host/protocol'
import { detectRuntimeKind } from '@salplabs/ide-runtime/browser/hub'
import { Cell } from '~/shared/cell'
import { browserStorage } from '~/shared/persistentStorage'
import type { AgentStartRequest } from './tools/agentThreadTools'
import {
  fetchAgentLimits,
  fetchAgentStatus,
  openSignInPage,
  signInAgent,
  submitSignInCode
} from './client'
import { DEFAULT_EFFORT, defaultModel, PROGRAMS } from './models'
import { loadUiPrefs, saveUiPrefs, type AgentThread } from './threads/threads'

/** Plan usage changes slowly; a turn's own events report it as well. */
export const LIMITS_AGE_MS = 5 * 60_000

type SignIn = {
  provider: AgentProviderId
  /** The provider's sign-in page, once it reports one. */
  url: string | null
  /** Whether that page ends with a code to paste back. */
  acceptsCode: boolean
  abort: AbortController
}

export type AgentProviders = ReturnType<typeof createProviders>

/** The agent host with its providers: whether they work, signing in, models, and plan usage. */
export function createProviders(options: {
  /** The provider the user looks at. */
  shown(): AgentProviderId | undefined
  /** The host has answered, so work that waited for it can go on. */
  answered(): void
}) {
  /** What the host said last. Without it, `error` says why it does not work, unless nobody asked. */
  const status = new Cell<AgentHostStatus | null>(null)
  const error = new Cell<string | null>(null)
  const signingIn = new Cell<SignIn | null>(null)
  /** Why the sign-in failed, or why the provider refused a pasted code. */
  const signInError = new Cell('')
  const limits = new Cell<AgentHostLimits>({})
  let limitsReadAt = 0
  let readingLimits = false
  const storage = browserStorage()
  /** What new threads start with, and what goes along with each message. */
  const defaults = new Cell(loadUiPrefs(storage))
  defaults.onChange = value => saveUiPrefs(storage, value)
  let reading: { abort: AbortController; task: Promise<void> } | null = null
  let closed = false

  const findNow = (id: AgentProviderId | undefined) =>
    status.now?.providers.find(entry => entry.id === id)
  const availableNow = (id: AgentProviderId | undefined) => !!findNow(id)?.available
  const modelChoicesNow = (id: AgentProviderId) => findNow(id)?.models ?? PROGRAMS[id].models

  function modelEffortsNow(id: AgentProviderId, model: string): readonly AgentEffort[] {
    const catalog = findNow(id)?.models?.find(entry => entry.id === model)
    const supported = AGENT_EFFORTS.filter(value => catalog?.efforts.includes(value))
    return supported.length ? supported : AGENT_EFFORTS
  }

  function observe(next: AgentHostStatus | null, problem: string | null = null) {
    status.set(next)
    error.set(problem)
  }

  async function read(abort: AbortController) {
    try {
      const next = await fetchAgentStatus(abort.signal)
      if (abort.signal.aborted) return
      observe(next)
      // Signed in elsewhere or after a retry: old sign-in output no longer applies.
      if (!signingIn.now && availableNow(options.shown() ?? defaults.now.provider))
        signInError.set('')
      options.answered()
      void refreshLimits(LIMITS_AGE_MS)
    } catch (cause) {
      if (!abort.signal.aborted) observe(null, errorMessage(cause))
    } finally {
      reading = null
    }
  }

  /** Ask the host again. Calls made meanwhile share the answer. */
  function refresh(): Promise<void> {
    if (closed) return Promise.resolve()
    if (!reading) {
      const abort = new AbortController()
      reading = { abort, task: Promise.resolve() }
      reading.task = read(abort)
    }
    return reading.task
  }

  /** Plan usage is extra: a provider that cannot say shows none. */
  async function refreshLimits(maxAge = 0) {
    if (closed || readingLimits || Date.now() - limitsReadAt < maxAge) return
    if (!status.now?.providers.some(entry => entry.available)) return
    const before = limitsReadAt
    const known = limits.now
    readingLimits = true
    limitsReadAt = Date.now()
    try {
      const fetched = await fetchAgentLimits()
      if (closed) return
      const next = { ...limits.now, ...fetched }
      // A turn may have reported newer usage for part of the plan while we waited.
      for (const id of AGENT_PROVIDERS) {
        const live = limits.now[id]
        if (!fetched[id] || !live || live === known[id]) continue
        const updates = live.windows.filter(window => !known[id]?.windows.includes(window))
        next[id] = mergeLimits(fetched[id], updates, live.checkedAt)
      }
      limits.set(next)
    } catch {
      limitsReadAt = before
    } finally {
      readingLimits = false
    }
  }

  async function signIn(id: AgentProviderId) {
    if (closed || signingIn.now) return
    const abort = new AbortController()
    signingIn.set({ provider: id, url: null, acceptsCode: false, abort })
    signInError.set('')
    const fail = (text: string) => {
      if (!abort.signal.aborted) signInError.set(text)
    }
    try {
      await signInAgent(
        id,
        event => {
          if (event.type === 'error') fail(event.message)
          if (event.type === 'status') fail(event.text)
          if (event.type !== 'signIn' || abort.signal.aborted) return
          signingIn.set({ provider: id, url: event.url, acceptsCode: event.acceptsCode, abort })
          if (!event.opened) void openSignInPage(event.url).catch(() => {})
        },
        abort.signal
      )
      await refresh()
      // Signed in: the progress has done its job.
      if (availableNow(id)) signInError.set('')
    } catch (cause) {
      if (abort.signal.aborted) signInError.set('')
      else fail(errorMessage(cause))
    } finally {
      signingIn.set(null)
    }
  }

  onCleanup(() => {
    closed = true
    reading?.abort.abort()
    signingIn.now?.abort.abort()
  })

  return {
    native: detectRuntimeKind() === 'tauri',
    status,
    error,
    signingIn,
    signInError,
    limits,
    defaults,
    findNow,
    availableNow,
    /** Nobody has asked the host yet. */
    unknownNow: () => !status.now && !error.now,
    modelChoicesNow,
    modelEffortsNow,
    observe,
    refresh,
    refreshLimits,
    /** A turn reports what it used. */
    addLimits(id: AgentProviderId, windows: readonly AgentLimitWindow[]) {
      limits.set({ ...limits.now, [id]: mergeLimits(limits.now[id], windows) })
    },
    signIn,
    cancelSignIn: () => signingIn.now?.abort.abort(),
    /** A wrong code ends the provider's sign-in; its reason then shows like any other failure. */
    async submitSignInCode(code: string) {
      if (!signingIn.now?.acceptsCode || !code.trim()) return
      signInError.set('')
      try {
        await submitSignInCode(code.trim())
      } catch (cause) {
        signInError.set(errorMessage(cause))
      }
    },

    setDefaults(values: Partial<typeof defaults.now>) {
      defaults.set({ ...defaults.now, ...values })
    },
    /** Model for the next new thread, such as from the ⌘I panel before there is one. */
    setDefaultModel(provider: AgentProviderId, model: string) {
      const efforts = modelEffortsNow(provider, model)
      const { effort } = defaults.now
      defaults.set({
        ...defaults.now,
        provider,
        model,
        effort: efforts.includes(effort) ? effort : (efforts[0] ?? DEFAULT_EFFORT)
      })
    },
    /** What a new thread starts with when nothing else is asked for. */
    newThreadSettings() {
      const { provider, model, effort } = defaults.now
      return { provider, model: model || defaultModel(provider), effort }
    },
    /** The user works with this thread, so new ones start like it. */
    remember({ provider, model, effort, desk }: AgentThread) {
      // The Desk's fast model is not what its threads should work with.
      if (!desk) defaults.set({ ...defaults.now, provider, model, effort })
    },
    /** Provider, model and effort an agent asks for, or `fallback`'s. Throws what it can act on. */
    settingsFor(
      request: AgentStartRequest,
      fallback: Pick<AgentThread, 'provider' | 'model' | 'effort'>
    ) {
      const provider = request.provider ?? fallback.provider
      if (!availableNow(provider)) {
        const ready = (status.now?.providers ?? []).filter(entry => entry.available)
        throw new Error(
          `${provider} is not connected. Available: ${ready.map(entry => entry.id).join(', ')}.`
        )
      }
      const models = modelChoicesNow(provider).map(entry => entry.id)
      const model =
        request.model ?? (provider === fallback.provider ? fallback.model : defaultModel(provider))
      if (request.model && !models.includes(request.model))
        throw new Error(`${provider} has no model ${request.model}. Use: ${models.join(', ')}.`)
      const efforts = modelEffortsNow(provider, model)
      const requested = efforts.find(value => value === request.effort)
      if (request.effort && !requested)
        throw new Error(`${model} has no effort ${request.effort}. Use: ${efforts.join(', ')}.`)
      return {
        provider,
        model,
        effort: requested ?? (efforts.includes(fallback.effort) ? fallback.effort : DEFAULT_EFFORT)
      }
    }
  }
}

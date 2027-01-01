// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import type { AgentEvent, AgentHostStatus } from '@salplabs/agent-host/protocol'
import { mountOwner } from '../../../test/owner'
import {
  fetchAgentLimits,
  fetchAgentStatus,
  openSignInPage,
  signInAgent,
  submitSignInCode
} from './client'
import { createProviders } from './providers'

vi.mock('./client', () => import('../../../test/agentClient'))

const host = (available: boolean): AgentHostStatus => ({
  providers: [{ id: 'claude', label: 'Claude Code', available, detail: null }]
})
const owners: (() => void)[] = []
beforeEach(() => {
  localStorage.clear()
  vi.resetAllMocks()
  vi.mocked(openSignInPage).mockResolvedValue()
  vi.mocked(fetchAgentLimits).mockResolvedValue({})
})
afterEach(() => owners.splice(0).forEach(close => close()))

function setup() {
  const answered = vi.fn()
  const { value, unmount } = mountOwner(() => createProviders({ shown: () => 'claude', answered }))
  owners.push(unmount)
  return { providers: value, answered, close: unmount }
}

/** A sign-in that goes on until it is told how it ends. */
function openSignIn() {
  const end = Promise.withResolvers<void>()
  let send!: (event: AgentEvent) => unknown
  vi.mocked(signInAgent).mockImplementationOnce(async (_id, emit) => {
    send = emit
    await end.promise
  })
  return { emit: (event: AgentEvent) => send(event), end }
}

it('asks the host once for everyone who waits and says why it does not answer', async () => {
  const { providers, answered } = setup()
  expect(providers.unknownNow()).toBe(true)
  vi.mocked(fetchAgentStatus).mockRejectedValueOnce(new Error('Not running'))
  await Promise.all([providers.refresh(), providers.refresh()])
  expect(fetchAgentStatus).toHaveBeenCalledOnce()
  expect([providers.error.now, providers.status.now]).toEqual(['Not running', null])
  expect(answered).not.toHaveBeenCalled()

  vi.mocked(fetchAgentStatus).mockResolvedValueOnce(host(true))
  await providers.refresh()
  expect(providers.error.now).toBeNull()
  expect(providers.availableNow('claude')).toBe(true)
  expect(answered).toHaveBeenCalledOnce()
})

it('opens the sign-in page, takes its code and is done once the provider works', async () => {
  const { providers } = setup()
  providers.observe(host(false))
  const { emit, end } = openSignIn()
  const signingIn = providers.signIn('claude')
  void providers.signIn('codex')
  expect(signInAgent).toHaveBeenCalledOnce()
  await providers.submitSignInCode('too early')
  expect(submitSignInCode).not.toHaveBeenCalled()
  emit({ type: 'signIn', url: 'https://example.com', acceptsCode: true, opened: false })
  expect(openSignInPage).toHaveBeenCalledWith('https://example.com')
  expect(providers.signingIn.now).toMatchObject({ provider: 'claude', acceptsCode: true })

  vi.mocked(submitSignInCode).mockRejectedValueOnce(new Error('Wrong code'))
  await providers.submitSignInCode(' 123 ')
  expect(submitSignInCode).toHaveBeenCalledWith('123')
  expect(providers.signInError.now).toBe('Wrong code')

  vi.mocked(fetchAgentStatus).mockResolvedValueOnce(host(true))
  end.resolve()
  await signingIn
  expect(providers.signingIn.now).toBeNull()
  expect(providers.signInError.now).toBe('')
  expect(providers.availableNow('claude')).toBe(true)
})

it('keeps the reason of a failed sign-in, but not of one the user cancels', async () => {
  const { providers } = setup()
  providers.observe(host(false))
  const failed = openSignIn()
  const first = providers.signIn('claude')
  failed.end.reject(new Error('No browser'))
  await first
  expect([providers.signingIn.now, providers.signInError.now]).toEqual([null, 'No browser'])

  const cancelled = openSignIn()
  const second = providers.signIn('claude')
  expect(providers.signInError.now).toBe('')
  cancelled.emit({ type: 'error', message: 'Still trying' })
  providers.cancelSignIn()
  cancelled.end.reject(new Error('Aborted'))
  await second
  expect([providers.signingIn.now, providers.signInError.now]).toEqual([null, ''])
})

it('remembers what new threads start with', () => {
  const first = setup().providers
  first.observe(host(true))
  first.setDefaultModel('codex', 'gpt-6-sol')
  first.setDefaults({ effort: 'high', webSearch: true })
  const again = setup().providers
  expect(again.newThreadSettings()).toEqual({
    provider: 'codex',
    model: 'gpt-6-sol',
    effort: 'high'
  })
  expect(again.defaults.now.webSearch).toBe(true)
})

it('keeps live usage updates while fetching plan limits', async () => {
  const { providers } = setup()
  providers.observe(host(true))
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof fetchAgentLimits>>>()
  vi.mocked(fetchAgentLimits).mockReturnValueOnce(pending.promise)
  const refresh = providers.refreshLimits()
  const live = { id: 'day', label: 'Daily', usedPercent: 50, resetsAt: null }
  providers.addLimits('claude', [live])
  providers.addLimits('codex', [live])
  const week = { ...live, id: 'week' }
  pending.resolve({ claude: { checkedAt: 1, windows: [{ ...live, usedPercent: 10 }, week] } })
  await refresh
  expect(providers.limits.now.claude?.windows).toEqual([live, week])
  expect(providers.limits.now.codex?.windows).toEqual([live])
})

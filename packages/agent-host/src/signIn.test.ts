import { chmodSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vite-plus/test'
import { claudeLogin, signInUrl } from './signIn'
import type { AgentEvent } from './protocol'

const fakeClaude = fileURLToPath(new URL('./test/fakeClaudeLogin.mjs', import.meta.url))
chmodSync(fakeClaude, 0o755)
const page = 'https://claude.com/cai/oauth/authorize?code=true&state=1'

describe('provider sign-in', () => {
  it('finds the complete sign-in page in CLI output', () => {
    expect(
      signInUrl(
        "Opening browser to sign in…\nIf the browser didn't open, visit: https://claude.ai/oauth/authorize?code=true&state=abc.\n"
      )
    ).toBe('https://claude.ai/oauth/authorize?code=true&state=abc')
    expect(signInUrl('visit: https://claude.ai/oauth/auth')).toBeNull()
    expect(signInUrl('Starting local login server on http://localhost:1455.\n')).toBeNull()
  })

  it.each([
    'https://claude.ai/oauth/authorize?z-token',
    'https://claude.com/cai/oauth/authorize?code=true',
    'https://platform.claude.com/oauth/authorize?code=true',
    'https://anthropic.com/login'
  ])('accepts %s after an unrelated address', url => {
    expect(signInUrl(`Proxy help: https://proxy.example.test/help.\nVisit: ${url}.\n`)).toBe(url)
  })

  it.each([
    'https://docs.example.test/claude.ai',
    'https://evilclaude.ai/oauth',
    'https://claude.ai.evil.com/oauth',
    'https://claude.ai@evil.com/oauth',
    'https://user@claude.ai/oauth',
    'https://user:password@claude.ai/oauth',
    'https://evil.com\\@claude.ai/oauth',
    'https://[claude.ai/oauth',
    'http://claude.ai/oauth'
  ])('refuses %s', url => {
    expect(signInUrl(`Visit: ${url}\n`)).toBeNull()
  })

  it('waits for the rest of a sign-in page that follows an unrelated address', () => {
    expect(
      signInUrl('See https://proxy.example.test/help\nVisit: https://claude.ai/oauth/auth')
    ).toBeNull()
  })

  it('reports the Claude Code page once and finishes with a pasted code', async () => {
    const events: AgentEvent[] = []
    const signIn = claudeLogin(
      fakeClaude,
      event => {
        events.push(event)
        if (event.type === 'signIn') signIn.submitCode('good#code')
      },
      new AbortController().signal
    )
    await signIn.done
    expect(events).toEqual([{ type: 'signIn', url: page, opened: true, acceptsCode: true }])
  })

  it('surfaces why a pasted code was refused', async () => {
    const events: AgentEvent[] = []
    const signIn = claudeLogin(
      fakeClaude,
      event => {
        if (event.type === 'signIn') signIn.submitCode('incomplete')
        if (event.type === 'status') signIn.submitCode('wrong#code')
        events.push(event)
      },
      new AbortController().signal
    )
    await expect(signIn.done).rejects.toThrow('OAuth error: Invalid code')
    expect(events).toContainEqual({
      type: 'status',
      text: 'Invalid code. Please make sure the full code was copied.'
    })
    expect(signIn.submitCode('late')).toBe(false)
  })

  it('ends quietly when cancelled', async () => {
    const controller = new AbortController()
    const signIn = claudeLogin(fakeClaude, () => controller.abort(), controller.signal)
    await expect(signIn.done).resolves.toBeUndefined()
  })
})

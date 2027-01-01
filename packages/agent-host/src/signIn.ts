import type { AgentEvent, AgentProviderId } from './protocol'
import { providerBinary } from './binaries'
import { codexLogin } from './codex'
import { claudeEnvironment, spawnProvider, stopProvider } from './process'

export type ProviderSignIn = {
  done: Promise<void>
  /** Hands a pasted sign-in code to the provider; false when it does not take one. */
  submitCode(code: string): boolean
}

/** Signs a provider in, as its own CLI would; `done` resolves once the provider reports success. */
export function signInProvider(
  provider: AgentProviderId,
  emit: (event: AgentEvent) => void,
  signal: AbortSignal
): ProviderSignIn {
  try {
    const binary = providerBinary(provider)
    switch (provider) {
      case 'codex':
        return { done: codexLogin(binary, emit, signal), submitCode: () => false }
      case 'claude':
        return claudeLogin(binary, emit, signal)
    }
  } catch (error) {
    return { done: Promise.reject(error), submitCode: () => false }
  }
}

/** The first complete Anthropic address in CLI output (one a chunk boundary cannot cut short). */
export function signInUrl(text: string): string | null {
  for (const [match] of text.matchAll(/https:\/\/[^\s"'<>]+(?=\s)/g)) {
    const url = match.replace(/[.,;:)\]]+$/, '')
    if (isAnthropicUrl(url)) return url
  }
  return null
}

function isAnthropicUrl(text: string): boolean {
  if (!URL.canParse(text)) return false
  const { hostname, username, password } = new URL(text)
  return !username && !password && /(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/.test(hostname)
}

/**
 * Claude Code opens the browser itself. The address it prints instead ends on a page showing a
 * code, which the CLI reads from its input, so the IDE offers a field for it.
 */
export function claudeLogin(
  binary: string,
  emit: (event: AgentEvent) => void,
  signal: AbortSignal
): ProviderSignIn {
  if (signal.aborted) return { done: Promise.resolve(), submitCode: () => false }
  const child = spawnProvider(binary, ['auth', 'login'], undefined, claudeEnvironment())
  const onAbort = () => stopProvider(child)
  signal.addEventListener('abort', onAbort, { once: true })
  child.stdin.on('error', () => {})
  let output = ''
  let linked = false
  /** Output offset when the last code was pasted; the CLI's reply follows it. */
  let pasted = -1
  const done = new Promise<void>((resolve, reject) => {
    const read = (chunk: Buffer) => {
      if (output.length < 16_000) output += chunk.toString().replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
      const url = linked ? null : signInUrl(output)
      if (url) {
        linked = true
        emit({ type: 'signIn', url, opened: true, acceptsCode: true })
      }
      // A malformed code is refused without ending the sign-in. Success and hard failures exit
      // right after their reply, so a reply the CLI outlives is the refusal to show.
      const reply = pasted < 0 ? '' : lastLine(output.slice(pasted))
      if (reply) {
        pasted = -1
        setTimeout(() => {
          if (child.exitCode === null && !signal.aborted) emit({ type: 'status', text: reply })
        }, 500).unref()
      }
    }
    child.stdout.on('data', read)
    child.stderr.on('data', read)
    child.once('error', reject)
    child.once('close', code =>
      code === 0 || signal.aborted
        ? resolve()
        : reject(new Error(lastLine(output) || 'Sign-in did not complete. Try again.'))
    )
  }).finally(() => signal.removeEventListener('abort', onAbort))
  return {
    done,
    submitCode(code) {
      if (signal.aborted || child.exitCode !== null || !child.stdin.writable) return false
      pasted = output.length
      child.stdin.write(`${code}\n`)
      return true
    }
  }
}

function lastLine(text: string): string {
  return (
    text
      .split('\n')
      .map(line => line.trim())
      .filter(line => line && !line.endsWith('>'))
      .at(-1) ?? ''
  ).slice(0, 300)
}

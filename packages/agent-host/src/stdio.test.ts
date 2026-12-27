import { spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from 'vite-plus/test'
import type { AgentHostEvent, AgentTurnRequest } from './protocol'

const directory = mkdtempSync(join(tmpdir(), 'salp-agent-stdio-test-'))
const host = join(directory, 'host.mjs')
const binary = fileURLToPath(new URL('./test/fakeCodex.mjs', import.meta.url))
beforeAll(async () => {
  chmodSync(binary, 0o755)
  await build({
    entryPoints: [fileURLToPath(new URL('./stdio.ts', import.meta.url))],
    outfile: host,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    banner: {
      js: "import { createRequire as __salpRequire } from 'node:module'; const require = __salpRequire(import.meta.url);"
    },
    external: ['@anthropic-ai/claude-agent-sdk-*']
  })
})
afterAll(() => rmSync(directory, { recursive: true, force: true }))

type Frame = { session: string; event?: AgentHostEvent; closed?: true }

const request: AgentTurnRequest = {
  provider: 'codex',
  model: 'test-model',
  effort: 'low',
  prompt: 'answer',
  context: null,
  cwd: null,
  resumeSessionId: null,
  clientSessionId: null,
  access: 'ask',
  webSearch: false
}

/** The packaged host as the desktop app runs it, killed when the test ends. */
function startHost(codex = binary) {
  const child = spawn(process.execPath, [host], {
    env: { ...process.env, SALP_AGENT_CODEX: codex, SALP_AGENT_CLAUDE: binary },
    stdio: ['pipe', 'pipe', 'inherit']
  })
  onTestFinished(() => void child.kill())
  const operations = new Map<
    string,
    { onEvent: (event: AgentHostEvent) => void; end: () => void }
  >()
  createInterface({ input: child.stdout }).on('line', line => {
    const frame = JSON.parse(line) as Frame
    const operation = operations.get(frame.session)
    if (frame.event) operation?.onEvent(frame.event)
    if (frame.closed) operation?.end()
  })
  const send = (session: string, message: object) =>
    child.stdin.write(`${JSON.stringify({ session, message })}\n`)
  return {
    child,
    send,
    exited: new Promise<number | null>(resolve => child.once('close', resolve)),
    /** The events of one operation, once the host has closed it. */
    run(
      session: string,
      message: object,
      react: (event: AgentHostEvent) => object | undefined = () => undefined
    ) {
      return new Promise<AgentHostEvent[]>(resolve => {
        const events: AgentHostEvent[] = []
        operations.set(session, {
          onEvent(event) {
            events.push(event)
            const reply = react(event)
            if (reply) send(session, reply)
          },
          end: () => resolve(events)
        })
        send(session, { version: 1, ...message })
      })
    }
  }
}
const turn = (changes: Partial<AgentTurnRequest>) => ({
  type: 'turn',
  request: { ...request, ...changes }
})
const processOf = (events: AgentHostEvent[]) => {
  const reply = events.filter(event => event.type === 'text').at(-1)
  return JSON.parse(reply?.type === 'text' ? reply.text : '{}').pid as number
}

it('forwards an accepted native steering acknowledgement before closing a just-completed turn', async () => {
  const events = await startHost().run(
    'a',
    turn({ prompt: 'wait', clientSessionId: 'thread-1', clientTurnId: 'operation-1' }),
    event =>
      event.type === 'capabilities' && event.steering
        ? {
            type: 'steer',
            requestId: 'steer-1',
            request: {
              clientTurnId: 'operation-1',
              messageId: 'message-1',
              prompt: 'Finish with this',
              context: null
            }
          }
        : undefined
  )
  expect(events).toContainEqual({ type: 'steerResult', requestId: 'steer-1', accepted: true })
  expect(events.filter(event => event.type === 'done')).toHaveLength(1)
  expect(events.filter(event => event.type === 'error')).toEqual([])
})

it('routes native Codex questions through the shared host broker over the real stdio pipe', async () => {
  const events = await startHost().run('a', turn({ prompt: 'input' }), event =>
    event.type === 'input'
      ? {
          type: 'input',
          requestId: event.requestId,
          answers: { choice: { answers: ['meadow'] } }
        }
      : undefined
  )
  expect(events.filter(event => event.type === 'input')).toHaveLength(1)
  expect(events).toContainEqual(
    expect.objectContaining({ type: 'inputResolved', status: 'answered' })
  )
  expect(events).toContainEqual(expect.objectContaining({ type: 'inputResult', accepted: true }))
  expect(events).toContainEqual(
    expect.objectContaining({ type: 'text', text: '{"choice":{"answers":["meadow"]}}' })
  )
  expect(events.some(event => event.type === 'toolRequest')).toBe(false)
})

it('round trips sanitized structured tool data through packaged stdio, session MCP and app-server notifications', async () => {
  const fixture = fileURLToPath(new URL('./test/fakeMcpCodex.mjs', import.meta.url))
  chmodSync(fixture, 0o755)
  const data = {
    version: 1,
    diagnostics: [{ path: 'BP/a.json', line: 2, severity: 'warning', message: 'Old component' }],
    checks: [{ kind: 'text', state: 'issues', warnings: 1 }]
  }
  const events = await startHost(fixture).run('a', turn({ prompt: 'Read diagnostics' }), event =>
    event.type === 'toolRequest'
      ? {
          type: 'tool',
          requestId: event.requestId,
          ok: true,
          output: 'One warning.',
          data: { ...data, owner: '/private/root' }
        }
      : undefined
  )
  expect(events).toContainEqual(
    expect.objectContaining({ type: 'tool', name: 'ReadLints', output: 'One warning.', data })
  )
  expect(events.filter(event => event.type === 'error')).toEqual([])
})

it('answers the next message with the provider that is already running', async () => {
  const native = startHost()
  await native.run('warm', { type: 'warm', request })
  const first = processOf(await native.run('a', turn({})))
  const second = processOf(await native.run('b', turn({ resumeSessionId: 'fresh-thread' })))
  expect(second).toBe(first)
  expect(() => process.kill(first, 0)).not.toThrow()
  native.child.stdin.end()
  expect(await native.exited).toBe(0)
  await vi.waitFor(() => expect(() => process.kill(first, 0)).toThrow())
})

it('stops one operation without touching another', async () => {
  const native = startHost()
  const steer = {
    type: 'steer',
    requestId: 'steer',
    request: { clientTurnId: 'b', messageId: 'message', prompt: 'Finish', context: null }
  }
  let steerable = () => {}
  const running = new Promise<void>(resolve => (steerable = resolve))
  const other = native.run('b', turn({ prompt: 'wait', clientTurnId: 'b' }), event => {
    if (event.type === 'capabilities') steerable()
    return undefined
  })
  await native.run('a', turn({ prompt: 'wait', clientTurnId: 'a' }), event =>
    event.type === 'capabilities' ? { type: 'cancel' } : undefined
  )
  await running
  native.send('b', steer)
  expect(await other).toContainEqual({ type: 'steerResult', requestId: 'steer', accepted: true })
})

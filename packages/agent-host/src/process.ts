import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

const active = new Set<ChildProcessWithoutNullStreams>()

export function stopAllProviders(): void {
  for (const child of active) stopProvider(child)
}

/** Each provider owns a process group, including commands it starts. */
export function spawnProvider(
  binary: string,
  args: string[],
  cwd?: string,
  env = providerEnvironment()
): ChildProcessWithoutNullStreams {
  const child = spawn(binary, args, {
    cwd,
    env,
    stdio: 'pipe',
    windowsHide: true,
    detached: process.platform !== 'win32'
  })
  active.add(child)
  child.once('close', () => active.delete(child))
  return child
}

export function stopProvider(child: ChildProcessWithoutNullStreams): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  const kill = (signal: NodeJS.Signals) => {
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
          stdio: 'ignore',
          windowsHide: true
        }).on('error', () => child.kill())
      } else process.kill(-child.pid!, signal)
    } catch {
      /* Already reaped. */
    }
  }
  kill('SIGTERM')
  const timer = setTimeout(() => kill('SIGKILL'), 1500)
  timer.unref()
  child.once('close', () => clearTimeout(timer))
}

/** A Claude Code or Codex session that launched Salp exports these; a provider must not join it. */
const HOST_SESSION_VARIABLES = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_HOST_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_DESKTOP_APP_VERSION',
  'CLAUDE_EFFORT',
  'CLAUDE_PID',
  'CLAUDE_AGENT_SDK_VERSION',
  'CODEX_THREAD_ID',
  'CODEX_TOOL_CALL_ID',
  'CODEX_SANDBOX',
  'CODEX_SANDBOX_NETWORK_DISABLED',
  'CODEX_INTERNAL_ORIGINATOR_OVERRIDE'
]

/**
 * The providers run as the user set them up: their own login, configuration directory, history and
 * variables. Salp reads none of it.
 */
export function providerEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of HOST_SESSION_VARIABLES) delete env[key]
  return { ...env, ...extra }
}

export const claudeEnvironment = (extra: Record<string, string> = {}): NodeJS.ProcessEnv =>
  providerEnvironment({
    CLAUDE_CODE_ENTRYPOINT: 'salp-ide',
    CLAUDE_AGENT_SDK_CLIENT_APP: 'salp-ide',
    ...extra
  })

import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'

// The Marketplace encodes prereleases as numeric versions.
declare const __SALP_CLI_VERSION__: string

export function serverVersionWarning(version?: string) {
  if (version && version !== __SALP_CLI_VERSION__)
    return `Salp CLI ${version} differs from extension ${__SALP_CLI_VERSION__}. Language features may be out of sync.`
}

const EXIT_GRACE_MS = 2000

/**
 * The process behind one language client. The client can only stop a server that
 * is running, so this also ends one that is starting, hung or about to restart.
 */
export class ServerProcess {
  stopped = false
  private child?: ChildProcess

  constructor(
    private readonly command: string,
    private readonly args: string[],
    private readonly cwd?: string,
    private readonly env: Record<string, string> = {}
  ) {}

  async spawn(): Promise<ChildProcess> {
    if (this.stopped) throw new Error('The Salp server was stopped')
    const child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: { ...process.env, ...this.env }
    })
    this.child = child
    // Rejects with the launch error, such as ENOENT.
    await once(child, 'spawn')
    // The client reports a lost connection itself.
    child.on('error', () => {})
    if (this.stopped) {
      child.kill('SIGKILL')
      throw new Error('The Salp server was stopped')
    }
    return child
  }

  /** `close` asks a running server to exit; anything still alive afterwards is killed. */
  async stop(close?: () => Promise<void>) {
    this.stopped = true
    const child = this.child
    try {
      await close?.()
    } finally {
      const alive = child?.pid !== undefined && child.exitCode === null && !child.signalCode
      if (alive) {
        if (!close) child.kill('SIGKILL')
        else {
          const timer = setTimeout(() => child.kill('SIGKILL'), EXIT_GRACE_MS)
          child.once('exit', () => clearTimeout(timer))
        }
      }
    }
  }
}

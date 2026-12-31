import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, rmSync } from 'node:fs'

/**
 * Runs a browser and deletes its profile once it has ended. This takes a process of its own, so
 * that it still happens when the bench crashes or is ended: the input of that process closes then,
 * and it ends the browser as well.
 */
export async function runBrowser(profile, prepareCommand, { env, pipes = [] } = {}) {
  // They would end this process before the browser. The browser itself still ends at them.
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) process.on(signal, () => {})
  try {
    const [program, ...args] = prepareCommand()
    const browser = spawn(program, args, { env, stdio: ['ignore', 'ignore', 'ignore', ...pipes] })
    // Only the browser has its pipes now, so the bench sees when it crashes.
    pipes.forEach(pipe => closeSync(pipe))
    process.stdin.once('close', () => browser.kill()).resume()
    process.stdin.unref()
    await once(browser, 'exit')
  } finally {
    // Its helpers may still write for a moment.
    rmSync(profile, { recursive: true, force: true, maxRetries: 10 })
  }
}

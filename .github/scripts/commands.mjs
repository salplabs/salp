import { spawnSync } from 'cross-spawn'
import { resolve } from 'node:path'

export const ROOT = resolve(import.meta.dirname, '../..')

// cross-spawn resolves Windows .cmd launchers without constructing shell commands.
export function run(command, args = [], options = {}) {
  const result = spawnSync(command, args, { cwd: ROOT, stdio: 'inherit', ...options })
  if (result.error || result.status !== 0) {
    const error =
      result.error ??
      new Error(`${command} ${args.join(' ')} exited with ${result.status ?? result.signal}`)
    error.exitCode = result.status ?? 1
    throw error
  }
  return result
}

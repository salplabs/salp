import { spawnSync } from 'cross-spawn'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

export function isMain(url) {
  return Boolean(process.argv[1]) && url === pathToFileURL(resolve(process.argv[1])).href
}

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

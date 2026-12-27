import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

/** Browser projects get an empty, per-turn folder, never the IDE process cwd. */
export function resolveAgentCwd(requested: string | null): {
  cwd: string
  writable: boolean
  cleanup: () => void
} {
  if (requested !== null) {
    if (!isAbsolute(requested) || !statSync(requested).isDirectory()) {
      throw new Error(
        'The native project folder is not available. Reopen the project before continuing.'
      )
    }
    return { cwd: realpathSync(requested), writable: true, cleanup() {} }
  }
  const cwd = mkdtempSync(join(tmpdir(), 'salp-agent-'))
  return { cwd, writable: false, cleanup: () => rmSync(cwd, { recursive: true, force: true }) }
}

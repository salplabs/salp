import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** Static source audits must reject invalid UTF-8 instead of replacing damaged bytes. */
export function readUtf8(path) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path))
}

/** Deterministic regular-file inventory; directory symlinks are not traversed. */
export function walkFiles(root) {
  root = resolve(root)
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true })
    .flatMap(entry => {
      const path = join(root, entry.name)
      if (entry.isDirectory()) return walkFiles(path)
      if (entry.isFile()) return [path]
      if (entry.isSymbolicLink() && existsSync(path) && statSync(path).isFile()) return [path]
      return []
    })
    .sort()
}

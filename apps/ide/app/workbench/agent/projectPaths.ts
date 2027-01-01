import { isBinaryProjectAsset } from '~/files/workspaceEvents'
import { mediaKindForPath } from '~/workbench/editor/mediaKinds'

export function isBinaryFile(path: string): boolean {
  return isBinaryProjectAsset(path) || mediaKindForPath(path) === 'audio'
}

/** A project-relative path, or null when it could escape the project. */
export function projectPath(value: string): string | null {
  const path = value.replace(/\\/g, '/').replace(/^\.\//, '').trim()
  if (!path || path.startsWith('/') || /^[A-Za-z]:/.test(path)) return null
  if (path.includes(':') || [...path].some(char => char.charCodeAt(0) < 32)) return null
  if (
    path
      .split('/')
      .some(part => !part || part === '..' || part === '.' || part.toLowerCase() === '.git')
  )
    return null
  return path
}

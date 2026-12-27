/** Pure world-path helpers shared by browser and desktop (no host IPC). */

import { normalizeProjectPath } from './paths'

export const DEFAULT_WORLD_DIRECTORY = 'worlds'
export const DEFAULT_WORLD_GLOB = './worlds/*'

/** Convert a configured world glob into the project-relative directory it targets. */
export function worldDirectoryFromConfigValue(value: string): string | null {
  const normalized = value.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/\*$/, '')
  if (!normalized || normalized.startsWith('/') || normalized.split('/').includes('..')) {
    return null
  }
  try {
    return normalizeProjectPath(normalized) || null
  } catch {
    return null
  }
}

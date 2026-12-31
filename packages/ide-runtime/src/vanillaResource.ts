import type { VanillaVersion } from '@salplabs/protocol'

const prefix = '__vanilla__/'
const validPath = (path: string) =>
  /^(behavior_pack|resource_pack)\//.test(path) &&
  !path.includes('\\') &&
  !/[\u0000-\u001f\u007f]/.test(path) &&
  path.split('/').every(part => part !== '' && part !== '.' && part !== '..')

export function vanillaResourcePath(version: VanillaVersion, path: string): string {
  if (
    !validPath(path) ||
    !/^[a-f0-9]{40}$/.test(version.revision) ||
    !/^[0-9]+(?:\.[0-9]+){2,3}$/.test(version.version)
  )
    throw new Error('Invalid vanilla resource')
  return `${prefix}${version.edition}/${version.version}/${version.revision}/${path}`
}

export function parseVanillaResourcePath(
  path: string
): { version: VanillaVersion; path: string } | null {
  if (!path.startsWith(prefix)) return null
  const [edition, version, revision, ...parts] = path.slice(prefix.length).split('/')
  if ((edition !== 'stable' && edition !== 'preview') || !version || !revision) return null
  const result = {
    version: { edition, version, revision } as VanillaVersion,
    path: parts.join('/')
  }
  try {
    return vanillaResourcePath(result.version, result.path) === path ? result : null
  } catch {
    return null
  }
}

export function isVanillaResourcePath(path: string): boolean {
  return path.startsWith(prefix)
}

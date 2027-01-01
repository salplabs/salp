import {
  requestFeatureGroup,
  requestVanillaCatalog,
  requestVanillaFile,
  vanillaQueries
} from '@salplabs/ide-runtime/browser'
import {
  parseVanillaResourcePath,
  vanillaResourcePath
} from '@salplabs/ide-runtime/vanilla-resource'
import type {
  FeatureGroup,
  MinecraftEdition,
  VanillaCatalog,
  VanillaVersion
} from '@salplabs/ide-runtime/protocol'
import { preferenceSnapshot } from '~/settings/idePreferences'
import { isVanillaSourcePath } from './vanillaPackPaths'

export { isVanillaSourcePath }

export type VanillaSourceOptions = { edition: MinecraftEdition; version: string | null }

const catalogs = new Map<string, Promise<VanillaCatalog>>()
const files = new Map<string, Promise<Uint8Array>>()

/** Edition and pinned version from the Vanilla Packs settings. */
export function vanillaSourceOptions(): VanillaSourceOptions {
  const preferences = preferenceSnapshot()
  return { edition: preferences.vanillaEdition, version: preferences.vanillaVersion.trim() || null }
}

function vanillaOptionKey(options: VanillaSourceOptions): string {
  return `${options.edition}:${options.version ?? ''}`
}

/** One in-flight catalog per edition and version; a rejected request is retried by the next call. */
export function loadVanillaCatalog(
  options: VanillaSourceOptions = vanillaSourceOptions()
): Promise<VanillaCatalog> {
  const key = vanillaOptionKey(options)
  const existing = catalogs.get(key)
  if (existing) return existing
  const request = requestVanillaCatalog({ edition: options.edition, version: options.version })
  catalogs.set(key, request)
  const release = () => {
    if (catalogs.get(key) === request) catalogs.delete(key)
  }
  request.then(release, release)
  return request
}

/** Bytes of one vanilla file in the given immutable revision. */
export function readVanillaFile(version: VanillaVersion, path: string): Promise<Uint8Array> {
  if (!isVanillaSourcePath(path))
    return Promise.reject(new Error(`Not a vanilla pack path: ${path}`))
  const key = `${version.edition}:${version.version}:${version.revision}:${path}`
  const existing = files.get(key)
  if (existing) return existing
  const request = requestVanillaFile(version, path)
  files.set(key, request)
  const release = () => {
    if (files.get(key) === request) files.delete(key)
  }
  request.then(release, release)
  return request
}

/**
 * The feature group of a canonical vanilla file in the release alone, with
 * its seed and members at canonical pack paths: what an import or a copy
 * takes from the release, whatever the project overrides.
 */
export async function vanillaFeatureGroup(
  version: VanillaVersion,
  path: string
): Promise<FeatureGroup> {
  const canonical = (answer: string) => parseVanillaResourcePath(answer)?.path ?? answer
  const group = await requestFeatureGroup(
    vanillaQueries,
    vanillaResourcePath(version, path),
    version
  )
  return {
    ...group,
    seedPath: group.seedPath == null ? group.seedPath : canonical(group.seedPath),
    members: group.members.map(member => ({ ...member, path: canonical(member.path) }))
  }
}

/**
 * Stop new reads from joining catalog requests still in flight, e.g. after the
 * download cache was cleared.
 */
export function forgetVanillaCatalogs(): void {
  catalogs.clear()
}

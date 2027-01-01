import type { FsEntry, ProjectFileSystem } from './contracts'
import { STORAGE_AREAS } from '@salplabs/protocol'
import { joinProjectPath } from './paths'
import { getOpfsRoot } from './directoryHandles'
import { detectRuntimeKind } from './runtimeKind'
import { parseJson, error, type ExtensionError } from './extensionJson'
import { validateManifest, type ExtensionManifest } from './extensionManifest'
import { validateTheme, type ThemeDocument } from './extensionTheme'

export type ExtensionScope = 'global' | 'workspace'

export type ExtensionFileStore = Pick<ProjectFileSystem, 'list' | 'readText' | 'remove'>

export type ExtensionTheme = {
  id: string
  label: string
  path: string
  extensionId: string
  extensionName: string
  scope: ExtensionScope
  document: ThemeDocument
}

export type ExtensionRecord = {
  manifest: ExtensionManifest | null
  directory: string
  scope: ExtensionScope
  enabled: boolean
  themes: ExtensionTheme[]
  errors: ExtensionError[]
}

export type ExtensionSnapshot = {
  records: ExtensionRecord[]
  effective: ExtensionRecord[]
  themes: ExtensionTheme[]
}

export type ExtensionSource = {
  scope: ExtensionScope
  store: ExtensionFileStore
}

async function readManifest(source: ExtensionSource, directory: string): Promise<ExtensionRecord> {
  const record: ExtensionRecord = {
    manifest: null,
    directory,
    scope: source.scope,
    enabled: true,
    themes: [],
    errors: []
  }
  const manifestPath = joinProjectPath(directory, 'manifest.json')
  let text: string
  try {
    text = await source.store.readText(manifestPath)
  } catch (cause) {
    record.errors.push(
      error(cause instanceof Error ? cause.message : 'Manifest could not be read.', manifestPath)
    )
    return record
  }
  const parsed = parseJson(text, manifestPath, true)
  record.errors.push(...parsed.errors)
  if (parsed.errors.length) return record
  const { manifest, errors } = validateManifest(parsed.value, manifestPath)
  record.errors.push(...errors)
  if (!manifest) return record
  if (manifest.id !== directory) {
    record.errors.push(
      error(`Manifest id '${manifest.id}' must match directory '${directory}'.`, manifestPath)
    )
    return record
  }
  record.manifest = manifest
  const themeContributions = manifest.contributes?.themes ?? []
  const loadedThemes = await Promise.all(
    themeContributions.map(async contribution => {
      const themePath = joinProjectPath(directory, contribution.path)
      try {
        const themeText = await source.store.readText(themePath)
        const parsedTheme = parseJson(themeText, themePath)
        if (parsedTheme.errors.length) return { errors: parsedTheme.errors, theme: null }
        const { document, errors } = validateTheme(parsedTheme.value, themePath)
        if (!document) return { errors, theme: null }
        return {
          errors,
          theme: {
            ...contribution,
            extensionId: manifest.id,
            extensionName: manifest.name,
            scope: source.scope,
            document
          }
        }
      } catch (cause) {
        return {
          errors: [
            error(cause instanceof Error ? cause.message : 'Theme could not be read.', themePath)
          ],
          theme: null
        }
      }
    })
  )
  for (const item of loadedThemes) {
    record.errors.push(...item.errors)
    if (item.theme) record.themes.push(item.theme)
  }
  return record
}

export async function discoverExtensions(sources: ExtensionSource[]): Promise<ExtensionSnapshot> {
  const sourceGroups = await Promise.all(
    sources.map(async source => {
      let entries: FsEntry[]
      try {
        entries = await source.store.list('')
      } catch {
        entries = []
      }
      const directories = entries
        .filter(entry => entry.kind === 'directory')
        .sort((a, b) => a.name.localeCompare(b.name))
      return Promise.all(directories.map(entry => readManifest(source, entry.name)))
    })
  )
  const records: ExtensionRecord[] = sourceGroups.flat()
  return buildExtensionSnapshot(records)
}

export function mergeExtensionSnapshots(
  ...snapshots: readonly (ExtensionSnapshot | null | undefined)[]
): ExtensionSnapshot {
  const nonEmpty = snapshots.filter(
    (snapshot): snapshot is ExtensionSnapshot => !!snapshot && snapshot.records.length > 0
  )
  if (nonEmpty.length === 1) return nonEmpty[0]!
  return buildExtensionSnapshot(nonEmpty.flatMap(snapshot => snapshot.records))
}

function compareExtensions(a: ExtensionRecord, b: ExtensionRecord) {
  const aName = a.manifest?.name ?? a.directory
  const bName = b.manifest?.name ?? b.directory
  return aName.localeCompare(bName) || a.directory.localeCompare(b.directory)
}

function buildExtensionSnapshot(recordsInput: ExtensionRecord[]): ExtensionSnapshot {
  const records = recordsInput.sort(
    (a, b) => compareExtensions(a, b) || a.scope.localeCompare(b.scope)
  )

  const effectiveById = new Map<string, ExtensionRecord>()
  for (const record of records) {
    if (!record.manifest || record.errors.length > 0) continue
    const id = record.manifest.id
    const existing = effectiveById.get(id)
    if (!existing || (record.scope === 'workspace' && existing.scope === 'global')) {
      effectiveById.set(id, record)
    }
  }
  const effective = [...effectiveById.values()].sort(compareExtensions)
  return {
    records,
    effective,
    themes: effective
      .flatMap(record => (record.enabled ? record.themes : []))
      .sort((a, b) => a.label.localeCompare(b.label) || a.extensionId.localeCompare(b.extensionId))
  }
}

export function scopedExtensionStore(fs: ExtensionFileStore): ExtensionFileStore {
  const root = 'salp/extensions'
  const scoped = (path: string) => joinProjectPath(root, path)
  return {
    list: async (path = '') =>
      (await fs.list(scoped(path))).map(entry => ({
        ...entry,
        path: entry.path.slice(root.length).replace(/^\//, '')
      })),
    readText: path => fs.readText(scoped(path)),
    remove: path => fs.remove(scoped(path))
  }
}

export async function createGlobalExtensionStore(): Promise<ExtensionFileStore> {
  if (detectRuntimeKind() === 'tauri') {
    const { createNativeExtensionFileSystem } = await import('./tauriAdapter')
    return createNativeExtensionFileSystem()
  }
  const [root, { createHandleFileSystem }] = await Promise.all([
    getOpfsRoot(),
    import('./handleFs')
  ])
  // The device `installedExtensions` area, below OPFS `salp/` like every device area.
  let directory = await root.getDirectoryHandle('salp', { create: true })
  for (const name of STORAGE_AREAS.installedExtensions.path.split('/'))
    directory = await directory.getDirectoryHandle(name, { create: true })
  return createHandleFileSystem(directory)
}

export function extensionThemeKey(
  theme: Pick<ExtensionTheme, 'scope' | 'extensionId' | 'id'>
): string {
  return `${theme.scope}:${theme.extensionId}:${theme.id}`
}

export function builtinThemeKey(mode: 'light' | 'dark'): string {
  return `builtin:${mode}`
}

export function themeRefKey(ref: {
  scope: ExtensionScope | 'builtin'
  extensionId?: string
  themeId: string
}): string {
  return ref.scope === 'builtin'
    ? `builtin:${ref.themeId}`
    : `${ref.scope}:${ref.extensionId ?? ''}:${ref.themeId}`
}

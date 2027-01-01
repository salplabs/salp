import type { VanillaVersion } from '@salplabs/ide-runtime/protocol'
import type { FeatureGroup } from '@salplabs/ide-runtime/protocol'
import {
  isVanillaSourcePath,
  vanillaProjectPath,
  vanillaProjectPathUnavailableReason
} from './vanillaPackPaths'

export type VanillaImportMode = 'file' | 'group'
type VanillaImportStatus = 'new' | 'exists' | 'unavailable'
export type VanillaImportEntry = {
  source: string
  path: string | null
  status: VanillaImportStatus
  reason?: string
}

const GROUP_SEED = /\.jsonc?$/i

/** Project path for a canonical vanilla source path, or null when the project lacks that pack. */
export const vanillaImportTarget = vanillaProjectPath

/** Why a vanilla source path cannot be imported into this project. */
export const vanillaImportUnavailableReason = vanillaProjectPathUnavailableReason

/** The seed first, then every indexed group member; duplicates and foreign paths are dropped. */
export function vanillaImportSources(seed: string, group?: FeatureGroup | null): string[] {
  const paths = [seed, ...(group?.members.map(member => member.path) ?? [])]
  return [...new Set(paths)].filter(isVanillaSourcePath)
}

/** Files offered by the picker: every file, or JSON definitions that can seed a feature group. */
export function vanillaPickerFiles<T extends { path: string }>(
  files: readonly T[],
  mode: VanillaImportMode
): T[] {
  return files.filter(
    file => isVanillaSourcePath(file.path) && (mode === 'file' || GROUP_SEED.test(file.path))
  )
}

export function planVanillaImport(
  sources: readonly string[],
  packRoots: Readonly<Record<string, string>>,
  exists: (path: string) => boolean
): VanillaImportEntry[] {
  return sources.map(source => {
    const path = vanillaImportTarget(source, packRoots)
    if (!path)
      return {
        source,
        path: null,
        status: 'unavailable',
        reason: vanillaImportUnavailableReason(source)
      }
    return exists(path)
      ? { source, path, status: 'exists', reason: 'Already in this project.' }
      : { source, path, status: 'new' }
  })
}

/** Entries written by an import; existing files only when replacing them was approved. */
export function vanillaImportWrites(
  entries: readonly VanillaImportEntry[],
  overwrite: boolean
): Array<VanillaImportEntry & { path: string }> {
  return entries.filter(
    (entry): entry is VanillaImportEntry & { path: string } =>
      !!entry.path && (entry.status === 'new' || (overwrite && entry.status === 'exists'))
  )
}

export type SidebarVanillaImportSnapshot = {
  open: boolean
  mode: VanillaImportMode
  stage: 'pick' | 'review'
  /** Files of the release chosen in Vanilla Packs settings. */
  catalog: {
    loading: boolean
    /** That release is not installed yet; `packs` says why and how to install it. */
    missing: boolean
    error: string | null
    version: VanillaVersion | null
    files: readonly { path: string; size?: number }[]
  }
  /** The shared vanilla packs state. */
  packs: { state: import('./vanillaPacks').VanillaPacksState; canDownload: boolean }
  selection: string | null
  review: { loading: boolean; error: string | null; entries: readonly VanillaImportEntry[] }
  /** Replacing existing project files was explicitly approved. */
  overwrite: boolean
  pending: boolean
  error: string | null
}

export type SidebarVanillaImport = {
  reviewFiles(version: VanillaVersion, paths: string[]): Promise<void>
  snapshot(): SidebarVanillaImportSnapshot
  open(mode: VanillaImportMode): void
  close(): void
  /** Ask which release to install, then list its files. */
  requestPacks(): Promise<void>
  retry(): void
  select(path: string): void
  back(): void
  setOverwrite(value: boolean): void
  confirm(): Promise<void>
}

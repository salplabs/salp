import { createSignal } from '@solidjs/signals'
import {
  isVanillaResourcePath,
  parseVanillaResourcePath,
  vanillaResourcePath
} from '@salplabs/ide-runtime/vanilla-resource'
import type { VanillaCatalog, VanillaVersion } from '@salplabs/ide-runtime/protocol'
import { readVanillaFile } from '~/shared/vanillaSource'

export type OpenedFile = {
  /** Stable host identity; filenames alone are not unique. */
  id: string
  name: string
  path?: string
  read(): Promise<Uint8Array>
  write(bytes: Uint8Array): Promise<void>
}

export const PROJECT_ARCHIVE = /\.(?:brproject|mcpack|mcaddon|mcworld|mctemplate|zip)$/i

/** Loose files opened from outside the project live under this namespace. */
export function isOpenedFilePath(path: string): boolean {
  return path.replaceAll('\\', '/').startsWith('__opened__/')
}

/** Files opened outside a project retain their original host and save destination. */
export function createOpenedFileStore() {
  const count = createSignal(0)
  const resourceRevision = createSignal(0)
  const entries = new Map<string, OpenedFile>()
  const paths = new Map<string, string>()
  const vanillaPaths = new Set<string>()
  const vanillaReleases = new Set<string>()
  /** Paths a tab has shown; registrations still waiting for their first tab are never released. */
  const shown = new Set<string>()
  const owner = {
    locationKey: '__opened__',
    fs: {
      readText: async (path: string) => new TextDecoder().decode(await readBytes(path)),
      readBytes,
      exists: async (path: string) => entries.has(path)
    }
  }
  function entry(path: string): OpenedFile {
    const file = entries.get(path)
    if (!file) throw new Error(`File is not open: ${path}`)
    return file
  }
  async function readBytes(path: string): Promise<Uint8Array> {
    const vanilla = parseVanillaResourcePath(path)
    if (vanilla) return readVanillaFile(vanilla.version, vanilla.path)
    return entry(path).read()
  }
  function add(file: OpenedFile): string {
    const existing = paths.get(file.id)
    if (existing) return existing
    // A distinct namespace keeps loose files separate from project-relative paths.
    const name = file.name.split(/[\\/]/).pop() || 'Untitled'
    const path = `__opened__/${/\.mcstructure$/i.test(name) ? 'structures/' : ''}${crypto.randomUUID()}/${name}`
    entries.set(path, file)
    paths.set(file.id, path)
    count[1](() => entries.size)
    return path
  }
  function release(path: string) {
    const file = entries.get(path)
    if (!file) return
    entries.delete(path)
    paths.delete(file.id)
    shown.delete(path)
    count[1](() => entries.size)
  }
  return {
    /** Whether the files of a release are listed. One revision never gets other files. */
    hasVanillaCatalog: ({ edition, version, revision }: VanillaVersion) =>
      vanillaReleases.has(`${edition}:${version}:${revision}`),
    registerVanillaCatalog(catalog: VanillaCatalog) {
      const { edition, version, revision } = catalog.version
      vanillaReleases.add(`${edition}:${version}:${revision}`)
      for (const file of catalog.files)
        vanillaPaths.add(vanillaResourcePath(catalog.version, file.path))
      resourceRevision[1](value => value + 1)
    },
    add,
    /** True for registered loose files only; vanilla resources are not registrations. */
    isLoose: (path: string) => entries.has(path),
    get: (path: string): OpenedFile | undefined => entries.get(path),
    /**
     * Loose files live exactly as long as a tab shows them. Without this, closing the last
     * tab left the registration (and the editor rail item it drives) behind until a project switch.
     */
    retainShown(referenced: ReadonlySet<string>) {
      for (const path of [...entries.keys()]) {
        if (referenced.has(path)) shown.add(path)
        else if (shown.has(path)) release(path)
      }
    },
    count,
    resourceRevision: resourceRevision[0],
    has: (path: string) => entries.has(path) || isVanillaResourcePath(path),
    displayPath: (path: string) => entries.get(path)?.path ?? entries.get(path)?.name ?? path,
    owner,
    readBytes,
    readText: owner.fs.readText,
    writeBytes: (path: string, bytes: Uint8Array) => entry(path).write(bytes),
    writeText: (path: string, source: string) =>
      entry(path).write(new TextEncoder().encode(source)),
    list: () => [...entries.keys()],
    listResourceFiles: () => [...entries.keys(), ...vanillaPaths],
    clear() {
      entries.clear()
      paths.clear()
      shown.clear()
      vanillaPaths.clear()
      vanillaReleases.clear()
      count[1](() => 0)
      resourceRevision[1](value => value + 1)
    }
  }
}

export type OpenedFileStore = ReturnType<typeof createOpenedFileStore>

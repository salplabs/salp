import type {
  LinkedLibraryEntry,
  ProjectCatalogEntry,
  ProjectPermissionState
} from '@salplabs/ide-runtime/browser/hub'
import type { NativeProjectLibrary, RecentProject } from '@salplabs/protocol'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'

let desktopRuntimeModule: typeof import('@salplabs/ide-runtime/desktop') | undefined

export async function loadDesktopRuntime() {
  desktopRuntimeModule ??= await import('@salplabs/ide-runtime/desktop')
  return desktopRuntimeModule
}

export function normalizeNativePath(path: string): string {
  return (path.startsWith('/') ? path : normalizeDocumentPath(path)).replace(/\/+$/, '')
}

export function nativeFolderName(path: string): string | undefined {
  return path.split(/[/\\]/).findLast(Boolean)
}

/** Where a linked folder has its projects. It ends with a slash. */
export function nativeLibraryFolder(path: string): string {
  return `${normalizeNativePath(joinNativePath(path, 'projects'))}/`
}

export function joinNativePath(root: string, ...parts: string[]): string {
  // The picker returns an absolute directory. Backslashes are valid Unix filename characters.
  const windows = !root.startsWith('/') && root.includes('\\')
  const parent = root.replace(windows ? /[\\/]+$/ : /\/+$/, '')
  return [parent, ...parts].join(windows ? '\\' : '/')
}

async function discoverLibraryProjects(
  library: NativeProjectLibrary,
  recent: readonly RecentProject[],
  favoritePaths: ReadonlySet<string>
): Promise<ProjectCatalogEntry[]> {
  const fs = (await loadDesktopRuntime()).createNativeFileSystem(library.path)
  let entries
  try {
    entries = await fs.list('projects')
  } catch {
    return []
  }

  const projects = await Promise.all(
    entries
      .filter(entry => entry.kind === 'directory')
      .map(async (entry): Promise<ProjectCatalogEntry | null> => {
        try {
          await fs.readText(`${entry.path}/config.json`)
        } catch {
          return null
        }

        const path = joinNativePath(library.path, 'projects', entry.name)
        const existing = recent.find(
          project => normalizeNativePath(project.path) === normalizeNativePath(path)
        )
        return {
          id: existing?.id ?? `native-library:${library.id}:${entry.name}`,
          name: existing?.name ?? entry.name,
          origin: 'native' as const,
          locationKey: path,
          libraryId: library.id,
          lastOpenedAt: existing?.lastOpenedAt ?? library.lastUsedAt,
          createdAt: existing?.createdAt ?? library.createdAt,
          favorite: favoritePaths.has(normalizeNativePath(path)),
          permission: 'granted' as const,
          valid: true
        }
      })
  )

  return projects.filter((project): project is ProjectCatalogEntry => project !== null)
}

async function libraryPermission(path: string): Promise<ProjectPermissionState> {
  const fs = (await loadDesktopRuntime()).createNativeFileSystem(path)
  try {
    const [rootExists, projectsExists] = await Promise.all([fs.exists(''), fs.exists('projects')])
    return rootExists && projectsExists ? 'granted' : 'missing'
  } catch {
    return 'missing'
  }
}

/** `null` when the check itself failed, so callers only act on a folder that is really gone. */
export async function nativeFolderExists(path: string): Promise<boolean | null> {
  const fs = (await loadDesktopRuntime()).createNativeFileSystem(path)
  return fs.exists('').catch(() => null)
}

export function missingFolderMessage(
  entry: Pick<ProjectCatalogEntry, 'name' | 'libraryId'>
): string {
  const recovery = entry.libraryId
    ? 'Restore the folder to open it again.'
    : 'Restore it, use Locate folder… to point to its new place, or remove it from the library.'
  return `The folder for "${entry.name}" was moved or deleted. ${recovery}`
}

/** What the desktop app saved. */
type SavedNativeCatalog = {
  recent: RecentProject[]
  libraries: NativeProjectLibrary[]
  favorites: string[]
}
export type CatalogListing = { projects: ProjectCatalogEntry[]; libraries: LinkedLibraryEntry[] }

export async function loadNativeCatalog(): Promise<SavedNativeCatalog> {
  const desktop = await loadDesktopRuntime()
  const [recent, libraries, favorites] = await Promise.all([
    desktop.loadNativeRecentProjects(),
    desktop.loadNativeProjectLibraries(),
    desktop.loadNativeProjectFavorites()
  ])
  return { recent, libraries, favorites }
}

const favoritePathsOf = ({ favorites }: SavedNativeCatalog) =>
  new Set(favorites.map(normalizeNativePath))

/** Lists the saved projects and linked folders without looking at the disk. */
export function savedNativeCatalog(saved: SavedNativeCatalog): CatalogListing {
  const favoritePaths = favoritePathsOf(saved)
  const folders = saved.libraries.map(({ id, path }) => ({ id, folder: nativeLibraryFolder(path) }))
  return {
    projects: saved.recent.map(entry => {
      const path = normalizeNativePath(entry.path)
      return {
        id: entry.id,
        name: entry.name,
        origin: 'native',
        locationKey: entry.path,
        libraryId: folders.find(({ folder }) => path.startsWith(folder))?.id,
        lastOpenedAt: entry.lastOpenedAt,
        createdAt: entry.createdAt,
        favorite: favoritePaths.has(path),
        permission: 'unknown'
      }
    }),
    libraries: saved.libraries.map(({ path, ...library }) => ({
      ...library,
      locationKey: path,
      permission: 'unknown'
    }))
  }
}

/** Adds the projects found in linked folders to `listed`, and marks the ones that are missing. */
export async function checkNativeCatalog(
  saved: SavedNativeCatalog,
  listed: readonly ProjectCatalogEntry[],
  signal: AbortSignal
): Promise<CatalogListing> {
  const favoritePaths = favoritePathsOf(saved)
  const libraries = await Promise.all(
    saved.libraries.map(async ({ path, ...library }) => ({
      ...library,
      locationKey: path,
      permission: await libraryPermission(path)
    }))
  )
  signal.throwIfAborted()
  const found = await Promise.all(
    saved.libraries.map((library, index) =>
      libraries[index]!.permission === 'granted'
        ? discoverLibraryProjects(library, saved.recent, favoritePaths)
        : []
    )
  )
  signal.throwIfAborted()
  const byPath = new Map(listed.map(entry => [normalizeNativePath(entry.locationKey), entry]))
  const foundPaths = new Set<string>()
  for (const entry of found.flat()) {
    const path = normalizeNativePath(entry.locationKey)
    const existing = byPath.get(path)
    foundPaths.add(path)
    byPath.set(path, existing ? { ...existing, libraryId: entry.libraryId } : entry)
  }
  const projects = await Promise.all(
    [...byPath].map(async ([path, entry]): Promise<ProjectCatalogEntry> => {
      // Projects outside of linked folders can be moved or deleted without Salp, too.
      const valid = entry.libraryId
        ? foundPaths.has(path)
        : (await nativeFolderExists(entry.locationKey)) !== false
      return {
        ...entry,
        valid,
        permission: valid ? 'granted' : 'missing',
        error: valid ? undefined : 'Project folder is missing.'
      }
    })
  )
  return { projects: projects.sort((a, b) => b.lastOpenedAt - a.lastOpenedAt), libraries }
}

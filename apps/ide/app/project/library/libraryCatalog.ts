import type { ProjectCatalogEntry } from '@salplabs/ide-runtime/protocol'

export function selectRecentProjects(
  projects: ProjectCatalogEntry[],
  limit = 4
): ProjectCatalogEntry[] {
  return [...projects].sort((a, b) => b.lastOpenedAt - a.lastOpenedAt).slice(0, limit)
}

/** The favorites and then the rest, each with the last opened first. */
export function sortProjects(projects: ProjectCatalogEntry[]): ProjectCatalogEntry[] {
  return selectRecentProjects(projects, Infinity).sort(
    (a, b) => Number(!!b.favorite) - Number(!!a.favorite)
  )
}

export function isLinkedProject(project: ProjectCatalogEntry): boolean {
  return project.origin === 'fsa-library' || !!project.libraryId
}

export function projectNeedsAttention(project: ProjectCatalogEntry): boolean {
  return (
    project.permission === 'prompt' ||
    project.permission === 'denied' ||
    project.permission === 'missing' ||
    project.valid === false
  )
}

export function filterCatalogProjects(
  projects: ProjectCatalogEntry[],
  query: string,
  attentionOnly = false,
  favoritesOnly = false
): ProjectCatalogEntry[] {
  const needle = query.trim().toLowerCase()
  return projects.filter(project => {
    if (attentionOnly && !projectNeedsAttention(project)) {
      return false
    }
    if (favoritesOnly && !project.favorite) {
      return false
    }
    if (!needle) {
      return true
    }
    const searchableValues = [project.name]
    if (project.origin === 'native') {
      searchableValues.push(project.locationKey)
    }
    return searchableValues.some(value => value.toLowerCase().includes(needle))
  })
}

export function isUserVisibleLocation(locationKey: string): boolean {
  return !/^(library|fsa|opfs):/i.test(locationKey)
}

export function projectOriginLabel(project: ProjectCatalogEntry): string {
  switch (project.origin) {
    case 'opfs':
      return 'Salp workspace'
    case 'fsa-library':
      return 'Linked project'
    case 'fsa-direct':
      return 'Folder'
    case 'native':
      return project.libraryId ? 'Linked project' : 'Desktop'
  }
}

export function projectOriginIcon(project: ProjectCatalogEntry): string {
  switch (project.origin) {
    case 'opfs':
      return 'i-lucide-hard-drive'
    case 'fsa-library':
      return 'i-lucide-library'
    case 'fsa-direct':
      return 'i-lucide-folder'
    case 'native':
      return project.libraryId ? 'i-lucide-library' : 'i-lucide-monitor'
  }
}

/** Short status for projects that cannot be opened as-is, or `null` when ready. */
export function projectAttentionLabel(project: ProjectCatalogEntry): string | null {
  // A missing folder also fails validation; name the cause the user can act on.
  if (project.permission === 'missing') return 'Missing'
  if (project.valid === false) return 'Invalid project'
  switch (project.permission) {
    case 'prompt':
      return 'Needs access'
    case 'denied':
      return 'Access denied'
    default:
      return null
  }
}

/** User-facing location with the home directory shortened to `~`, or `null` for logical keys. */
export function displayProjectLocation(locationKey: string): string | null {
  if (!isUserVisibleLocation(locationKey)) return null
  return locationKey
    .replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~')
    .replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/, '~')
}

/** Up to two initials for a project monogram ("salp-native-final" → "SN", "AstroExp" → "AE"). */
export function projectInitials(name: string): string {
  const words = name
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(word => word && !/^\d+$/.test(word))
  if (words.length >= 2) return (words[0]![0]! + words[1]![0]!).toUpperCase()
  const word = words[0] ?? name.trim()
  return word.slice(0, 2).toUpperCase() || '?'
}

/** Stable hue (0–359) derived from the project name for its monogram tint. */
export function projectHue(name: string): number {
  let hash = 0
  for (const char of name) hash = (hash * 31 + char.codePointAt(0)!) | 0
  return Math.abs(hash) % 360
}

/** A rescan rediscovers linked projects and existing browser folders. */
export function canRemoveFromCatalog(project: ProjectCatalogEntry, catalogBusy: boolean): boolean {
  return (
    !isLinkedProject(project) &&
    (project.origin !== 'opfs' || (!catalogBusy && project.permission === 'missing'))
  )
}

/** Standalone desktop projects whose folder went missing can be pointed at its new location. */
export function canLocateProject(project: ProjectCatalogEntry): boolean {
  return project.origin === 'native' && !project.libraryId && project.permission === 'missing'
}

/** Only Salp-managed storage may have its files deleted from the IDE. */
export function canDeleteProjectFiles(project: ProjectCatalogEntry): boolean {
  return project.origin === 'opfs' || project.origin === 'fsa-library'
}

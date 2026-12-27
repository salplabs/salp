import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Strip Nuxt Content style numeric prefixes (`1.getting-started` → `getting-started`). */
export function stripOrderPrefix(segment: string): string {
  return segment.replace(/^\d+\./, '')
}

/** Build the public docs path from a content file id like `1.getting-started/1.introduction`. */
export function docsPublicPath(id: string): string {
  const parts = id
    .replace(/\.mdx?$/, '')
    .split('/')
    .map(stripOrderPrefix)
    .filter(Boolean)
  return `/docs/${parts.join('/')}`
}

export type DocsNavItem = {
  label: string
  href?: string
  children?: DocsNavItem[]
}

type DocsEntry = {
  id: string
  data: { title: string }
}

/** Read a section folder's `.navigation.yml` title (`title: CLI`). */
export function parseSectionTitle(source: string): string | undefined {
  return source.match(/^title:\s*(.+?)\s*$/m)?.[1]?.replace(/^(['"])(.*)\1$/, '$2')
}

/** Every section folder's title, by folder id (`3.cli` → `CLI`). */
export function readSectionTitles(
  root = join(process.cwd(), 'content/docs')
): Record<string, string> {
  return Object.fromEntries(
    readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .flatMap(entry => {
        try {
          const source = readFileSync(join(root, entry.name, '.navigation.yml'), 'utf8')
          const title = parseSectionTitle(source)
          return title ? [[entry.name, title]] : []
        } catch {
          return []
        }
      })
  )
}

/**
 * Group docs entries into a sidebar tree ordered by the numeric prefixes in their ids.
 * `sectionTitles` maps a section folder id (`3.cli`) to its display title.
 */
export function buildDocsNavigation(
  entries: readonly DocsEntry[],
  sectionTitles: Readonly<Record<string, string>> = {}
): DocsNavItem[] {
  const sorted = [...entries].sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }))
  const sections = new Map<string, DocsNavItem>()
  for (const entry of sorted) {
    const [sectionId, pageId] = entry.id.split('/')
    if (!sectionId || !pageId) continue
    const sectionLabel =
      sectionTitles[sectionId] ??
      stripOrderPrefix(sectionId)
        .split('-')
        .map(part => part[0]!.toUpperCase() + part.slice(1))
        .join(' ')
    let section = sections.get(sectionId)
    if (!section) {
      section = { label: sectionLabel, children: [] }
      sections.set(sectionId, section)
    }
    section.children!.push({
      label: entry.data.title,
      href: docsPublicPath(entry.id)
    })
  }
  return [...sections.values()]
}

export type Crumb = { label: string; href: string }

/** The way to a docs page: the docs, its section's first page, then the page itself. */
export function findDocsBreadcrumb(nav: readonly DocsNavItem[], href: string): Crumb[] {
  for (const section of nav) {
    const page = section.children?.find(child => child.href === href)
    if (page)
      return [
        { label: 'Docs', href: nav[0]!.children![0]!.href! },
        { label: section.label, href: section.children![0]!.href! },
        { label: page.label, href }
      ]
  }
  return []
}

export function findDocsSurround(
  entries: readonly DocsEntry[],
  id: string
): {
  previous?: { title: string; href: string }
  next?: { title: string; href: string }
} {
  const sorted = [...entries].sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }))
  const index = sorted.findIndex(entry => entry.id === id)
  if (index < 0) return {}
  const previous = sorted[index - 1]
  const next = sorted[index + 1]
  return {
    previous: previous
      ? { title: previous.data.title, href: docsPublicPath(previous.id) }
      : undefined,
    next: next ? { title: next.data.title, href: docsPublicPath(next.id) } : undefined
  }
}

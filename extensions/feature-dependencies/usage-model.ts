import type {
  FileReferenceLink,
  FileReferences,
  FileReferenceSite
} from '@salpland/ide-extension-api'

export type Direction = 'incoming' | 'outgoing'

/** A loaded, loading or failed reference lookup, by path. */
export type Lookup =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  /** `stale` is why the last refresh failed; `references` are from before it. */
  | { status: 'ready'; references: FileReferences; stale?: string }

export type UsageRow =
  | {
      type: 'file'
      id: string
      depth: number
      link: FileReferenceLink
      /** Already further up this branch: a call cycle, shown once and not expanded. */
      recursive: boolean
      /** Its own callers or callees can be listed under it. */
      nested: boolean
      expandable: boolean
    }
  | {
      type: 'site'
      id: string
      depth: number
      /** The file the site is in. */
      path: string
      site: FileReferenceSite
    }
  | { type: 'status'; id: string; depth: number; text: string; tone: 'muted' | 'danger' }

type UsageNode = { value: string; label: string; children?: UsageNode[] }

const fileName = (path: string) => path.split('/').at(-1) ?? path

/** The links one lookup lists in `direction`. */
const linksOf = (references: FileReferences, direction: Direction) =>
  direction === 'incoming' ? references.incoming : references.outgoing

/**
 * The rows a usage tree shows: each linked file, then, when expanded, the
 * values that make the link and, for functions, the next level of callers or
 * callees. Each level is one lookup, so a cycle ends at the first repeat.
 */
export function usageRows(input: {
  root: FileReferences
  direction: Direction
  expanded: ReadonlySet<string>
  lookups: Readonly<Record<string, Lookup | undefined>>
}): { rows: UsageRow[]; nodes: UsageNode[] } {
  const rows: UsageRow[] = []
  const callTree = input.root.kind === 'function'
  const visit = (
    links: readonly FileReferenceLink[],
    chain: readonly string[],
    depth: number,
    parent: string
  ): UsageNode[] =>
    links.map(link => {
      const id = `${parent}\u0000${link.path}`
      const recursive = chain.includes(link.path)
      const nested = callTree && link.kind === 'function' && !recursive
      const expandable = link.sites.length > 0 || nested
      rows.push({ type: 'file', id, depth, link, recursive, nested, expandable })
      const node: UsageNode = {
        value: id,
        label: fileName(link.path),
        children: expandable ? [] : undefined
      }
      if (!expandable || !input.expanded.has(id)) return node
      // An incoming link's values are in the other file; an outgoing one's in this one.
      const sitesIn = input.direction === 'incoming' ? link.path : chain.at(-1)!
      link.sites.forEach((site, index) => {
        const siteId = `${id}\u0000${index}`
        rows.push({ type: 'site', id: siteId, depth: depth + 1, path: sitesIn, site })
        node.children!.push({ value: siteId, label: site.value })
      })
      if (!nested) return node
      const lookup = input.lookups[link.path]
      if (lookup?.status === 'ready') {
        if (lookup.stale) {
          const statusId = `${id}\u0000status`
          rows.push({
            type: 'status',
            id: statusId,
            depth: depth + 1,
            text: `Could not refresh: ${lookup.stale}`,
            tone: 'danger'
          })
          node.children!.push({ value: statusId, label: 'Could not refresh' })
        }
        node.children!.push(
          ...visit(
            linksOf(lookup.references, input.direction),
            [...chain, link.path],
            depth + 1,
            id
          )
        )
      } else {
        const statusId = `${id}\u0000status`
        rows.push({
          type: 'status',
          id: statusId,
          depth: depth + 1,
          text: lookup?.status === 'error' ? lookup.message : 'Loading…',
          tone: lookup?.status === 'error' ? 'danger' : 'muted'
        })
        node.children!.push({ value: statusId, label: 'Loading' })
      }
      return node
    })
  const nodes = visit(linksOf(input.root, input.direction), [input.root.path], 0, input.direction)
  return { rows, nodes }
}

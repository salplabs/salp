import type { GitFileStatus } from '@salplabs/ide-runtime/protocol'
import {
  buildPathTree,
  compactDirectoryChain,
  isPathEqualOrUnder
} from '~/workbench/explorer/fileTree'

export type ScmGroupId = 'merge' | 'staged' | 'changes'

const SCM_GROUP_LABELS: Record<ScmGroupId, string> = {
  merge: 'Merge Changes',
  staged: 'Staged Changes',
  changes: 'Changes'
}

export type ScmRow =
  | {
      type: 'group'
      key: string
      group: ScmGroupId
      label: string
      count: number
      expanded: boolean
    }
  | {
      type: 'folder'
      key: string
      group: ScmGroupId
      path: string
      label: string
      depth: number
      expanded: boolean
    }
  | { type: 'file'; key: string; group: ScmGroupId; entry: GitFileStatus; depth: number }

function scmRowKey(group: ScmGroupId, path: string, kind: 'folder' | 'file') {
  return `${group}:${kind}:${path}`
}

const PATH_COLLATOR = new Intl.Collator(undefined, { numeric: true })

function entryPath(entry: GitFileStatus) {
  return entry.path.endsWith('/') ? entry.path.slice(0, -1) : entry.path
}

/** Entries in the order the list shows them. */
export const sortScmEntries = (entries: readonly GitFileStatus[]) =>
  entries.toSorted((a, b) => PATH_COLLATOR.compare(entryPath(a), entryPath(b)))

/**
 * Flatten sorted source-control groups into list rows. `tree` mode nests files in
 * (compacted) folders like VS Code's "View as Tree".
 */
export function buildScmRows(
  groups: Record<ScmGroupId, readonly GitFileStatus[]>,
  options: { mode: 'list' | 'tree'; collapsed: ReadonlySet<string> }
): ScmRow[] {
  const rows: ScmRow[] = []
  for (const group of ['merge', 'staged', 'changes'] as const) {
    const entries = groups[group]
    if (entries.length === 0) continue
    const groupKey = `${group}:group`
    const expanded = !options.collapsed.has(groupKey)
    rows.push({
      type: 'group',
      key: groupKey,
      group,
      label: SCM_GROUP_LABELS[group],
      count: entries.length,
      expanded
    })
    if (!expanded) continue
    if (options.mode === 'list') {
      for (const entry of entries)
        rows.push({
          type: 'file',
          key: scmRowKey(group, entry.path, 'file'),
          group,
          entry,
          depth: 1
        })
      continue
    }
    const byPath = new Map(entries.map(entry => [entryPath(entry), entry]))
    const tree = buildPathTree(byPath.keys())
    const walk = (parent: string, depth: number) => {
      for (const child of tree.get(parent) ?? []) {
        const entry = byPath.get(child.path)
        if (child.kind === 'file' || (entry && entry.directory)) {
          if (entry)
            rows.push({
              type: 'file',
              key: scmRowKey(group, entry.path, 'file'),
              group,
              entry,
              depth
            })
          continue
        }
        const chain = compactDirectoryChain(tree, child)
        const key = scmRowKey(group, chain.path, 'folder')
        const open = !options.collapsed.has(key)
        rows.push({
          type: 'folder',
          key,
          group,
          path: chain.path,
          label: chain.label,
          depth,
          expanded: open
        })
        if (open) walk(chain.path, depth + 1)
      }
    }
    walk('', 1)
  }
  return rows
}

/** Entries of a group located at or below `folder`. */
export function scmEntriesUnder(
  entries: readonly GitFileStatus[],
  folder: string
): GitFileStatus[] {
  return entries.filter(entry => isPathEqualOrUnder(entryPath(entry), folder))
}

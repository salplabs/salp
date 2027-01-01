import type { MenuItem } from '@salplabs/ui'
import { problemDetails, type ProblemItem, type ProblemRow } from './problems'
import type { Output } from '~/workbench/output/output'

export const openProblem = (host: Output['host'], path: string, item: ProblemItem) =>
  path ? host.openFile(path, item.line ?? undefined, item.column ?? undefined) : undefined

export function problemMenu(
  row: ProblemRow | null,
  host: Output['host'],
  copy: (text: string) => void
): MenuItem[][] {
  if (!row) return []
  const path = row.group.otherPack ? '' : row.group.path
  if (row.kind === 'group')
    return path
      ? [
          [
            {
              id: 'open',
              label: 'Open File',
              iconName: 'file',
              onSelect: () => void host.openFile(path)
            },
            {
              id: 'reveal',
              label: 'Reveal in Explorer View',
              iconName: 'locate-fixed',
              onSelect: () => host.revealInExplorer(path)
            },
            { id: 'path', label: 'Copy Path', iconName: 'link', onSelect: () => copy(path) }
          ]
        ]
      : []
  const item = row.item
  const fixes: MenuItem[] = (item.lint?.fixes ?? []).map((fix, index) => ({
    id: `fix:${index}`,
    label: `${fix.safe ? 'Fix' : 'Suggested fix'}: ${fix.title}`,
    iconName: fix.safe ? 'wand-sparkles' : 'lightbulb',
    onSelect: () => host.diagnostics.applyLintFix(item.lint!, fix.title)
  }))
  return [
    ...(fixes.length ? [fixes] : []),
    ...(path
      ? [
          [
            {
              id: 'open',
              label: 'Go to Problem',
              iconName: 'arrow-right',
              onSelect: () => void openProblem(host, path, item)
            }
          ]
        ]
      : []),
    [
      {
        id: 'details',
        label: 'Copy Details',
        iconName: 'info',
        onSelect: () => copy(problemDetails(item))
      },
      {
        id: 'message',
        label: 'Copy Message',
        iconName: 'copy',
        onSelect: () => copy(item.message)
      },
      {
        id: 'location',
        label: 'Copy With Location',
        iconName: 'clipboard-list',
        onSelect: () =>
          copy(
            `${path ? `${path}${item.line == null ? '' : `:${item.line}:${item.column}`}` : 'Runtime'} ${item.message}`
          )
      },
      ...(item.raw
        ? [
            {
              id: 'raw',
              label: 'Copy Raw Log Entry',
              iconName: 'file-text',
              onSelect: () => copy(item.raw!)
            }
          ]
        : [])
    ]
  ]
}

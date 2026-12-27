import type { MenuItem } from '@salpland/ui'
import { problemDetails, type ProblemRow } from '~/utils/problems'
import type { NativeOutputCommands } from './contracts'

export function problemMenu(
  row: ProblemRow | null,
  ticket: number,
  services: () => NativeOutputCommands | null,
  copy: (text: string) => void
): MenuItem[][] {
  if (!row) return []
  const path = row.group.path
  if (row.kind === 'group')
    return path
      ? [
          [
            {
              id: 'open',
              label: 'Open File',
              iconName: 'file',
              onSelect: () => services()?.problems.open(ticket, path)
            },
            {
              id: 'reveal',
              label: 'Reveal in Explorer View',
              iconName: 'locate-fixed',
              onSelect: () => services()?.reveal(ticket, path)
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
    onSelect: () => services()?.problems.fix(ticket, path, item, fix.title)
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
              onSelect: () => services()?.problems.open(ticket, path, item)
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

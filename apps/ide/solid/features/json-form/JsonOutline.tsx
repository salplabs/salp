import { createEffect, createMemo, createSignal } from 'solid-js'
import { Badge, Tree, TreeRow } from '@salpland/ui'
import {
  humanizeKey,
  isJsonObject,
  type FormIssue,
  type FormSchema
} from '@salpland/editor-json-form'
import { escapePointerSegment, parentPointerOf } from '@salpland/json-source'

type Node = {
  id: string
  pointer: string
  depth: number
  label: string
  children: boolean
  expanded: boolean
  problems: number
  more?: boolean
}
const container = (value: unknown): value is object => !!value && typeof value === 'object'
export function JsonOutline(props: {
  value: unknown
  focus: string
  schemaAt(pointer: string): FormSchema
  diagnostics: ReadonlyMap<string, readonly FormIssue[]>
  showKeys: boolean
  onFocus(pointer: string): void
}) {
  const [opened, setOpened] = createSignal(new Set<string>(['']), { ownedWrite: true })
  const [focused, setFocused] = createSignal<string | null>('document')
  createEffect(
    () => props.focus,
    focus => {
      setOpened(previous => {
        const next = new Set(previous)
        let pointer = focus
        while (pointer) {
          pointer = parentPointerOf(pointer)
          next.add(pointer)
        }
        return next
      })
    }
  )
  const counts = createMemo(() => {
    const counts = new Map<string, number>()
    for (const [pointer, issues] of props.diagnostics) {
      let current = pointer
      while (current) {
        current = parentPointerOf(current)
        counts.set(current, (counts.get(current) ?? 0) + issues.length)
      }
    }
    return counts
  })
  const nodes = createMemo(() => {
    const result: Node[] = [
      {
        id: 'document',
        pointer: '',
        depth: 0,
        label: 'Document',
        children: true,
        expanded: true,
        problems: [...props.diagnostics.values()].reduce(
          (count, issues) => count + issues.length,
          0
        )
      }
    ]
    const visit = (value: unknown, pointer: string, depth: number) => {
      if (!container(value)) return
      const entries = (
        Array.isArray(value)
          ? value.map((child, index) => [String(index), child, index] as const)
          : Object.entries(value).map(([key, child]) => [key, child, null] as const)
      ).filter(([, child]) => container(child))
      for (const [key, child, index] of entries.slice(0, 400)) {
        const target = `${pointer}/${escapePointerSegment(key)}`
        const name =
          index === null
            ? props.showKeys
              ? key
              : props.schemaAt(target).title || humanizeKey(key)
            : isJsonObject(child)
              ? Object.values(child).find(entry => typeof entry === 'string' && entry)
              : null
        const label =
          index === null
            ? String(name ?? key)
            : typeof name === 'string'
              ? `${index + 1} · ${name}`
              : `Item ${index + 1}`
        const children = Object.values(child as object).some(container),
          expanded = children && opened().has(target)
        result.push({
          id: target,
          pointer: target,
          depth,
          label,
          children,
          expanded,
          problems: (counts().get(target) ?? 0) + (props.diagnostics.get(target)?.length ?? 0)
        })
        if (expanded) visit(child, target, depth + 1)
      }
      if (entries.length > 400)
        result.push({
          id: `${pointer}/…`,
          pointer,
          depth,
          label: `${entries.length - 400} more…`,
          children: false,
          expanded: false,
          problems: 0,
          more: true
        })
    }
    visit(props.value, '', 1)
    return result
  })
  const expand = (node: Node, open: boolean) => {
    if (node.id === 'document') return
    setOpened(previous => {
      const next = new Set(previous)
      if (open) next.add(node.pointer)
      else next.delete(node.pointer)
      return next
    })
  }
  return (
    <Tree
      items={nodes()}
      itemKey={node => node.id}
      label="Document outline"
      typeAheadLabel={node => node.label}
      rowLevel={node => node.depth + 1}
      rowExpanded={node => (node.children ? node.expanded : undefined)}
      isSelectable={node => !node.more}
      focused={focused()}
      onFocusedChange={setFocused}
      selection={[props.focus || 'document']}
      onSelectionChange={selection => {
        const node = nodes().find(node => node.id === selection[0])
        if (node && !node.more) props.onFocus(node.pointer)
      }}
      onExpand={node => expand(node, true)}
      onCollapse={node => expand(node, false)}
      onOpen={node => {
        if (!node.more) props.onFocus(node.pointer)
      }}
      rowHeight={28}
      renderRow={context => (
        <TreeRow
          label={context.item.label}
          depth={context.item.depth}
          selected={context.selected}
          focused={context.focused}
          icon={context.item.id === 'document' ? 'file-json-2' : 'folder'}
          expanded={context.item.children ? context.item.expanded : undefined}
          onToggle={() => expand(context.item, !context.item.expanded)}
          decorations={
            context.item.problems ? (
              <Badge label={context.item.problems} size="xs" tone="danger" />
            ) : undefined
          }
        />
      )}
    />
  )
}

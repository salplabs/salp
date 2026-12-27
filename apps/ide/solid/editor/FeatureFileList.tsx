import type { JSX } from '@solidjs/web'
import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js'
import {
  Empty,
  Icon,
  Input,
  Mark,
  PanelList,
  PanelListRow,
  TreeActionButton,
  TreeContextMenu,
  type MenuItem,
  type TreeHandle
} from '@salpland/ui'
import { highlightSegments } from '../../app/components/commandBarText'
import type { FeatureFileChoice } from './featureMenuModel'

export type FileAppearance = { icon: string; color?: string }

type FeatureFileListProps = {
  items: FeatureFileChoice[]
  label: string
  query: string
  stage: string
  loading: boolean
  adding: boolean
  /** Empty hides the empty state, for a list that renders other rows above it. */
  emptyLabel: string
  placeholder?: string
  /** Rows listed before `items`, such as a group's own files; selecting one calls `onSelectMember`. */
  members?: FeatureFileChoice[]
  memberActions?: (item: FeatureFileChoice) => JSX.Element
  onSelectMember?: (item: FeatureFileChoice) => void
  icons: Readonly<Record<string, FileAppearance>>
  onQueryChange: (query: string) => void
  onSelect: (item: FeatureFileChoice) => void
  onAdd: (item: FeatureFileChoice, editorType?: string) => void
  /** Activate the tab that already shows this file, wherever it is open. */
  onFocus: (item: FeatureFileChoice) => void
  actionOwner: object | undefined
  requestIcon: (path: string) => void
  inputRef: (element: HTMLInputElement) => void
}

function FileIcon(props: {
  item: FeatureFileChoice
  icons: FeatureFileListProps['icons']
  request: FeatureFileListProps['requestIcon']
  lazy: boolean
}) {
  const requestedPath = createMemo(() =>
    props.lazy && !props.item.icon ? props.item.member?.path : undefined
  )
  createEffect(requestedPath, path => {
    if (path) untrack(() => props.request(path))
  })
  const appearance = () =>
    (props.item.member?.path && props.icons[props.item.member.path]) || {
      icon: props.item.icon ?? (props.item.kind === 'feature' ? 'box' : 'file'),
      color: props.item.color
    }
  return <Icon name={appearance().icon} style={{ color: appearance().color }} size={16} />
}

/** Windowed rows retain canonical file actions and request catalog icons only while mounted. */
export function FeatureFileList(props: FeatureFileListProps) {
  const allItems = createMemo(() => [...(props.members ?? []), ...props.items])
  const memberIds = createMemo(() => new Set(props.members?.map(member => member.id) ?? []))
  const isMember = (item: FeatureFileChoice) => memberIds().has(item.id)
  const select = (item: FeatureFileChoice) =>
    isMember(item) ? props.onSelectMember?.(item) : props.onSelect(item)
  const [focused, setFocused] = createSignal<string | null>(null)
  const [contextTarget, setContextTarget] = createSignal<{
    id: string
    owner: object | undefined
  } | null>(null)
  const [contextOpen, setContextOpen] = createSignal(false)
  const contextItem = createMemo(() => {
    const target = contextTarget()
    return target?.owner === props.actionOwner
      ? allItems().find(item => item.id === target?.id)
      : undefined
  })
  const contextGroups = createMemo<MenuItem[][]>(() => {
    const item = contextItem()
    const editors = item?.member?.editors
    if (!item || item.member?.unavailable || !editors?.length) return []
    return [
      editors.map(editor => ({
        id: editor.id,
        label: `Add as ${editor.label}`,
        iconName: editor.icon,
        disabled: !!editor.added,
        badge: editor.added ? 'Added' : undefined,
        onSelect: () => props.onAdd(item, editor.id)
      }))
    ]
  })
  let tree: TreeHandle<FeatureFileChoice> | undefined
  let input: HTMLInputElement | undefined
  const resetKey = createMemo(() => `${props.stage}\0${props.query}`)
  onSettled(() => {
    input?.focus({ preventScroll: true })
  })
  createEffect(resetKey, () => {
    setFocused(null)
    setContextOpen(false)
    setContextTarget(null)
    tree?.scrollToIndex(0)
  })
  const focusRow = (last = false) => {
    const current = last
      ? allItems().at(-1)
      : (allItems().find(item => item.id === focused()) ??
        allItems().find(item => item.current) ??
        allItems()[0])
    if (current) tree?.reveal(current.id, { focus: true, select: true })
  }
  return (
    <div class="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
      <Input
        value={props.query}
        onValueChange={props.onQueryChange}
        ariaLabel={props.label}
        placeholder={
          props.placeholder ??
          (props.label === 'Find a feature'
            ? 'Search features…'
            : props.adding
              ? 'Search project files…'
              : 'Search connected files…')
        }
        size="sm"
        loading={props.loading}
        inputRef={element => {
          input = element
          props.inputRef(element)
        }}
        leading={<Icon name="search" />}
        inputProps={{
          onKeyDown: event => {
            if (event.isComposing) return
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              focusRow(event.key === 'ArrowUp')
            } else if (event.key === 'Enter') {
              event.preventDefault()
              const choice =
                allItems().find(item => item.id === focused()) ??
                allItems().find(item => item.current) ??
                allItems()[0]
              if (choice && !choice.member?.unavailable) select(choice)
            }
          }
        }}
      />
      <Show
        when={allItems().length}
        fallback={
          <Show when={props.emptyLabel}>
            <Empty variant="sidebar" compact role="status" title={props.emptyLabel} />
          </Show>
        }
      >
        <div class="flex min-h-0 flex-1 flex-col">
          <TreeContextMenu
            ariaLabel={
              contextItem() && isMember(contextItem()!)
                ? `Open ${contextItem()!.label} with`
                : 'Add file with editor'
            }
            groups={contextGroups()}
            open={contextOpen()}
            onOpenChange={setContextOpen}
            returnFocus={() => tree?.element}
          >
            <PanelList
              items={allItems()}
              itemKey={item => item.id}
              label={props.label === 'Find a feature' ? 'Features' : 'Files'}
              busy={props.loading}
              allowInteractiveContextMenu
              focused={focused()}
              onFocusedChange={setFocused}
              selection={focused() ? [focused()!] : []}
              ref={api => {
                tree = api
              }}
              typeAheadLabel={item => item.label}
              onOpen={item => {
                if (!item.member?.unavailable) select(item)
              }}
              onContextMenu={(event, item) => {
                if (item?.member?.unavailable || !item?.member?.editors?.length) {
                  event.stopPropagation()
                  return
                }
                setContextTarget({ id: item.id, owner: props.actionOwner })
              }}
              onKeyDown={(event, item) => {
                if (event.key === 'ArrowRight' && item) {
                  if (item.kind !== 'file') {
                    event.preventDefault()
                    props.onSelect(item)
                  }
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  input?.focus({ preventScroll: true })
                }
              }}
              renderRow={context => (
                <PanelListRow
                  label={context.item.label}
                  selected={context.selected}
                  focused={context.focused}
                  disabled={context.item.member?.unavailable}
                  // A hairline separates the group's files from files that can join it.
                  class={
                    context.index > 0 && context.index === (props.members?.length ?? 0)
                      ? 'before:absolute before:inset-x-3 before:-top-px before:h-px before:bg-[var(--salp-divider-color)]'
                      : undefined
                  }
                  onClick={event => {
                    event.stopPropagation()
                    if (!context.item.member?.unavailable) select(context.item)
                  }}
                  aria-current={context.item.current ? 'true' : undefined}
                  icon={
                    <FileIcon
                      item={context.item}
                      icons={props.icons}
                      request={props.requestIcon}
                      lazy={props.adding && !isMember(context.item)}
                    />
                  }
                  title={
                    <For each={highlightSegments(context.item.label, props.query.trim())}>
                      {segment => (segment.match ? <Mark>{segment.text}</Mark> : segment.text)}
                    </For>
                  }
                  titleExtra={
                    <Show when={context.item.dirty}>
                      <span
                        role="img"
                        aria-label="Unsaved changes"
                        class="size-1.5 shrink-0 rounded-full bg-[var(--salp-warning)]"
                      />
                    </Show>
                  }
                  description={
                    isMember(context.item) ||
                    props.adding ||
                    props.query.trim() ||
                    context.item.kind !== 'file'
                      ? context.item.description
                      : undefined
                  }
                  actions={
                    <Show
                      when={isMember(context.item)}
                      fallback={
                        <Show
                          when={
                            context.item.member &&
                            !context.item.current &&
                            !context.item.member.unavailable
                          }
                        >
                          <Show
                            when={context.item.member?.tabId ?? context.item.member?.openedTabId}
                          >
                            <TreeActionButton
                              icon="eye"
                              tooltip="Focus tab"
                              label={`Focus tab ${context.item.label}${context.item.member?.openedTabLabel ? ` · ${context.item.member.openedTabLabel}` : ''}`}
                              size="sm"
                              reveal="hover"
                              onClick={event => {
                                event.stopPropagation()
                                props.onFocus(context.item)
                              }}
                            />
                          </Show>
                          <TreeActionButton
                            icon={context.item.added ? 'check' : 'plus'}
                            tooltip={context.item.added ? 'Already in group' : 'Add to group'}
                            label={
                              context.item.added
                                ? `${context.item.label} is already in group`
                                : `Add ${context.item.label} to group`
                            }
                            size="sm"
                            reveal="hover"
                            disabled={context.item.added}
                            onClick={event => {
                              event.stopPropagation()
                              if (!context.item.added) props.onAdd(context.item)
                            }}
                          />
                        </Show>
                      }
                    >
                      {props.memberActions?.(context.item)}
                    </Show>
                  }
                  decorations={
                    <>
                      <Show when={context.item.member?.unavailable}>
                        <span class="text-3xs text-[var(--salp-text-muted)]">Not in project</span>
                      </Show>
                      <Show when={context.item.current}>
                        <Icon
                          name="check"
                          size={14}
                          label="Current file"
                          class="text-[var(--salp-accent)]"
                        />
                      </Show>
                    </>
                  }
                />
              )}
            />
          </TreeContextMenu>
        </div>
      </Show>
    </div>
  )
}

import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import {
  Button,
  CommandResults,
  CommandRoot,
  CommandSearchField,
  Icon,
  Input,
  Kbd,
  PanelHeader,
  panelListStyles,
  Surface,
  ToolbarButton
} from '@salpland/ui'
import {
  closeEditorDialog,
  editorPanelIsAnchored,
  runEditorListItem,
  type EditorPanelsSnapshot,
  type EditorPrompt,
  type EditorList,
  type EditorListItem,
  type EditorActions
} from '../../app/workbench/codemirror/editorPanels'
import type { EditorView } from '@codemirror/view'
import { resolveFileIcon } from '../../app/utils/packAppearance'
import { editorPanelAnchorBox, editorPanelAnchorStyle } from './editorPanelAnchor'
import { CodeActionMenu } from './CodeActionMenu'

const FILE_ICON_TILE = panelListStyles.iconTile

/** Resolve the file-type icon only once the row mounts, matching Quick Open. */
function ResultFileIcon(props: { item: EditorListItem }) {
  const [ready, setReady] = createSignal(false)
  onSettled(() => {
    if (props.item.filePath) setReady(true)
  })
  const appearance = createMemo(() => {
    if (!ready() || !props.item.filePath)
      return { icon: props.item.icon ?? 'file', color: undefined as string | undefined }
    const resolved = resolveFileIcon(props.item.filePath)
    return { icon: resolved.icon, color: resolved.color }
  })
  return (
    <span class={FILE_ICON_TILE} aria-hidden="true">
      <Icon
        name={appearance().icon}
        style={appearance().color ? { color: appearance().color } : undefined}
      />
    </span>
  )
}

function Hints(props: { select: string; navigate?: boolean }) {
  return (
    <div class="flex items-center gap-3 text-2xs text-[var(--salp-text-muted)] [&>span]:inline-flex [&>span]:items-center [&>span]:gap-1">
      <Show when={props.navigate}>
        <span>
          <Kbd size="xs">↑</Kbd>
          <Kbd size="xs">↓</Kbd> Navigate
        </span>
      </Show>
      <span>
        <Kbd size="xs">Enter</Kbd> {props.select}
      </span>
      <span>
        <Kbd size="xs">Esc</Kbd> Close
      </span>
    </div>
  )
}

/** Inputs behave like VS Code's quick input: one field, live validation, Enter and Escape instead of buttons. */
function Prompt(props: { prompt: EditorPrompt; view: EditorView }) {
  // The dialog id owns the field. Remapping its anchor must not reset or select the draft.
  const field = untrack(() => props.prompt.field)
  const [value, setValue] = createSignal(field?.value ?? '')
  const error = createMemo(() => field?.validate?.(value()) ?? null)
  let form: HTMLFormElement | undefined
  onSettled(() => {
    const element = form?.querySelector<HTMLInputElement | HTMLButtonElement>(
      field ? 'input' : 'button[type=submit]'
    )
    element?.focus({ preventScroll: true })
    if (element instanceof HTMLInputElement) element.select()
  })
  createEffect(
    () => (error() ? null : value()),
    current => {
      if (current !== null) field?.preview?.(current)
    }
  )
  return (
    <form
      ref={element => {
        form = element
      }}
      aria-label={props.prompt.title}
      class="flex flex-col gap-2 p-2 text-xs"
      onSubmit={event => {
        event.preventDefault()
        if (!error() && (!field || value().trim())) closeEditorDialog(props.view, value().trim())
      }}
    >
      <Show
        when={field}
        fallback={
          <>
            <PanelHeader
              title={props.prompt.title}
              actions={
                <ToolbarButton
                  icon="x"
                  label="Close"
                  size="xs"
                  variant="ghost"
                  onClick={() => closeEditorDialog(props.view)}
                />
              }
            />
            <p class="px-1 text-[var(--salp-text-muted)]">{props.prompt.description}</p>
            <div class="flex justify-end gap-2">
              <Button
                label="Cancel"
                variant="ghost"
                size="sm"
                onClick={() => closeEditorDialog(props.view)}
              />
              <Button type="submit" label={props.prompt.submit} size="sm" />
            </div>
          </>
        }
      >
        <Input
          ariaLabel={props.prompt.title}
          placeholder={props.prompt.title}
          value={value()}
          onValueChange={setValue}
          invalid={!!error()}
          required
          size="sm"
          inputProps={{ spellcheck: false }}
        />
        <div class="flex items-center justify-between gap-3 px-1">
          <p
            role={error() ? 'alert' : undefined}
            class={error() ? 'text-[var(--salp-danger)]' : 'text-[var(--salp-text-muted)]'}
          >
            {error() ?? props.prompt.description}
          </p>
          <Hints select={props.prompt.submit} />
        </div>
      </Show>
    </form>
  )
}

function ResultList(props: { list: EditorList; view: EditorView }) {
  const [query, setQuery] = createSignal('')
  const all = createMemo(() =>
    props.list.items.map((item, index) => ({
      ...item,
      id: String(item.key ?? index),
      label: item.title,
      // Prefer the directory line (Quick Open style); fall back to a free-form description.
      description: item.detail ?? item.description
    }))
  )
  const items = createMemo(() => {
    const needle = query().trim().toLowerCase()
    if (!needle) return all()
    return all().filter(item =>
      `${item.label} ${item.description ?? ''}`.toLowerCase().includes(needle)
    )
  })
  let input: HTMLInputElement | undefined
  onSettled(() => {
    input?.focus({ preventScroll: true })
  })
  return (
    <CommandRoot
      open
      query={query()}
      onQueryChange={setQuery}
      items={items()}
      onOpenChange={() => {}}
      closeOnSelect={false}
      onSelect={id => {
        const item = items().find(candidate => candidate.id === id)
        if (item) runEditorListItem(props.view, item)
      }}
      class="flex flex-col text-xs"
    >
      <PanelHeader
        title={props.list.title}
        actions={
          <ToolbarButton
            icon="x"
            label="Close"
            size="xs"
            variant="ghost"
            onClick={() => closeEditorDialog(props.view)}
          />
        }
      />
      <CommandSearchField
        expanded
        label={props.list.title}
        placeholder="Filter results"
        inputRef={element => {
          input = element
        }}
        class="h-8 gap-2 border-b border-[var(--salp-divider-color)] px-3 [&>.salp-icon]:size-3.5 [&>.salp-icon]:shrink-0"
        inputClass="text-xs"
      />
      <CommandResults<ReturnType<typeof all>[number]>
        emptyText={props.list.emptyMessage}
        renderLeading={item =>
          item.filePath || item.icon ? <ResultFileIcon item={item} /> : <Icon name="file" />
        }
        renderLabel={
          props.list.source === 'diagnostics'
            ? // What to write instead stands at the end of a message.
              item => (
                <span class="line-clamp-2 text-xs leading-4 whitespace-normal">{item.label}</span>
              )
            : undefined
        }
        renderShortcut={item => (
          <span class="ms-auto flex shrink-0 items-center gap-2">
            <Show when={item.location}>
              {location => (
                <span class="tabular-nums text-2xs text-[var(--salp-text-muted)]">
                  {location()}
                </span>
              )}
            </Show>
            <For each={item.actions}>
              {action => (
                <Button
                  label={action.title}
                  size="xs"
                  variant="ghost"
                  onPointerDown={event => event.stopPropagation()}
                  onClick={event => {
                    event.stopPropagation()
                    action.run()
                  }}
                />
              )}
            </For>
          </span>
        )}
      />
      <div class="border-t border-[var(--salp-divider-color)] px-3 py-1.5">
        <Hints select="Go to" navigate />
      </div>
    </CommandRoot>
  )
}

function DialogBody(props: {
  dialog: EditorActions | EditorPrompt | EditorList
  view: EditorView
}) {
  // Key each body on dialog id so a replacement prompt/list remounts instead of
  // keeping the previous field value or command-list highlight.
  return (
    <Show
      when={props.dialog.kind === 'prompt' ? props.dialog.id : false}
      keyed
      fallback={
        <Show when={props.dialog.kind === 'list' ? props.dialog.id : false} keyed>
          <ResultList list={props.dialog as EditorList} view={props.view} />
        </Show>
      }
    >
      <Prompt prompt={props.dialog as EditorPrompt} view={props.view} />
    </Show>
  )
}

function DialogSurface(props: {
  dialog: EditorActions | EditorPrompt | EditorList
  view: EditorView
  class?: string
}) {
  return (
    <Surface
      variant="floating"
      class={props.class}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          closeEditorDialog(props.view)
        }
      }}
    >
      <DialogBody dialog={props.dialog} view={props.view} />
    </Surface>
  )
}

function AnchoredDialog(props: {
  dialog: EditorActions | EditorPrompt | EditorList
  view: EditorView
  anchor: number
  host: HTMLElement | undefined
}) {
  const [style, setStyle] = createSignal<JSX.CSSProperties | undefined>(undefined, {
    ownedWrite: true
  })
  let panel: HTMLDivElement | undefined
  createEffect(
    () => ({ dialog: props.dialog, anchor: props.anchor, host: props.host, view: props.view }),
    ({ dialog, anchor, host, view }) => {
      if (!host) {
        setStyle(undefined)
        return
      }
      const sync = () => {
        const box = editorPanelAnchorBox(
          view,
          anchor,
          host,
          panel?.offsetHeight || undefined,
          dialog.anchorOffset
        )
        // Fall back to the top-right stack when the caret is offscreen or unmeasurable.
        setStyle(
          box
            ? editorPanelAnchorStyle(box)
            : {
                top: '0.25rem',
                right: '0.25rem',
                left: 'auto',
                width: 'min(36rem, calc(100% - 0.5rem))'
              }
        )
      }
      sync()
      // Like VS Code, a click anywhere else dismisses the popover without stealing focus from the click.
      const dismiss = (event: PointerEvent) => {
        if (event.target instanceof Node && !panel?.contains(event.target))
          closeEditorDialog(view, null, undefined, false)
      }
      document.addEventListener('pointerdown', dismiss, true)
      view.scrollDOM.addEventListener('scroll', sync, { passive: true })
      const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(sync)
      observer?.observe(host)
      if (panel) observer?.observe(panel)
      return () => {
        document.removeEventListener('pointerdown', dismiss, true)
        view.scrollDOM.removeEventListener('scroll', sync)
        observer?.disconnect()
      }
    }
  )
  return (
    <div
      ref={element => {
        panel = element
      }}
      class="pointer-events-auto absolute z-30 max-w-xl overflow-y-auto p-1"
      style={style()}
    >
      <DialogSurface
        dialog={props.dialog}
        view={props.view}
        class="max-h-[inherit] overflow-y-auto"
      />
    </div>
  )
}

export function CodeDialogs(props: {
  panels: EditorPanelsSnapshot
  /** Editor content host used to convert document coords into overlay offsets. */
  host?: HTMLElement
  /** When set, only dialogs whose anchor matches this filter are rendered. */
  mode?: 'stack' | 'anchored'
}) {
  // Code actions open as a menu at the caret, once, from the anchored layer.
  const actions = createMemo(() => {
    const current = props.panels.dialog
    return current?.kind === 'actions' && props.mode !== 'stack' ? current : null
  })
  const dialog = createMemo(() => {
    const current = props.panels.dialog
    if (!current || current.kind === 'actions') return null
    const anchored = editorPanelIsAnchored(current)
    if (props.mode === 'anchored') return anchored ? current : null
    if (props.mode === 'stack') return anchored ? null : current
    return current
  })
  return (
    <>
      <Show when={actions()} keyed>
        {current => <CodeActionMenu actions={current} view={props.panels.view} />}
      </Show>
      <Show when={dialog()}>
        {current => (
          <Show
            when={props.mode === 'anchored' && editorPanelIsAnchored(current()) ? current() : null}
            fallback={<DialogSurface dialog={current()} view={props.panels.view} />}
          >
            {anchored => (
              <AnchoredDialog
                dialog={anchored()}
                view={props.panels.view}
                anchor={anchored().anchor as number}
                host={props.host}
              />
            )}
          </Show>
        )}
      </Show>
    </>
  )
}

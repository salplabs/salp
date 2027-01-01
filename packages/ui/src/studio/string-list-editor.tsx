import { createEffect, createSignal, Show, untrack, onCleanup } from 'solid-js'
import { Input as UiInput } from '@ui-sdk/solid/input'
import { Button } from '../button'
import { Icon } from '../icon'
import { ToolbarButton } from '../toolbar'
import { ReorderHandle, ReorderItem, ReorderList } from '../reorder-list'
import { classes } from '../classes'

type StringListEditorProps<Context = unknown> = {
  value: readonly string[]
  rowIds?: readonly object[]
  draftOwner?: object
  onDiscardDraft?: () => void
  /** Context captured alongside the saved text, including while a submission waits. */
  draftContext?: Context
  mergeDraft?: (
    before: string,
    current: string,
    draft: string,
    original?: Context,
    latest?: Context
  ) => string | undefined
  /** Structural edits include the previous index of each retained row, or null for a new row.
   * Return the save promise to defer merging drafts until the write completes. */
  onValueChange(
    value: string[],
    change: {
      previous: readonly string[]
      origins?: readonly (number | null)[]
      context?: Context
      ids?: readonly object[]
    }
  ): unknown
  /** Accessible name of the list and the noun used in row labels, for example `Command`. */
  itemLabel: string
  addLabel?: string
  placeholder?: string
  /** Shown before each row, for example `/` for commands. */
  prefix?: string
  monospace?: boolean
  readOnly?: boolean
  /** Empty rows are kept while editing and dropped on commit. */
  keepEmpty?: boolean
  /** Trim edited rows before comparing them to their saved values. */
  trimEnd?: boolean
  emptyText?: string
  class?: string
}

/**
 * An ordered list of single-line strings. Rows commit on Enter or blur, Enter opens the next row,
 * Backspace on an empty row removes it, and a row moves by its grip or with Alt+↑/↓.
 */
export function StringListEditor<Context>(props: StringListEditorProps<Context>) {
  // Solid publishes writes at flush; typing and Enter can land in one batch, so rows live in `rows`.
  let rows = untrack(() => [...props.value])
  // Empty draft rows have no source index. Preserve row identity even for identical strings.
  let origins: (number | null)[] = rows.map((_, index) => index)
  const [view, setView] = createSignal<string[]>(rows, { ownedWrite: true })
  const drafts = () => rows
  const setDrafts = (next: string[]) => {
    rows = next
    setView(next)
  }
  const [pending, setPending] = createSignal(false, { ownedWrite: true })
  let committed: string[] | null = null
  let keys = untrack(() => props.rowIds)
  let context = untrack(() => props.draftContext)
  let source: readonly string[] = rows
  onCleanup(() => {
    const saved = committed ?? source
    if (rows.some((text, i) => text !== (saved[origins[i] ?? -1] ?? '')))
      untrack(() => props.onDiscardDraft?.())
  })
  createEffect(
    () => ({
      pending: pending(),
      latest: props.draftContext,
      value: [...props.value],
      ids: props.rowIds,
      owner: props.draftOwner,
      label: props.itemLabel
    }),
    ({ value, ids, owner, label, pending, latest }, previous) => {
      const same = previous?.owner === owner && previous?.label === label
      // Earlier writes may publish while the latest submission is queued.
      // Compare new typing only with the result of that submission.
      if (same && committed && pending) return
      const before = committed ?? previous?.value
      if (
        !same ||
        !committed ||
        value.length !== committed.length ||
        value.some((entry, i) => entry !== committed![i])
      ) {
        const current = [...value]
        const added = new Map<number, string>()
        const at = new Map(ids?.map((id, i) => [id, i]))
        // Moving identical rows can leave the source unchanged, so it never
        // publishes the submitted order. Keep typing at the visible position.
        const unchangedOrder =
          committed &&
          keys?.length === value.length &&
          keys.every((key, i) => {
            const saved = at.get(key)
            return saved !== undefined && value[saved] === value[i]
          })
        let dropped = false
        origins.forEach((origin, i) => {
          const text = rows[i]!
          if (origin === null) {
            if (same) {
              added.set(i, text)
            } else if (text) dropped = true
          } else if (before && text !== before[origin]) {
            const index = keys && !unchangedOrder ? at.get(keys[origin]!) : origin
            if (!same || index === undefined || value[index] === undefined) {
              dropped = true
              return
            }
            const merged =
              value[index] === before[origin]
                ? text
                : props.mergeDraft?.(before[origin]!, value[index], text, context, latest)
            if (merged === undefined) dropped = true
            else current[index] = merged
          }
        })
        if (dropped) props.onDiscardDraft?.()
        const next: string[] = []
        origins = []
        let index = 0
        for (let i = 0; i < rows.length || index < current.length; i++) {
          const draft = added.get(i)
          if (draft !== undefined) {
            origins.push(null)
            next.push(draft)
          } else if (index < current.length) {
            origins.push(index)
            next.push(current[index++]!)
          }
        }
        setDrafts(next)
      }
      keys = ids
      context = latest
      source = value
      committed = null
    }
  )
  const inputs: HTMLInputElement[] = []
  const focus = (index: number) =>
    queueMicrotask(() => {
      const input = inputs[index]
      input?.focus()
      input?.setSelectionRange(input.value.length, input.value.length)
    })
  const commit = (next = drafts()) => {
    const keep = (entry: string) => props.keepEmpty || entry.trim().length > 0
    const previous = committed ?? props.value
    if (props.trimEnd) {
      next = next.map((entry, i) => {
        const from = origins[i]
        return from != null && previous[from] === entry ? entry : entry.trimEnd()
      })
      setDrafts(next)
    }
    const clean = next.filter(keep)
    const retained = origins.filter((_, index) => keep(next[index]!))
    const structural =
      previous.length !== clean.length || retained.some((origin, i) => origin !== i)
    if (!structural && clean.every((entry, i) => entry === previous[i])) return
    committed = clean
    let index = 0
    origins = next.map(entry => (keep(entry) ? index++ : null))
    keys = keys && retained.map(origin => (origin === null ? {} : keys![origin]!))
    const saved = props.onValueChange(clean, {
      previous,
      ...(structural ? { origins: retained } : {}),
      ...(keys ? { ids: keys } : {}),
      ...(context !== undefined ? { context } : {})
    })
    if (saved instanceof Promise && props.mergeDraft) {
      setPending(true)
      const settled = () => {
        if (committed === clean) setPending(false)
      }
      void saved.then(settled, settled)
    }
  }
  const add = (at = drafts().length) => {
    const next = [...drafts()]
    next.splice(at, 0, '')
    origins.splice(at, 0, null)
    setDrafts(next)
    focus(at)
  }
  const remove = (index: number) => {
    const next = drafts().filter((_entry, at) => at !== index)
    setDrafts(next)
    origins.splice(index, 1)
    commit(next)
    if (next.length) focus(Math.max(0, index - 1))
  }
  const move = (from: number, to: number) => {
    const next = [...drafts()]
    if (to < 0 || to >= next.length || from === to) return
    next.splice(to, 0, ...next.splice(from, 1))
    origins.splice(to, 0, ...origins.splice(from, 1))
    setDrafts(next)
    commit(next)
  }
  let list: HTMLDivElement | undefined
  // Rows are keyed by position, so the moved row's grip is the one now at its new index.
  const focusGrip = (index: number) =>
    queueMicrotask(() =>
      list?.querySelectorAll<HTMLElement>('[data-row-grip]')[index]?.focus({ preventScroll: true })
    )
  const label = () => props.itemLabel
  return (
    <div class={`space-y-1 ${props.class ?? ''}`}>
      <ReorderList
        ref={(element: HTMLDivElement) => {
          list = element
        }}
        aria-label={`${label()} list`}
        class="space-y-1"
        value={view().map((_entry, index) => String(index))}
        disabled={props.readOnly}
        itemLabel={key => view()[Number(key)] || `${label()} ${Number(key) + 1}`}
        onValueChange={(_order, moved) => {
          move(moved.from, moved.to)
          focusGrip(moved.to)
        }}
      >
        {key => {
          const index = Number(key)
          const entry = () => view()[index] ?? ''
          return (
            <ReorderItem
              value={key}
              class="salp-hover-scope flex min-w-0 items-center gap-1 data-[grabbed]:relative data-[grabbed]:z-10 data-[dragging]:[transform:translate(var(--drag-x,0),var(--drag-y,0))]"
            >
              <Show when={!props.readOnly}>
                <ReorderHandle
                  value={key}
                  data-row-grip=""
                  aria-label={`Move ${label().toLowerCase()} ${index + 1}`}
                  class="flex size-5 shrink-0 cursor-grab touch-none items-center justify-center rounded text-[var(--salp-text-dimmed)] outline-none hover:text-[var(--salp-text)] focus-visible:ring-2 focus-visible:ring-[var(--salp-accent)]/40 aria-pressed:text-[var(--salp-accent)]"
                >
                  <Icon name="grip-vertical" size={12} />
                </ReorderHandle>
              </Show>
              <div class="flex h-7 min-w-0 flex-1 items-center rounded-md border border-[var(--salp-border)] bg-[var(--salp-surface)] px-2 focus-within:border-[var(--salp-accent)] focus-within:ring-2 focus-within:ring-[var(--salp-accent)]/20">
                <Show when={props.prefix}>
                  <span
                    class="mr-0.5 select-none font-mono text-xs text-[var(--salp-text-dimmed)]"
                    aria-hidden="true"
                  >
                    {props.prefix}
                  </span>
                </Show>
                <UiInput
                  ref={(element: HTMLInputElement) => {
                    inputs[index] = element
                  }}
                  value={entry()}
                  readonly={props.readOnly}
                  placeholder={props.placeholder}
                  aria-label={`${label()} ${index + 1}`}
                  class={classes(
                    'min-w-0 flex-1 select-text bg-transparent text-xs text-[var(--salp-text)] outline-none placeholder:text-[var(--salp-text-dimmed)]',
                    props.monospace && 'font-mono'
                  )}
                  onValueChange={next =>
                    setDrafts(drafts().map((value, at) => (at === index ? next : value)))
                  }
                  onBlur={() => commit()}
                  onKeyDown={event => {
                    if (props.readOnly || event.isComposing) return
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      commit()
                      add(index + 1)
                    } else if (
                      event.key === 'Backspace' &&
                      !event.currentTarget.value &&
                      drafts().length > 0
                    ) {
                      event.preventDefault()
                      remove(index)
                    } else if (
                      event.altKey &&
                      (event.key === 'ArrowUp' || event.key === 'ArrowDown')
                    ) {
                      event.preventDefault()
                      move(index, index + (event.key === 'ArrowUp' ? -1 : 1))
                      focus(index + (event.key === 'ArrowUp' ? -1 : 1))
                    } else if (event.key === 'Escape') {
                      const previous = committed ?? props.value
                      origins = previous.map((_, index) => index)
                      setDrafts([...previous])
                      event.currentTarget.blur()
                    }
                  }}
                />
              </div>
              <Show when={!props.readOnly}>
                <div class="salp-hover-actions flex shrink-0 items-center">
                  <ToolbarButton
                    label={`Remove ${label().toLowerCase()} ${index + 1}`}
                    icon="x"
                    size="xs"
                    onClick={() => remove(index)}
                  />
                </div>
              </Show>
            </ReorderItem>
          )
        }}
      </ReorderList>
      <Show when={!view().length && props.emptyText}>
        <p class="px-1 py-1 text-2xs text-[var(--salp-text-dimmed)]">{props.emptyText}</p>
      </Show>
      <Show when={!props.readOnly}>
        <Button
          size="xs"
          variant="ghost"
          icon="plus"
          label={props.addLabel ?? `Add ${label().toLowerCase()}`}
          onClick={() => add()}
        />
      </Show>
    </div>
  )
}

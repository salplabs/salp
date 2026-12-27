import { createEffect, createMemo, createSignal, untrack } from 'solid-js'
import { Combobox } from '@salpland/ui'
import type { ModelPreviewController } from './useModelRuntime'

/**
 * What `load` finds for `key()`, null while loading. It loads again when the
 * key changes and once the project index answers, since a list read before
 * that misses the project's names. A load that fails offers nothing, so the
 * field still types.
 */
export function createIdentifierChoices<K>(
  preview: () => ModelPreviewController,
  key: () => K,
  load: (key: K) => Promise<readonly string[]>
): () => readonly string[] | null {
  const [choices, setChoices] = createSignal<readonly string[] | null>(null)
  const current = createMemo(key)
  const ready = createMemo(() => preview().exposed.projectIndexReady?.() ?? true)
  createEffect(
    () => ({ key: current(), ready: ready() }),
    ({ key }) =>
      untrack(() => {
        let alive = true
        setChoices(null)
        void Promise.resolve()
          .then(() => load(key))
          .then(
            ids => {
              if (alive) setChoices(ids)
            },
            () => {
              if (alive) setChoices([])
            }
          )
        return () => {
          alive = false
        }
      })
  )
  return choices
}

/**
 * An identifier picked from `choices` or typed: a typed one is used as
 * written, so names nothing declares yet (or patterns such as `leg*`) work.
 * The text is a search until an option is picked, so leaving the field drops
 * it unless `keepTyped` is set. With `value` it edits that identifier; without one it adds what is
 * picked and empties for the next.
 */
export function IdentifierField(props: {
  label: string
  placeholder?: string
  /** The identifier the field edits; leave it out for a field that adds one. */
  value?: string
  /** Null while they load. */
  choices: readonly string[] | null
  disabled?: boolean
  emptyLabel?: string
  /** The typed text, for a caller with its own Add button. */
  query?: string
  onQueryChange?: (query: string) => void
  /** Leaving commits what was typed, for a draft that its own button saves; Escape still drops it. */
  keepTyped?: boolean
  /** The picked or typed identifier, or `''` when the field's own one is cleared. */
  onCommit(value: string): void
}) {
  const [ownQuery, setOwnQuery] = createSignal('')
  const query = () => props.query ?? ownQuery()
  const setQuery = (next: string) => {
    setOwnQuery(next)
    props.onQueryChange?.(next)
  }
  // The combobox puts the old name back before the field hears it was left, so this keeps the text.
  let typed: string | null = null
  /** Show the field's identifier again, dropping a search that picked nothing. */
  const restore = () => {
    typed = null
    if (props.query === undefined) setOwnQuery(props.value ?? '')
  }
  // Another value (another keyframe, an undo) replaces whatever was typed for the last one.
  createEffect(
    () => props.value,
    () => untrack(restore)
  )
  // The field's own identifier shows even when nothing declares it yet.
  const options = () => {
    const ids = props.choices ?? []
    const value = props.value
    return (value && !ids.includes(value) ? [value, ...ids] : ids).map(id => ({
      value: id,
      label: id
    }))
  }
  const commit = (value: string | null) => {
    const next = value?.trim()
    // Emptying the text reports null; it is still being typed.
    if (!next) return
    typed = null
    if (next === props.value) return
    props.onCommit(next)
    // The combobox reports the picked option as the query after this, so a field that adds
    // empties once it has.
    if (props.value === undefined) queueMicrotask(() => setQuery(''))
  }
  /** Focus moving into the field's own list is a pick, not a leave. */
  const leave = (event: FocusEvent) => {
    const next = event.relatedTarget
    if (next instanceof Element && next.closest('[role="listbox"], [role="option"]')) return
    const left = props.keepTyped ? typed?.trim() : undefined
    restore()
    if (left !== undefined && left !== (props.value ?? '')) props.onCommit(left)
  }
  return (
    <Combobox
      size="xs"
      ariaLabel={props.label}
      placeholder={props.placeholder}
      options={options()}
      value={props.value || null}
      query={query()}
      onQueryChange={setQuery}
      onValueChange={commit}
      onCreate={commit}
      inputRef={input => {
        input.addEventListener('focusout', leave)
        input.addEventListener('input', () => {
          typed = input.value
        })
        input.addEventListener('keydown', event => {
          if (event.key === 'Escape') typed = null
        })
      }}
      createLabel={value => `Use ${value}`}
      // An edited identifier can be removed again, as typing it empty could before.
      clearable={!!props.value}
      clearLabel={`Clear ${props.label}`}
      onClear={() => {
        if (props.value) props.onCommit('')
      }}
      disabled={props.disabled}
      loading={!props.choices}
      loadingLabel="Finding names…"
      emptyLabel={props.emptyLabel ?? 'None found'}
      virtualization={{ rowHeight: 28, maxHeight: 280 }}
    />
  )
}

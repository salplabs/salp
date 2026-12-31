import { createEffect, createMemo, createSignal, Show } from 'solid-js'
import { replaceText, StringMatches } from '@salplabs/editor-json-form'
import type { JsonPane } from '../../../app/features/json-form/jsonPane'
import { SearchToolbar } from '../../editor/SearchToolbar'

const CHANGED = 'The file changed. Review the updated preview before replacing.'
/** How long the file has to rest before it is searched again. Typing in it never waits for that. */
const REST = 150

export function JsonSearch(props: { pane: JsonPane }) {
  const replacing = () => props.pane.searchMode.value === 'replace'
  const find = () => props.pane.shown.value.query
  const replacement = () => props.pane.replacement.value
  const [selected, setIndex] = createSignal(0)
  const [message, setMessage] = createSignal('')
  const [revision, setRevision] = createSignal(0)
  const refresh = () => setRevision(n => n + 1)
  const matches = createMemo(() => {
    revision()
    return replacing() ? new StringMatches(props.pane.json.form, find()) : undefined
  })
  const count = () => matches()?.count ?? 0
  const index = () => (selected() < count() ? selected() : 0)
  // Read once while the file is as it was searched. A new replacement only changes how it is shown.
  const match = createMemo(() => matches()?.at(index()))

  createEffect(replacing, isReplacing => {
    if (!isReplacing) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = props.pane.json.form.subscribe(() => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (!matches()?.isStale) return
        refresh()
        setMessage('')
      }, REST)
    })
    return () => {
      stop()
      clearTimeout(timer)
    }
  })

  function reset(message = '') {
    setIndex(0)
    setMessage(message)
  }

  function go(step: number) {
    if (matches()?.isStale) {
      refresh()
      return reset(CHANGED)
    }
    setMessage('')
    setIndex((index() + step + count()) % count())
  }

  function apply(all: boolean) {
    props.pane.json.view.field.finish(true)
    const at = index()
    const isReplaced = !!matches()?.replace(replacement(), all ? undefined : at)
    refresh()
    if (!isReplaced) return reset(CHANGED)
    // The next one takes its place, unless the new text has the old one in it.
    setIndex(all ? 0 : at + (replacement().includes(find()) ? 1 : 0))
    setMessage(all ? 'Replaced all matching values' : 'Replaced one value')
  }

  return (
    <section
      aria-label="Find and replace settings"
      class="max-h-[50%] shrink-0 overflow-auto border-b border-[var(--salp-border)] text-sm"
    >
      <SearchToolbar
        focus={props.pane.isSearchRestored ? 'none' : 'search'}
        // The other mode has another field.
        request={replacing() ? 1 : 0}
        expanded={replacing()}
        onExpandedChange={open => {
          props.pane.setSearch(open ? 'replace' : 'find')
          reset()
        }}
        readonly={props.pane.isReadonly.value}
        multiline={replacing()}
        findLabel={replacing() ? 'Find in strings' : 'Find a setting'}
        replaceLabel="Replace value"
        text={find()}
        replacement={replacement()}
        disabled={!count()}
        replaceDisabled={find() === replacement()}
        status={count() ? `${index() + 1} of ${count()}` : 'No results'}
        onText={value => {
          props.pane.setQuery(value)
          reset()
        }}
        onReplacement={value => {
          props.pane.replacement.set(value)
          setMessage('')
        }}
        onFind={replacing() ? go : undefined}
        onReplace={() => apply(false)}
        onReplaceAll={() => apply(true)}
        onClose={() => props.pane.setSearch(null)}
      />
      <Show when={replacing()}>
        <div class="space-y-1 px-2 pb-2">
          <p class="text-[var(--salp-text-muted)]">
            Case-sensitive search includes hidden string values and identifiers. Keys stay
            unchanged. References in other files are not updated.
          </p>
          <Show when={message()}>
            <p role="status">{message()}</p>
          </Show>
          <Show when={match()}>
            {match => (
              <div class="break-all font-mono whitespace-pre-wrap">
                <div>
                  {match().pointer || '(root)'} · {matches()?.occurrences}{' '}
                  {matches()?.occurrences === 1 ? 'match' : 'matches'} in file
                </div>
                <del>{JSON.stringify(match().value)}</del> →{' '}
                <ins>{JSON.stringify(replaceText(match().value, find(), replacement()))}</ins>
              </div>
            )}
          </Show>
        </div>
      </Show>
    </section>
  )
}

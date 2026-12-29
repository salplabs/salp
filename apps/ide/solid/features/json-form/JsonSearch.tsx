import { createMemo, createSignal, Show } from 'solid-js'
import type { JsonPane } from '../../../app/features/json-form/jsonPane'
import { SearchToolbar } from '../../editor/SearchToolbar'

export function JsonSearch(props: { pane: JsonPane }) {
  const replacing = () => props.pane.searchMode.value === 'replace'
  const find = () => props.pane.shown.value.query
  const [replacement, setReplacement] = createSignal('')
  const [selected, setIndex] = createSignal(0)
  const [message, setMessage] = createSignal('')
  const [revision, refresh] = createSignal(0)
  // Keep the preview bound to the text the user reviewed until they change the query or apply it.
  const preview = createMemo(() => {
    revision()
    return replacing() ? props.pane.json.form.previewReplacement(find(), replacement()) : undefined
  })
  const count = () => preview()?.matches.length ?? 0

  const index = () => (selected() < count() ? selected() : 0)

  function reset(message = '') {
    setIndex(0)
    setMessage(message)
  }

  function apply(all: boolean) {
    props.pane.json.view.field.finish(true)
    const applied = preview()?.apply(all ? undefined : index())
    reset(
      applied
        ? all
          ? 'Replaced all matching values'
          : 'Replaced one value'
        : 'The file changed. Review the updated preview before replacing.'
    )
    refresh(n => n + 1)
  }

  return (
    <section
      aria-label="Find and replace settings"
      class="max-h-[50%] shrink-0 overflow-auto border-b border-[var(--salp-border)] text-sm"
    >
      <SearchToolbar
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
          setReplacement(value)
          setMessage('')
        }}
        onFind={replacing() ? step => setIndex((index() + step + count()) % count()) : undefined}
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
          <Show when={preview()?.matches[index()]}>
            {match => (
              <div class="break-all font-mono whitespace-pre-wrap">
                <div>
                  {match().pointer || '(root)'} · {preview()?.occurrences}{' '}
                  {preview()?.occurrences === 1 ? 'match' : 'matches'} in file
                </div>
                <del>{JSON.stringify(match().before)}</del> →{' '}
                <ins>{JSON.stringify(match().after)}</ins>
              </div>
            )}
          </Show>
        </div>
      </Show>
    </section>
  )
}

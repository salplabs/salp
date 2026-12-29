import { createSignal, Show } from 'solid-js'
import { Button, IconButton, Textarea } from '@salpland/ui'
import type { FormDocument } from '@salpland/editor-json-form'
import type { JsonPane } from '../../../app/features/json-form/jsonPane'

export function JsonReplace(props: { pane: JsonPane }) {
  const [find, setFind] = createSignal('')
  const [replacement, setReplacement] = createSignal('')
  const [preview, setPreview] = createSignal<ReturnType<FormDocument['previewReplacement']>>()
  const [index, setIndex] = createSignal(0)
  const [message, setMessage] = createSignal('')

  function reset(message = '') {
    setPreview(undefined)
    setIndex(0)
    setMessage(message)
  }

  function search() {
    props.pane.json.view.field.finish(true)
    const result = props.pane.json.form.previewReplacement(find(), replacement())
    reset(result.matches.length ? '' : 'No matching string values')
    setPreview(result)
  }

  function apply(all: boolean) {
    const result = preview()
    if (!result) return
    props.pane.json.view.field.finish(true)
    if (!result.apply(all ? undefined : index())) {
      reset('The file changed. Preview again before replacing.')
      return
    }
    reset(all ? 'Replaced all matching values' : 'Replaced one value')
  }

  return (
    <section
      aria-label="Replace string values"
      class="max-h-[50%] shrink-0 space-y-2 overflow-auto border-b border-[var(--salp-border)] p-2 text-sm"
    >
      <div class="flex flex-wrap items-center gap-2">
        <Textarea
          class="min-w-32 flex-1"
          rows={1}
          ariaLabel="Find in strings"
          placeholder="Find in strings"
          value={find()}
          onValueChange={value => {
            setFind(value)
            reset()
          }}
        />
        <Textarea
          class="min-w-32 flex-1"
          rows={1}
          ariaLabel="Replace with"
          placeholder="Replace with"
          value={replacement()}
          onValueChange={value => {
            setReplacement(value)
            reset()
          }}
        />
        <Button disabled={!find()} onClick={search}>
          Preview
        </Button>
        <IconButton icon="x" label="Close" onClick={() => props.pane.showsReplace.set(false)} />
      </div>
      <p class="text-[var(--salp-text-muted)]">
        Matches are case-sensitive and include identifiers in hidden rows. Keys stay unchanged. This
        does not update references in other files.
      </p>
      <div role="status">{message()}</div>
      <Show when={preview()?.matches[index()]}>
        {match => (
          <>
            <div class="flex flex-wrap items-center gap-2">
              <IconButton
                icon="chevron-up"
                label="Previous value"
                onClick={() =>
                  setIndex(i => (i + preview()!.matches.length - 1) % preview()!.matches.length)
                }
              />
              <span aria-live="polite">
                Value {index() + 1} of {preview()!.matches.length} · {preview()!.occurrences}{' '}
                {preview()!.occurrences === 1 ? 'match' : 'matches'}
              </span>
              <IconButton
                icon="chevron-down"
                label="Next value"
                onClick={() => setIndex(i => (i + 1) % preview()!.matches.length)}
              />
              <Button disabled={find() === replacement()} onClick={() => apply(false)}>
                Replace value
              </Button>
              <Button disabled={find() === replacement()} onClick={() => apply(true)}>
                Replace all
              </Button>
            </div>
            <div class="break-all font-mono whitespace-pre-wrap">
              <div>{match().pointer || '(root)'}</div>
              <del>{JSON.stringify(match().before)}</del> →{' '}
              <ins>{JSON.stringify(match().after)}</ins>
            </div>
          </>
        )}
      </Show>
    </section>
  )
}

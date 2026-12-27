import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { Input, ToggleGroup, ToolbarButton, ToolbarToggleButton } from '@salpland/ui'
import {
  SearchQuery,
  findNext,
  findPrevious,
  replaceAll,
  replaceNext,
  selectMatches,
  setSearchQuery
} from '@codemirror/search'
import { runScopeHandlers, type EditorView } from '@codemirror/view'
import {
  closeEditorSearch,
  type EditorSearchModel
} from '../../app/workbench/codemirror/editorPanels'

const options = [
  { key: 'caseSensitive', label: 'Match case', icon: 'case-sensitive' },
  { key: 'wholeWord', label: 'Match whole word', icon: 'whole-word' },
  { key: 'regexp', label: 'Use regex', icon: 'regex' }
] as const

export function CodeSearch(props: { view: EditorView; model: EditorSearchModel }) {
  let form: HTMLFormElement | undefined
  const [expanded, setExpanded] = createSignal(false)
  const commit = (
    change: Partial<
      Pick<SearchQuery, 'search' | 'replace' | 'caseSensitive' | 'wholeWord' | 'regexp'>
    >
  ) =>
    props.view.dispatch({
      effects: setSearchQuery.of(new SearchQuery({ ...props.model.query, ...change }))
    })
  const canReplace = () => !props.model.readonly
  // A scalar key: every keystroke publishes a new model, but only a new open request may refocus and select.
  const focusKey = createMemo(() => `${props.model.request}:${props.model.focus}`)
  createEffect(focusKey, key => {
    const target = key.split(':')[1]
    // Replace shortcuts reveal the replace row, as in VS Code; plain find leaves the user's choice alone.
    if (target === 'replace') setExpanded(true)
    // The replace row renders on the next flush, so focus after it.
    queueMicrotask(() => {
      const input = form?.querySelector<HTMLInputElement>(`[name=${target}]`)
      input?.focus({ preventScroll: true })
      input?.select()
    })
  })
  return (
    <form
      ref={element => {
        form = element
      }}
      aria-label="Find and replace in file"
      class="flex items-start gap-1 p-1.5 text-xs"
      onSubmit={event => event.preventDefault()}
      onKeyDown={event => {
        if (runScopeHandlers(props.view, event, 'search-panel')) event.preventDefault()
        else if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          closeEditorSearch(props.view)
        } else if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
          event.preventDefault()
          // Match the toolbar: Enter is a no-op when the query is invalid or has no matches.
          if (props.model.disabled) return
          if (event.target.name === 'replace') {
            if (!props.model.readonly) replaceNext(props.view)
          } else (event.shiftKey ? findPrevious : findNext)(props.view)
        }
      }}
    >
      <Show when={canReplace()}>
        <ToolbarButton
          icon={expanded() ? 'chevron-down' : 'chevron-right'}
          label={expanded() ? 'Hide replace' : 'Show replace'}
          size="xs"
          variant="ghost"
          class="mt-0.5 shrink-0"
          aria-expanded={expanded() ? 'true' : 'false'}
          onClick={() => setExpanded(open => !open)}
        />
      </Show>
      <div class="flex min-w-0 flex-1 flex-col gap-1">
        <div class="flex items-center gap-0.5">
          <Input
            value={props.model.query.search}
            onValueChange={search => commit({ search })}
            name="search"
            ariaLabel="Find in file"
            placeholder="Find"
            invalid={props.model.invalid}
            size="sm"
            class="min-w-0 flex-1"
            inputProps={{ spellcheck: false }}
            trailing={
              <ToggleGroup ariaLabel="Find options" density="compact">
                <For each={options} keyed={option => option.key}>
                  {option => (
                    <ToolbarToggleButton
                      icon={option().icon}
                      label={option().label}
                      size="2xs"
                      pressed={props.model.query[option().key]}
                      onPressedChange={pressed => commit({ [option().key]: pressed })}
                    />
                  )}
                </For>
              </ToggleGroup>
            }
          />
          <span
            role="status"
            class={`min-w-14 shrink-0 px-1 text-center tabular-nums ${props.model.error ? 'text-[var(--salp-danger)]' : 'text-[var(--salp-text-muted)]'}`}
          >
            {props.model.status || 'No results'}
          </span>
          <ToolbarButton
            icon="arrow-up"
            label="Previous match"
            shortcuts={['Shift', 'Enter']}
            size="xs"
            variant="ghost"
            disabled={props.model.disabled}
            onClick={() => findPrevious(props.view)}
          />
          <ToolbarButton
            icon="arrow-down"
            label="Next match"
            shortcuts={['Enter']}
            size="xs"
            variant="ghost"
            disabled={props.model.disabled}
            onClick={() => findNext(props.view)}
          />
          <ToolbarButton
            icon="text-select"
            label="Select all"
            aria-label="Select all matches"
            shortcuts={['Alt', 'Enter']}
            size="xs"
            variant="ghost"
            disabled={props.model.disabled}
            onClick={() => selectMatches(props.view)}
          />
          <ToolbarButton
            icon="x"
            label="Close"
            shortcuts={['Esc']}
            size="xs"
            variant="ghost"
            onClick={() => closeEditorSearch(props.view)}
          />
        </div>
        <Show when={canReplace() && expanded()}>
          <div class="flex items-center gap-0.5">
            <Input
              value={props.model.query.replace}
              onValueChange={replace => commit({ replace })}
              name="replace"
              ariaLabel="Replace with"
              placeholder="Replace"
              size="sm"
              class="min-w-0 flex-1"
              inputProps={{ spellcheck: false }}
            />
            <ToolbarButton
              icon="replace"
              label="Replace"
              aria-label="Replace"
              shortcuts={['Enter']}
              size="xs"
              variant="ghost"
              disabled={props.model.disabled}
              onClick={() => replaceNext(props.view)}
            />
            <ToolbarButton
              icon="replace-all"
              label="Replace all"
              aria-label="Replace all"
              size="xs"
              variant="ghost"
              disabled={props.model.disabled}
              onClick={() => replaceAll(props.view)}
            />
          </div>
        </Show>
      </div>
    </form>
  )
}

import { createChange, definePrimitive, type ChangeDetails } from '@ui-sdk/core'

type CommandFieldOptions = {
  /** Whether the results show. */
  expanded: boolean
  value: string | null
  onValueChange: (value: string, details: ChangeDetails<'imperative'>) => void
  query: string
  onQueryChange: (query: string, details: ChangeDetails<'imperative'>) => void
  onRun: (value: string | null) => void
  onKey: (event: KeyboardEvent) => void
  /** Read only when an agent asks for the results. */
  results: () => readonly { value: string; label: string; disabled?: boolean }[]
}

/**
 * The search field of a command list, as agents see it. The rows are plain elements that ui-sdk
 * doesn't know, so their number costs nothing.
 */
export const commandField = definePrimitive({
  name: 'command',
  options: {
    expanded: 'boolean',
    value: 'string',
    onValueChange: 'callback',
    query: 'string',
    onQueryChange: 'callback',
    onRun: 'callback',
    onKey: 'callback',
    results: 'callback'
  },
  controlled: ['value', 'query'],
  // Only agents read them, so a key or a letter doesn't build the field's attributes again.
  live: ['value', 'query'],
  state: (options: CommandFieldOptions) => ({
    expanded: options.expanded,
    value: options.value,
    query: options.query
  }),
  sync: options => ({
    expanded: options.expanded,
    value: options.value,
    query: options.query
  }),
  api: context => {
    const change = createChange(context)
    return {
      getValue: () => context.store.get().value,
      setValue: (value: string) => change('value', value, { reason: 'imperative' }),
      getQuery: () => context.store.get().query,
      setQuery: (query: string) => change('query', query, { reason: 'imperative' }),
      run: (value?: string) => context.options().onRun(value ?? null),
      key: (event: KeyboardEvent) => context.options().onKey(event),
      results: () => context.options().results()
    }
  },
  agent: {
    actions: ['run', 'setValue', 'setQuery'],
    items: api => api.results()
  },
  slots: slot => ({
    root: slot({
      role: 'combobox',
      focus: 'native',
      keys: ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Enter'],
      attrs: state => ({
        type: 'text',
        'aria-autocomplete': 'list',
        'aria-expanded': state.expanded ? 'true' : 'false'
      }),
      on: { keydown: (event, { api }) => api.key(event) }
    })
  })
})

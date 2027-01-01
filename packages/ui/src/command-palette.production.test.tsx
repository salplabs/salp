import { render } from '@solidjs/web'
import { createMemo, createSignal, DEV, flush } from 'solid-js'
import { expect, it } from 'vite-plus/test'
import { CommandResults, CommandRoot } from './command-palette'

// As for `>` in the IDE, whose commands depend on far more than its files do.
it('shows results without the parts of those before, whatever they depend on', () => {
  expect(DEV).toBeUndefined()
  const root = document.body.appendChild(document.createElement('div'))
  let search!: (query: string) => void
  const dispose = render(() => {
    const [query, setQuery] = createSignal('')
    search = setQuery
    let label: () => string = () => 'Build'
    for (let depth = 0; depth < 16; depth++) {
      const source = label
      label = createMemo(() => source())
    }
    const file = { id: 'a', label: 'bee.json', description: 'BP', icon: 'file', shortcut: 'X' }
    const items = createMemo(() => (query() ? [{ id: 'build', label: label() }] : [file]))
    const ignore = () => {}
    return (
      <CommandRoot
        open
        query={query()}
        items={items()}
        onQueryChange={ignore}
        onOpenChange={ignore}
        onSelect={ignore}
      >
        <CommandResults />
      </CommandRoot>
    )
  }, root)
  flush()
  const row = root.querySelector('[role=option]')!
  expect(row.textContent).toBe('bee.jsonBPX')
  search('>')
  flush()
  expect(row.textContent).toBe('Build')
  expect(row.querySelector('[data-slot=icon]')).toBeNull()
  dispose()
  root.remove()
})

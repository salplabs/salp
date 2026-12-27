import { createMemo, createSignal, flush } from 'solid-js'
import { render } from '@solidjs/web'
import { createIconRegistry, IconProvider, Tree, TreeRow } from '@salpland/ui'
import icons from 'virtual:salp-solid-icons'
import { filteredRows, type BenchmarkAdapter } from './contracts'

export async function mount(target: HTMLElement): Promise<BenchmarkAdapter> {
  let adapter!: Omit<BenchmarkAdapter, 'dispose'>
  const registry = createIconRegistry()
  const remove = icons.map(collection => registry.register(collection))
  const dispose = render(() => {
    const [query, setQuery] = createSignal('')
    const [selection, setSelection] = createSignal<string[]>([])
    const [decorated, setDecorated] = createSignal(false)
    const rows = createMemo(() => filteredRows(query()))
    adapter = {
      filter: value => {
        setQuery(value)
      },
      select: value => {
        setSelection([value])
      },
      decorate: value => {
        setDecorated(value)
      },
      settle: async () => {
        flush()
      }
    }
    return (
      <IconProvider registry={registry}>
        <Tree
          items={rows()}
          itemKey={row => row.id}
          label="Benchmark files"
          rowHeight={26}
          overscan={8}
          selection={selection()}
          focused={selection()[0]}
          renderRow={context => (
            <TreeRow
              label={context.item.label}
              selected={context.selected}
              focused={context.focused}
              icon="file-json"
              twistie="none"
              description={decorated() ? 'Modified' : undefined}
            />
          )}
        />
      </IconProvider>
    )
  }, target)
  flush()
  return {
    ...adapter,
    dispose: () => {
      dispose()
      for (const unregister of remove) unregister()
    }
  }
}

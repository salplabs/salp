import { render } from '@solidjs/testing-library'
import { createSignal, flush, onCleanup } from 'solid-js'
import { expect, it } from 'vite-plus/test'
import { ListItem } from './list-group'

it('owns one instance of each named slot across presentation changes', () => {
  const mounted = { leading: 0, eyebrow: 0, meta: 0, footer: 0, actions: 0 }
  const disposed = { ...mounted }
  const [featured, setFeatured] = createSignal(true)
  const [compact, setCompact] = createSignal(false)
  const Slot = (props: { name: keyof typeof mounted }) => {
    const name = props.name
    mounted[name]++
    onCleanup(() => {
      disposed[name]++
    })
    return name === 'actions' ? (
      <button type="button" data-testid={name}>
        More actions
      </button>
    ) : (
      <span data-testid={name}>{name}</span>
    )
  }
  const view = render(() => (
    <ListItem
      title="Project"
      variant={featured() ? 'featured' : 'row'}
      density={compact() ? 'compact' : 'default'}
      leading={<Slot name="leading" />}
      eyebrow={<Slot name="eyebrow" />}
      meta={<Slot name="meta" />}
      footer={<Slot name="footer" />}
      actions={<Slot name="actions" />}
    />
  ))
  flush()
  const meta = view.getByTestId('meta')
  const action = view.getByTestId('actions')
  expect(mounted).toEqual({ leading: 1, eyebrow: 1, meta: 1, footer: 1, actions: 1 })
  setFeatured(false)
  setCompact(true)
  flush()
  expect(view.getByTestId('meta')).toBe(meta)
  expect(view.getByTestId('actions')).toBe(action)
  expect(view.queryByTestId('eyebrow')).toBeNull()
  expect(mounted).toEqual({ leading: 1, eyebrow: 1, meta: 1, footer: 1, actions: 1 })
  view.unmount()
  expect(disposed).toEqual(mounted)
})

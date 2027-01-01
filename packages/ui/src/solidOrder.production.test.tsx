import { render } from '@solidjs/web'
import { createMemo, createSignal, DEV, flush, For, Match, Show, Switch } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { expect, it } from 'vite-plus/test'

// `patches/@solidjs__signals@2.0.4.patch` is there for these. They fail without it.

type Item = { note?: { text: string } }

function Note(props: { item: Item }) {
  return <small>{props.item.note!.text}</small>
}

const rows: Record<string, (item: () => Item) => JSX.Element> = {
  'the value of <Show>': item => (
    <Show when={item().note}>{note => <small>{note().text}</small>}</Show>
  ),
  'the value of <Match>': item => (
    <Switch>
      <Match when={item().note}>{note => <small>{note().text}</small>}</Match>
    </Switch>
  ),
  'what <Show> has checked': item => (
    <Show when={item().note}>
      <small>{item().note!.text}</small>
    </Show>
  ),
  'what <Show> has checked, in a component': item => (
    <Show when={item().note}>
      <Note item={item()} />
    </Show>
  )
}

it.each(Object.keys(rows))('removes content before it reads %s again', name => {
  expect(DEV).toBeUndefined()
  const root = document.createElement('div')
  let empty!: () => void
  const dispose = render(() => {
    const [isEmpty, setEmpty] = createSignal(false)
    empty = () => setEmpty(true)
    // The rows depend on much more once they are empty, so Solid has to move the list back.
    let none: () => Item = () => ({})
    for (let depth = 0; depth < 16; depth++) {
      const source = none
      none = createMemo(() => source())
    }
    const items = createMemo(() => [isEmpty() ? none() : { note: { text: 'a note' } }])
    const slots = createMemo<number[]>(before =>
      before?.length === items().length ? before : items().map((_, index) => index)
    )
    return <For each={slots()}>{slot => rows[name]!(createMemo(() => items()[slot]!))}</For>
  }, root)
  flush()
  expect(root.textContent).toBe('a note')
  empty()
  flush()
  expect(root.textContent).toBe('')
  dispose()
})

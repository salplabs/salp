import { render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { expect, it } from 'vitest'
import type { NativePane } from './nativePane'
import { NativeFeatureEditor } from './NativeFeatureEditor'

it('shows a studio in the same frame as its tab', () => {
  const target = document.createElement('div')
  const pane = (name: string) =>
    ({ type: 'feature', connectionId: name, renderer: 'studio', model: { name } }) as never
  const [shown, show] = createSignal<NativePane | null>(null)
  const group = {
    pane: shown,
    renderer: () => (props: { model: unknown }) => <p>{(props.model as { name: string }).name}</p>
  }
  render(() => <NativeFeatureEditor group={group} target={target} />)
  for (const name of ['texture', 'model']) {
    show(pane(name))
    flush()
    expect(target.textContent).toBe(name)
  }
})

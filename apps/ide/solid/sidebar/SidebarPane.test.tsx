import { render } from '@solidjs/testing-library'
import { createSignal, flush, useContext } from 'solid-js'
import { ViewShown } from '@salpland/ui'
import { expect, it } from 'vitest'
import { SidebarPane } from './SidebarPane'

it('leaves a parked view in its last outlet, unseen, and tells it', async () => {
  const outlet = document.createElement('div')
  const parked = document.createElement('div')
  parked.hidden = true
  const [pane, setPane] = createSignal('explorer')
  let shown!: () => boolean
  const View = () => {
    shown = useContext(ViewShown)
    return <input />
  }
  const view = render(() => (
    <SidebarPane mount={pane() === 'agent' ? parked : outlet}>
      <View />
    </SidebarPane>
  ))
  flush()
  const input = outlet.querySelector('input')!
  expect(shown()).toBe(true)
  const moves = new MutationObserver(() => {})
  moves.observe(outlet, { childList: true })
  setPane('search')
  flush()
  expect(moves.takeRecords()).toHaveLength(0)
  setPane('agent')
  flush()
  expect(outlet.contains(input)).toBe(true)
  expect(input.closest('[data-parked]')).not.toBeNull()
  expect(shown()).toBe(false)
  setPane('search')
  flush()
  expect(input.closest('[data-parked]')).toBeNull()
  expect(shown()).toBe(true)
  expect(moves.takeRecords()).toHaveLength(0)
  moves.disconnect()
  view.unmount()
})

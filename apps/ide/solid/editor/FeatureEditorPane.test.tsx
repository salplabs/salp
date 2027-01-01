import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush, useContext } from 'solid-js'
import { ViewShown } from '@salplabs/ui'
import { expect, it, vi } from 'vitest'
import type { EditorPane } from '~/workbench/editor/editorPane'
import { FeatureEditorPane } from './FeatureEditorPane'

it('shows a studio in the same frame as its tab', () => {
  const target = document.createElement('div')
  const pane = (name: string) =>
    ({ type: 'feature', connectionId: name, renderer: 'studio', model: { name } }) as never
  const [shown, show] = createSignal<EditorPane | null>(null)
  const group = {
    pane: shown,
    studios: () => [],
    renderer: () => (props: { model: unknown }) => <p>{(props.model as { name: string }).name}</p>
  }
  render(() => <FeatureEditorPane group={group} target={target} />)
  for (const name of ['texture', 'model']) {
    show(pane(name))
    flush()
    expect(target.textContent).toBe(name)
  }
})

it('keeps the elements of a studio that waits behind another tab', () => {
  const target = document.createElement('div')
  const [shown, show] = createSignal('texture')
  const group = {
    pane: () => null,
    studios: () => studios,
    renderer: () => (props: { model: unknown }) => {
      const isShown = useContext(ViewShown)
      return <p data-name={(props.model as { name: string }).name}>{String(isShown())}</p>
    }
  }
  const studios = ['texture', 'model'].map(name => ({
    id: name,
    isShown: () => shown() === name,
    pane: () =>
      ({ type: 'feature', connectionId: name, renderer: 'studio', model: { name } }) as never
  }))
  render(() => <FeatureEditorPane group={group} target={target} />)
  const texture = target.querySelector('[data-name=texture]')!
  const isParked = () => texture.parentElement!.hasAttribute('data-parked')
  expect(isParked()).toBe(false)
  show('model')
  flush()
  expect(isParked()).toBe(true)
  expect(texture.textContent).toBe('false')
  show('texture')
  flush()
  expect(target.querySelector('[data-name=texture]')).toBe(texture)
  expect(isParked()).toBe(false)
  expect(texture.textContent).toBe('true')
})

it('says that the studio on show loads or failed, and nothing about a hidden one', () => {
  const [pane, setPane] = createSignal<EditorPane>({ type: 'loading', key: 'model', message: '' })
  const [isShown, show] = createSignal(true)
  const studios = [{ id: 'model', isShown, pane }]
  const group = { pane: () => null, studios: () => studios, renderer: () => () => null }
  const view = render(() => (
    <FeatureEditorPane group={group} target={document.createElement('div')} />
  ))
  expect(view.getByRole('status').textContent).toBe('Loading editor…')
  const retry = vi.fn()
  setPane({ type: 'error', key: 'model', message: 'The file is gone.', retry })
  flush()
  expect(view.queryByRole('status')).toBeNull()
  expect(view.getByText('The file is gone.')).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'Try again' }))
  expect(retry).toHaveBeenCalledOnce()
  show(false)
  flush()
  expect(view.queryByText('The file is gone.')).toBeNull()
})

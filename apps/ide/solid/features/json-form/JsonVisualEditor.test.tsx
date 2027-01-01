import { render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import type { LanguageServerConnection } from '@salplabs/ide-runtime/protocol'
import { ViewShown } from '@salplabs/ui'
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { JsonPane } from '../../../app/features/json-form/jsonPane'
import { whenSettled } from '../../../app/runtime/settled'
import { createDocumentResource } from '../../../app/workbench/resources/editorResources'
import { rangeGeometry } from '../../../test/rangeGeometry'
import { JsonVisualEditor } from './JsonVisualEditor'

const chunk = vi.hoisted(() => {
  let arrive!: () => void
  const arrived = new Promise<void>(resolve => (arrive = resolve))
  return { arrive, arrived }
})
vi.mock('./BuildSettings', async load => {
  await chunk.arrived
  return load<object>()
})
vi.mock('@salplabs/ide-runtime/browser', async load => ({
  ...(await load<object>()),
  requestJsonTransformers: async () => ({ comment: null, catalog: [] })
}))

const geometry = rangeGeometry()
beforeEach(geometry.install)
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  geometry.restore()
})

function open() {
  const source = createDocumentResource({
    identity: 'bee',
    initialSource: '{"name":"Bee"}',
    parse: async text => JSON.parse(text)
  })
  const pane = new JsonPane({ identity: 'bee', filePath: 'BP/entities/bee.json', source })
  cleanups.push(() => {
    pane.dispose()
    source.dispose()
  })
  const [isShown, setShown] = createSignal(true)
  const view = render(() => (
    <ViewShown value={isShown}>
      <JsonVisualEditor model={{ getSnapshot: () => pane } as never} />
    </ViewShown>
  ))
  cleanups.push(view.unmount)
  flush()
  const connect = async () => {
    const connection = { ready: new Promise(() => {}) } as unknown as LanguageServerConnection
    pane.connect({ connection, uri: 'file:///bee.json' })
    await waitFor(() => expect(pane.transformers.state.now).not.toBeNull())
    flush()
  }
  return { pane, setShown, connect }
}

it('opens no build settings over another tab when they load late', async () => {
  const { pane, setShown, connect } = open()
  await connect()
  pane.toggleBuild()
  flush()
  setShown(false)
  flush()
  chunk.arrive()
  await import('./BuildSettings')
  await whenSettled()
  flush()
  expect(pane.isBuildOpen.now).toBe(false)
  expect(screen.queryByRole('dialog')).toBeNull()

  setShown(true)
  flush()
  expect(screen.queryByRole('dialog')).toBeNull()
  pane.toggleBuild()
  await screen.findByRole('dialog', { name: 'When this file is built' })
  setShown(false)
  flush()
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('keeps the place of each button at the bottom of a phone while the server answers', async () => {
  const { pane, connect } = open()
  pane.isPhone.set(true)
  flush()
  const labels = () =>
    [...document.querySelectorAll('[data-build-settings]')[0]!.parentElement!.children].map(
      button => button.getAttribute('aria-label')
    )
  const build = () => screen.getByRole('button', { name: 'Build settings' }) as HTMLButtonElement
  expect(labels()).toEqual(['Undo', 'Redo', 'Add', 'Build settings'])
  expect(build().disabled).toBe(true)
  await connect()
  expect(labels()).toEqual(['Undo', 'Redo', 'Add', 'Build settings'])
  expect(build().disabled).toBe(false)
})

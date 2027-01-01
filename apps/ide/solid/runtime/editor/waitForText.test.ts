import { editorServices } from '../../../test/editorServices'
import { expect, it } from 'vitest'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { waitForText } from './waitForText'

it('reports a file that does not exist until it has a draft', async () => {
  const store = new EditorResourceRegistry(
    editorServices({ readExternalText: async () => null as never })
  )
  const { resource } = store.acquireDocument('BP/entities/new.json')
  const waiting = () => waitForText(resource, 'tab')
  try {
    expect(waiting()).toMatchObject({ type: 'loading' })
    await resource.flush()
    const error = { type: 'error', message: 'BP/entities/new.json does not exist.' }
    expect(waiting()).toMatchObject(error)
    await resource.commit('{"a":1}')
    expect(waiting()).toBeNull()
    await resource.revert()
    expect(waiting()).toMatchObject(error)
  } finally {
    store.clear()
  }
})

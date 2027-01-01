import { readTextDocument } from '~/workbench/editor/sourceText'
import { createSignal } from '@solidjs/signals'
import { whenSettled as settled } from '~/runtime/settled'
import { expect, it } from 'vitest'
import { createLifetime } from '~/runtime/owner'

import { createDocumentResource } from '../resources/editorResources'
import type { EditorSession } from './editorDefinitions'
import { historyControllerFor } from './history'
import { useEditorSessionBinding } from './editorSessionContext'

it('publishes native history and tracks resource dirtiness after undo and redo without changing command ownership', async () => {
  const owner = createLifetime()
  const resource = owner.run(() =>
    createDocumentResource({
      identity: 'native-history-binding',
      initialSource: 'before',
      readValue: readTextDocument
    })
  )
  try {
    await resource.flush()
    await resource.commit('after', { allowInvalid: true })
    const session = {
      resources: [resource],
      history: historyControllerFor({
        history: resource.history,
        undo: async () => {
          await resource.undo()
        },
        redo: async () => {
          await resource.redo()
        }
      })
    } as unknown as EditorSession
    const binding = owner.run(() => useEditorSessionBinding(createSignal(session)[0]))
    expect(binding.canUndo()).toBe(true)
    expect(binding.canRedo()).toBe(false)
    expect(resource.dirty.value).toBe(true)
    expect(await binding.undo()).toBe(true)
    await settled()
    expect(resource.history.canUndo).toBe(false)
    expect(resource.history.canRedo).toBe(true)
    expect(binding.canUndo()).toBe(false)
    expect(binding.canRedo()).toBe(true)
    expect(resource.dirty.value).toBe(false)
    expect(await binding.redo()).toBe(true)
    await settled()
    expect(resource.snapshot().source).toBe('after')
    expect(binding.canUndo()).toBe(true)
    expect(binding.canRedo()).toBe(false)
    expect(resource.dirty.value).toBe(true)
  } finally {
    resource.dispose()
    owner.dispose()
  }
})

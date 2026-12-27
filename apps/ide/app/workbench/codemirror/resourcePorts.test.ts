import { createRoot, createStore } from '@solidjs/signals'
import { describe, expect, it } from 'vitest'
import { createRetainedViewState } from '../editor/retainedViewState'
import { createDocumentResource } from '../resources/editorResources'
import { createCodeMirrorDocumentPort, createCodeMirrorViewStatePort } from './resourcePorts'

describe('CodeMirror canonical command ports', () => {
  it('reads source, dirty, revision and history immediately after an unpublished command', async () => {
    const resource = createDocumentResource({
      identity: 'command-port',
      initialSource: 'before',
      parse: async source => source
    })
    try {
      await resource.flush()
      const port = createCodeMirrorDocumentPort(resource),
        revision = resource.snapshot().revision
      expect(resource.stageSource('after', revision)).toBe(true)
      expect(port.source()).toBe('after')
      expect(port.dirty()).toBe(true)
      expect(port.revision?.()).toBeGreaterThan(revision)
      expect(port.history.canUndo).toBe(true)
      expect(createCodeMirrorDocumentPort(resource)).toBe(port)
    } finally {
      resource.dispose()
    }
  })

  it('writes selection and scroll through retained commands and reads both before settlement', () => {
    const retained = createRetainedViewState<Record<string, unknown>>(() => ({}))
    try {
      const port = createCodeMirrorViewStatePort(
        retained.state,
        edit => retained.update(edit),
        () => retained.snapshot()
      )
      const selection = { ranges: [{ anchor: 2, head: 4 }], main: 0 }
      port.setSelection(selection)
      port.setScroll({ top: 123, left: 17 })
      expect(port.selection()).toEqual(selection)
      expect(port.scroll()).toEqual({ top: 123, left: 17 })
      const remounted = createCodeMirrorViewStatePort(
        retained.state,
        edit => retained.update(edit),
        () => retained.snapshot()
      )
      expect(remounted).toBe(port)
      expect(remounted.selection()).toEqual(selection)
      expect(remounted.scroll()).toEqual({ top: 123, left: 17 })
    } finally {
      retained.dispose()
    }
  })

  it('requires a native store command while retaining plain record fixture support', () => {
    createRoot(dispose => {
      try {
        const [state] = createStore({})
        expect(() => createCodeMirrorViewStatePort(state).setScroll({ top: 1, left: 2 })).toThrow(
          'requires an update command'
        )
        const plain = {},
          port = createCodeMirrorViewStatePort(plain)
        port.setSelection({ main: 0 })
        expect(plain).toEqual({ textSelection: { main: 0 } })
      } finally {
        dispose()
      }
    })
  })
})

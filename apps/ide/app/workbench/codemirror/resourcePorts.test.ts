import { flush, untrack } from '@solidjs/signals'
import { describe, expect, it } from 'vitest'
import { TabStateStore } from '../editor/tabState'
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

  it('reads selection and scroll from the open editor, and keeps them after it closed', () => {
    const states = new TabStateStore()
    const viewState = states.getOrCreate<Record<string, unknown>>('tab', {
      version: 1,
      create: () => ({ mode: 'text' })
    })
    const session = {
      viewState,
      snapshotViewState: () => states.current<Record<string, unknown>>('tab')!,
      connectViewState: (read: () => Record<string, unknown>) => states.connect('tab', read)
    }
    const port = createCodeMirrorViewStatePort(session)
    expect(createCodeMirrorViewStatePort(session)).toBe(port)
    const published = states.revision
    flush()
    const before = untrack(published)
    let head = 4
    const disconnect = port.connect(() => ({
      textSelection: { ranges: [{ anchor: 2, head }], main: 0 },
      textScroll: { top: 123, left: 17 }
    }))
    head = 5
    expect(port.selection()).toEqual({ ranges: [{ anchor: 2, head: 5 }], main: 0 })
    expect(states.serialize('tab')!.value).toMatchObject({ mode: 'text', textScroll: { top: 123 } })
    disconnect()
    head = 6
    expect(port.selection()).toEqual({ ranges: [{ anchor: 2, head: 5 }], main: 0 })
    expect(port.scroll()).toEqual({ top: 123, left: 17 })
    flush()
    expect(untrack(published)).toBe(before)
    states.clear()
  })
})

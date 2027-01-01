// @vitest-environment jsdom
import { PROJECT_TYPES_DIR } from '@salplabs/ide-runtime/protocol'
import { createEffect, untrack } from 'solid-js'
import { whenSettled } from '~/shared/settled'
import { expect, it, vi } from 'vitest'
import type { ScriptDebugger } from '~/workbench/debugger/scriptDebugger'
import { createDocumentResource } from '~/workbench/resources/editorResources'
import type { EditorSession } from '~/workbench/editor/editorDefinitions'
import type { CodeEditorHost } from './types'
import type { EditorPane } from '~/workbench/editor/editorPane'
import { followChanges } from '../../../test/testState'
import { showSession } from '~/workbench/editor/pane.fixture'
import { textPane } from './textPane'

const sessionOf = (path: string, resources: EditorSession['resources'] = []) =>
  ({ tab: { kind: 'file', id: path, path }, resources, viewState: {} }) as unknown as EditorSession
const showText = (session: EditorSession, options?: Parameters<typeof showSession>[2]) =>
  showSession({ createText: textPane }, session, options)

it('follows its file, and lets go of the editor when the group shows another tab', async () => {
  const released = vi.fn()
  const resource = createDocumentResource({ identity: 'text', initialSource: 'before' })
  await resource.flush()
  const session = sessionOf('text.txt', [resource])
  const other = sessionOf('other.txt', [resource])
  const shown = showText(session, {
    services: () => ({ readonly: resource.read().source === 'after' })
  })
  const seen: EditorPane[] = []
  shown.run(() =>
    createEffect(shown.pane, pane => {
      if (pane) seen.push(pane)
    })
  )
  const codes: unknown[] = []
  shown.run(() => createEffect(shown.code, code => void codes.push(code)))
  try {
    await whenSettled()
    const first = untrack(shown.pane)
    if (first?.type !== 'text') throw new Error('Expected a text')
    const editor = {
      handle: {},
      subscribe: vi.fn(() => released),
      getSnapshot: () => ({ panels: null, error: null }),
      contextMenuActions: () => []
    } as unknown as CodeEditorHost
    const detach = first.connect(editor)
    await whenSettled()
    expect(untrack(shown.handle)).toBe(editor.handle)
    expect(resource.stageSource('after', resource.snapshot().revision)).toBe(true)
    expect(first.options.document?.()).toBe(resource)
    expect(resource.document.text.toString()).toBe('after')
    await whenSettled()
    const current = seen.at(-1)
    expect(current?.type === 'text' && current.options.input().readonly).toBe(true)
    expect(current?.type === 'text' && current.connectionId).toBe(first.connectionId)
    shown.select(other)
    // The group has another tab already, although this is not published yet.
    first.connect(editor)()
    expect(editor.subscribe).toHaveBeenCalledOnce()
    await whenSettled()
    expect(released).toHaveBeenCalledOnce()
    expect(codes.at(-1)).toBeNull()
    const count = codes.length
    expect(untrack(shown.handle)).toBeNull()
    detach()
    await whenSettled()
    expect(codes).toHaveLength(count)
    const next = untrack(shown.pane)
    if (next?.type !== 'text') throw new Error('Expected the other text')
    next.connect(editor)()
    await whenSettled()
    expect(untrack(shown.handle)).toBeNull()
    expect(codes.at(-1)).toBeNull()
  } finally {
    shown.dispose()
    resource.dispose()
  }
})

it('stays the same while someone types, and follows each undo that waited for other files', async () => {
  const resource = createDocumentResource({
    identity: 'text-pane-typing',
    initialSource: 'before'
  })
  await resource.flush()
  const shown = showText(sessionOf('text.txt', [resource]))
  const changed = await followChanges({ pane: shown.pane })
  const { document } = resource
  const type = async () => {
    const insert = document.text.create('x')
    document.edit({ changes: [{ from: 0, to: 0, insert }] })
    await vi.waitFor(() =>
      expect(untrack(() => resource.revision.value)).toBe(resource.snapshot().revision)
    )
  }
  expect(await changed(type)).toEqual([])
  expect(await changed(type)).toEqual([])
  await resource.flush()
  await resource.commit('one')
  await resource.commit('two')
  await resource.commit('three')
  // Both leave something to undo and to redo, so only the place of the undo tells them apart.
  expect(await changed(() => resource.undo())).toEqual(['pane'])
  expect(await changed(() => resource.undo())).toEqual(['pane'])
  shown.dispose()
  resource.dispose()
})

it('does not let anybody edit the types that the IDE writes for a project', () => {
  const isReadonly = (path: string) => {
    const shown = showText(sessionOf(path))
    const pane = untrack(shown.pane)
    shown.dispose()
    return pane?.type === 'text' && pane.options.input().readonly
  }
  expect(isReadonly(`${PROJECT_TYPES_DIR}/server.d.ts`)).toBe(true)
  expect(isReadonly('BP/scripts/main.ts')).toBe(false)
})

it('attaches the debugger to scripts, also when another tab has loaded it', async () => {
  const scripts = { available: () => true } as unknown as ScriptDebugger
  const shown = showSession(
    { createText: (pane: Parameters<typeof textPane>[0]) => textPane(pane, { debugger: scripts }) },
    sessionOf('first.txt')
  )
  const features = () => {
    const pane = untrack(shown.pane)
    return pane?.type === 'text' ? pane.options.input().features : undefined
  }
  try {
    await whenSettled()
    expect(features()).toHaveLength(0)
    shown.select(sessionOf('second.js'))
    await vi.waitFor(() => expect(features()).toHaveLength(1))
    shown.select(sessionOf('first.txt'))
    await whenSettled()
    expect(features()).toHaveLength(0)
    shown.select(sessionOf('third.ts'))
    await whenSettled()
    expect(features()).toHaveLength(1)
  } finally {
    shown.dispose()
  }
})

it('says why its file could not be read, and reads it again on request', async () => {
  const resource = createDocumentResource({
    identity: 'text-pane-unread',
    initialRead: () => Promise.reject(new Error('The disk is asleep.')),
    revert: async () => 'text'
  })
  const { pane, dispose } = showText(sessionOf('text.txt', [resource]))
  try {
    await vi.waitFor(() =>
      expect(untrack(pane)).toMatchObject({ type: 'error', message: 'The disk is asleep.' })
    )
    const failed = untrack(pane)
    if (failed?.type === 'error') failed.retry?.()
    await vi.waitFor(() => expect(untrack(pane)?.type).toBe('text'))
    expect(resource.snapshot().source).toBe('text')
  } finally {
    dispose()
    resource.dispose()
  }
})

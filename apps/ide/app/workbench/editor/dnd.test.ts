// @vitest-environment jsdom
import { flush } from '@solidjs/signals'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { salpDrag } from '../drag'
import { bindEditorDropTarget, installFileDropMonitor, salpDropHover } from './dnd'
import { dragOnto } from './dndTesting'

const tab = { kind: 'tab', tabId: 'tab-1', fromGroupId: 'g2', path: 'BP/a.json' } as const
const file = {
  kind: 'explorer',
  path: 'BP/b.json',
  entryKind: 'file',
  paths: ['BP/b.json']
} as const

function workspace() {
  const group = document.createElement('div')
  group.dataset.salpEditorGroup = 'g1'
  const pane = document.createElement('div')
  pane.dataset.salpEditorPane = 'g1'
  pane.getBoundingClientRect = () => ({ left: 0, width: 100, top: 0, height: 100 }) as DOMRect
  const content = pane.appendChild(document.createElement('div'))
  group.append(pane)
  document.body.append(group)
  const handlers = {
    canSplitBeside: vi.fn(() => true),
    splitBeside: vi.fn(),
    moveTabInGroup: vi.fn(),
    canOpenExplorerBeside: vi.fn(() => true),
    openExplorerBeside: vi.fn(),
    openExplorerInGroup: vi.fn()
  }
  const unbind = bindEditorDropTarget(document.documentElement, handlers)
  return { group, pane, content, handlers, unbind }
}

afterEach(() => document.body.replaceChildren())

describe('workbench drag session', () => {
  it('splits beside a pane near its edges and opens in it at its middle', async () => {
    const w = workspace()
    try {
      await dragOnto(tab, w.content, { x: 90, release: false })
      expect(salpDrag.active()).toEqual(tab)
      expect(salpDropHover[0]()).toEqual({ groupId: 'g1', mode: 'after' })
      document.dispatchEvent(
        new PointerEvent('pointerup', { clientX: 90, clientY: 10, pointerId: 1 })
      )
      await new Promise(resolve => requestAnimationFrame(resolve))
      await dragOnto(tab, w.content, { x: 50 })
      await dragOnto(file, w.content, { x: 10 })
      await dragOnto(file, w.content, { x: 50 })
    } finally {
      w.unbind()
    }
    expect(w.handlers.moveTabInGroup).toHaveBeenCalledWith('tab-1', 'g1')
    expect(w.handlers.openExplorerBeside).toHaveBeenCalledWith('BP/b.json', 'g1', 'before')
    expect(w.handlers.openExplorerInGroup).toHaveBeenCalledWith('BP/b.json', 'g1')
    expect(salpDropHover[0]()).toBeNull()
    expect(salpDrag.active()).toBeNull()
  })

  it('leaves a pane that refuses a split, and the composer, to other targets', async () => {
    const w = workspace()
    w.handlers.canSplitBeside.mockReturnValue(false)
    const composer = w.content.appendChild(document.createElement('div'))
    composer.dataset.salpDropZone = 'composer'
    try {
      await dragOnto(tab, w.content, { x: 90 })
      await dragOnto(file, composer, { x: 50 })
    } finally {
      w.unbind()
    }
    expect(w.handlers.splitBeside).not.toHaveBeenCalled()
    expect(w.handlers.openExplorerInGroup).not.toHaveBeenCalled()
  })

  it('tracks where OS files hovering an editor would open', () => {
    const w = workspace()
    const stop = installFileDropMonitor({ canOpenExplorerBeside: () => true })
    try {
      const event = new Event('dragover', { bubbles: true, cancelable: true }) as DragEvent
      Object.assign(event, { clientX: 5, dataTransfer: { types: ['Files'], dropEffect: 'none' } })
      w.content.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(true)
      flush()
      expect(salpDropHover[0]()).toEqual({ groupId: 'g1', mode: 'before' })
    } finally {
      stop()
      w.unbind()
    }
  })
})

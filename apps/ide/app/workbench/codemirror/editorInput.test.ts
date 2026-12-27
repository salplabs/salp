// @vitest-environment jsdom

import { EditorState } from '@codemirror/state'
import { EditorView, hasHoverTooltips, hoverTooltip } from '@codemirror/view'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { editorHoverBridge, hoverBridgeGrace } from './editorInput'

type Box = { left: number; top: number; right: number; bottom: number }
const box = ({ left, top, right, bottom }: Box) =>
  ({
    left,
    top,
    right,
    bottom,
    x: left,
    y: top,
    width: right - left,
    height: bottom - top
  }) as DOMRect

// The hovered range [1, 3] covers x 10–30 on the line at y 100–120; its
// popover sits above, narrower than the path from the range's right end.
const editorBox = box({ left: 0, top: 0, right: 400, bottom: 300 })
const tooltipBox = box({ left: 10, top: 40, right: 60, bottom: 90 })
const overRange = { x: 28, y: 110 }

const cleanup: Array<() => void> = []
beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose()
  vi.useRealTimers()
})

async function hoveredEditor(bridge: boolean) {
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: 'return value here',
      extensions: [
        hoverTooltip(() => ({
          pos: 1,
          end: 3,
          above: true,
          create: () => ({ dom: document.createElement('div') })
        })),
        bridge ? editorHoverBridge() : []
      ]
    })
  })
  cleanup.push(() => view.destroy())
  const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: Element
  ) {
    return this.classList.contains('cm-tooltip-hover') ? tooltipBox : editorBox
  })
  cleanup.push(() => rect.mockRestore())
  vi.spyOn(view, 'posAtCoords').mockImplementation((({ x, y }: { x: number; y: number }) =>
    x >= 10 && x <= 30 && y >= 100 && y <= 120 ? 2 : 10) as EditorView['posAtCoords'])
  vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 20, right: 30, top: 100, bottom: 120 })
  move(view, overRange)
  await vi.advanceTimersByTimeAsync(500)
  expect(hasHoverTooltips(view.state)).toBe(true)
  return view
}

function move(view: EditorView, { x, y }: { x: number; y: number }) {
  const inTooltip = x >= tooltipBox.left && x <= tooltipBox.right && y <= tooltipBox.bottom
  const target =
    (inTooltip && view.dom.querySelector('.cm-tooltip-hover')) || view.contentDOM.firstElementChild!
  target.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: x, clientY: y }))
}

describe('editorHoverBridge', () => {
  // Up and to the right of the range, below the popover: over other text.
  const towardPopover = { x: 40, y: 96 }

  it('documents that CodeMirror alone closes the popover on the way to it', async () => {
    const view = await hoveredEditor(false)
    move(view, towardPopover)
    expect(hasHoverTooltips(view.state)).toBe(false)
  })

  it('keeps the popover open while the pointer travels onto it', async () => {
    const view = await hoveredEditor(true)
    move(view, towardPopover)
    await vi.advanceTimersByTimeAsync(hoverBridgeGrace / 2)
    move(view, { x: 40, y: 80 })
    await vi.advanceTimersByTimeAsync(hoverBridgeGrace * 2)
    expect(hasHoverTooltips(view.state)).toBe(true)
  })

  it('closes the popover when the pointer stops short of it', async () => {
    const view = await hoveredEditor(true)
    move(view, towardPopover)
    expect(hasHoverTooltips(view.state)).toBe(true)
    await vi.advanceTimersByTimeAsync(hoverBridgeGrace)
    expect(hasHoverTooltips(view.state)).toBe(false)
  })

  it('closes the popover when the pointer heads elsewhere', async () => {
    const view = await hoveredEditor(true)
    move(view, { x: 200, y: 110 })
    expect(hasHoverTooltips(view.state)).toBe(false)
  })
})

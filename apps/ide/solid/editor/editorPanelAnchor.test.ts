import { describe, expect, it, vi } from 'vitest'
import type { EditorView } from '@codemirror/view'
import { editorPanelAnchorBox } from './editorPanelAnchor'

function host(rect: { left: number; top: number; width: number; height: number }) {
  return {
    getBoundingClientRect: () => ({
      left: rect.left,
      top: rect.top,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      width: rect.width,
      height: rect.height,
      x: rect.left,
      y: rect.top,
      toJSON() {
        return this
      }
    })
  } as HTMLElement
}

function view(
  coords: { left: number; right: number; top: number; bottom: number } | null,
  length = 100
) {
  return {
    state: { doc: { length } },
    coordsAtPos: vi.fn(() => coords)
  } as unknown as EditorView
}

describe('editorPanelAnchorBox', () => {
  it('places the panel below the caret when there is room', () => {
    const box = editorPanelAnchorBox(
      view({ left: 120, right: 128, top: 80, bottom: 96 }),
      12,
      host({ left: 40, top: 20, width: 640, height: 480 }),
      160
    )
    expect(box).toEqual({
      left: 56,
      top: 80,
      width: 576,
      maxHeight: 392,
      placement: 'below'
    })
  })

  it('flips above the caret near the bottom of the host', () => {
    const box = editorPanelAnchorBox(
      view({ left: 80, right: 88, top: 430, bottom: 446 }),
      12,
      host({ left: 0, top: 0, width: 500, height: 480 }),
      200
    )
    expect(box?.placement).toBe('above')
    expect(box?.top).toBeLessThan(430)
    expect(box?.maxHeight).toBeGreaterThanOrEqual(96)
  })

  it('returns null when the caret cannot be measured', () => {
    expect(
      editorPanelAnchorBox(view(null), 0, host({ left: 0, top: 0, width: 400, height: 300 }))
    ).toBeNull()
  })
})

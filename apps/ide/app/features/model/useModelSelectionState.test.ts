import { createEffect, createSignal as createCell, type Accessor } from '@solidjs/signals'
import { createLifetime } from '~/runtime/owner'
import { whenSettled } from '~/runtime/settled'
import { describe, expect, it, vi } from 'vitest'
import {
  storedBooleanRecord,
  storedRecord,
  useModelSelectionState
} from './runtime/useModelSelectionState'
import type { GeometryDocument } from '@salplabs/editor-model'

function selectionState(document: Accessor<GeometryDocument | null>) {
  return useModelSelectionState({
    document,
    storedModelView: {},
    sidePanel: () => 'none',
    isElementLocked: () => false,
    emitState: vi.fn(),
    getPreview: () => null,
    getViewPersistExtras: () => ({
      texturePath: null,
      uvPxPerTexel: 4,
      layout: { open: {}, collapsed: {}, sizes: {}, activeMobileTab: null },
      selectedAnimation: null,
      animateTime: 0
    }),
    writeSessionModelView: vi.fn()
  })
}

describe('useModelSelectionState helpers', () => {
  it('normalizes stored view records', () => {
    expect(storedRecord(null)).toEqual({})
    expect(storedRecord({ tool: 'move', snap: true })).toEqual({ tool: 'move', snap: true })
    expect(storedBooleanRecord({ a: true, b: false, c: 'no' })).toEqual({ a: true, b: false })
  })

  it('opens and switches geometry without selecting an outliner element', async () => {
    const [document] = createCell<GeometryDocument | null>({
      formatVersion: '1.21.0',
      extras: {},
      legacy: false,
      geometries: [0, 1].map(index => ({
        description: { identifier: `geometry.${index}` },
        bones: [{ name: 'root', cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }] }]
      }))
    })
    const state = selectionState(document)
    state.seedSelectionFromGeometry()
    expect(state.selectionKind()).toBeNull()
    expect(state.captureSelection()).toMatchObject({
      geometry: 0,
      bone: null,
      cube: null,
      locator: null
    })

    state.selectCube(document()!.geometries[0]!.bones[0]!, 0)
    state.setSelectedCubeGroup(['root\u00000'])
    state.seedSelectionFromGeometry(1)
    await whenSettled()
    expect(state.captureSelection()).toMatchObject({
      geometry: 1,
      bone: null,
      cube: null,
      locator: null
    })
    expect(state.selectedBoneGroup()).toEqual([])
    expect(state.selectedCubeGroup()).toEqual([])
    expect(state.selectionCount()).toBe(0)
  })

  it('guards an atomic restored selection through native observer settlement', async () => {
    const [document] = createCell<GeometryDocument | null>({
      formatVersion: '1.21.0',
      geometries: [],
      extras: {},
      legacy: false,
      diagnostics: []
    })
    const state = selectionState(document)

    const lifetime = createLifetime()
    const observations: unknown[] = []
    lifetime.run(() =>
      createEffect(
        () =>
          [
            state.restoringSelection(),
            state.selectedBoneName(),
            state.selectedCubeIndex()
          ] as const,
        value => {
          observations.push(value)
        }
      )
    )
    try {
      state.restoreSelection({ geometry: 2, bone: 'hull', cube: 5, locator: null, face: 'south' })
      await whenSettled()
      expect(observations).toContainEqual([true, 'hull', 5])
      await whenSettled()
      expect(state.restoringSelection()).toBe(false)
      expect(state.selectedBoneName()).toBe('hull')
      expect(state.selectedCubeIndex()).toBe(5)
    } finally {
      lifetime.dispose()
    }
  })
})

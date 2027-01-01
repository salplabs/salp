import { createEffect, createSignal as createCell, type Accessor } from '@solidjs/signals'
import { createLifetime } from '~/shared/owner'
import { whenSettled } from '~/shared/settled'
import { describe, expect, it, vi } from 'vitest'
import { storedBooleanRecord, storedRecord } from './runtime/modelViewSettings'
import { useModelSelectionState } from './runtime/useModelSelectionState'
import { createEditedGeometry } from './runtime/session/editedGeometry'
import { createPreviewGeometry } from './runtime/edit/previewGeometry'
import type { ModelEditSessionOptions } from './runtime/session/types'
import type { ModelEditState } from './runtime/edit/state'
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
    state.restoreSelection({ geometry: 0, bone: null, cube: null, locator: null, face: 'north' })
    expect(state.selectionKind()).toBeNull()
    expect(state.captureSelection()).toMatchObject({
      geometry: 0,
      bone: null,
      cube: null,
      locator: null
    })

    state.selectCube(document()!.geometries[0]!.bones[0]!, 0)
    await whenSettled()
    state.setOutlinerSelection([{ kind: 'cube', bone: 'root', index: 1 }], {
      kind: 'cube',
      bone: 'root',
      index: 0
    })
    await whenSettled()
    state.restoreSelection({ geometry: 1, bone: null, cube: null, locator: null, face: 'north' })
    await whenSettled()
    expect(state.captureSelection()).toMatchObject({
      geometry: 1,
      bone: null,
      cube: null,
      locator: null
    })
    expect(state.selectedBoneGroup()).toEqual([])
    expect(state.selectedCubes()).toEqual([])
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
            state.selectedGeometryIndex(),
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
      expect(observations).toContainEqual([0, 'hull', 5])
      await whenSettled()
      expect(observations.at(-1)).toEqual([0, 'hull', 5])
      expect(state.selectedBoneName()).toBe('hull')
      expect(state.selectedCubeIndex()).toBe(5)
    } finally {
      lifetime.dispose()
    }
  })
})

const twoBones: GeometryDocument = {
  formatVersion: '1.21.0',
  extras: {},
  legacy: false,
  geometries: ['first', 'second'].map(identifier => ({
    description: { identifier },
    bones: ['body', 'head'].map(name => ({
      name,
      cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }]
    }))
  }))
}

it('restores the selected geometry and preview before the previous document has settled', async () => {
  const [document, setDocument] = createCell<GeometryDocument | null>(null)
  const selection = selectionState(document)
  const scope = createLifetime()
  try {
    const preview = scope.run(() =>
      createPreviewGeometry({ selection, previewRef: () => null } as unknown as ModelEditState)
    )!
    const edited = createEditedGeometry({
      setDocument,
      restoreSelection: selection.restoreSelection,
      setActiveGeometryPath: vi.fn(),
      setLockedElements: vi.fn(),
      setAnimationDocument: vi.fn(),
      setActiveAnimationPath: vi.fn(),
      selectedAnimation: () => null,
      setSelectedAnimation: vi.fn(),
      syncPreviewGeometry: preview.reset,
      reloadPreview: vi.fn()
    } as unknown as ModelEditSessionOptions)
    const saved = { geometry: 1, bone: 'head', cube: 0, locator: null, face: 'east' as const }
    edited.restore({
      geometry: twoBones,
      geometryPath: 'two.geo.json',
      selection: saved,
      locks: {},
      geometrySourceSnapshot: null,
      animation: null,
      animationPath: null,
      animationSourceSnapshot: null,
      animationDirty: false
    })
    await whenSettled()
    expect(selection.captureSelection()).toEqual(saved)
    expect(preview.geometry()?.description?.identifier).toBe('second')
  } finally {
    scope.dispose()
  }
})
it('follows the primary cube across bones when toggling viewport selections', async () => {
  const selection = selectionState(() => twoBones)
  selection.selectCube(twoBones.geometries[0]!.bones[0]!, 0)
  await whenSettled()
  selection.toggleSelection({ kind: 'cube', bone: 'head', index: 0 })
  await whenSettled()
  expect(selection.selectedCubes().map(({ bone }) => bone.name)).toEqual(['head', 'body'])
  expect(selection.selectedBoneGroup()).toEqual(['head'])
  selection.toggleSelection({ kind: 'cube', bone: 'head', index: 0 })
  await whenSettled()
  expect(selection.selectedBoneGroup()).toEqual(['body'])
})

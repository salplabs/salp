// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { createSignal as createCell, createSignal as createShallowCell } from '@solidjs/signals'
import { useModelResourceCapture } from './runtime/useModelResourceCapture'
import type { GeometryDocument, AnimationDocument } from '@salpland/editor-model'
import type { ModelResource, ModelSelectionSnapshot } from './modelEditorResource'

function geometryDocument(): GeometryDocument {
  return {
    formatVersion: '1.12.0',
    geometries: [{ description: { identifier: 'test:geo' }, bones: [{ name: 'body', cubes: [] }] }],
    extras: {},
    legacy: false
  }
}

const selection: ModelSelectionSnapshot = {
  geometry: 0,
  bone: null,
  cube: null,
  locator: null,
  face: 'north'
}

/** Minimal stand-in exposing the `value` ref shape capture reads through. */
type ModelResourceStateFake = {
  animationPath: string | null
  animationSourceSnapshot: string | null
  animationDirty: boolean
  [key: string]: unknown
}

function fakeModelResource(state: ModelResourceStateFake | null): ModelResource {
  // A plain object holding the ref mirrors how a resource collection exposes `value`.
  return { value: { value: state }, snapshot: () => ({ value: state }) } as unknown as ModelResource
}

describe('useModelResourceCapture', () => {
  it('returns null while no document is loaded', () => {
    const { captureResourceState } = useModelResourceCapture({
      modelResource: createShallowCell<ModelResource | null>(null)[0],
      document: createCell<GeometryDocument | null>(null),
      lockedElements: createCell<Record<string, boolean>>({}),
      captureSelection: () => selection,
      activeGeometryPath: createCell<string | null>('m.geo.json'),
      animationDocument: createCell<AnimationDocument | null>(null),
      activeAnimationPath: createCell<string | null>(null)
    })

    expect(captureResourceState()).toBeNull()
  })

  it('captures the geometry source and selection without a previous snapshot', () => {
    const document = createCell<GeometryDocument | null>(geometryDocument())

    const { captureResourceState } = useModelResourceCapture({
      modelResource: createShallowCell(
        fakeModelResource({
          animationPath: null,
          animationSourceSnapshot: null,
          animationDirty: false
        })
      )[0],
      document,
      lockedElements: createCell<Record<string, boolean>>({}),
      captureSelection: () => selection,
      activeGeometryPath: createCell<string | null>('m.geo.json'),
      animationDocument: createCell<AnimationDocument | null>(null),
      activeAnimationPath: createCell<string | null>(null)
    })

    const state = captureResourceState()
    expect(state).not.toBeNull()
    // No explicit snapshot and no current state snapshot → falls back to serialization.
    expect(typeof state!.geometrySourceSnapshot).toBe('string')
    expect(state!.geometry).toEqual(document[0]())
    expect(state!.selection).toEqual(selection)
  })

  it('prefers an explicit visual-edit snapshot over any fallback', () => {
    const document = createCell<GeometryDocument | null>(geometryDocument())
    const explicit = '{"format_version":"1.12.0","visual":true}'

    const { captureResourceState } = useModelResourceCapture({
      modelResource: createShallowCell(fakeModelResource(null))[0],
      document,
      lockedElements: createCell<Record<string, boolean>>({}),
      captureSelection: () => selection,
      activeGeometryPath: createCell<string | null>('m.geo.json'),
      animationDocument: createCell<AnimationDocument | null>(null),
      activeAnimationPath: createCell<string | null>(null)
    })

    const state = captureResourceState({ geometrySourceSnapshot: explicit })
    expect(state!.geometrySourceSnapshot).toBe(explicit)
  })

  it('carries the bound animation source when paths match and no live document exists', () => {
    const animationSource = '{"animations":{}}'

    const { captureResourceState } = useModelResourceCapture({
      modelResource: createShallowCell(
        fakeModelResource({
          animationPath: 'a.animation.json',
          animationSourceSnapshot: animationSource,
          animationDirty: true
        })
      )[0],
      document: createCell<GeometryDocument | null>(geometryDocument()),
      lockedElements: createCell<Record<string, boolean>>({ body: true }),
      captureSelection: () => selection,
      activeGeometryPath: createCell<string | null>('m.geo.json'),
      animationDocument: createCell<AnimationDocument | null>(null),
      activeAnimationPath: createCell<string | null>('a.animation.json')
    })

    const state = captureResourceState()
    expect(state!.animationSourceSnapshot).toBe(animationSource)
    expect(state!.animationDirty).toBe(true)
    expect(state!.locks).toEqual({ body: true })
  })

  it('drops foreign animation sources when active path differs', () => {
    const { captureResourceState } = useModelResourceCapture({
      modelResource: createShallowCell(
        fakeModelResource({
          animationPath: 'other.animation.json',
          animationSourceSnapshot: '{"stale":true}',
          animationDirty: false
        })
      )[0],
      document: createCell<GeometryDocument | null>(geometryDocument()),
      lockedElements: createCell<Record<string, boolean>>({}),
      captureSelection: () => selection,
      activeGeometryPath: createCell<string | null>('m.geo.json'),
      animationDocument: createCell<AnimationDocument | null>(null),
      activeAnimationPath: createCell<string | null>('current.animation.json')
    })

    const state = captureResourceState()
    expect(state!.animationSourceSnapshot).toBeNull()
  })

  it('exposes animation dirty state from the bound resource', () => {
    const { animationDirty } = useModelResourceCapture({
      modelResource: createShallowCell(
        fakeModelResource({
          animationPath: null,
          animationSourceSnapshot: null,
          animationDirty: true
        })
      )[0],
      document: createCell<GeometryDocument | null>(geometryDocument()),
      lockedElements: createCell<Record<string, boolean>>({}),
      captureSelection: () => selection,
      activeGeometryPath: createCell<string | null>(null),
      animationDocument: createCell<AnimationDocument | null>(null),
      activeAnimationPath: createCell<string | null>(null)
    })

    expect(animationDirty()).toBe(true)
  })
})

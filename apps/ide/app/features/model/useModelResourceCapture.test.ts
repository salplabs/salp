// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { createSignal } from '@solidjs/signals'
import { useModelResourceCapture } from './runtime/session/useModelResourceCapture'
import type { GeometryDocument } from '@salplabs/editor-model'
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
    const [, setLockedElements] = createSignal<Record<string, boolean>>({})
    const captureResourceState = useModelResourceCapture(
      {
        modelResource: () => null,
        document: () => null,
        setLockedElements,
        captureSelection: () => selection,
        activeGeometryPath: () => 'm.geo.json',
        animationDocument: () => null,
        activeAnimationPath: () => null
      },
      () => null,
      () => null
    )

    expect(captureResourceState()).toBeNull()
  })

  it('captures the geometry source and selection without a previous snapshot', () => {
    const [document] = createSignal<GeometryDocument | null>(geometryDocument())

    const [, setLockedElements] = createSignal<Record<string, boolean>>({})
    const captureResourceState = useModelResourceCapture(
      {
        modelResource: () =>
          fakeModelResource({
            animationPath: null,
            animationSourceSnapshot: null,
            animationDirty: false
          }),
        document,
        setLockedElements,
        captureSelection: () => selection,
        activeGeometryPath: () => 'm.geo.json',
        animationDocument: () => null,
        activeAnimationPath: () => null
      },
      () => null,
      () => null
    )

    const state = captureResourceState()
    expect(state).not.toBeNull()
    // No explicit snapshot and no current state snapshot → falls back to serialization.
    expect(typeof state!.geometrySourceSnapshot).toBe('string')
    expect(state!.geometry).toEqual(document())
    expect(state!.selection).toEqual(selection)
  })

  it('prefers an explicit visual-edit snapshot over any fallback', () => {
    const [document] = createSignal<GeometryDocument | null>(geometryDocument())
    const explicit = '{"format_version":"1.12.0","visual":true}'

    const [, setLockedElements] = createSignal<Record<string, boolean>>({})
    const captureResourceState = useModelResourceCapture(
      {
        modelResource: () => fakeModelResource(null),
        document,
        setLockedElements,
        captureSelection: () => selection,
        activeGeometryPath: () => 'm.geo.json',
        animationDocument: () => null,
        activeAnimationPath: () => null
      },
      () => null,
      () => null
    )

    const state = captureResourceState({ geometrySourceSnapshot: explicit })
    expect(state!.geometrySourceSnapshot).toBe(explicit)
  })

  it('carries the bound animation source when paths match and no live document exists', () => {
    const animationSource = '{"animations":{}}'

    const [, setLockedElements] = createSignal<Record<string, boolean>>({ body: true })
    const captureResourceState = useModelResourceCapture(
      {
        modelResource: () =>
          fakeModelResource({
            animationPath: 'a.animation.json',
            animationSourceSnapshot: animationSource,
            animationDirty: true
          }),
        document: geometryDocument,
        setLockedElements,
        captureSelection: () => selection,
        activeGeometryPath: () => 'm.geo.json',
        animationDocument: () => null,
        activeAnimationPath: () => 'a.animation.json'
      },
      () => null,
      () => null
    )

    const state = captureResourceState()
    expect(state!.animationSourceSnapshot).toBe(animationSource)
    expect(state!.animationDirty).toBe(true)
    expect(state!.locks).toEqual({ body: true })
  })

  it('drops foreign animation sources when active path differs', () => {
    const [, setLockedElements] = createSignal<Record<string, boolean>>({})
    const captureResourceState = useModelResourceCapture(
      {
        modelResource: () =>
          fakeModelResource({
            animationPath: 'other.animation.json',
            animationSourceSnapshot: '{"stale":true}',
            animationDirty: false
          }),
        document: geometryDocument,
        setLockedElements,
        captureSelection: () => selection,
        activeGeometryPath: () => 'm.geo.json',
        animationDocument: () => null,
        activeAnimationPath: () => 'current.animation.json'
      },
      () => null,
      () => null
    )

    const state = captureResourceState()
    expect(state!.animationSourceSnapshot).toBeNull()
  })

  it('exposes animation dirty state from the bound resource', () => {
    const [, setLockedElements] = createSignal<Record<string, boolean>>({})
    const captureResourceState = useModelResourceCapture(
      {
        modelResource: () =>
          fakeModelResource({
            animationPath: null,
            animationSourceSnapshot: null,
            animationDirty: true
          }),
        document: geometryDocument,
        setLockedElements,
        captureSelection: () => selection,
        activeGeometryPath: () => null,
        animationDocument: () => null,
        activeAnimationPath: () => null
      },
      () => null,
      () => null
    )

    expect(captureResourceState()?.animationDirty).toBe(true)
  })
})

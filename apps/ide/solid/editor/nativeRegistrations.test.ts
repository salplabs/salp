import { describe, expect, it, vi } from 'vitest'
import { createNativeEditorRegistrations } from './nativeRegistrations'
import type { NativeEditorAdapter } from '../runtime/editor/nativeAdapterRegistry'

const adapter: NativeEditorAdapter = () => ({ pane: () => null, handle: () => null })
const renderer = () => null

describe('application native registration leases', () => {
  it('publishes adapter and renderer namespaces together and retains shared presentation leases', () => {
    const registry = createNativeEditorRegistrations()
    const observed = vi.fn(() =>
      expect(!!registry.adapter('structure')).toBe(!!registry.renderer('spatial'))
    )
    registry.subscribe(observed)
    const first = registry.install({
      adapters: { structure: adapter },
      renderers: { spatial: renderer }
    })
    expect(observed).toHaveBeenCalledOnce()
    const second = registry.install({ renderers: { spatial: renderer } })
    expect(observed).toHaveBeenCalledOnce()
    second()
    expect(registry.renderer('spatial')).toBe(renderer)
    first()
    expect(registry.renderer('spatial')).toBeUndefined()
    expect(observed).toHaveBeenCalledTimes(2)
    registry.dispose()
  })

  it('validates both namespaces before making any entries visible', () => {
    const registry = createNativeEditorRegistrations()
    registry.install({ renderers: { texture: renderer } })
    const changed = vi.fn()
    registry.subscribe(changed)
    expect(() =>
      registry.install({ adapters: { image: adapter }, renderers: { texture: () => null } })
    ).toThrow(/already owned/)
    expect(registry.adapter('image')).toBeUndefined()
    expect(changed).not.toHaveBeenCalled()
    const failing = {
      get texture() {
        throw new Error('Invalid declaration')
      }
    }
    expect(() => registry.install({ adapters: { image: adapter }, renderers: failing })).toThrow(
      'Invalid declaration'
    )
    expect(registry.adapter('image')).toBeUndefined()
    registry.dispose()
  })

  it('does not let cleanup from an older registration remove a newer replacement', () => {
    const registry = createNativeEditorRegistrations()
    const old = registry.registerAdapter('image', adapter)
    const next = vi.fn(adapter)
    const replacement = registry.registerAdapter('image', next)
    old()
    old()
    expect(registry.adapter('image')).toBe(next)
    replacement()
    replacement()
    expect(registry.adapter('image')).toBeUndefined()
    registry.dispose()
    registry.dispose()
  })
})

import { describe, expect, it, vi } from 'vite-plus/test'
import { AssetChangeBus } from './index'

describe('AssetChangeBus', () => {
  it('dispatches asset changes to global listeners', () => {
    const bus = new AssetChangeBus()
    const global = vi.fn()
    bus.subscribe(global)

    const change = { path: 'rp\\particles\\smoke.json', kind: 'particle' as const, revision: 1 }
    bus.emit(change)

    expect(global).toHaveBeenCalledWith(change)
  })
})

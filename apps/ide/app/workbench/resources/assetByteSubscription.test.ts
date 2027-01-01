import { describe, expect, it } from 'vitest'
import type { AssetChange, AssetChangeListener } from '@salplabs/asset-source'
import { subscribeAssetBytes } from './assetByteSubscription'

function fixture() {
  let listener: AssetChangeListener | undefined
  const reads: Array<(bytes: Uint8Array) => void> = []
  const received: number[][] = []
  const unsubscribe = subscribeAssetBytes(
    {
      readBytes: () => new Promise<Uint8Array>(resolve => reads.push(resolve)),
      subscribeAssetChanges: callback => {
        listener = callback
        return () => {
          listener = undefined
        }
      }
    },
    'RP/asset.bin',
    bytes => received.push([...bytes])
  )
  return {
    reads,
    received,
    unsubscribe,
    emit: (revision: number, content?: Uint8Array, path = 'RP/asset.bin', isOverlay = false) => {
      listener?.({ path, kind: 'unknown', revision, content, isOverlay } satisfies AssetChange)
    }
  }
}

async function settleRead() {
  await Promise.resolve()
  await Promise.resolve()
}

describe('asset byte subscription', () => {
  it('does not replace a newer byte event with an older delayed read', async () => {
    const f = fixture()
    f.emit(1)
    f.emit(2, new Uint8Array([2]))
    f.reads[0]!(new Uint8Array([1]))
    await settleRead()
    expect(f.received).toEqual([[2]])
    f.unsubscribe()
  })

  it('leaves out what editors publish, and keeps the read of an earlier change', async () => {
    const f = fixture()
    f.emit(1)
    f.emit(2, new Uint8Array([9]), 'RP/asset.bin', true)
    f.reads[0]!(new Uint8Array([1]))
    await settleRead()
    expect(f.received).toEqual([[1]])
    f.unsubscribe()
  })

  it('does not publish an outstanding read after unsubscribe', async () => {
    const f = fixture()
    f.emit(1)
    f.unsubscribe()
    f.reads[0]!(new Uint8Array([1]))
    await settleRead()
    expect(f.received).toEqual([])
  })

  it('keeps the latest notification when reads complete out of order', async () => {
    const f = fixture()
    f.emit(1)
    f.emit(2)
    f.reads[1]!(new Uint8Array([2]))
    await settleRead()
    f.reads[0]!(new Uint8Array([1]))
    await settleRead()
    expect(f.received).toEqual([[2]])
    f.unsubscribe()
  })

  it('matches normalized paths without conflating case-distinct files', async () => {
    const f = fixture()
    f.emit(1, undefined, './RP\\asset.bin')
    f.emit(2, new Uint8Array([9]), 'RP/Asset.bin')
    f.reads[0]!(new Uint8Array([1]))
    await settleRead()
    expect(f.received).toEqual([[1]])
    f.unsubscribe()
  })

  it('publishes detached byte copies', () => {
    const f = fixture()
    const bytes = new Uint8Array([1])
    f.emit(1, bytes)
    bytes[0] = 9
    expect(f.received).toEqual([[1]])
    f.unsubscribe()
  })
})

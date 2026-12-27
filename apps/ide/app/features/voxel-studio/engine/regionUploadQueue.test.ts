import { describe, expect, it, vi } from 'vitest'
import { createRegionUploadQueue } from './regionUploadQueue'
import type { RegionUpload } from './voxelRenderer'

function fixture(costMs = 1, budgetMs = 2, held?: () => boolean) {
  let now = 0
  let nextFrame = 0
  const frames = new Map<number, FrameRequestCallback>()
  const sink = {
    set: vi.fn((_upload: RegionUpload) => {
      now += costMs
    }),
    remove: vi.fn(),
    clear: vi.fn()
  }
  const queue = createRegionUploadQueue(sink, {
    budgetMs,
    now: () => now,
    requestFrame: run => {
      frames.set(++nextFrame, run)
      return nextFrame
    },
    cancelFrame: id => {
      frames.delete(id)
    },
    ...(held ? { held } : {})
  })
  function frame() {
    const callbacks = [...frames.values()]
    frames.clear()
    for (const run of callbacks) run(now)
  }
  return { queue, sink, frames, frame }
}

function upload(key: string): RegionUpload {
  return { key } as RegionUpload
}

describe('frame-budgeted region uploads', () => {
  it('holds uploads until resumed, so regions draw once with their materials', () => {
    let held = true
    const { queue, sink, frames, frame } = fixture(1, 2, () => held)
    queue.set(upload('a'))
    queue.set(upload('b'))
    expect(frames.size).toBe(0)
    queue.resume()
    expect(frames.size).toBe(0)
    held = false
    queue.resume()
    frame()
    expect(sink.set).toHaveBeenCalledTimes(2)
  })

  it('spreads a burst over frames and reports measured work', () => {
    const { queue, sink, frames, frame } = fixture()
    for (let index = 0; index < 5; index++) queue.set(upload(String(index)))
    expect(sink.set).not.toHaveBeenCalled()
    expect(frames.size).toBe(1)
    frame()
    expect(sink.set).toHaveBeenCalledTimes(2)
    expect(queue.stats().queued).toBe(3)
    frame()
    frame()
    expect(sink.set).toHaveBeenCalledTimes(5)
    expect(frames.size).toBe(0)
    expect(queue.stats()).toEqual({
      queued: 0,
      frames: 3,
      installed: 5,
      totalWorkMs: 5,
      maxFrameWorkMs: 2,
      maxUploadWorkMs: 1
    })
  })

  it('always installs at least one expensive region per frame', () => {
    const { queue, sink, frame } = fixture(5)
    queue.set(upload('a'))
    queue.set(upload('b'))
    frame()
    expect(sink.set).toHaveBeenCalledTimes(1)
    expect(queue.stats().maxFrameWorkMs).toBe(5)
    frame()
    expect(sink.set).toHaveBeenCalledTimes(2)
  })

  it('installs only the latest upload for each region', () => {
    const { queue, sink, frame } = fixture()
    queue.set(upload('a'))
    queue.set(upload('b'))
    const latest = upload('a')
    queue.set(latest)
    frame()
    expect(sink.set.mock.calls.map(([value]) => value)).toEqual([latest, { key: 'b' }])
  })

  it('removes queued work immediately without disturbing other regions', () => {
    const { queue, sink, frame } = fixture()
    queue.set(upload('a'))
    queue.set(upload('b'))
    queue.remove('a')
    expect(sink.remove).toHaveBeenCalledWith('a', { fade: false })
    frame()
    expect(sink.set).toHaveBeenCalledExactlyOnceWith({ key: 'b' })
  })

  it('defers removals behind queued replacement uploads without spending frame budget', () => {
    const { queue, sink, frame } = fixture(1.5, 2)
    queue.set(upload('0,0,0'))
    queue.set(upload('0,0,1'))
    queue.remove('0,0,lod', { fade: true })
    // Replacement sections haven't uploaded yet, so the coarse placeholder stays.
    expect(sink.remove).not.toHaveBeenCalled()
    expect(queue.stats().queued).toBe(2)
    // Frame 1 installs section 0 (1.5 ms < 2 ms), then section 1 (3.0 ms >= 2 ms),
    // and drains the deferred removal of the coarse placeholder in the same frame.
    frame()
    expect(sink.set.mock.calls.map(([value]) => value.key)).toEqual(['0,0,0', '0,0,1'])
    // The deferred removal keeps its fade, so the placeholder cross-fades out.
    expect(sink.remove).toHaveBeenCalledExactlyOnceWith('0,0,lod', { fade: true })
    expect(queue.stats().queued).toBe(0)
  })

  it('clear cancels old uploads and accepts a new dimension', () => {
    const { queue, sink, frames, frame } = fixture()
    queue.set(upload('old'))
    queue.clear()
    expect(frames.size).toBe(0)
    expect(sink.clear).toHaveBeenCalledTimes(1)
    queue.set(upload('new'))
    frame()
    expect(sink.set).toHaveBeenCalledExactlyOnceWith({ key: 'new' })
  })

  it('dispose cancels the frame and ignores further source events', () => {
    const { queue, sink, frames, frame } = fixture()
    queue.set(upload('a'))
    queue.dispose()
    queue.set(upload('b'))
    queue.remove('a')
    queue.clear()
    frame()
    expect(frames.size).toBe(0)
    expect(sink.set).not.toHaveBeenCalled()
    expect(sink.remove).not.toHaveBeenCalled()
    expect(sink.clear).not.toHaveBeenCalled()
  })
})

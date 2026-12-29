import { memoryStorage as memory } from '../../test/memoryStorage'
import { createRoot, createSignal, flush, OBSERVE } from 'solid-js'
import { describe, expect, it, vi } from 'vitest'
import { createPanelDraftCache } from './panelDrafts'
import { useLocalPanelDraft } from './useLocalPanelDraft'

const defaults = { query: '', regex: false }

describe('native local draft hydration', () => {
  it('restores per-project drafts, waits for canonical echoes and does not overwrite them with initial blank state', () => {
    const storage = memory(),
      cache = createPanelDraftCache(storage)
    cache.save(JSON.stringify(['first', 'search']), { query: 'remembered', regex: true })
    const capture = OBSERVE!.diagnostics.capture()
    let dispose = () => {}
    const owner = createRoot(close => {
      dispose = close
      const [scope, setScope] = createSignal<string | null>('first')
      const [state, setState] = createSignal(defaults)
      const restore = vi.fn()
      useLocalPanelDraft({ scope, pane: 'search', defaults, read: state, restore, cache })
      return { setScope, setState, restore }
    })
    try {
      flush()
      expect(owner.restore).toHaveBeenCalledExactlyOnceWith({ query: 'remembered', regex: true })
      owner.setState({ ...defaults })
      flush()
      expect(cache.load(JSON.stringify(['first', 'search']))?.query).toBe('remembered')
      owner.setState({ query: 'remembered', regex: true })
      flush()
      owner.setState({ query: 'typed', regex: true })
      flush()
      owner.setScope('second')
      flush()
      expect(owner.restore).toHaveBeenLastCalledWith(defaults)
      owner.setState(defaults)
      flush()
      owner.setState({ query: 'second project', regex: false })
      flush()
      owner.setScope('first')
      flush()
      expect(owner.restore).toHaveBeenLastCalledWith({ query: 'typed', regex: true })
      expect(createPanelDraftCache(storage).load(JSON.stringify(['second', 'search']))?.query).toBe(
        'second project'
      )
      expect(capture.events).toEqual([])
    } finally {
      dispose()
      capture.stop()
    }
  })
  it('ignores corrupt fields and never persists without an admitted project scope', () => {
    const cache = createPanelDraftCache(memory())
    cache.save(JSON.stringify(['first', 'search']), {
      query: 'valid',
      regex: 'not a boolean',
      busy: true
    })
    let dispose = () => {}
    const owner = createRoot(close => {
      dispose = close
      const [scope, setScope] = createSignal<string | null>(null)
      const restore = vi.fn()
      useLocalPanelDraft({
        scope,
        pane: 'search',
        defaults,
        read: () => ({ query: 'old project', regex: false }),
        restore,
        cache
      })
      return { setScope, restore }
    })
    try {
      flush()
      expect(owner.restore).not.toHaveBeenCalled()
      owner.setScope('first')
      flush()
      expect(owner.restore).toHaveBeenCalledExactlyOnceWith(defaults)
    } finally {
      dispose()
    }
  })
})

it('preserves a live canonical draft on presentation refresh instead of replacing it with older disk state', () => {
  const cache = createPanelDraftCache(memory())
  const key = JSON.stringify(['retained', 'search'])
  cache.save(key, { query: 'older disk draft', regex: false })
  let dispose = () => {}
  const restore = vi.fn()
  createRoot(close => {
    dispose = close
    useLocalPanelDraft({
      scope: () => 'retained',
      pane: 'search',
      defaults,
      read: () => ({ query: 'newer live draft', regex: false }),
      restore,
      cache
    })
  })
  try {
    flush()
    expect(restore).not.toHaveBeenCalled()
    expect(cache.load(key)?.query).toBe('newer live draft')
  } finally {
    dispose()
  }
})

it('rehydrates the same project after its controller owner is replaced without saving its reset blank', () => {
  const cache = createPanelDraftCache(memory())
  let dispose = () => {}
  const owner = createRoot(close => {
    dispose = close
    const [state, setState] = createSignal(defaults)
    const [epoch, setEpoch] = createSignal(1)
    const restore = vi.fn()
    useLocalPanelDraft({
      scope: () => 'same-project',
      pane: 'search',
      epoch,
      defaults,
      read: state,
      restore,
      cache
    })
    return { setState, setEpoch, restore }
  })
  try {
    flush()
    owner.setState({ query: 'typed before owner replacement', regex: true })
    flush()
    owner.setState(defaults)
    owner.setEpoch(2)
    flush()
    expect(owner.restore).toHaveBeenLastCalledWith({
      query: 'typed before owner replacement',
      regex: true
    })
    expect(cache.load(JSON.stringify(['same-project', 'search']))?.query).toBe(
      'typed before owner replacement'
    )
  } finally {
    dispose()
  }
})

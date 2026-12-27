import { describe, expect, it, vi } from 'vitest'
import { createFooterHintApi } from './footerHints'

describe('footer hint API', () => {
  it('starts empty and publishes provider changes', () => {
    const onChange = vi.fn()
    const api = createFooterHintApi(onChange)

    expect(api.get()).toEqual([])
    const unregister = api.register(() => [
      { id: 'texture.escape', label: 'Cancel selection', keys: ['escape'] }
    ])

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(api.get()).toEqual([
      {
        id: 'texture.escape',
        label: 'Cancel selection',
        keys: ['escape']
      }
    ])

    api.invalidate()
    expect(onChange).toHaveBeenCalledTimes(2)
    unregister()
    expect(api.get()).toEqual([])
  })

  it('orders by priority while preserving provider order', () => {
    const api = createFooterHintApi()
    api.register(() => [
      { id: 'low', label: 'Low' },
      { id: 'high', label: 'High', priority: 10 }
    ])
    api.register(() => [{ id: 'normal', label: 'Normal' }])

    expect(api.get().map(hint => hint.id)).toEqual(['high', 'low', 'normal'])
  })

  it('deduplicates stable IDs and copies key arrays', () => {
    const keys = ['escape']
    const api = createFooterHintApi()
    api.register(() => [{ id: 'same', label: 'First', keys }])
    api.register(() => [{ id: 'same', label: 'Second' }])

    const hints = api.get()
    expect(hints).toEqual([{ id: 'same', label: 'First', keys: ['escape'] }])
    expect(hints[0]!.keys).not.toBe(keys)
  })

  it('supports providers whose hints change with tab state', () => {
    const api = createFooterHintApi()
    let selected = false
    api.register(() =>
      selected ? [{ id: 'texture.escape', label: 'Cancel selection', keys: ['escape'] }] : []
    )

    expect(api.get()).toEqual([])
    selected = true
    api.invalidate()
    expect(api.get().map(hint => hint.id)).toEqual(['texture.escape'])
  })
})

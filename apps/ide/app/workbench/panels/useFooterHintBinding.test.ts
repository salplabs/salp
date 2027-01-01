import { whenSettled } from '~/runtime/settled'
import { createSignal } from '@solidjs/signals'
import { describe, expect, it } from 'vitest'
import { mountOwner } from '../../../test/owner'

import { createFooterHintApi } from './footerHints'
import { useFooterHintBinding } from './useFooterHintBinding'

describe('useFooterHintBinding', () => {
  it('registers the provider and tears it down on unmount', async () => {
    const api = createFooterHintApi()
    const wrapper = mountOwner(() => {
      useFooterHintBinding(
        () => api,
        () => [
          {
            id: 'test.hint',
            label: 'Test',
            keys: ['escape'],
            priority: 1
          }
        ]
      )
    })
    await whenSettled()
    expect(api.get().map(hint => hint.id)).toEqual(['test.hint'])
    wrapper.unmount()
    await whenSettled()
    expect(api.get()).toEqual([])
  })

  it('rebinds when the api instance changes', async () => {
    const first = createFooterHintApi()
    const second = createFooterHintApi()
    const [current, setCurrent] = createSignal(first)
    const wrapper = mountOwner(() => {
      useFooterHintBinding(current, () => [
        {
          id: 'test.hint',
          label: 'Test',
          keys: ['w'],
          priority: 1
        }
      ])
    })
    await whenSettled()
    expect(first.get()).toHaveLength(1)
    setCurrent(() => second)
    await whenSettled()
    expect(first.get()).toEqual([])
    expect(second.get()).toHaveLength(1)
    wrapper.unmount()
  })
})

import { describe, expect, it, vi } from 'vitest'
import type { NativeMenuGroup } from '@salplabs/ide-runtime/protocol'
import { createNativeMenuSync } from './nativeMenuSync'

function menu(title = 'Open'): NativeMenuGroup[] {
  return [{ label: 'File', entries: [{ type: 'action', id: 'open', title, enabled: true }] }]
}

async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

describe('native menu synchronization', () => {
  it('coalesces equal startup render snapshots before and after successful delivery', async () => {
    const send = vi.fn(async (_groups: NativeMenuGroup[]) => {})
    const sync = createNativeMenuSync({ load: async () => send, onError: vi.fn() })
    for (let i = 0; i < 5; i++) sync.request(menu())
    await flush()
    sync.request(menu())
    await flush()
    expect(send).toHaveBeenCalledExactlyOnceWith(menu())
  })

  it('serializes one active update and keeps the latest pending state, including reversions', async () => {
    const first = Promise.withResolvers<undefined>()
    const send = vi
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue(undefined)
    const sync = createNativeMenuSync({ load: async () => send, onError: vi.fn() })
    sync.request(menu('A'))
    await flush()
    sync.request(menu('B'))
    sync.request(menu('C'))
    expect(send).toHaveBeenCalledTimes(1)
    first.resolve(undefined)
    await flush()
    expect(send.mock.calls.map(call => call[0])).toEqual([menu('A'), menu('C')])
    sync.request(menu('A'))
    await flush()
    expect(send).toHaveBeenLastCalledWith(menu('A'))
  })

  it('retries an identical snapshot after delivery or module loading fails', async () => {
    const failure = new Error('transport failed')
    const send = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined)
    const onError = vi.fn()
    const load = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(send)
    const sync = createNativeMenuSync({ load, onError })
    sync.request(menu())
    await flush()
    sync.request(menu())
    await flush()
    sync.request(menu())
    await flush()
    expect(load).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenCalledTimes(2)
    expect(onError).toHaveBeenCalledTimes(2)
    sync.request(menu())
    await flush()
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('restores a previously applied snapshot after a failed partial native update', async () => {
    let native: NativeMenuGroup[] | undefined
    const failure = new Error('native leaf update failed')
    const send = vi.fn(async (groups: NativeMenuGroup[]) => {
      native = groups
      if (groups[0]?.entries[0]?.type === 'action' && groups[0].entries[0].title === 'B')
        throw failure
    })
    const onError = vi.fn()
    const sync = createNativeMenuSync({ load: async () => send, onError })
    sync.request(menu('A'))
    await flush()
    sync.request(menu('B'))
    await flush()
    expect(onError).toHaveBeenCalledWith(failure)
    sync.request(menu('A'))
    await flush()
    expect(native).toEqual(menu('A'))
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('compares all presentation fields and sends an immutable nested snapshot', async () => {
    const loading = Promise.withResolvers<(groups: NativeMenuGroup[]) => Promise<void>>()
    const send = vi.fn(async (_groups: NativeMenuGroup[]) => {})
    const sync = createNativeMenuSync({ load: () => loading.promise, onError: vi.fn() })
    const snapshot: NativeMenuGroup[] = [
      {
        label: 'File',
        entries: [
          {
            type: 'submenu',
            label: 'Recent',
            enabled: true,
            entries: [
              {
                type: 'action',
                id: 'open',
                title: 'Open',
                enabled: true,
                checked: false,
                accelerator: 'Cmd+O'
              }
            ]
          }
        ]
      }
    ]
    sync.request(snapshot)
    snapshot[0]!.label = 'Changed after request'
    loading.resolve(send)
    await flush()
    expect(send.mock.calls[0]?.[0]?.[0]?.label).toBe('File')
    for (const change of [
      { enabled: false },
      { checked: true },
      { title: 'Open folder' },
      { accelerator: 'Cmd+Shift+O' },
      { icon: 'i-lucide-folder' },
      { id: 'open-other' }
    ]) {
      const next: NativeMenuGroup[] = [
        {
          label: 'File',
          entries: [
            {
              type: 'submenu',
              label: 'Recent',
              enabled: true,
              entries: [
                {
                  type: 'action',
                  id: 'open',
                  title: 'Open',
                  enabled: true,
                  checked: false,
                  accelerator: 'Cmd+O',
                  ...change
                }
              ]
            }
          ]
        }
      ]
      sync.request(next)
      await flush()
      expect(send).toHaveBeenLastCalledWith(next)
    }
    expect(send).toHaveBeenCalledTimes(7)
  })

  it('does not send after unmount while the desktop module is loading', async () => {
    const loading = Promise.withResolvers<(groups: NativeMenuGroup[]) => Promise<void>>()
    const send = vi.fn(async (_groups: NativeMenuGroup[]) => {})
    const sync = createNativeMenuSync({ load: () => loading.promise, onError: vi.fn() })
    sync.request(menu())
    sync.dispose()
    loading.resolve(send)
    await flush()
    sync.request(menu('Later'))
    expect(send).not.toHaveBeenCalled()
  })

  it('drops queued updates after unmount while an earlier update is active', async () => {
    const first = Promise.withResolvers<undefined>()
    const send = vi.fn(() => first.promise)
    const sync = createNativeMenuSync({ load: async () => send, onError: vi.fn() })
    sync.request(menu())
    await flush()
    sync.request(menu('Later'))
    sync.dispose()
    first.resolve(undefined)
    await flush()
    expect(send).toHaveBeenCalledTimes(1)
  })
})

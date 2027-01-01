import { describe, expect, it, vi } from 'vitest'
import { createNativeCloseHandler } from './nativeClose'

describe('native close guard', () => {
  it('acknowledges a new request while the previous IPC reply is still pending', async () => {
    const firstReply = Promise.withResolvers<undefined>()
    const reply = vi
      .fn()
      .mockImplementationOnce(() => firstReply.promise)
      .mockResolvedValue(undefined)
    const confirm = vi.fn(async () => false)
    const request = createNativeCloseHandler({
      flush: async () => {},
      confirm,
      setVisible: async () => {},
      close: async () => {},
      reply,
      reportError: vi.fn()
    })
    const first = request()
    await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(1))
    await request()
    expect(reply).toHaveBeenCalledTimes(2)
    expect(confirm).toHaveBeenCalledTimes(2)
    firstReply.resolve(undefined)
    await first
  })

  it('flushes before asking, hides the window and waits for project draining before approving exit', async () => {
    const order: string[] = []
    let drain!: () => void
    const draining = new Promise<void>(resolve => {
      drain = resolve
    })
    const close = vi.fn(async () => {
      order.push('close')
      await draining
    })
    const reply = vi.fn(async (allow: boolean) => {
      order.push(`reply:${allow}`)
    })
    const request = createNativeCloseHandler({
      flush: async () => {
        order.push('flush')
      },
      confirm: async quit => {
        order.push('confirm')
        return quit()
      },
      setVisible: async visible => {
        order.push(visible ? 'show' : 'hide')
      },
      close,
      reply,
      reportError: vi.fn()
    })
    const first = request()
    const second = request()
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
    expect(reply).not.toHaveBeenCalled()
    drain()
    await Promise.all([first, second])
    expect(close).toHaveBeenCalledOnce()
    expect(order).toEqual(['flush', 'confirm', 'hide', 'close', 'reply:true', 'reply:true'])
  })

  it('cancels without closing and permits a subsequent request', async () => {
    const confirm = vi.fn((quit: () => Promise<boolean>) => quit()).mockResolvedValueOnce(false)
    const close = vi.fn(async () => {})
    const reply = vi.fn(async (_allow: boolean) => {})
    const request = createNativeCloseHandler({
      flush: async () => {},
      confirm,
      setVisible: async () => {},
      close,
      reply,
      reportError: vi.fn()
    })
    await request()
    expect(close).not.toHaveBeenCalled()
    expect(reply).toHaveBeenLastCalledWith(false)
    await request()
    expect(close).toHaveBeenCalledOnce()
    expect(reply).toHaveBeenLastCalledWith(true)
  })

  it.each(['flush', 'close'] as const)('refuses exit after %s fails', async failure => {
    const error = new Error('failed to drain')
    const reply = vi.fn(async (_allow: boolean) => {})
    const reportError = vi.fn()
    const setVisible = vi.fn(async (_visible: boolean) => {})
    const request = createNativeCloseHandler({
      flush: async () => {
        if (failure === 'flush') throw error
      },
      confirm: quit => quit(),
      setVisible,
      close: async () => {
        if (failure === 'close') throw error
      },
      reply,
      reportError
    })
    await request()
    expect(reply).toHaveBeenCalledWith(false)
    expect(reportError).toHaveBeenCalledWith(error)
    // A window hidden for a quit that then fails must come back.
    expect(setVisible.mock.calls).toEqual(failure === 'close' ? [[false], [true]] : [])
  })
})

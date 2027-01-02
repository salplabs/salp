// @vitest-environment jsdom
import { flush } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'
import { trackLifetimes } from '../../test/lifetimes'
import { createToastQueue } from '~/shell/notifications/useToast'
import { connectDesktop } from './desktop'

const native = vi.hoisted(() => ({
  listen: vi.fn(),
  reply: vi.fn(async () => {}),
  setNativeCloseReady: vi.fn(async () => {})
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: native.listen }))
vi.mock('@salplabs/ide-runtime/desktop', () => ({
  NATIVE_MENU_ACTION_EVENT: 'menu',
  NATIVE_CLOSE_REQUESTED_EVENT: 'close',
  ensureNativeProtocol: async () => {},
  setNativeCloseReady: native.setNativeCloseReady,
  setNativeWindowVisible: vi.fn(),
  resolveNativeClose: native.reply,
  checkNativeUpdate: vi.fn(),
  checkNativeVersion: vi.fn(),
  downloadNativeUpdate: vi.fn(),
  installNativeUpdate: vi.fn()
}))

const lifetime = trackLifetimes()

it('releases the menu immediately when the session ends during close registration', async () => {
  const scope = lifetime()
  const stopMenu = vi.fn()
  const stopClose = vi.fn()
  const registration = Promise.withResolvers<() => void>()
  native.listen.mockResolvedValueOnce(stopMenu).mockReturnValueOnce(registration.promise)
  const runMenuAction = vi.fn()
  scope.run(() =>
    connectDesktop({
      clear: async () => {},
      closing: { flushEdits: vi.fn(), confirmLeave: vi.fn() },
      disconnect: async () => {},
      toast: createToastQueue(),
      runMenuAction
    })
  )
  flush()
  await vi.waitFor(() => expect(native.listen).toHaveBeenCalledWith('close', expect.any(Function)))
  scope.dispose()
  registration.resolve(stopClose)
  expect(stopMenu).toHaveBeenCalledOnce()
  native.listen.mock.calls[0]![1]({ payload: 'work.settings' })
  expect(runMenuAction).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(stopClose).toHaveBeenCalledOnce())
  expect(native.setNativeCloseReady).not.toHaveBeenCalledWith(true)
})

it('still asks about unsaved edits on quit when menu registration fails', async () => {
  const scope = lifetime()
  const stopClose = vi.fn()
  const confirmLeave = vi.fn(async () => false)
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  native.listen
    .mockRejectedValueOnce(new Error('menu unavailable'))
    .mockResolvedValueOnce(stopClose)
  scope.run(() =>
    connectDesktop({
      clear: async () => {},
      closing: { flushEdits: vi.fn(), confirmLeave },
      disconnect: async () => {},
      toast: createToastQueue(),
      runMenuAction: vi.fn()
    })
  )
  flush()
  await vi.waitFor(() => expect(error).toHaveBeenCalled())
  error.mockRestore()
  expect(stopClose).not.toHaveBeenCalled()
  expect(native.setNativeCloseReady).toHaveBeenCalledWith(true)
  native.listen.mock.calls.findLast(([event]) => event === 'close')![1]()
  await vi.waitFor(() => expect(native.reply).toHaveBeenCalledWith(false))
  expect(confirmLeave).toHaveBeenCalledOnce()
  scope.dispose()
  expect(stopClose).toHaveBeenCalledOnce()
  expect(native.setNativeCloseReady).toHaveBeenLastCalledWith(false)
})

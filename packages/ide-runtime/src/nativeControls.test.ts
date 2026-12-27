import { protocolInfoEnvelope } from './test/serviceFixtures'
import { beforeEach, expect, it, vi } from 'vite-plus/test'
import { PROTOCOL_VERSION } from '@salpland/protocol'

const port = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', async () => ({
  invoke: (await import('./test/serviceFixtures')).framedInvoke((...args) => port.invoke(...args))
}))
beforeEach(() => {
  vi.resetModules()
  port.invoke.mockReset()
})

it('checks host compatibility before changing menus, close policy or updates', async () => {
  port.invoke.mockResolvedValue(
    protocolInfoEnvelope({ protocolVersion: PROTOCOL_VERSION - 1, capabilities: [] })
  )
  const controls = await import('./nativeControls')
  for (const action of [
    () => controls.updateNativeMenu([]),
    () => controls.setNativeCloseReady(true),
    () => controls.resolveNativeClose(false),
    () => controls.checkNativeUpdate('stable'),
    () => controls.checkNativeVersion('0.1.0'),
    () => controls.downloadNativeUpdate(() => undefined),
    () => controls.installNativeUpdate()
  ]) {
    await expect(action()).rejects.toMatchObject({ code: 'protocol-mismatch' })
  }
  expect(port.invoke.mock.calls.map(([command]) => command)).toEqual(['salp_dispatch'])
})

it('uses generated envelopes for native menu and close controls', async () => {
  port.invoke.mockImplementation(async (command, args) =>
    command === 'salp_dispatch' && args.request.request.type === 'protocolInfo'
      ? protocolInfoEnvelope({ protocolVersion: PROTOCOL_VERSION, capabilities: [] })
      : undefined
  )
  const controls = await import('./nativeControls')
  const groups = [{ label: 'File', entries: [{ type: 'separator' as const }] }]
  await controls.updateNativeMenu(groups)
  expect(port.invoke).toHaveBeenLastCalledWith(
    'update_native_menu',
    { request: { groups } },
    undefined
  )
  await controls.setNativeCloseReady(true)
  expect(port.invoke).toHaveBeenLastCalledWith(
    'set_native_close_ready',
    { request: { ready: true } },
    undefined
  )
  await controls.resolveNativeClose(false)
  expect(port.invoke).toHaveBeenLastCalledWith(
    'resolve_native_close',
    { request: { allowExit: false } },
    undefined
  )
  await controls.checkNativeUpdate('nightly')
  expect(port.invoke).toHaveBeenLastCalledWith(
    'check_native_update',
    { request: { channel: 'nightly' } },
    undefined
  )
  await controls.checkNativeVersion('0.1.0')
  expect(port.invoke).toHaveBeenLastCalledWith(
    'check_native_version',
    { request: { version: '0.1.0' } },
    undefined
  )
})

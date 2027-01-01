import { Channel } from '@tauri-apps/api/core'
import type {
  NativeMenuGroup,
  NativeMenuUpdateRequest,
  NativeCloseReadyRequest,
  NativeCloseResolveRequest,
  NativeUpdate,
  NativeUpdateCheckRequest,
  NativeUpdateProgress,
  NativeVersionRequest,
  UpdateChannel
} from '@salplabs/protocol'
import { ensureNativeProtocol } from './nativeProtocol'
import { nativeInvoke } from './nativeInvoke'

/**
 * Shell-only desktop controls. These stay on dedicated Tauri commands (not
 * `salp_dispatch`) because the host treats menu/close as window lifecycle.
 */
export async function updateNativeMenu(groups: NativeMenuGroup[]): Promise<void> {
  await ensureNativeProtocol([])
  return nativeInvoke('update_native_menu', {
    request: { groups } satisfies NativeMenuUpdateRequest
  })
}

export async function setNativeCloseReady(ready: boolean): Promise<void> {
  await ensureNativeProtocol([])
  return nativeInvoke('set_native_close_ready', {
    request: { ready } satisfies NativeCloseReadyRequest
  })
}

/** Hides the window while an approved quit drains, or restores it when that fails. */
export async function setNativeWindowVisible(visible: boolean): Promise<void> {
  const { getCurrentWindow } = await import('@tauri-apps/api/window')
  const window = getCurrentWindow()
  await (visible ? window.show() : window.hide())
}

export async function resolveNativeClose(allowExit: boolean): Promise<void> {
  await ensureNativeProtocol([])
  return nativeInvoke('resolve_native_close', {
    request: { allowExit } satisfies NativeCloseResolveRequest
  })
}

/** Checks an update channel and the more stable ones; resolves `null` when up to date. */
export async function checkNativeUpdate(channel: UpdateChannel): Promise<NativeUpdate | null> {
  await ensureNativeProtocol([])
  return nativeInvoke('check_native_update', {
    request: { channel } satisfies NativeUpdateCheckRequest
  })
}

/** Prepares one exact release, older or newer, instead of the channel's latest. */
export async function checkNativeVersion(version: string): Promise<NativeUpdate> {
  await ensureNativeProtocol([])
  return nativeInvoke('check_native_version', {
    request: { version } satisfies NativeVersionRequest
  })
}

/** Downloads the last checked update in the background; the app keeps running. */
export async function downloadNativeUpdate(
  onProgress: (progress: NativeUpdateProgress) => void
): Promise<void> {
  await ensureNativeProtocol([])
  const channel = new Channel<NativeUpdateProgress>()
  channel.onmessage = onProgress
  return nativeInvoke('download_native_update', { onProgress: channel })
}

/** Installs the downloaded update and restarts the app on success. */
export async function installNativeUpdate(): Promise<void> {
  await ensureNativeProtocol([])
  return nativeInvoke('install_native_update')
}

import type {
  AskedReload,
  DeviceBuildUpdate,
  DeviceLinkStatus,
  LiveReloadStatus,
  MinecraftSetup,
  ReloadPolicy
} from '@salpland/protocol'
import { nativeInvoke } from './nativeInvoke'

/** Emitted when a device asks for the latest build. */
export const DEVICE_REQUEST_EVENT = 'salp:device-link-request'

/** Emitted when the connection to Minecraft changes. */
export const LIVE_RELOAD_EVENT = 'salp:live-reload-changed'

/** Serve Send to Device on this computer's network. */
export function startDeviceLink(): Promise<DeviceLinkStatus> {
  return nativeInvoke('device_link_start')
}

export function stopDeviceLink(): Promise<void> {
  return nativeInvoke('device_link_stop')
}

export function deviceLinkStatus(): Promise<DeviceLinkStatus> {
  return nativeInvoke('device_link_status')
}

/** Offer `files` on the device page in place of the last export. */
export function publishToDevices(
  label: string,
  files: ReadonlyArray<{ name: string; bytes: Uint8Array }>,
  /** Its version, such as `1.0.4`, and the build it packages. */
  about: { version?: string; build?: number } = {}
): Promise<DeviceLinkStatus> {
  const body = new Uint8Array(files.reduce((total, file) => total + file.bytes.length, 0))
  let offset = 0
  for (const file of files) {
    body.set(file.bytes, offset)
    offset += file.bytes.length
  }
  // Header values are ASCII; JSON escapes keep names such as `Café.mcaddon` intact.
  const header = JSON.stringify({
    label,
    ...about,
    files: files.map(file => ({ name: file.name, length: file.bytes.length }))
  }).replace(/[\u007f-\uffff]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
  return nativeInvoke('device_link_publish', body, {
    headers: { 'salp-device-export': header }
  })
}

/** Wait for Minecraft on this computer to connect. */
export function startLiveReload(projectPath: string): Promise<LiveReloadStatus> {
  return nativeInvoke('live_reload_start', { projectPath })
}

/** No open project builds into Minecraft: other apps can have the port. */
export function stopLiveReload(): Promise<void> {
  return nativeInvoke('live_reload_stop')
}

export function liveReloadStatus(projectPath: string): Promise<LiveReloadStatus> {
  return nativeInvoke('live_reload_status', { projectPath })
}

/** Remember what builds of the project do in Minecraft. */
export function setLiveReloadPolicy(
  projectPath: string,
  policy: ReloadPolicy
): Promise<LiveReloadStatus> {
  return nativeInvoke('live_reload_set_policy', { projectPath, policy })
}

/** Reload connected Minecraft now, and after builds of the project from then on; null when no game is connected. `policy` replaces the project's once. */
export function reloadMinecraft(
  projectPath: string,
  policy?: ReloadPolicy
): Promise<AskedReload | null> {
  return nativeInvoke('live_reload_now', { projectPath, policy })
}

/** Take Minecraft out of its world, back to the menu; false if it stayed. */
export function leaveMinecraftWorld(): Promise<boolean> {
  return nativeInvoke('live_reload_leave_world')
}

/** Whether Minecraft connects its worlds to Salp by itself; `apply` changes its settings so that it does. */
export function minecraftSetup(apply = false): Promise<MinecraftSetup> {
  return nativeInvoke('minecraft_setup', { apply })
}

/** Use `passcode` for Minecraft's debugger until the app quits. */
export function unlockMinecraft(passcode: string): Promise<void> {
  return nativeInvoke('live_reload_unlock', { passcode })
}

/** Tell the device page a build started or finished. */
export function reportDeviceBuild(update: DeviceBuildUpdate): Promise<void> {
  return nativeInvoke('device_link_build', { update })
}

/** Tell the device page that packaging the build it asked for failed. */
export function failDeviceRequest(message: string): Promise<void> {
  return nativeInvoke('device_link_fail', { message })
}

/** Call `listener` whenever a device asks for the latest build. */
export async function listenDeviceRequests(listener: () => void): Promise<() => void> {
  const { listen } = await import('@tauri-apps/api/event')
  return listen(DEVICE_REQUEST_EVENT, () => listener())
}

/** Call `listener` whenever the connection to Minecraft changes. */
export async function listenLiveReload(listener: () => void): Promise<() => void> {
  const { listen } = await import('@tauri-apps/api/event')
  return listen(LIVE_RELOAD_EVENT, () => listener())
}

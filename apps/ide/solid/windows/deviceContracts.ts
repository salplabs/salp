import type { DeviceLinkStatus, LiveReloadStatus, MinecraftSetup } from '@salpland/protocol'
import type { WindowModel } from './contracts'

export type DeviceSnapshot = {
  open: boolean
  busy: boolean
  error: string | null
  status: DeviceLinkStatus
  /** The first build asks where to test builds. */
  choosing: boolean
  /** Salp can make Minecraft's worlds connect to it, so the first build offers that. */
  offersMinecraft: boolean
  /** That replaces another debugger, so the user must ask for it. */
  replacesDebugger: boolean
  /** The Minecraft editions that changes, by name. */
  games: readonly string[]
}

export type LiveReloadSnapshot = {
  open: boolean
  error: string | null
  /** The project's policy and the connection to Minecraft; null until known. */
  status: LiveReloadStatus | null
  /** The profile builds into Minecraft on this computer, so builds can reload it. */
  reaches: boolean
  /** Whether Minecraft connects its worlds to Salp by itself; null until known. */
  setup: MinecraftSetup | null
  /** The Minecraft editions the setup changes, by name. */
  games: readonly string[]
}

export type LiveReloadCommands = {
  close(): void
  /** Reload after builds of this project again, once turned off. */
  turnOn(): void
  /** Show the setting that decides what builds reload. */
  openSettings(): void
  /** Turn on the setting in Minecraft that connects its worlds to Salp. */
  setUp(): void
  /** Reload the open world now, and after builds of this project. */
  reload(): void
  /** Answer the debugger passcode Minecraft asks for. */
  unlock(passcode: string): void
  copy(text: string): Promise<void>
}

export type LiveReloadModel = WindowModel<LiveReloadSnapshot, LiveReloadCommands>

export type DeviceCommands = {
  close(): void
  /** Stop serving the page. */
  stop(): void
  copy(text: string): Promise<void>
  /** Remember where to test builds, and build there. */
  chooseMethod(
    method: import('~/composables/useBuildMethod').BuildMethod,
    connectMinecraft: boolean
  ): void
  cancelChoice(): void
}

export type DeviceModel = WindowModel<DeviceSnapshot, DeviceCommands>

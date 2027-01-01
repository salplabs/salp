import { createMemo } from '@solidjs/signals'
import { MINECRAFT_LINK_PORT } from '@salplabs/protocol'
import { createValues } from './debuggerValues'

export type ConnectionMode = 'listen' | 'attach'

export type DebuggerConnectionSettings = {
  mode: ConnectionMode
  host: string
  /** Where Minecraft listens, when Salp connects to it. */
  port: number
  buildFirst: boolean
  connectHost: string
  bindHost: '127.0.0.1' | '0.0.0.0'
  pauseOnExceptions: boolean
  breakpointsActive: boolean
}

/** Where `/script debugger listen` waits unless told otherwise. */
const MINECRAFT_PORT = 19144
const isLoopback = (host: string) => ['localhost', '127.0.0.1', '::1'].includes(host.trim())

/** How Salp and Minecraft find each other. */
export function createConnectionSettings() {
  const values = createValues<DebuggerConnectionSettings & { lanAddress: string | null }>({
    mode: 'listen',
    host: 'localhost',
    port: MINECRAFT_PORT,
    buildFirst: true,
    connectHost: '',
    /** Where Minecraft on another device reaches this computer, unless the user knows better. */
    lanAddress: null,
    bindHost: '127.0.0.1',
    pauseOnExceptions: false,
    breakpointsActive: true
  })
  const { read, now } = values

  /** Throws if Minecraft can't be reached this way. */
  function validate() {
    const port = Number(now.port)
    if (now.mode === 'attach' && (!Number.isInteger(port) || port < 1 || port > 65535))
      throw new Error('Choose a port between 1 and 65535.')
    if (
      now.mode === 'listen' &&
      now.bindHost === '0.0.0.0' &&
      (now.connectHost.trim() ? isLoopback(now.connectHost) : !now.lanAddress)
    ) {
      throw new Error(
        'Enter this computer’s network address (for example 192.168.1.20) so Minecraft can reach Salp.'
      )
    }
    if (now.mode === 'attach' && !now.host.trim())
      throw new Error('Enter the address of the computer running Minecraft.')
  }

  return {
    values,
    validate,
    /** What Minecraft on another device runs to connect here. */
    remoteCommand: createMemo(
      () =>
        `/script debugger connect ${read.connectHost().trim() || read.lanAddress() || '<this computer’s address>'} ${MINECRAFT_LINK_PORT}`
    ),
    /** What Minecraft runs so that Salp can connect to it. */
    listenCommand: createMemo(() => `/script debugger listen ${read.port()}`)
  }
}

export type ConnectionSettings = ReturnType<typeof createConnectionSettings>

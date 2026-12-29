import { createMemo, onCleanup, untrack } from '@solidjs/signals'
import type {
  DebuggerRequest,
  DebuggerResponse,
  MinecraftLinkState,
  MinecraftSetup
} from '@salpland/ide-runtime/protocol'
import { writeClipboardText } from '@salpland/ui'

import type { PanelHost } from '../../../app/components/panel/panelHost'
import { trackKeybinds } from '../../../app/utils/actions'
import { debuggerShortcuts } from '../../../app/workbench/debugger/debuggerActions'
import type { ScriptDebugger } from '../../../app/workbench/debugger/scriptDebugger'

/** Minecraft on this computer, which live reload, the debugger and Performance share. */
export type MinecraftLink = {
  link(): MinecraftLinkState | null
  setup(): MinecraftSetup | null
  /** The Minecraft editions the setup changes, by name. */
  games(): readonly string[]
  connected(): boolean
  /** The world reloads once the user returns to Minecraft. */
  reloadWaits(): boolean
  error(): string | null
  /** Turn on the settings in Minecraft that connect its worlds to Salp. Resolves once tried. */
  setUp(): Promise<void>
  /** Answer the debugger passcode Minecraft asks for. */
  unlock(passcode: string): unknown
}

async function performance(
  request: Extract<DebuggerRequest, { type: 'diagnostics' }>
): Promise<Extract<DebuggerResponse, { type: 'diagnostics' }>> {
  const { tauriServiceRequest } = await import('@salpland/ide-runtime/desktop')
  const result = await tauriServiceRequest({ domain: 'debugger', request })
  if (result.type === 'diagnostics') return result
  throw new Error('Unexpected diagnostics response')
}

/** What the output panels show: the services themselves, whose state they read where they show it. */
export function createOutput(options: {
  host: PanelHost
  debugger: ScriptDebugger
  minecraft: MinecraftLink
  project: () => unknown
  /** The project now, before readers of `project` heard of a change. */
  currentProject?: () => unknown
  reportError: (cause: unknown) => void
}) {
  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  /** Reports a failure, unless the project it belongs to is gone by then. */
  const reporter = () => {
    const current = options.currentProject ?? options.project
    const project = untrack(current)
    return (cause: unknown) => {
      if (!disposed && untrack(current) === project) options.reportError(cause)
    }
  }
  return {
    host: options.host,
    debugger: options.debugger,
    minecraft: options.minecraft,
    /** The panels start over with another project. */
    project: options.project,
    /** The keys of each debugger command, as the user set them. */
    shortcuts: createMemo(
      () => {
        trackKeybinds()
        return debuggerShortcuts()
      },
      { lazy: true }
    ),
    performance,
    run(operation: () => unknown) {
      const report = reporter()
      try {
        void Promise.resolve(untrack(operation)).catch(report)
      } catch (cause) {
        report(cause)
      }
    },
    /** Whether the clipboard took it. */
    async copy(text: string) {
      const report = reporter()
      try {
        await writeClipboardText(text)
        return true
      } catch (cause) {
        report(cause)
        return false
      }
    }
  }
}
export type Output = ReturnType<typeof createOutput>

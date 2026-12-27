import {
  displayKeybindParts,
  resolveKeybind,
  type ActionKeybind,
  type IdeAction
} from '~/utils/actions'
import type { ScriptDebugger } from './scriptDebugger'

const START_KEYBIND_ID = 'work.debugScripts'

/** Same function keys as VS Code and other JavaScript debuggers. */
export const DEBUG_KEYBINDS = {
  start: { key: 'd', primary: true, shift: true },
  continue: { key: 'F5' },
  pause: { key: 'F6' },
  next: { key: 'F10' },
  stepIn: { key: 'F11' },
  stepOut: { key: 'F11', shift: true },
  stop: { key: 'F5', shift: true }
} satisfies Record<string, ActionKeybind>

export type DebuggerShortcuts = Record<keyof typeof DEBUG_KEYBINDS, string[]>

/** The keys to show for each command, as the user set them; empty for one without any. */
export function debuggerShortcuts(): DebuggerShortcuts {
  return Object.fromEntries(
    Object.entries(DEBUG_KEYBINDS).map(([name, defaultKeybind]) => {
      const id = name === 'start' ? START_KEYBIND_ID : `debug.${name}`
      const keybind = resolveKeybind({ id, defaultKeybind })
      return [name, keybind ? displayKeybindParts(keybind) : []]
    })
  ) as DebuggerShortcuts
}

export const DEBUG_STEPS = [
  { action: 'next', title: 'Step Over', icon: 'i-lucide-redo-dot' },
  { action: 'stepIn', title: 'Step Into', icon: 'i-lucide-arrow-down-to-dot' },
  { action: 'stepOut', title: 'Step Out', icon: 'i-lucide-arrow-up-from-dot' }
] as const

/**
 * Run-menu and keyboard commands. Execution commands are listed before
 * `work.launch` so F5 continues a paused script instead of launching Minecraft.
 */
export function scriptDebuggerActions(
  session: ScriptDebugger,
  debugScripts: () => void | Promise<void>,
  /** The Minecraft connection, which reloads scripts without a debugger too. */
  minecraft: { connected(): boolean; reloadScripts(): void }
): IdeAction[] {
  const base = { category: 'Debug', menuGroup: 'Run', menuSection: 'Debug' } as const
  const connected = () => session.available() && session.connected()
  return [
    {
      ...base,
      id: 'debug.start',
      keybindId: START_KEYBIND_ID,
      title: 'Debug Scripts',
      icon: 'i-lucide-bug-play',
      keywords: ['Minecraft', 'Script API', 'TypeScript', 'debugger', 'breakpoints', 'attach'],
      defaultKeybind: DEBUG_KEYBINDS.start,
      when: ctx => ctx.hasProject && session.available(),
      run: () => {
        void debugScripts()
      }
    },
    {
      ...base,
      id: 'debug.continue',
      title: 'Continue',
      icon: 'i-lucide-play',
      defaultKeybind: DEBUG_KEYBINDS.continue,
      when: () => connected() && session.status() === 'paused',
      run: () => {
        void session.continue()
      }
    },
    {
      ...base,
      id: 'debug.pause',
      title: 'Pause',
      icon: 'i-lucide-pause',
      defaultKeybind: DEBUG_KEYBINDS.pause,
      when: () => connected() && session.status() === 'running',
      run: () => {
        void session.pause()
      }
    },
    ...DEBUG_STEPS.map((step): IdeAction => ({
      ...base,
      id: `debug.${step.action}`,
      title: step.title,
      icon: step.icon,
      defaultKeybind: DEBUG_KEYBINDS[step.action],
      when: () => connected() && session.status() === 'paused',
      run: () => {
        void session.control(step.action)
      }
    })),
    {
      ...base,
      id: 'debug.reload',
      title: 'Reload Minecraft Scripts',
      icon: 'i-lucide-refresh-cw',
      keywords: ['/reload', 'hot reload'],
      when: () => connected() || minecraft.connected(),
      run: () => {
        // The debugger may be attached to another device or the Dedicated Server.
        if (connected()) void session.reloadScripts()
        else minecraft.reloadScripts()
      }
    },
    {
      ...base,
      id: 'debug.toggleBreakpoints',
      title: () =>
        session.breakpointsActive() ? 'Deactivate Breakpoints' : 'Activate Breakpoints',
      icon: 'i-lucide-circle-slash',
      when: ctx => ctx.hasProject && session.available(),
      run: () => {
        session.configureSettings({ breakpointsActive: !session.breakpointsActive() })
      }
    },
    {
      ...base,
      id: 'debug.stop',
      title: 'Stop Debugging',
      icon: 'i-lucide-square',
      defaultKeybind: DEBUG_KEYBINDS.stop,
      when: () => session.available() && session.status() !== 'idle',
      run: () => {
        void session.dispose()
      }
    }
  ]
}

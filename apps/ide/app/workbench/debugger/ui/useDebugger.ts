import { createMemo } from 'solid-js'
import { trackKeybinds } from '~/shell/actions/keybinds'
import { debuggerShortcuts } from '../debuggerActions'
import type { ScriptDebugger } from '../scriptDebugger'
import { useOutput } from '~/workbench/output/ui/OutputContext'

/** For panels that only show where there is a debugger. */
export function useDebugger(): ScriptDebugger {
  const { debugger: session } = useOutput()
  if (!session) throw new Error('Script debugging requires Salp Desktop')
  return session
}

/** The keys of each debugger command, as the user set them. */
export const useDebuggerShortcuts = () =>
  createMemo(() => {
    trackKeybinds()
    return debuggerShortcuts()
  })

import { createMemo } from 'solid-js'
import { trackKeybinds } from '../../app/utils/actions'
import { debuggerShortcuts } from '../../app/workbench/debugger/debuggerActions'
import type { ScriptDebugger } from '../../app/workbench/debugger/scriptDebugger'
import { useOutput } from './OutputContext'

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

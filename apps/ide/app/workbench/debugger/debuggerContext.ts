import { createContext, getContext, getOwner } from '@solidjs/signals'
import type { ScriptDebugger } from './scriptDebugger'

export const scriptDebuggerKey = createContext<ScriptDebugger | null>(null, 'scriptDebugger')

export function useScriptDebugger(): ScriptDebugger | null {
  return getOwner() ? (getContext(scriptDebuggerKey) ?? null) : null
}

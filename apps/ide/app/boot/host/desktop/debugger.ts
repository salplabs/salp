import { scriptDebuggerActions } from '~/workbench/debugger/debuggerActions'
import { provideScriptDebugger } from '~/workbench/debugger/provideScriptDebugger'

type ScriptDebugging = {
  provide: typeof provideScriptDebugger
  actions: typeof scriptDebuggerActions
}

/** Null where Minecraft can't be reached. */
export const scriptDebugging: ScriptDebugging | null = {
  provide: provideScriptDebugger,
  actions: scriptDebuggerActions
}

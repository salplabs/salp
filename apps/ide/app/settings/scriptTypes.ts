import { createSignal, onCleanup, untrack, type Accessor } from '@solidjs/signals'
import type { LanguageServerConnection, ScriptModule } from '@salplabs/ide-runtime/protocol'

export type ScriptTypes = ReturnType<typeof createScriptTypes>

/** The Minecraft modules that the open project's scripts are checked with. */
export function createScriptTypes(language: {
  connection: Accessor<Pick<LanguageServerConnection, 'scriptModules'> | null>
}) {
  const [state, setState] = createSignal({
    modules: null as ScriptModule[] | null,
    updating: false,
    error: null as string | null
  })
  let latest = 0
  onCleanup(() => {
    latest = -1
  })

  async function read(update: boolean) {
    if (latest < 0) return
    const request = ++latest
    const connection = untrack(language.connection)
    if (!connection) {
      setState({ modules: null, updating: false, error: null })
      return
    }
    // Reading starts over, as the project can be another one.
    setState(state => ({
      modules: update ? state.modules : null,
      updating: update,
      error: null
    }))
    try {
      const { modules, problems } = await connection.scriptModules(update)
      if (request === latest)
        setState({ modules, updating: false, error: problems.join(' ') || null })
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : String(cause)
      if (request === latest) setState(state => ({ ...state, updating: false, error }))
    }
  }

  return {
    state,
    connected: () => language.connection() !== null,
    load: () => read(false),
    /** Look for newer types of the same Minecraft versions. */
    update: () => read(true)
  }
}

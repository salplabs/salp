import type { DebuggerModule, DebuggerPlugin } from '@salplabs/ide-runtime/protocol'
import type { ConnectionSettings } from './connectionSettings'
import type { DebuggerSession } from './debuggerSession'
import { createValues } from './debuggerValues'
import { moduleOf, sameUuid } from './scriptModules'

export type DebuggedProject = { rootPath: string; mode: 'debug' | 'production'; profile?: string }

/** Which scripts are debugged: the modules of the project, and the packs that Minecraft runs. */
export function createScriptTarget(
  session: DebuggerSession,
  settings: ConnectionSettings,
  projectNow: () => DebuggedProject | null
) {
  const values = createValues({
    modules: [] as DebuggerModule[],
    /** The UUID of the chosen module, or empty. */
    target: '',
    plugins: [] as DebuggerPlugin[],
    /** The script packs of a connected game that lacks this project's. */
    loadedPacks: null as DebuggerPlugin[] | null,
    mappingCount: 0,
    warnings: [] as string[]
  })
  const { now } = values
  /** The user debugs what Minecraft has loaded, though Salp doesn't recognize it. */
  let anyPack = false

  /** The project's module to debug: the one chosen, or the only one. */
  function ownTarget() {
    const { modules, target } = now
    return (
      (moduleOf(modules, target) ?? (modules.length === 1 ? modules[0] : null))?.moduleUuid ?? ''
    )
  }

  return {
    values,
    choose: (target: string) => values.set({ target }),
    chooseLoadedPack(moduleUuid: string) {
      if (!now.loadedPacks?.some(pack => pack.moduleUuid === moduleUuid)) return
      anyPack = true
      values.set({ target: moduleUuid })
    },
    /** Goes back from what Minecraft had loaded to the project's own module. */
    reset() {
      anyPack = false
      if (now.modules.length) values.set({ target: ownTarget() })
      values.set({ plugins: [], loadedPacks: null, mappingCount: 0 })
    },
    /** The UUIDs of the module to debug; none stand for any script pack. */
    uuids() {
      const chosen = moduleOf(now.modules, now.target)
      if (chosen) return chosen.moduleUuids
      if (anyPack) return [now.target]
      return now.modules.flatMap(module => module.moduleUuids)
    },
    /** Chooses between the packs of a connected game. Throws if it lacks the project's. */
    match(plugins: DebuggerPlugin[], connectedTo: string | null) {
      // The connection already debugs this pack, and can't change it.
      values.set({ plugins, loadedPacks: null, ...(connectedTo ? { target: connectedTo } : {}) })
      const { modules } = now
      let matching = plugins.filter(
        plugin => !modules.length || moduleOf(modules, plugin.moduleUuid)
      )
      if (anyPack && !matching.length) matching = plugins
      if (!matching.some(plugin => sameUuid(plugin.moduleUuid, now.target))) {
        // The chosen module may be loaded under the UUID of an export.
        const chosen = moduleOf(modules, now.target)
        const loaded = matching.filter(plugin => chosen && moduleOf([chosen], plugin.moduleUuid))
        const only = [loaded, matching].find(plugins => plugins.length === 1)?.[0]
        values.set({ target: only?.moduleUuid ?? '' })
      }
      if (!modules.length || matching.length) return
      const names = plugins.map(plugin => plugin.name).join(', ')
      throw new Error(
        names
          ? `Minecraft has ${names} loaded, but not this project’s script pack. Enable the compiled behavior pack in your world, then start debugging again.`
          : 'Minecraft has no script packs loaded. Enable the compiled behavior pack in your world, then start debugging again.'
      )
    },
    nameNow: () =>
      now.plugins.find(plugin => sameUuid(plugin.moduleUuid, now.target))?.name ?? 'script pack',
    async refreshProject() {
      const project = projectNow()
      if (!project) return
      const { modules, lanAddress } = (await session.send({ type: 'project', ...project })) as {
        modules: DebuggerModule[]
        lanAddress: string | null
      }
      const current = projectNow()
      if (
        !current ||
        current.rootPath !== project.rootPath ||
        current.mode !== project.mode ||
        current.profile !== project.profile
      )
        return
      settings.values.set({ lanAddress })
      values.set({ modules })
      values.set({ target: ownTarget() })
    },
    /** Reads the maps from the scripts that Minecraft runs to the files of the project. */
    async loadSources() {
      const project = projectNow()
      const sessionId = session.sessionIdNow()
      if (!project || !sessionId || !now.target) return
      const epoch = session.epoch()
      const { maps, warnings } = (await session.send({
        type: 'loadSources',
        ...project,
        sessionId,
        targetModuleUuid: now.target
      })) as { maps: number; warnings: string[] }
      if (session.isCurrent(epoch)) values.set({ mappingCount: maps, warnings })
    }
  }
}

export type ScriptTarget = ReturnType<typeof createScriptTarget>

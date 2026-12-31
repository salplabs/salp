import type { DebuggerModule } from '@salpland/ide-runtime/protocol'

export const sameUuid = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** The project's module that Minecraft knows as `uuid`: exports and servers get UUIDs of their own. */
export const moduleOf = (modules: readonly DebuggerModule[], uuid: string) =>
  modules.find(module => module.moduleUuids.some(known => sameUuid(known, uuid)))

export function debuggerPath(path: string): string {
  return path
    .replaceAll('\\', '/')
    .replace(/^.*?\/scripts\//, 'scripts/')
    .replace(/^\.\//, '')
}

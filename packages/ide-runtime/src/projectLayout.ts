/** Where Salp keeps its own files inside a project; mirrors `salp_fs::layout`.
 *
 * `salp/` holds files the user writes and commits, except `salp/.local/`, which
 * holds everything Salp generates.
 */
import { STORAGE_AREAS } from '@salplabs/protocol'

export const PROJECT_INTERNAL_DIR = 'salp/.local'
export const PROJECT_CACHE_DIR = STORAGE_AREAS.projectCache.path
export const PROJECT_TRASH_DIR = STORAGE_AREAS.projectTrash.path
/** Every filesystem writes this when it creates `salp/.local`, keeping the folder out of git. */
export const PROJECT_IGNORE_FILE = '.gitignore'
export const PROJECT_IGNORE_CONTENTS = '# Salp generates this folder; git skips all of it.\n*\n'
/** Read-only TypeScript configs and declarations of the project's scripts. Only `libs` is virtual. */
export const PROJECT_TYPES_DIR = STORAGE_AREAS.projectTypes.path

/** `true` for `salp/.local` itself and every project-relative path below it. */
export function isProjectInternalPath(path: string): boolean {
  return path === PROJECT_INTERNAL_DIR || path.startsWith(`${PROJECT_INTERNAL_DIR}/`)
}

/** `true` for a read-only TypeScript declaration path below `salp/.local/types/`. */
export function isProjectTypesPath(path: string): boolean {
  return path.startsWith(`${PROJECT_TYPES_DIR}/`)
}

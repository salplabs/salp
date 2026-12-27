import type { ProjectFileSystem } from './contracts'
import { detectRuntimeKind } from './runtimeKind'
import { joinProjectPath, normalizeProjectPath } from './paths'

import { WORLD_GENERATORS, type WorldGenerator } from '@salpland/protocol'
export type { WorldGenerator } from '@salpland/protocol'

export type WorldLevelDatFactory = (
  levelName: string,
  generator: WorldGenerator
) => Promise<Uint8Array>

export type WorldCreateOptions = {
  /** Project-relative configured world root. */
  directory: string
  /** Folder name and the value written to levelname.txt. */
  name: string
  /** Bedrock terrain generator stored in level.dat. */
  generator: WorldGenerator
}

export type VoidWorldCreateOptions = {
  /** Project-relative configured world root. */
  directory: string
  /** Folder name and the value written to levelname.txt. */
  name: string
}

async function createRuntimeWorldLevelDat(
  levelName: string,
  generator: WorldGenerator
): Promise<Uint8Array> {
  if (detectRuntimeKind() === 'tauri') {
    const { createNativeWorldLevelDat } = await import('./tauriAdapter')
    return createNativeWorldLevelDat(levelName, generator)
  }
  const { createWebWorldLevelDat } = await import('./webAdapter')
  return createWebWorldLevelDat(levelName, generator)
}

/**
 * Create the smallest useful Bedrock world for Salp's streamed world editor.
 *
 * An empty LevelDB is intentional: it represents a void world and lets both
 * the native and File System Access implementations open it without a
 * platform-specific world database template. The level.dat metadata marks
 * the world with Bedrock's void generator value.
 */
export async function createWorld(
  project: ProjectFileSystem,
  options: WorldCreateOptions,
  createLevelDat: WorldLevelDatFactory = createRuntimeWorldLevelDat
): Promise<string> {
  const directory = normalizeProjectPath(options.directory)
  const name = options.name.trim()
  if (!directory) {
    throw new Error('A configured world directory is required.')
  }
  if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) {
    throw new Error('World names must be a single project-safe folder name.')
  }
  if ([...name].some(character => character.charCodeAt(0) < 32)) {
    throw new Error('World names may not contain control characters.')
  }
  if (!WORLD_GENERATORS.includes(options.generator)) {
    throw new Error(`Unsupported world generator: ${options.generator}`)
  }

  const worldPath = joinProjectPath(directory, name)
  if (await project.exists(worldPath)) {
    throw new Error(`A world already exists at ${worldPath}.`)
  }

  const metadata = await createLevelDat(name, options.generator)
  if (await project.exists(worldPath)) {
    throw new Error(`A world already exists at ${worldPath}.`)
  }
  await project.createDirectory(joinProjectPath(worldPath, 'db'))
  await project.writeText(joinProjectPath(worldPath, 'levelname.txt'), name)
  await project.writeBytes(joinProjectPath(worldPath, 'level.dat'), metadata)
  return worldPath
}

export async function createVoidWorld(
  project: ProjectFileSystem,
  options: VoidWorldCreateOptions,
  createLevelDat: WorldLevelDatFactory = createRuntimeWorldLevelDat
): Promise<string> {
  return createWorld(project, { ...options, generator: 'void' }, createLevelDat)
}

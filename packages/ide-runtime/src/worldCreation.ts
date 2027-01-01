import type { ProjectFileSystem } from './contracts'
import { worldService } from './runtimeService'
import { joinProjectPath, normalizeProjectPath } from './paths'

import { WORLD_GENERATORS, type WorldGenerator } from '@salplabs/protocol'
export type { WorldGenerator } from '@salplabs/protocol'

export type WorldCreateOptions = {
  /** Project-relative configured world root. */
  directory: string
  /** Folder name and the value written to levelname.txt. */
  name: string
  /** Bedrock terrain generator stored in level.dat. */
  generator: WorldGenerator
}

// Both hosts can open an empty LevelDB directory with the generated level.dat.
export async function createWorld(
  project: Pick<ProjectFileSystem, 'exists' | 'createDirectory' | 'writeText' | 'writeBytes'>,
  options: WorldCreateOptions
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

  const { generator } = options
  const client = await worldService()
  const metadata = await client.request({
    domain: 'world',
    request: { type: 'createLevelDat', levelName: name, generator }
  })
  if (await project.exists(worldPath)) {
    throw new Error(`A world already exists at ${worldPath}.`)
  }
  await project.createDirectory(joinProjectPath(worldPath, 'db'))
  await project.writeText(joinProjectPath(worldPath, 'levelname.txt'), name)
  await project.writeBytes(joinProjectPath(worldPath, 'level.dat'), metadata.contents)
  return worldPath
}

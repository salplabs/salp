/** Creates structures and worlds. The dialogs load this while their form is open. */
import {
  createMcstructure,
  validateMcstructurePath,
  DEFAULT_WORLD_GLOB,
  joinProjectPath,
  normalizeProjectPath,
  type OpenedProject
} from '@salplabs/ide-runtime/browser'
import { editJsonc, appendJsoncObjectProperty } from '@salplabs/json-source'
import { DEFAULT_BLOCK_VERSION } from './blockVersion'
import { createFilePlan, writeWorld, type CreationTarget } from '~/files/filePlan'
import type { ProjectFilePublisher } from '~/files/projectFiles'
import type { ProjectOperation } from '~/project/projectOperation'
import { JIGSAW_NAME } from './structurePaths'

export type StructureCreateInput = {
  directory: string
  name: string
  size: { x: number; y: number; z: number }
  initialBlock: string
}
export type JigsawCreateInput = { directory: string; name: string }
export type WorldCreateInput = {
  directory: string
  name: string
  generator: 'void' | 'superflat' | 'normal'
}

/** Writes one new file and returns its path. */
async function createStructureFile(
  target: CreationTarget,
  path: string,
  content: () => Promise<Uint8Array> | Uint8Array
) {
  const plan = createFilePlan(target.operation, target.documents, target.publisher)
  await plan.create(
    [path],
    async () => [{ path, bytes: await content() }],
    () => `A structure already exists at ${path}.`
  )
  return path
}

export async function createStructure(
  target: CreationTarget,
  input: StructureCreateInput,
  behaviorPackRoot: string
) {
  if (!/^[^\\/]+\.mcstructure$/i.test(input.name))
    throw new Error('Choose a valid .mcstructure file name.')
  const path = validateMcstructurePath(
    joinProjectPath(normalizeProjectPath(input.directory), input.name),
    { behaviorPackRoot }
  )
  return createStructureFile(target, path, () =>
    createMcstructure({
      size: input.size,
      initialBlock: {
        name: input.initialBlock || 'minecraft:air',
        states: {},
        version: DEFAULT_BLOCK_VERSION
      }
    })
  )
}

/** Creates an empty definition. The jigsaw editor asks for the rest when it opens. */
export async function createJigsaw(target: CreationTarget, input: JigsawCreateInput) {
  if (!JIGSAW_NAME.test(input.name))
    throw new Error('Use lowercase letters, numbers and underscores in the name.')
  const path = joinProjectPath(normalizeProjectPath(input.directory), `${input.name}.json`)
  return createStructureFile(target, path, () => new TextEncoder().encode('{}\n'))
}

const hasWorlds = (config: unknown) =>
  typeof config === 'object' && config !== null && Object.hasOwn(config, 'worlds')

function ensureWorldConfiguration(source: string, config: unknown) {
  if (hasWorlds(config)) return source
  const updated = editJsonc(source, file =>
    appendJsoncObjectProperty(file, '', 'worlds', [DEFAULT_WORLD_GLOB])
  )
  if (!updated) throw new Error('Could not add the default `worlds` entry to config.json.')
  return updated
}

export async function createProjectWorld(
  operation: ProjectOperation,
  options: {
    publisher: ProjectFilePublisher
    worldRoots(): string[]
    /** Changes and saves `config.json`, even if it is open in an editor. */
    editProjectConfig(edit: (source: string, config: unknown) => string): Promise<void>
    refreshWorldRoots(): Promise<void>
  },
  { name, generator, ...input }: WorldCreateInput
) {
  const directory = normalizeProjectPath(input.directory)
  if (generator === 'normal')
    throw new Error('Project worlds are created as void or superflat worlds.')
  await operation.run(() => options.editProjectConfig(ensureWorldConfiguration))
  await operation.run(options.refreshWorldRoots)
  if (!options.worldRoots().some(root => normalizeProjectPath(root) === directory))
    throw new Error('Worlds may only be created inside a configured world directory.')
  return writeWorld(operation, options.publisher, { directory, name, generator })
}

export async function createServerWorld(
  { origin, locationKey }: OpenedProject,
  { name, generator }: WorldCreateInput
) {
  if (origin !== 'native' || !locationKey)
    throw new Error('Server worlds need a project folder on this computer.')
  const { nativeBdsServer } = await import('@salplabs/ide-runtime/desktop')
  await nativeBdsServer.createWorld(
    locationKey,
    name,
    generator === 'superflat' ? 'flat' : generator
  )
}

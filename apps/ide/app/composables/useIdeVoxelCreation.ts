import { captureProjectOperation, type ProjectOperation } from '~/utils/projectOperation'
import {
  applyAuthoredFeaturePlan,
  authoredPublishOptions,
  type AuthoredPlanPublisher
} from '~/utils/authoredFeaturePlan'
import { authoredCreateConflicts, createAuthoredPlanCapture } from '~/utils/authoredPlanCapture'
import { createSignal, runWithOwner, type Accessor } from '@solidjs/signals'
import {
  createWorld,
  createMcstructure,
  validateMcstructurePath,
  DEFAULT_WORLD_DIRECTORY,
  DEFAULT_WORLD_GLOB,
  joinProjectPath,
  normalizeProjectPath,
  parseJsonc,
  type OpenedProject
} from '@salplabs/ide-runtime/browser'
import { editJsonc, appendJsoncObjectProperty } from '@salplabs/json-source'
import { dispatchWorkspaceMutations } from '~/utils/workspaceEvents'
import type { useIdeDocuments } from './useIdeDocuments'
import { useDialogTask } from './useDialogTask'
import { DEFAULT_BLOCK_VERSION } from '~/utils/blockVersion'
import { JIGSAW_NAME } from '~/utils/structurePaths'

type StructureCreateInput = {
  directory: string
  name: string
  size: { x: number; y: number; z: number }
  initialBlock: string
}
type JigsawCreateInput = { directory: string; name: string }
export type WorldCreateInput = {
  directory: string
  name: string
  generator: 'void' | 'superflat' | 'normal'
}
/** Project worlds land in a configured worlds folder; server worlds in the dedicated server. */
type WorldCreateTarget = 'project' | 'server'

type VoxelCreationOptions = {
  project: Accessor<OpenedProject | null>
  documents: Pick<
    ReturnType<typeof useIdeDocuments>,
    'controller' | 'readResourceSource' | 'getResource' | 'getByPath' | 'resources'
  >
  behaviorRoot: () => string
  worldRoots: () => string[]
  refreshProjectContext: () => Promise<void>
  refreshWorldRoots: () => Promise<void>
  /** Publishes a created structure; its notifications also announce world files. */
  publisher: AuthoredPlanPublisher
  onCreated: (kind: 'structure' | 'world') => void
  openStructure: (path: string, mode: 'preview' | 'edit') => void | Promise<void>
  openWorld: (path: string) => void | Promise<void>
  onError: (title: string, message: string) => void
}

export function useIdeVoxelCreation(options: VoxelCreationOptions) {
  function dialog(title: string, defaultDirectory: string) {
    const [open, publishOpen] = createSignal(false)
    const setOpen = (value: boolean) => runWithOwner(null, () => publishOpen(value))
    const [directory, setDirectory] = createSignal(defaultDirectory)
    const [name, setName] = createSignal('')
    const task = useDialogTask(message => options.onError(title, message))
    return {
      open,
      setOpen,
      directory,
      /** The file name the dialog starts with; empty for its own default. */
      name,
      creating: task.pending,
      error: task.error,
      run: task.run,
      show(path: string, initialName = '') {
        task.clearError()
        runWithOwner(null, () => {
          setDirectory(normalizeProjectPath(path || defaultDirectory))
          setName(initialName)
        })
        setOpen(true)
      }
    }
  }
  const structure = dialog('Could not create structure', '')
  const jigsaw = dialog('Could not create jigsaw structure', '')
  const worldDialog = dialog('Could not create world', DEFAULT_WORLD_DIRECTORY)
  const [worldTarget, publishWorldTarget] = createSignal<WorldCreateTarget>('project')
  const world = {
    ...worldDialog,
    target: worldTarget,
    show(path: string) {
      runWithOwner(null, () => publishWorldTarget('project'))
      worldDialog.show(path)
    },
    showServer() {
      runWithOwner(null, () => publishWorldTarget('server'))
      worldDialog.show(DEFAULT_WORLD_DIRECTORY)
    }
  }

  function sinks(operation: ProjectOperation) {
    const notify = options.publisher.captureFileChangeNotifications()
    return {
      session: operation.project.session,
      fs: operation.fs,
      isCurrent: operation.isCurrent,
      notifyLsp: (path: string, source: string | null, revision?: number) =>
        notify(path, source, { revision })
    }
  }

  /** Write one new file for a dialog, then open it. */
  async function createFile(
    owner: typeof structure,
    describe: () => { path: string; mode: 'preview' | 'edit' },
    content: () => Promise<Uint8Array> | Uint8Array
  ) {
    const operation = captureProjectOperation(() => options.project(), options.documents)
    if (!operation) return false
    const publish = authoredPublishOptions(options.publisher)
    return owner.run(
      async () => {
        const { path, mode } = describe()
        const capture = createAuthoredPlanCapture(operation, options.documents)
        if ((await authoredCreateConflicts(capture, options.documents, [path])).length)
          throw new Error(`A structure already exists at ${path}.`)
        await applyAuthoredFeaturePlan({
          operation,
          documents: options.documents,
          capture,
          writes: [{ path, bytes: await content() }],
          ...publish
        })
        operation.assertCurrent()
        options.onCreated('structure')
        owner.setOpen(false)
        await operation.run(() => options.openStructure(path, mode))
      },
      undefined,
      operation.isCurrent
    )
  }

  function createStructure(input: StructureCreateInput) {
    return createFile(
      structure,
      () => {
        if (!/^[^\\/]+\.mcstructure$/i.test(input.name))
          throw new Error('Choose a valid .mcstructure file name.')
        return {
          path: validateMcstructurePath(
            joinProjectPath(normalizeProjectPath(input.directory), input.name),
            { behaviorPackRoot: options.behaviorRoot() }
          ),
          mode: 'edit'
        }
      },
      () =>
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

  /** An empty definition; the jigsaw editor asks for the rest when it opens. */
  function createJigsaw(input: JigsawCreateInput) {
    return createFile(
      jigsaw,
      () => {
        if (!JIGSAW_NAME.test(input.name))
          throw new Error('Use lowercase letters, numbers and underscores in the name.')
        return {
          path: joinProjectPath(normalizeProjectPath(input.directory), `${input.name}.json`),
          mode: 'preview'
        }
      },
      () => new TextEncoder().encode('{}\n')
    )
  }

  async function ensureWorldConfiguration(
    operation: ProjectOperation,
    mutationSinks: ReturnType<typeof sinks>
  ) {
    const source = await operation.readText('config.json')
    const parsed = await operation.run(() => parseJsonc(source))
    if (typeof parsed === 'object' && parsed !== null && Object.hasOwn(parsed, 'worlds')) return
    const updated = editJsonc(source, file =>
      appendJsoncObjectProperty(file, '', 'worlds', [DEFAULT_WORLD_GLOB])
    )
    if (!updated) throw new Error('Could not add the default `worlds` entry to config.json.')
    await operation.fs.writeText('config.json', updated)
    const resource = options.documents.getResource('config.json')
    if (resource?.kind === 'document') await operation.run(() => resource.load(updated, true))
    await dispatchWorkspaceMutations(mutationSinks, [
      { kind: 'change', path: 'config.json', content: updated }
    ])
    await operation.run(options.refreshProjectContext)
  }

  async function createWorldFile(input: WorldCreateInput) {
    const operation = captureProjectOperation(() => options.project(), options.documents)
    if (!operation) return false
    const mutationSinks = sinks(operation)
    return world.run(
      async () => {
        await ensureWorldConfiguration(operation, mutationSinks)
        await operation.run(options.refreshWorldRoots)
        const directory = normalizeProjectPath(input.directory)
        if (!options.worldRoots().some(root => normalizeProjectPath(root) === directory)) {
          throw new Error('Worlds may only be created inside a configured world directory.')
        }
        if (input.generator === 'normal')
          throw new Error('Project worlds are created as void or superflat worlds.')
        const path = await createWorld(operation.fs, {
          ...input,
          generator: input.generator,
          directory
        })
        await dispatchWorkspaceMutations(mutationSinks, [
          { kind: 'mkdir', path },
          { kind: 'mkdir', path: joinProjectPath(path, 'db') },
          { kind: 'add', path: joinProjectPath(path, 'levelname.txt'), content: input.name.trim() },
          { kind: 'add', path: joinProjectPath(path, 'level.dat'), content: null }
        ])
        operation.assertCurrent()
        options.onCreated('world')
        world.setOpen(false)
        await operation.run(() => options.openWorld(path))
      },
      undefined,
      operation.isCurrent
    )
  }

  return {
    structure,
    jigsaw,
    world,
    createStructure,
    createJigsaw,
    createWorld: createWorldFile
  }
}

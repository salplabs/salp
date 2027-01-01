import { createEffect, createSignal, onCleanup, runWithOwner, untrack } from '@solidjs/signals'
import { OperationRetiredError } from '@salplabs/ide-core/workspace'
import type { DraftSource } from '@salplabs/ide-runtime/protocol'
import { getAssetDocumentBytes } from '~/shared/preview/assetStore'
import type { IdeLanguageClient } from '../lsp/ideLanguageClient'
import type { DiscardedEdits } from '../resources/discardedEdits'
import type { ProjectResourceServices } from '../resources/editorResources'
import type { EditorServices } from './editorDefinitions'
import type { useIdeWorkspace } from './useIdeWorkspace'

type Documents = ReturnType<typeof useIdeWorkspace>

/** What the host gives the editors. It can change while a project is open. */
export type EditorServicesInput = Pick<
  ProjectResourceServices,
  | 'parseJsonc'
  | 'publishOverlay'
  | 'publishBinaryOverlay'
  | 'readExternalText'
  | 'readExternalBytes'
  | 'parseMcstructure'
  | 'assembleJigsawPreview'
  | 'openMcstructureSession'
  | 'webProjectRoot'
> &
  Required<Pick<ProjectResourceServices, 'saveText' | 'saveBytes'>> & {
    /** Reads, creates and watches the files of the open project, or those without one. */
    projectResourceServices?: ProjectResourceServices | null
    /** Connected LSP client for the active project. */
    lspClient: IdeLanguageClient | null
    /** Definition-owned contexts made available to session factories. */
    editorContexts: Record<string, unknown> | null
    /** Project file listing used by panes that scan pack documents. */
    listProjectFiles?: () => Promise<string[]> | string[]
  }

const unavailable = (what: string, path: string) =>
  new Error(`${what} is not available for ${path}.`)

function createServices(input: EditorServicesInput, docs: Documents): EditorServices {
  // The input has getters. Running requests keep what was there when they started.
  const host = { ...input }
  const project = host.projectResourceServices
  async function readText(path: string): Promise<string> {
    if (!project?.readText) throw unavailable('Text lookup', path)
    return project.readText(path)
  }
  async function readBytes(path: string): Promise<Uint8Array> {
    const live = getAssetDocumentBytes(docs.controller.sources, path)
    if (live) return live
    if (!project?.readBytes) throw unavailable('Byte lookup', path)
    return project.readBytes(path)
  }
  return {
    importExternalFile: async path => {
      if (!project?.importExternalFile) throw new Error('File import is unavailable')
      await project.importExternalFile(path)
    },
    authoredProject: project?.authoredProject,
    lspClient: host.lspClient,
    getContext: key => input.editorContexts?.[key] ?? null,
    listFiles: () =>
      host.listProjectFiles?.() ?? docs.resources.documents().map(document => document.path),
    webProjectRoot: () => host.webProjectRoot?.() ?? null,
    subscribeBytes: (path, listener) =>
      project?.subscribeBytes?.(path, listener) ?? (() => undefined),
    subscribeProjectChanges: listener =>
      project?.subscribeProjectChanges?.(listener) ?? (() => undefined),
    previewEdit: project?.previewEdit,
    async publishOverlay(path: string, source: DraftSource, dirty: boolean) {
      // An editor can change a file that isn't open as text. Saves and builds need its document.
      if (docs.getResource(path)) docs.pinFile(path)
      else docs.openInBackground({ path, content: source.toString(), dirty })
      await host.publishOverlay?.(path, source, dirty)
    },
    publishBinaryOverlay: (path, bytes, dirty) => host.publishBinaryOverlay?.(path, bytes, dirty),
    saveText: host.saveText,
    saveBytes: host.saveBytes,
    async createText(path, source) {
      if (!project?.createText) throw unavailable('Creating files', path)
      await project.createText(path, source)
    },
    async createBytes(path, bytes) {
      if (!project?.createBytes) throw unavailable('Creating files', path)
      await project.createBytes(path, bytes)
    },
    formatText: async (path, source) => (await project?.formatText?.(path, source)) ?? source,
    async deleteFile(path: string, discarded?: DiscardedEdits) {
      if (!project?.deleteFile) throw unavailable('Deleting', path)
      await project.deleteFile(path, discarded)
    },
    readText: async path => (await docs.readResourceSource(path)) ?? (await readText(path)),
    readBytes,
    readExternalText: host.readExternalText ?? readText,
    readExternalBytes: host.readExternalBytes ?? readBytes,
    parseMcstructure: host.parseMcstructure,
    assembleJigsawPreview: host.assembleJigsawPreview,
    openMcstructureSession: host.openMcstructureSession,
    parseJsonc: async source =>
      (host.parseJsonc ?? project?.parseJsonc ?? JSON.parse)(source) as unknown,
    parseTextureSet: async source => (project?.parseTextureSet ?? JSON.parse)(source) as unknown,
    get assetStore() {
      return project?.assetStore
    }
  }
}

/**
 * Gives the documents their services. They belong to the open project and fail once it ends. The
 * next project gets its own, which editors take when they open.
 */
export function useEditorServices(input: EditorServicesInput, docs: Documents): void {
  function bind() {
    const { controller } = docs
    const host = input.projectResourceServices
    const binding = bindProjectEditorServices(createServices(input, docs), belongsTo(host))
    controller.signal.addEventListener('abort', binding.revoke, { once: true })
    docs.resources.bindServices(binding.services)
    return { controller, host, ...binding }
  }
  /** The host follows a switch later than the documents, so its services can be of another project. */
  function belongsTo(host: EditorServicesInput['projectResourceServices']) {
    const { controller } = docs
    const operation = controller.captureOperation()
    return () => {
      const project = host?.authoredProject
      return (
        operation.isCurrent() && (!controller.project || !project || controller.project === project)
      )
    }
  }
  let current = bind()
  function follow(): void {
    const host = input.projectResourceServices
    if (current.controller !== docs.controller) current = bind()
    else if (current.host !== host && !current.controller.signal.aborted) {
      current.rebind(createServices(input, docs), belongsTo(host))
      current.host = host
    }
  }
  onCleanup(docs.subscribeActivation(follow))
  onCleanup(() => current.revoke())
  // Not deferred: the project can arrive between this call and the first run.
  createEffect(
    () => input.projectResourceServices,
    () => untrack(follow)
  )
  // The language client starts after the project has opened.
  createEffect(
    () => input.lspClient,
    client => {
      current.services.lspClient = client
    },
    { defer: true }
  )
}

/** Services that editors keep while newer ones of the same project take over. */
export function bindProjectEditorServices(
  initialPorts: EditorServices,
  initialOwnsProject: () => boolean
) {
  type Binding = { ports: EditorServices; ownsProject: () => boolean }
  type Subscription = { attach(binding: Binding): () => void; release?: () => void }
  let active = true
  let binding: Binding | null = { ports: initialPorts, ownsProject: initialOwnsProject }
  const [revision, setRevision] = createSignal(0)
  const subscriptions = new Set<Subscription>()
  const isCurrent = (owner: Binding | null): owner is Binding =>
    active && owner !== null && binding === owner && owner.ownsProject()
  const current = () => {
    void revision()
    return isCurrent(binding) ? binding : null
  }
  const assertCurrent = (owner: Binding | null): Binding => {
    if (!isCurrent(owner))
      throw new OperationRetiredError('superseded', 'Editor project activation is closed.')
    return owner
  }
  const call =
    <Args extends unknown[], Result>(
      select: (ports: EditorServices) => ((...args: Args) => Result) | undefined,
      disposeStale?: (result: Awaited<Result>) => void | Promise<void>
    ) =>
    async (...args: Args): Promise<Awaited<Result>> => {
      const owner = assertCurrent(untrack(current))
      const operation = select(owner.ports)
      if (!operation) throw new Error('Editor project service is not available.')
      const result = await operation(...args)
      if (!isCurrent(owner)) {
        await disposeStale?.(result)
        assertCurrent(owner)
      }
      return result
    }
  function subscribe<Args extends unknown[]>(
    register: (ports: EditorServices, listener: (...args: Args) => void) => () => void,
    listener: (...args: Args) => void
  ) {
    if (!active) return () => undefined
    const subscription: Subscription = {
      attach: owner =>
        register(owner.ports, (...args) => {
          if (isCurrent(owner)) listener(...args)
        })
    }
    subscriptions.add(subscription)
    const owner = untrack(current)
    if (owner) subscription.release = subscription.attach(owner)
    return () => {
      if (!subscriptions.delete(subscription)) return
      const release = subscription.release
      subscription.release = undefined
      release?.()
    }
  }
  function install(next: Binding | null) {
    binding = next
    if (!next) active = false
    const errors: unknown[] = []
    for (const subscription of subscriptions) {
      const release = subscription.release
      subscription.release = undefined
      try {
        release?.()
      } catch (error) {
        errors.push(error)
      }
      if (isCurrent(next)) {
        try {
          subscription.release = subscription.attach(next)
        } catch (error) {
          errors.push(error)
        }
      }
    }
    if (!next) subscriptions.clear()
    runWithOwner(null, () => setRevision(previous => previous + 1))
    if (errors.length)
      throw new AggregateError(errors, 'Failed to rebind editor project subscriptions.')
  }
  const services: EditorServices = {
    importExternalFile: initialPorts.importExternalFile && call(ports => ports.importExternalFile),
    get authoredProject() {
      return current()?.ports.authoredProject
    },
    get lspClient() {
      return current()?.ports.lspClient
    },
    set lspClient(client) {
      if (binding) binding.ports.lspClient = client
    },
    getContext: key => current()?.ports.getContext?.(key) ?? null,
    readText: initialPorts.readText && call(ports => ports.readText),
    readBytes: initialPorts.readBytes && call(ports => ports.readBytes),
    readExternalText: initialPorts.readExternalText && call(ports => ports.readExternalText),
    readExternalBytes: initialPorts.readExternalBytes && call(ports => ports.readExternalBytes),
    // What is on disk by the time a save ends stays true if the project was replaced meanwhile.
    saveText:
      initialPorts.saveText &&
      (async (document, text) => {
        const { saveText } = assertCurrent(untrack(current)).ports
        if (!saveText) throw new Error('Editor project service is not available.')
        return saveText(document, text)
      }),
    saveBytes: initialPorts.saveBytes && call(ports => ports.saveBytes),
    createText: initialPorts.createText && call(ports => ports.createText),
    createBytes: initialPorts.createBytes && call(ports => ports.createBytes),
    formatText: initialPorts.formatText && call(ports => ports.formatText),
    deleteFile: initialPorts.deleteFile && call(ports => ports.deleteFile),
    previewEdit: (path, document) => untrack(current)?.ports.previewEdit?.(path, document),
    publishOverlay: initialPorts.publishOverlay && call(ports => ports.publishOverlay),
    publishBinaryOverlay:
      initialPorts.publishBinaryOverlay && call(ports => ports.publishBinaryOverlay),
    parseJsonc: initialPorts.parseJsonc && call(ports => ports.parseJsonc),
    parseTextureSet: initialPorts.parseTextureSet && call(ports => ports.parseTextureSet),
    parseMcstructure: initialPorts.parseMcstructure && call(ports => ports.parseMcstructure),
    assembleJigsawPreview:
      initialPorts.assembleJigsawPreview && call(ports => ports.assembleJigsawPreview),
    openMcstructureSession:
      initialPorts.openMcstructureSession &&
      call(
        ports => ports.openMcstructureSession,
        session => session.close()
      ),
    listFiles: initialPorts.listFiles && call(ports => ports.listFiles),
    webProjectRoot: initialPorts.webProjectRoot && call(ports => ports.webProjectRoot),
    subscribeBytes:
      initialPorts.subscribeBytes &&
      ((path, listener) =>
        subscribe(
          (ports, deliver) => ports.subscribeBytes?.(path, deliver) ?? (() => undefined),
          listener
        )),
    subscribeProjectChanges:
      initialPorts.subscribeProjectChanges &&
      (listener =>
        subscribe(
          (ports, deliver) => ports.subscribeProjectChanges?.(deliver) ?? (() => undefined),
          listener
        )),
    get assetStore() {
      return current()?.ports.assetStore
    }
  }
  return {
    services,
    /** Running requests finish, unless the services before belonged to another project. */
    rebind(ports: EditorServices, ownsProject: () => boolean = initialOwnsProject) {
      if (!active) throw new Error('Editor project activation is closed.')
      install(
        isCurrent(binding) ? Object.assign(binding, { ports, ownsProject }) : { ports, ownsProject }
      )
    },
    revoke() {
      if (!active) return
      install(null)
    }
  }
}

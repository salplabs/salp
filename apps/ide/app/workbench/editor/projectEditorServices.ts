import { createSignal, runWithOwner, untrack } from '@solidjs/signals'

import { OperationRetiredError } from '@salplabs/ide-core/workspace'
import type { EditorServices } from './editorDefinitions'

/** One authored activation may replace its build session without replacing its resources. */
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
  function install(next: Binding | null, retiring = false) {
    binding = next
    if (retiring) active = false
    const errors: unknown[] = []
    for (const subscription of subscriptions) {
      const release = subscription.release
      subscription.release = undefined
      try {
        release?.()
      } catch (error) {
        errors.push(error)
      }
      if (!retiring && isCurrent(next)) {
        try {
          subscription.release = subscription.attach(next)
        } catch (error) {
          errors.push(error)
        }
      }
    }
    if (retiring) subscriptions.clear()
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
    /**
     * Newer ports of the bound session take over, and its running requests finish.
     * `null` suspends: that retires them, and the next ports are a new session.
     */
    rebind(ports: EditorServices | null, ownsProject: () => boolean = initialOwnsProject) {
      if (!active) throw new Error('Editor project activation is closed.')
      if (ports && isCurrent(binding)) install(Object.assign(binding, { ports, ownsProject }))
      else install(ports ? { ports, ownsProject } : null)
    },
    revoke() {
      if (!active) return
      install(null, true)
    }
  }
}

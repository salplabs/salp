import { createSignal, runWithOwner } from '@solidjs/signals'
import type {
  OpenedProject,
  SessionConfiguration,
  SalpBuildMode
} from '@salplabs/ide-runtime/protocol'
import { DEFAULT_PROFILE } from '~/builds/buildProfiles'
import type { ProjectController } from '~/workbench/editor/useIdeWorkspace'
import { clearBedrockFileTypeCache } from '~/files/bedrockFileTypes'
import type { OpenedFileStore } from '~/files/openedFiles'
import { createProjectLifetime, type ProjectSelection } from './projectOperation'

/** Runs one step after the other, also if one fails. */
async function runAll(
  scope: 'project' | 'documents',
  steps: ReadonlyArray<() => void | Promise<void>>
) {
  const errors: unknown[] = []
  for (const step of steps) {
    try {
      const pending = step()
      if (pending) await pending
    } catch (error) {
      errors.push(error)
    }
  }
  if (!errors.length) return
  if (scope === 'project') throw new AggregateError(errors, 'Could not close project')
  if (errors.length === 1) throw errors[0]
  throw new AggregateError(errors, 'Could not dispose workspace activation')
}

type Documents = {
  createController(project: OpenedProject | null): ProjectController
  bind(controller: ProjectController): void
  readResourceSource(path: string): Promise<string | undefined>
  clear: readonly (() => void | Promise<void>)[]
  clearClipboards?(): void
}

/** One controller per project, including the files opened without a project. */
export function createActiveProject(
  documents: Documents,
  openedFiles?: Pick<OpenedFileStore, 'clear'>
) {
  let controller = documents.createController(null)
  const [buildChanged, publishBuild] = createSignal(undefined, { equals: false })
  const projectNow = (): (OpenedProject & { buildTargets?: string[] }) | null =>
    controller.signal.aborted ? null : controller.project
  const [project, setProject] = createSignal(projectNow(), { equals: false })
  const publish = () => runWithOwner(null, () => setProject(projectNow))
  const [activationRevision, setActivationRevision] = createSignal(0)
  const listeners = new Set<(previous: OpenedProject | null, next: OpenedProject | null) => void>()
  const subscribeActivation: ProjectSelection['subscribeProjectChange'] = listener => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }
  const subscribeProjectChange: ProjectSelection['subscribeProjectChange'] = listener =>
    subscribeActivation((previous, next) => {
      if (previous !== next) listener(previous, next)
    })

  function notify(previous: OpenedProject | null) {
    const next = projectNow()
    if (previous !== next) publish()
    const errors: unknown[] = []
    for (const listener of [...listeners]) {
      try {
        listener(previous, next)
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length) throw new AggregateError(errors, 'Could not change the open project')
  }

  function startProject(next: OpenedProject | null) {
    const previous = projectNow()
    if (controller.sources.active) controller.close()
    controller = documents.createController(next)
    documents.bind(controller)
    runWithOwner(null, () => setActivationRevision(previous => previous + 1))
    notify(previous)
  }

  /** Publish only after the host accepts the configuration. Overwrite applies to one build. */
  async function configureSession(configuration: SessionConfiguration, mode?: SalpBuildMode) {
    const owner = controller
    const current = projectNow()
    if (!current) return
    await current.session.configure(configuration)
    if (owner.signal.aborted) return
    if (mode) {
      current.buildMode = mode
      current.buildProfile = configuration.profile
    }
    current.buildTargets = configuration.targets
    publishBuild(undefined)
  }

  let draining: Promise<void> | undefined
  function disposeActivation(): Promise<void> {
    if (draining) return draining
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    draining = promise
    const previous = projectNow()
    const retiring = controller
    void runAll('documents', [
      () => {
        retiring.end()
        notify(previous)
      },
      () => retiring.flush(),
      () => retiring.close(),
      ...documents.clear,
      () => startProject(null)
    ]).then(
      () => {
        draining = undefined
        resolve()
      },
      error => {
        draining = undefined
        reject(error)
      }
    )
    return promise
  }

  function dispose() {
    const pending = disposeActivation()
    documents.clearClipboards?.()
    return pending
  }

  const lifetime = createProjectLifetime(
    { projectNow },
    {
      get controller() {
        return controller
      },
      readResourceSource: documents.readResourceSource,
      subscribeActivation
    }
  )

  let confirmReplace: ((next: OpenedProject) => Promise<boolean>) | undefined
  let latestRequest = 0
  let closing: Promise<void> | null = null

  function closeCurrent(next?: OpenedProject): Promise<void> {
    const current = projectNow()
    const previous = closing
    // A close listener can request another project before the first step returns.
    const { promise: pending, resolve, reject } = Promise.withResolvers<void>()
    closing = pending
    void runAll('project', [
      // The first close retires the controller synchronously. Overlapping
      // replacements wait for its session before closing any newly opened files.
      ...(previous ? [() => previous] : []),
      dispose,
      clearBedrockFileTypeCache,
      () => (next ? openedFiles?.clear() : undefined),
      () => current?.session.dispose()
    ]).then(resolve, reject)
    const done = () => {
      if (closing === pending) closing = null
    }
    void pending.then(done, done)
    return pending
  }

  return {
    get controller() {
      return controller
    },
    activationRevision,
    configureSession,
    configurationNow(): SessionConfiguration {
      const current = projectNow()
      const profile = current?.buildProfile ?? DEFAULT_PROFILE
      return current?.buildTargets ? { profile, targets: current.buildTargets } : { profile }
    },
    buildSettings() {
      buildChanged()
      return project()
    },
    startProject,
    disposeActivation,
    dispose,
    ...lifetime,
    project,
    projectNow,
    subscribeProjectChange,
    /**
     * Call this before the project is prepared, and the result with the project. Only the latest
     * request opens its project. The others release theirs and return false.
     */
    begin() {
      const request = ++latestRequest
      const isLatest = () => request === latestRequest
      return async (next: OpenedProject): Promise<boolean> => {
        let canOpen = isLatest()
        try {
          if (canOpen && confirmReplace) canOpen = (await confirmReplace(next)) && isLatest()
        } catch (error) {
          try {
            await next.session.dispose()
          } catch (releaseError) {
            throw new AggregateError([error, releaseError], 'Could not open or release project')
          }
          throw error
        }
        if (canOpen) {
          try {
            await closeCurrent(next)
          } catch (error) {
            // All close steps ran. The next session can still open.
            console.error(error)
          }
        }
        if (!canOpen || !isLatest()) {
          await next.session.dispose()
          return false
        }
        startProject(next)
        return true
      }
    },
    close(): Promise<void> {
      latestRequest++
      return closeCurrent()
    },
    /** Its documents, session and running work stay. */
    rename(name: string): void {
      const current = projectNow()
      if (!current) return
      current.name = name
      publish()
    },
    /**
     * Sets what decides whether `next` may replace the open project, which was usable while `next`
     * loaded. Without it, every project may.
     */
    onReplace(handler: NonNullable<typeof confirmReplace>): void {
      confirmReplace = handler
    }
  }
}

export type ActiveProject = ReturnType<typeof createActiveProject>

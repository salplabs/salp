import { createSignal, runWithOwner } from '@solidjs/signals'
import type {
  OpenedProject,
  SessionConfiguration,
  SalpBuildMode
} from '@salplabs/ide-runtime/protocol'
import { trackProjectWrites } from './projectWrites'
import { DEFAULT_PROFILE } from '~/builds/buildProfiles'
import type { ProjectController } from '~/workbench/editor/useIdeWorkspace'
import { clearBedrockFileTypeCache } from '~/files/bedrockFileTypes'
import type { OpenedFileStore } from '~/files/openedFiles'
import { createProjectLifetime, type ProjectSelection } from './projectOperation'

/** Runs one step after the other, also if one fails. */
async function runAll(
  scope: 'project' | 'documents' | 'change',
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
  throw new AggregateError(
    errors,
    scope === 'change'
      ? 'Could not open or release project'
      : 'Could not dispose workspace activation'
  )
}

type Prepare = () => Promise<OpenedProject> | OpenedProject
type Change =
  | { prepare: Prepare; catalogId?: string }
  | { choose: () => Promise<Prepare | null> }
  | { close: 'missing' | 'catalog' }

type Target = OpenedProject | 'missing' | 'catalog'

type ProjectDecision = {
  before(): true | Promise<boolean>
  confirm(target: Target, commit: () => Promise<boolean>): Promise<boolean>
  release(): Promise<void>
  reportCleanup(error: unknown): void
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
  function disposeActivation(checked?: ProjectDecision): Promise<void> {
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
      () => (checked ? retiring.waitForWrites() : retiring.flush()),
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

  function dispose(checked?: ProjectDecision) {
    const pending = disposeActivation(checked)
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

  let createDecision: (() => ProjectDecision) | undefined
  let closing: Promise<void> | null = null

  function retire(next?: OpenedProject, checked?: ProjectDecision): Promise<void> {
    const current = projectNow()
    const previous = closing
    // A close listener can request another project before the first step returns.
    const { promise: pending, resolve, reject } = Promise.withResolvers<void>()
    closing = pending
    void runAll('project', [
      // The first close retires the controller synchronously. Overlapping
      // replacements wait for its session before closing any newly opened files.
      ...(previous ? [() => previous] : []),
      () => dispose(checked),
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

  const removing = new Set<string>()
  const requests = new Set<ProjectChange>()

  async function remove(id: string, removeEntry: () => Promise<void>) {
    if (removing.has(id)) return
    removing.add(id)
    try {
      for (const request of requests) if (request.catalogId === id) request.cancel()
      // An ended controller is already invisible while its writes and session drain.
      if (closing) await closing.catch(() => {})
      if (projectNow()?.id === id && !(await change({ close: 'catalog' }))) return
      await removeEntry()
    } finally {
      removing.delete(id)
    }
  }

  class ProjectChange {
    private decision = createDecision?.()
    private candidate?: OpenedProject
    claimed = false
    private released?: Promise<void>

    constructor(readonly catalogId?: string) {}

    cancel() {
      if (requests.delete(this)) this.released = this.decision?.release()
    }

    /** A cancelled picker leaves an earlier request in charge of the selection. */
    private claim() {
      for (const other of requests) if (other.claimed) other.cancel()
      this.claimed = true
    }

    async run(plan: Change): Promise<boolean> {
      requests.add(this)
      let opened = false
      await runAll('change', [
        async () => {
          opened = await this.select(plan)
        },
        () => {
          this.cancel()
          return this.candidate?.session.dispose()
        },
        () => this.released
      ])
      return opened
    }

    private async select(plan: Change): Promise<boolean> {
      const owner = controller
      let target: Target
      if ('close' in plan) {
        this.claim()
        target = plan.close
      } else {
        const allowed = this.decision?.before() ?? true
        if (allowed !== true && !(await allowed)) return false
        if (!requests.has(this)) return false
        const prepare = 'choose' in plan ? await plan.choose() : plan.prepare
        if (!prepare || !requests.has(this)) return false
        this.claim()
        const prepared = prepare()
        this.candidate = prepared instanceof Promise ? await prepared : prepared
        if (!requests.has(this)) return false
        trackProjectWrites(this.candidate)
        target = this.candidate
      }

      if (closing) await closing.catch(() => {})
      if (!requests.has(this)) return false
      // Loose files opened during retirement need their own decision.
      if (owner !== controller) {
        const old = this.decision
        this.decision = createDecision?.()
        await old?.release()
        if (!requests.has(this)) return false
      }
      return this.decision ? this.decision.confirm(target, () => this.commit()) : this.commit()
    }

    private async commit() {
      if (!requests.has(this)) return false
      try {
        await retire(this.candidate, this.decision)
      } catch (error) {
        // Retirement cannot be undone. Every cleanup step has run.
        console.error(error)
        this.decision?.reportCleanup(error)
      }
      if (!this.candidate) return true
      if (!requests.has(this)) return false
      const opened = this.candidate
      this.candidate = undefined
      startProject(opened)
      return true
    }
  }

  function change(plan: Change): Promise<boolean> {
    const id = 'prepare' in plan ? plan.catalogId : undefined
    if (id !== undefined && removing.has(id)) return Promise.resolve(false)
    return new ProjectChange(id).run(plan)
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
    change,
    remove,
    setClosing(factory: () => ProjectDecision) {
      createDecision = factory
    },
    /** Window disposal and native shutdown after confirmation. */
    close(): Promise<void> {
      for (const request of requests) request.cancel()
      return retire()
    },
    /** Its documents, session and running work stay. */
    rename(name: string): void {
      const current = projectNow()
      if (!current) return
      current.name = name
      publish()
    }
  }
}

export type ActiveProject = ReturnType<typeof createActiveProject>

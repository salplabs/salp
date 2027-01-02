import { createSignal, runWithOwner } from '@solidjs/signals'
import type {
  OpenedProject,
  SessionConfiguration,
  SalpBuildMode
} from '@salplabs/ide-runtime/protocol'
import { trackProjectWrites } from '~/files/projectChanges'
import { DEFAULT_PROFILE } from '~/builds/buildProfiles'
import type { ProjectController } from '~/workbench/editor/useWorkspace'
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

type Prepare = (signal: AbortSignal) => Promise<OpenedProject> | OpenedProject
type Change =
  | { prepare: Prepare; catalogId?: string }
  | { choose: (signal: AbortSignal) => Promise<Prepare | null> }
  | { close: 'missing' | 'catalog' }

type Target = OpenedProject | 'missing' | 'catalog'

export type ConfirmProjectChange = (
  target: Target,
  commit: () => Promise<boolean>
) => Promise<boolean>
export type ProjectClosing = {
  guard(
    intent: 'open' | 'close',
    signal: AbortSignal,
    select: (confirm: ConfirmProjectChange) => Promise<boolean>
  ): Promise<boolean>
  reportCleanup(error: unknown): void
}

type Documents = {
  createController(project: OpenedProject | null): ProjectController
  readResourceSource(path: string): Promise<string | undefined>
  closeEditors(): Promise<void>
  releaseFiles?(opening: boolean): void
}

/** One controller per project, including the files opened without a project. */
export function createActiveProject(documents: Documents) {
  let controller = documents.createController(null)
  const [buildChanged, publishBuild] = createSignal(undefined, { equals: false })
  const projectNow = (): (OpenedProject & { buildTargets?: string[] }) | null =>
    controller.signal.aborted ? null : controller.project
  const [projectChanged, publish] = createSignal(undefined, { equals: false, ownedWrite: true })
  function project() {
    projectChanged()
    return projectNow()
  }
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
    if (previous !== next) publish(undefined)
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

  let closing: { done: Promise<void>; editors?: Promise<void>; acceptingFiles?: boolean } | null =
    null

  function retire(scope: 'documents' | 'project', change?: ProjectChange): Promise<void> {
    if (closing) return closing.done
    // A close listener can request another project before the first step returns.
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    closing = { done: promise }
    const previous = projectNow()
    const retiring = controller
    const editors = runAll('documents', [
      () => {
        retiring.end()
        notify(previous)
      },
      () => (change ? retiring.waitForWrites() : retiring.flush()),
      () => retiring.close(),
      documents.closeEditors
    ])
    if (scope === 'project') closing.editors = editors
    const release =
      scope === 'documents'
        ? editors
        : runAll('project', [
            () => editors,
            () => documents.releaseFiles?.(!!change?.candidate),
            () => {
              if (closing && change?.candidate) closing.acceptingFiles = true
              return previous?.session.dispose()
            }
          ])
    void release
      .catch(error => {
        if (!change) throw error
        // Retirement cannot be undone. Every cleanup step has run.
        console.error(error)
        change.protection.reportCleanup(error)
      })
      .finally(() => {
        closing = null
        if (change && requests.has(change) && change.candidate) {
          const next = change.candidate
          change.candidate = undefined
          startProject(next)
        } else if (controller.signal.aborted) startProject(null)
      })
      .then(resolve, reject)
    return promise
  }

  const disposeActivation = () => closing?.editors ?? retire('documents')

  const removing = new Set<string>()
  const requests = new Set<ProjectChange>()
  let latestChoice: symbol | undefined

  class ProjectChange {
    private readonly cancellation = new AbortController()
    candidate?: OpenedProject
    readonly choice = Symbol()

    constructor(
      readonly protection: ProjectClosing,
      readonly catalogId?: string
    ) {}

    cancel() {
      if (requests.delete(this)) this.cancellation.abort()
    }

    async run(plan: Change): Promise<boolean> {
      requests.add(this)
      let opened = false
      await runAll('change', [
        async () => {
          opened = await this.protection.guard(
            'close' in plan ? 'close' : 'open',
            this.cancellation.signal,
            confirm => this.select(plan, confirm)
          )
        },
        () => {
          this.cancel()
          return this.candidate?.session.dispose()
        }
      ])
      return opened
    }

    private async select(plan: Change, confirm: ConfirmProjectChange): Promise<boolean> {
      const { signal } = this.cancellation
      if (signal.aborted) return false
      let target: Target
      try {
        if ('choose' in plan) {
          const prepare = await plan.choose(signal)
          if (!prepare || signal.aborted) return false
          plan = { prepare }
        }

        // Requests are ordered by start time. A choice supersedes only older requests,
        // including pickers and guards that have not returned yet.
        latestChoice = this.choice
        for (const other of requests) {
          if (other === this || signal.aborted) break
          other.cancel()
        }
        if (signal.aborted) return false
        if ('close' in plan) target = plan.close
        else {
          const prepared = plan.prepare(signal)
          this.candidate = prepared instanceof Promise ? await prepared : prepared
          if (signal.aborted) return false
          trackProjectWrites(this.candidate)
          target = this.candidate
        }
      } catch (error) {
        if (signal.aborted) return false
        throw error
      }

      if (closing) await closing.done.catch(() => {})
      if (signal.aborted) return false
      return confirm(target, () => this.commit())
    }

    private async commit() {
      if (!requests.has(this)) return false
      await retire('project', this)
      return !this.candidate
    }
  }

  function activate(protection: ProjectClosing) {
    function change(plan: Change): Promise<boolean> {
      const id = 'prepare' in plan ? plan.catalogId : undefined
      if (id !== undefined && removing.has(id)) return Promise.resolve(false)
      return new ProjectChange(protection, id).run(plan)
    }

    async function remove(
      id: string,
      removeEntry: () => Promise<void>,
      reopen?: (previous: OpenedProject, signal: AbortSignal) => Promise<OpenedProject>
    ) {
      if (removing.has(id)) return
      removing.add(id)
      try {
        for (const request of requests) if (request.catalogId === id) request.cancel()
        // An ended controller is already invisible while its writes and session drain.
        if (closing) await closing.done.catch(() => {})
        const previous = projectNow()
        const wasOpen = previous?.id === id
        const closingProject = wasOpen ? new ProjectChange(protection) : null
        if (closingProject && !(await closingProject.run({ close: 'catalog' }))) return
        const owner = controller
        try {
          await removeEntry()
        } catch (error) {
          // A later choice or window close takes precedence over restoring the entry.
          if (
            wasOpen &&
            reopen &&
            owner === controller &&
            !owner.signal.aborted &&
            !projectNow() &&
            latestChoice === closingProject?.choice
          ) {
            try {
              await change({ prepare: signal => reopen(previous, signal) })
            } catch (restore) {
              throw new AggregateError([error, restore], `${error} (could not reopen: ${restore})`)
            }
          }
          throw error
        }
      } finally {
        removing.delete(id)
      }
    }

    return { change, remove }
  }

  return {
    get controller() {
      return controller
    },
    /** Only a file opened during session disposal needs an interim workspace. */
    controllerForIntake() {
      if (closing?.acceptingFiles && controller.signal.aborted) startProject(null)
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
    ...lifetime,
    project,
    projectNow,
    subscribeProjectChange,
    activate,
    /** Window disposal and native shutdown after confirmation. */
    close(): Promise<void> {
      for (const request of requests) request.cancel()
      return retire('project')
    },
    /** Its documents, session and running work stay. */
    rename(name: string): void {
      const current = projectNow()
      if (!current) return
      current.name = name
      publish(undefined)
    }
  }
}

export type ActiveProject = ReturnType<typeof createActiveProject>

export type ProjectCommands = ReturnType<ActiveProject['activate']>

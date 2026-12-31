import type { LanguageServerConnection, SemanticEditPlan } from '@salplabs/ide-runtime/protocol'
import type { ProjectOperation } from '~/utils/projectOperation'
import type { AgentSemanticHost, AgentSemanticPlan, SemanticTextEdit } from './semanticTools'
import { projectPath } from './projectPaths'

/** Plans are issued by the retained language engine and cannot be replaced by model-authored edits. */
export function createAgentSemanticHost(options: {
  connection(): LanguageServerConnection | null
  capture(ownsRequest?: () => boolean): ProjectOperation
  synchronize?(): void
  readText(path: string): Promise<string | null>
  /** Must use the canonical authored-plan batch boundary; no per-file fallback. */
  canApply?(): boolean
  applyTextEdits?(edits: readonly SemanticTextEdit[], isCurrent?: () => boolean): Promise<void>
}): AgentSemanticHost {
  type Entry = {
    plan: SemanticEditPlan
    operation: ProjectOperation
    connection: LanguageServerConnection
    used: boolean
    pending: boolean
  }
  const plans = new Map<string, Entry>()
  function capture() {
    options.synchronize?.()
    const connection = options.connection()
    if (!connection) throw new Error('Project language analysis is unavailable.')
    return { connection, operation: options.capture(() => options.connection() === connection) }
  }
  function remember(
    plan: SemanticEditPlan,
    operation: ProjectOperation,
    connection: LanguageServerConnection,
    id: string = crypto.randomUUID()
  ): AgentSemanticPlan {
    for (const [key, entry] of plans)
      if (!entry.operation.isCurrent() || entry.used) plans.delete(key)
    const planSize = (value: SemanticEditPlan) =>
      value.changes.reduce(
        (sum, change) => sum + (change.expectedSource?.length ?? 0) + change.source.length,
        0
      )
    while (
      plans.size >= 128 ||
      ([...plans.values()].reduce((sum, entry) => sum + planSize(entry.plan), 0) + planSize(plan) >
        8_000_000 &&
        plans.size > 0)
    )
      plans.delete(plans.keys().next().value!)
    if (
      JSON.stringify([plan.title, plan.changes.map(change => change.path), plan.resources]).length >
      50_000
    )
      throw new Error('Semantic plan summary exceeds the result budget. Narrow the operation.')
    if (plan.changes.some(change => !projectPath(change.path)))
      throw new Error('Semantic plan contains a source outside the project.')
    const prior = plans.get(id)
    const entry =
      prior && prior.operation.isCurrent() && prior.connection === connection
        ? prior
        : { plan, operation, connection, used: false, pending: false }
    plans.set(id, entry)
    return {
      id,
      title: plan.title,
      revision: plan.revision,
      paths: plan.changes.map(change => change.path),
      resources: plan.resources.map(resource =>
        resource.type === 'rename'
          ? `rename ${resource.from} → ${resource.to}`
          : `${resource.type} ${resource.path}`
      ),
      coverage: plan.coverage,
      applyAvailable:
        !!options.applyTextEdits &&
        (options.canApply?.() ?? true) &&
        !entry.used &&
        !entry.pending &&
        plan.resources.length === 0 &&
        plan.changes.length > 0
    }
  }
  return {
    async rename(path, line, column, new_name) {
      const { connection, operation } = capture()
      await operation.run(() => connection.ready)
      const reply = await operation.run(() =>
        connection.query({
          type: 'renamePlan',
          path,
          position: { line: line - 1, character: column - 1 },
          newName: new_name
        })
      )
      if (reply.type !== 'renamePlan')
        throw new Error('Language service returned an incompatible rename plan.')
      return remember(reply.plan, operation, connection)
    },
    async actions(path, start, end) {
      const { connection, operation } = capture()
      await operation.run(() => connection.ready)
      const reply = await operation.run(() =>
        connection.query({ type: 'codeActionPlans', path, range: { start, end } })
      )
      if (reply.type !== 'codeActionPlans')
        throw new Error('Language service returned incompatible code actions.')
      return reply.actions.map(action => ({
        id: action.id,
        title: action.title,
        preferred: action.preferred,
        ...(action.plan ? { plan: remember(action.plan, operation, connection, action.id) } : {}),
        ...(action.unavailable ? { unavailable: action.unavailable } : {})
      }))
    },
    async apply(id, isCurrent = () => true) {
      const entry = plans.get(id)
      if (
        !entry ||
        entry.used ||
        entry.pending ||
        !entry.operation.isCurrent() ||
        options.connection() !== entry.connection
      )
        throw new Error(
          'Semantic plan is stale, unavailable or already applied. Generate a new plan.'
        )
      if (entry.plan.resources.length)
        throw new Error(
          'This semantic plan includes resource operations. The text-only authored batch boundary cannot apply it; no text edits were written.'
        )
      if (!options.applyTextEdits || options.canApply?.() === false)
        throw new Error(
          'Canonical authored-plan batch application is not connected. The plan remains read-only.'
        )
      if (!entry.plan.changes.length) throw new Error('Semantic plan contains no text changes.')
      const current = () =>
        isCurrent() && entry.operation.isCurrent() && options.connection() === entry.connection
      const operation = options.capture(current)
      entry.pending = true
      try {
        options.synchronize?.()
        const revision = await operation.run(() =>
          entry.connection.query({ type: 'projectRevision' })
        )
        if (revision.type !== 'projectRevision' || revision.revision !== entry.plan.revision)
          throw new Error('Project analysis changed since this plan. Generate a new plan.')
        for (const change of entry.plan.changes) {
          const source = await operation.run(() => options.readText(change.path))
          if (source !== change.expectedSource)
            throw new Error(`${change.path} changed since this plan. Generate a new plan.`)
        }
        // The batch checks exact source/disk/resource inputs again under path reservations.
        // Mark the ticket consumed before effects so retries cannot blindly repeat an interrupted write.
        entry.used = true
        await options.applyTextEdits(entry.plan.changes, current)
        return entry.plan.changes.map(change => change.path)
      } finally {
        entry.pending = false
      }
    }
  }
}

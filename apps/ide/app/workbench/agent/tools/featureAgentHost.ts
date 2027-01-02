import type { WorkspaceDocuments } from '~/files/useWorkspaceDocuments'
import type { FeatureBase, FeatureKind, FeatureSource } from '~/project/featurePlanning'
import type {
  CreatedFeature,
  FeatureBaseRef,
  FeatureCommitOptions,
  FeatureCreateRequest,
  FeatureInspection,
  FeaturePlan,
  FeaturePlanner,
  FeaturePlanResult
} from '~/project/featurePlanning'
import { unsavedDocumentPaths } from '~/files/projectFiles'
import { unsavedMessage } from './featureTools'
import type { ProjectOperation } from '~/project/projectOperation'

/** What the agent's feature tools need from Create Feature; planning never writes. */
export type AgentFeatureHost = {
  kinds(): readonly FeatureKind[]
  list(kind: string, source: FeatureSource): Promise<FeatureBase[]>
  inspect(base: FeatureBaseRef): Promise<FeatureInspection>
  plan(request: FeatureCreateRequest): Promise<FeaturePlanResult>
  /**
   * Write a plan, through `options.write` into a draft. Refuses files with
   * unsaved editor changes, as the plan's `unsaved` reports them.
   */
  commit(
    plan: FeaturePlan,
    options?: Pick<FeatureCommitOptions, 'write' | 'isCurrent'>
  ): Promise<CreatedFeature>
  vanillaAvailable(): Promise<boolean>
  /** The source a base path names, or null when it names none. */
  sourceOf(path: string): FeatureSource | null
}

/**
 * The production feature host: the planner, each call under a captured
 * project operation so a project switch retires it.
 */
export function createAgentFeatureHost(
  planner: FeaturePlanner,
  options: {
    documents: Pick<WorkspaceDocuments, 'resources'>
    captureOperation(ownsRequest?: () => boolean): ProjectOperation | null
  }
): AgentFeatureHost {
  const operation = (ownsRequest?: () => boolean) => {
    const captured = options.captureOperation(ownsRequest)
    if (!captured) throw new Error('No project is open.')
    return captured
  }
  return {
    kinds: () => planner.kinds(),
    list: (kind, source) => operation().run(() => planner.list(kind, source)),
    inspect: base => operation().run(() => planner.inspect(base)),
    plan: request => operation().run(() => planner.plan(request)),
    async commit(plan, commitOptions = {}) {
      const unsaved = unsavedDocumentPaths(
        options.documents,
        plan.operations.map(output => output.path)
      )
      if (unsaved.length) throw new Error(unsavedMessage(unsaved))
      return operation(commitOptions.isCurrent).run(() => plan.commit(commitOptions))
    },
    vanillaAvailable: () => planner.vanillaAvailable(),
    sourceOf: path => planner.sourceOf?.(path) ?? null
  }
}

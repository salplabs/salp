import { StaleProjectOperation, type ProjectLifetime } from '~/utils/projectOperation'
import type { IdeDocuments } from '../files/useIdeDocuments'
import { createMissingFixTargets } from './useProjectLint'

/** Missing fix targets and grouped edits use the same admitted document owner. */
export function createProjectLintPlanApplier(options: {
  lifetime: ProjectLifetime
  documents: IdeDocuments
  create(path: string): Promise<void>
}): IdeDocuments['controller']['applyPlan'] {
  return async (paths, plan, onProgress) => {
    const operation = options.lifetime.capture()
    if (!operation) throw new StaleProjectOperation()
    await operation.run(() =>
      createMissingFixTargets(paths, {
        exists: path =>
          operation.run(
            async () =>
              Boolean(options.documents.getResource(path)) || (await operation.fs.exists(path))
          ),
        create: path => operation.run(() => options.create(path))
      })
    )
    return operation.run(() =>
      onProgress
        ? operation.controller.applyPlan(paths, plan, onProgress)
        : operation.controller.applyPlan(paths, plan)
    )
  }
}

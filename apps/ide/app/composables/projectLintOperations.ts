import type { Accessor } from '@solidjs/signals'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { captureProjectOperation, StaleProjectOperation } from '~/utils/projectOperation'
import type { IdeDocuments } from './useIdeDocuments'
import { createMissingFixTargets } from './useProjectLint'

/** Missing fix targets and grouped edits use the same admitted document owner. */
export function createProjectLintPlanApplier(options: {
  project: Accessor<OpenedProject | null>
  documents: IdeDocuments
  create(path: string): Promise<void>
}): IdeDocuments['controller']['applyPlan'] {
  return async (paths, plan, onProgress) => {
    const operation = captureProjectOperation(() => options.project(), options.documents)
    if (!operation) throw new StaleProjectOperation()
    await operation.run(() =>
      createMissingFixTargets(paths, {
        exists: path =>
          operation.run(
            async () =>
              Boolean(options.documents.getByPath(path)) || (await operation.fs.exists(path))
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

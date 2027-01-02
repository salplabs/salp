import { StaleProjectOperation, type ProjectLifetime } from '~/project/projectOperation'
import type { WorkspaceDocuments } from '~/files/useWorkspaceDocuments'

/** Missing fix targets and grouped edits use the same admitted document owner. */
export function createProjectLintPlanApplier(options: {
  lifetime: ProjectLifetime
  documents: WorkspaceDocuments
  create(path: string): Promise<void>
}): WorkspaceDocuments['controller']['applyPlan'] {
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

/**
 * Some fixes create a file (e.g. `.gitignore`). Create the missing targets
 * empty, so their edits stage like any other document change.
 */
export async function createMissingFixTargets(
  paths: readonly string[],
  ports: { exists: (path: string) => Promise<boolean>; create: (path: string) => Promise<void> }
): Promise<string[]> {
  // Existence checks are reads and run together; creation stays ordered so a failure stops later writes.
  const present = await Promise.all(paths.map(path => ports.exists(path)))
  const missing = [...new Set(paths.filter((_, index) => !present[index]))]
  for (const path of missing) await ports.create(path)
  return missing
}

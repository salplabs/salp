import type { OpenedProject } from './contracts'
import type { ServiceClient } from './serviceClient'

/** Where requests about one project go. They name its root in one of two fields. */
export type ProjectServices = {
  root: string
  request: ServiceClient['request']
  /** For the domains whose root field is `path`. */
  requestAtPath: ServiceClient['request']
}

/**
 * The services of a project. `reuseSession` asks the worker of its open language session, which
 * answers between its own work, instead of starting another engine.
 */
export async function projectServices(
  project: Pick<OpenedProject, 'id' | 'origin' | 'locationKey'>,
  { reuseSession = false } = {}
): Promise<ProjectServices> {
  if (project.origin === 'native') {
    const { tauriServiceRequest } = await import('./tauriServiceTransport')
    return {
      root: project.locationKey,
      request: tauriServiceRequest,
      requestAtPath: tauriServiceRequest
    }
  }
  const [
    { resolveWebProjectDirectoryHandle },
    { languageService, projectLanguageWorker },
    { browserRootPath }
  ] = await Promise.all([
    import('./webProjectLocation'),
    import('./languageOps'),
    import('./serviceFrames')
  ])
  const open = reuseSession ? projectLanguageWorker(project.id) : undefined
  if (open)
    return { root: open.root, request: open.client.request, requestAtPath: open.client.request }
  const handle = await resolveWebProjectDirectoryHandle(project)
  if (!handle) throw new Error('Project folder permission is unavailable.')
  return {
    root: browserRootPath(handle),
    request: languageService(handle).request,
    requestAtPath: languageService(handle, 'path').request
  }
}

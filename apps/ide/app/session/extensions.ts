import { createExtensionPrompts } from '~/extensions/extensionPrompts'
import { createInstalledExtensions } from '~/extensions/installedExtensions'
import type { NotificationSink } from '~/shell/notifications/notifications'
import type { Build } from '~/builds/projectBuild'
import type { ProjectScope } from './project'

/** The installed extensions, and what the app asks about them. */
export function createExtensions({
  project,
  build,
  toast,
  ...options
}: {
  project: ProjectScope
  build: Build['build']
  toast: NotificationSink
} & Omit<
  Parameters<typeof createInstalledExtensions>[0],
  'workspace' | 'lifetime' | 'buildsOutdated'
>) {
  const installed = createInstalledExtensions({
    workspace: project.workspace,
    lifetime: project.lifetime,
    buildsOutdated: build.startOver,
    ...options
  })
  const prompts = createExtensionPrompts({
    installed,
    toast,
    buildStats: () => build.state().stats
  })
  return { installed, prompts }
}

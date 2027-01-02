import { flush } from '@solidjs/signals'
import { expect, it } from 'vitest'
import { createLifetime } from '~/shared/owner'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { createBuild } from '~/builds/projectBuild'

it('marks a delivered export outdated on a project save even when watching is off', () => {
  const scope = createLifetime()
  const project = { locationKey: 'demo' }
  try {
    const { build, exportStatus } = scope.run(() =>
      createBuild({
        project: {
          workspace: {
            ...createTestProjectWorkspace(project),
            buildMode: () => 'debug',
            buildProfile: () => 'dev'
          },
          documents: { resources: { list: () => [], forPath: () => [] } }
        },
        configuration: { targets: () => null, forProfile: () => ({}) }
      } as unknown as Parameters<typeof createBuild>[0])
    )
    const job = exportStatus.start()!
    job.takeProject(true)
    job.delivered()
    job.end()
    flush()
    expect(exportStatus.status()?.outdated).toBe(false)
    build.scheduleWatchBuild('BP/manifest.json')
    flush()
    expect(exportStatus.status()?.outdated).toBe(true)
  } finally {
    scope.dispose()
  }
})

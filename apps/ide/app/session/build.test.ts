import { flush } from '@solidjs/signals'
import { expect, it } from 'vitest'
import { createLifetime } from '~/runtime/owner'
import { createBuild } from './build'

it('marks a delivered export outdated on a project save even when watching is off', () => {
  const scope = createLifetime()
  const project = { locationKey: 'demo' }
  try {
    const { build, exportStatus } = scope.run(() =>
      createBuild({
        workspace: {
          project: () => project,
          currentProject: () => project,
          buildMode: () => 'debug',
          buildProfile: () => 'dev'
        },
        documents: { resources: { list: () => [], forPath: () => [] } },
        exportBusy: () => false,
        configuration: () => ({})
      } as unknown as Parameters<typeof createBuild>[0])
    )
    const job = exportStatus.start(true)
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

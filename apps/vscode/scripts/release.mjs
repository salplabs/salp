// Explicit file names keep portable and stale VSIXs out of publication.
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { inspect, filename, host, targets } from './artifact.mjs'

/** Each store trusts the release workflow, so it needs no stored token. */
const STORES = { vsce: '--oidc', ovsx: '--trusted-publishing' }

const { values } = parseArgs({
  options: { host: { type: 'boolean' }, publish: { type: 'string' } }
})
if (values.publish && (values.host || !STORES[values.publish]))
  throw new Error('Usage: release.mjs [--host | --publish vsce | --publish ovsx]')

const directory = values.host ? '.' : 'release'
for (const target of values.host ? [host] : targets) {
  await inspect(directory, target)
  console.log('Verified', filename(target))
}
const paths = targets.map(target => `release/${filename(target)}`)
if (values.publish) {
  // Reruns skip what an earlier run published.
  const result = spawnSync(
    'pnpm',
    [
      ...['exec', values.publish, 'publish', '--pre-release', '--skip-duplicate'],
      ...[STORES[values.publish], '--packagePath', ...paths]
    ],
    { stdio: 'inherit' }
  )
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} else if (!values.host) {
  console.log('Manual preview publication commands for the verified artifacts')
  for (const tool of Object.keys(STORES))
    console.log(`pnpm exec ${tool} publish --pre-release --packagePath ${paths.join(' ')}`)
}

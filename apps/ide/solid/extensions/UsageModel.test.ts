import { expect, it } from 'vitest'
import type { FileReferences } from '@salplabs/ide-extension-api'
import { usageRows } from '@salplabs/extension-feature-dependencies/usage-model'

const MAIN = 'BP/functions/main.mcfunction'
const START = 'BP/functions/start.mcfunction'
const fn = (path: string, incoming: string[]): FileReferences => ({
  path,
  kind: 'function',
  incoming: incoming.map(other => ({ path: other, kind: 'function', exists: true, sites: [] })),
  outgoing: [],
  complete: true,
  coverage: ''
})

it('keeps a nested node rows after a failed refresh and says they are stale', () => {
  const root = fn(MAIN, [START])
  const id = `incoming\u0000${START}`
  const { rows } = usageRows({
    root,
    direction: 'incoming',
    expanded: new Set([id]),
    lookups: { [START]: { status: 'ready', references: fn(START, [MAIN]), stale: 'Offline' } }
  })
  expect(rows.map(row => (row.type === 'status' ? row.text : row.id))).toEqual([
    id,
    'Could not refresh: Offline',
    `${id}\u0000${MAIN}`
  ])
})

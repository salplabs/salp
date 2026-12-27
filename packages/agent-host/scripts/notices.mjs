/** Inventory the bundled host modules; provider executables and Node are user installs. */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { collectBundledNotices } from '../../../apps/ide/build/bundledNotices.mjs'

export async function stageAgentNotices({ root, output, modules = [] }) {
  const collected = collectBundledNotices(root, modules)
  if (collected.missing.length)
    throw new Error(`Missing bundled agent module notices: ${collected.missing.join(', ')}`)
  const payload = {
    ...collected,
    coverage:
      'Actual bundled agent host modules. Node, Claude Code and Codex are user-installed and are not distributed with Salp.',
    binaries: [],
    packages: []
  }
  await writeFile(join(output, 'notices.json'), JSON.stringify(payload))
}

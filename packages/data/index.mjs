import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))

/** The same check as `source_directory` in `crates/bedrock_data/src/checkout.rs`. */
export function dataDirectory(root = ROOT) {
  const link = join(root, 'packages/data/source')
  const linked = existsSync(link) ? realpathSync(link) : undefined
  const read = name => JSON.parse(readFileSync(join(root, name), 'utf8'))
  const local = existsSync(join(root, 'data.local.json'))
    ? realpathSync(resolve(root, read('data.local.json').path))
    : undefined
  const current = local
    ? linked === local
    : linked !== undefined && basename(linked) === read('data.json').commit
  if (!current) throw new Error(`${link} is not set up; run \`cargo bedrock-data\``)
  return linked
}

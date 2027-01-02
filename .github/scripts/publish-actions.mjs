#!/usr/bin/env node
/**
 * Copy `packages/actions` to a checkout of salplabs/actions, commit and tag it
 * with the version of the Salp release, then push. `main` moves with the same
 * releases as the websites: the latest stable one, or until there is one, the
 * newest prerelease. Others only push their tag. That repository is only a copy:
 * whatever else it holds is removed.
 */
import { cpSync, existsSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ROOT, run } from './commands.mjs'
import { checkTag, isOnWeb, releaseChannel, remoteTags } from './release.mjs'

/** What workflows and readers need. The page sources and tests stay here. */
const FILES = [
  'README.md',
  'assets',
  'build',
  'dist',
  'images',
  'preview',
  'release',
  'setup',
  'src'
]
const BOT = 'github-actions[bot]'
const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com'

export function copyActions(directory, root = ROOT) {
  const source = join(root, 'packages/actions')
  if (!existsSync(join(source, 'dist/visuals.js')))
    throw new Error('Run `pnpm -C packages/actions build` first')
  if (!existsSync(join(directory, '.git'))) throw new Error(`${directory} is not a Git checkout`)
  for (const name of readdirSync(directory))
    if (name !== '.git') rmSync(join(directory, name), { recursive: true })
  for (const name of FILES) cpSync(join(source, name), join(directory, name), { recursive: true })
  cpSync(join(root, 'LICENSE'), join(directory, 'LICENSE'))
}

/** Returns false if an earlier run already published `tag`, so reruns never move it. */
export function publishActions(directory, tag, root = ROOT) {
  if (releaseChannel(tag) === 'nightly')
    throw new Error('Nightly builds of Salp have no actions of their own')
  const git = (...args) =>
    run('git', args, { cwd: directory, stdio: 'pipe', encoding: 'utf8' }).stdout.trim()
  const tags = remoteTags(directory)
  if (tags.includes(tag)) return false
  copyActions(directory, root)
  git('add', '--all')
  const identity = ['-c', `user.name=${BOT}`, '-c', `user.email=${BOT_EMAIL}`]
  if (git('status', '--porcelain')) git(...identity, 'commit', '--message', `chore: release ${tag}`)
  git('tag', tag)
  const branch = isOnWeb(tag, tags) ? ['HEAD:refs/heads/main'] : []
  git('push', '--atomic', 'origin', ...branch, `refs/tags/${tag}`)
  return true
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: {
        directory: { type: 'string' },
        tag: { type: 'string', default: process.env.GITHUB_REF_NAME }
      }
    })
    if (!values.directory)
      throw new Error(
        'Usage: node .github/scripts/publish-actions.mjs --directory CHECKOUT --tag vVERSION'
      )
    checkTag(values.tag)
    const published = publishActions(resolve(values.directory), values.tag)
    console.log(published ? `Published the actions as ${values.tag}` : `${values.tag} is published`)
  } catch (error) {
    console.error(error.stderr || error.message)
    process.exitCode = 1
  }
}

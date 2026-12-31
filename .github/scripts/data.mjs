#!/usr/bin/env node
/** Choose, check and tag the commit of salplabs/data that a build uses. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ROOT, isMain, run } from './commands.mjs'
import { isLatest, releaseChannel, remoteTags } from './release.mjs'

const COMMIT = /^[0-9a-f]{40}$/
const pinFile = root => join(root, 'data.json')
const readPin = root => JSON.parse(readFileSync(pinFile(root), 'utf8'))

function git(args, cwd = ROOT) {
  return run('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).stdout.trim()
}

/**
 * The commits that the `patterns` name in `repository`, by ref. A remote needs
 * the checkout it belongs to as `cwd`, which may also hold the key to read it.
 */
function remoteCommits(repository, patterns, cwd) {
  const lines = git(['ls-remote', repository, ...patterns], cwd).split('\n')
  return new Map(lines.filter(Boolean).map(line => line.split('\t').reverse()))
}

/** An annotated tag also lists the commit it points at, as `^{}`. */
function tagged(repository, tag, cwd) {
  const ref = `refs/tags/${tag}`
  const commits = remoteCommits(repository, [ref, `${ref}^{}`], cwd)
  return commits.get(`${ref}^{}`) ?? commits.get(ref)
}

/**
 * The data commit that `tag` of Salp is built with: the data's own tag if it
 * has one, as in a rerun, or else its newest commit. A patch or prerelease of
 * an older version, going by Salp's `released` tags, takes the commit that
 * `root` pins instead. Nightlies pass no tag.
 */
export function releaseData(tag, released = [], root = ROOT) {
  const { repository, commit: pinned } = readPin(root)
  if (tag) {
    releaseChannel(tag)
    const own = tagged(repository, tag)
    if (own) return own
    if (!isLatest(tag.split('-')[0], released)) return pinned
  }
  const commit = remoteCommits(repository, ['refs/heads/main']).get('refs/heads/main')
  if (!COMMIT.test(commit ?? '')) throw new Error(`${repository} has no main branch`)
  return commit
}

/** Build this checkout with the data of `commit`. */
export function setData(commit, root = ROOT) {
  if (!COMMIT.test(commit)) throw new Error(`${commit} is not a full commit ID`)
  writeFileSync(pinFile(root), `${JSON.stringify({ ...readPin(root), commit }, null, 2)}\n`)
}

/** A pull request may pin an open data change, but `main` needs one that is merged. */
export function checkPin(root = ROOT) {
  const { repository, commit } = readPin(root)
  const clone = mkdtempSync(join(tmpdir(), 'salp-data-pin-'))
  try {
    git([
      'clone',
      '-q',
      '--bare',
      '--filter=tree:0',
      '--single-branch',
      '-b',
      'main',
      repository,
      clone
    ])
    git(['merge-base', '--is-ancestor', commit, 'main'], clone)
  } catch (cause) {
    throw new Error(
      `data.json pins ${commit}, which is not on main of ${repository}. ` +
        'Merge the data first, then run `cargo bedrock-data --pin`.',
      { cause }
    )
  } finally {
    rmSync(clone, { recursive: true, force: true })
  }
  return commit
}

/** Tag `commit` in a checkout of the data. Returns false if it already has the tag. */
export function tagData(directory, tag, commit) {
  if (releaseChannel(tag) === 'nightly') throw new Error('Nightly builds have no data tag')
  const existing = tagged('origin', tag, directory)
  if (existing === commit) return false
  if (existing) throw new Error(`The data's ${tag} is ${existing}, not ${commit}`)
  // A push without force also fails if someone else added the tag meanwhile.
  git(['push', 'origin', `${commit}:refs/tags/${tag}`], directory)
  return true
}

if (isMain(import.meta.url)) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        tag: { type: 'string' },
        commit: { type: 'string' },
        directory: { type: 'string' }
      }
    })
    const [action] = positionals
    if (action === 'resolve') console.log(releaseData(values.tag, values.tag && remoteTags()))
    else if (action === 'set' && values.commit) setData(values.commit)
    else if (action === 'check-pin') console.log(`${checkPin()} is on main`)
    else if (action === 'tag' && values.directory && values.tag && values.commit) {
      const added = tagData(resolve(values.directory), values.tag, values.commit)
      console.log(`${values.commit} ${added ? 'is now' : 'already was'} ${values.tag}`)
    } else
      throw new Error(
        'Usage: node .github/scripts/data.mjs resolve [--tag vVERSION] | set --commit COMMIT | check-pin | tag --directory CHECKOUT --tag vVERSION --commit COMMIT'
      )
  } catch (error) {
    console.error(error.cause?.stderr || error.stderr || '')
    console.error(error.message)
    process.exitCode = 1
  }
}

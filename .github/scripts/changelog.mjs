#!/usr/bin/env node
/**
 * Write changelogs from the titles of the commits on `main`, sorted by product.
 * What `CHANGELOG.md` says about a version by hand comes first.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { ROOT, isMain, run } from './commands.mjs'
import { AREA_PATHS, SCOPES, TITLE } from './github-labels.mjs'
import { compareVersions, releaseChannel } from './release.mjs'

/** In the order of the release notes. A change that no other product owns is in the last one. */
export const PRODUCTS = [
  'App',
  'Desktop',
  'CLI and builds',
  'Language server',
  'VS Code',
  'Pegea',
  'GitHub Actions',
  'Other'
]
/** Products by the area of their label. The website and CI are not part of a release. */
const AREAS = {
  ide: 'App',
  editors: 'App',
  worlds: 'App',
  desktop: 'Desktop',
  cli: 'CLI and builds',
  build: 'CLI and builds',
  languages: 'Language server',
  bedrock: 'Language server',
  vscode: 'VS Code'
}
const OWN_SCOPES = { pegea: 'Pegea', actions: 'GitHub Actions' }
const PATHS = [
  ['Pegea', /^packages\/pegea\//],
  ['GitHub Actions', /^packages\/actions\//],
  ...AREA_PATHS.map(([area, pattern]) => [AREAS[area], pattern]),
  ['App', /^packages\//]
]
/** What users notice. Other types, such as `refactor` and `docs`, are left out. */
const KINDS = { feat: 'New', upd: 'Changed', perf: 'Faster', fix: 'Fixed', revert: 'Reverted' }

/** The product a commit belongs to: by its scope, or else by most of its files. */
function productOf(scope, files) {
  if (OWN_SCOPES[scope]) return OWN_SCOPES[scope]
  if (SCOPES[scope]) return AREAS[SCOPES[scope]]
  const counts = new Map()
  for (const file of files) {
    const owner = PATHS.find(([, pattern]) => pattern.test(file))
    if (owner?.[0]) counts.set(owner[0], (counts.get(owner[0]) ?? 0) + 1)
  }
  const [most] = [...counts].sort((a, b) => b[1] - a[1])
  return most?.[0] ?? 'Other'
}

/** One line of a changelog, or undefined for a commit that users don't notice. */
export function entry({ title, files = [] }) {
  const [, type, scope, breaking, summary] = TITLE.exec(title) ?? []
  const kind = KINDS[type?.toLowerCase()]
  if (!kind && !breaking) return
  const product = productOf(scope?.toLowerCase(), files)
  if (!product) return
  return { product, kind: kind ?? 'Changed', breaking: Boolean(breaking), summary }
}

/** Markdown lists by product, each with its breaking changes first. */
export function changes(commits, products = PRODUCTS, heading = '###') {
  const entries = commits.map(entry).filter(Boolean)
  const order = Object.values(KINDS)
  return products
    .map(product => {
      const lines = entries
        .filter(item => item.product === product)
        .sort((a, b) => b.breaking - a.breaking || order.indexOf(a.kind) - order.indexOf(b.kind))
        .map(
          ({ kind, breaking, summary }) =>
            `- ${breaking ? '**Breaking:** ' : ''}**${kind}:** ${summary}`
        )
      if (!lines.length) return ''
      return (products.length > 1 ? `${heading} ${product}\n\n` : '') + lines.join('\n')
    })
    .filter(Boolean)
    .join('\n\n')
}

/** What a changelog says by hand about `version`, without its heading. */
export function written(markdown, version) {
  const sections = markdown.split(/^## /m).slice(1)
  const own = sections.find(section => section.split(/\s/, 1)[0] === version)
  return own?.slice(own.indexOf('\n') + 1).trim() ?? ''
}

/**
 * The release before `tag` that its changes are counted from. A stable release
 * covers its betas too. A beta or nightly starts at the last one of its channel,
 * unless a stable release came later.
 */
export function previousTag(tag, tags) {
  const channel = releaseChannel(tag)
  return tags
    .filter(other => /^v\d/.test(other) && ['stable', channel].includes(releaseChannel(other)))
    .filter(other => compareVersions(other, tag) < 0)
    .sort(compareVersions)
    .at(-1)
}

const git = (root, ...args) =>
  run('git', args, {
    cwd: root,
    stdio: 'pipe',
    encoding: 'utf8',
    maxBuffer: 2 ** 28
  }).stdout.trim()

const mergedTags = root =>
  git(root, 'tag', '--merged', 'HEAD', '--list', 'v*').split('\n').filter(Boolean)

/** Commits on the main line after `from`, newest first, with the files they changed. */
export function commitsBetween(from, to = 'HEAD', root = ROOT) {
  const log = git(
    root,
    ...['log', '--first-parent', '--diff-merges=first-parent', '--name-only'],
    ...['--format=%x00%s', `${from}..${to}`]
  )
  return log
    .split('\0')
    .filter(Boolean)
    .map(commit => {
      const [title, ...files] = commit.split('\n').filter(Boolean)
      return { title, files }
    })
}

/**
 * The notes of a GitHub release. The first release has only what was written by
 * hand. A prerelease without text of its own shows that of the coming release.
 */
export function releaseNotes(tag, root = ROOT) {
  const from = previousTag(tag, mergedTags(root))
  const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8')
  const version = tag.slice(1)
  return [
    written(changelog, version) || written(changelog, version.split('-')[0]),
    from && `## Changes since ${from}\n\n${changes(commitsBetween(from, 'HEAD', root)) || 'None.'}`,
    readFileSync(join(root, 'docs/release-notice.md'), 'utf8').trim()
  ]
    .filter(Boolean)
    .join('\n\n')
}

/**
 * The changelog that ships with one product: this version, which may not have a
 * tag yet, then every stable release. `file` has the versions written by hand.
 */
export function productChangelog(product, version, { file, label = version, root = ROOT } = {}) {
  const stable = mergedTags(root)
    .filter(tag => releaseChannel(tag) === 'stable' && tag !== `v${version}`)
    .sort(compareVersions)
  const own = file ? readFileSync(file, 'utf8').replace(/^# .*\n+/, '') : ''
  const sections = [...stable, `v${version}`].flatMap((tag, index) => {
    const name = tag === `v${version}` ? label : tag.slice(1)
    if (written(own, name)) return []
    const from = stable[index - 1]
    const to = tag === `v${version}` ? 'HEAD' : tag
    const list = from ? changes(commitsBetween(from, to, root), [product]) : 'The first release.'
    return [`## ${name}\n\n${list || 'No changes.'}`]
  })
  return `${['# Changelog', ...sections.reverse(), own.trim()].filter(Boolean).join('\n\n')}\n`
}

export function checkTitle(title) {
  if (!TITLE.test(title))
    throw new Error(
      `"${title}" is not like "fix(ide): keep the open tab". It becomes a line in the changelog. ` +
        'AGENTS.md lists the types.'
    )
}

if (isMain(import.meta.url)) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { tag: { type: 'string', default: process.env.GITHUB_REF_NAME } }
    })
    // From the environment, as the title is text by anyone.
    if (positionals[0] === 'check-title') checkTitle(process.env.PR_TITLE ?? '')
    else if (positionals[0] === 'notes') console.log(releaseNotes(values.tag))
    else
      throw new Error(
        'Usage: node .github/scripts/changelog.mjs notes --tag vVERSION | check-title'
      )
  } catch (error) {
    console.error(error.stderr || error.message)
    process.exitCode = 1
  }
}

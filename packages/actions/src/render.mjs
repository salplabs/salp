/** The pull request comment. It only takes values that GitHub's API gave or that
 * were validated, never text of the pull request. */

import { phoneLink } from './phone-link.mjs'

/** First line of the comment, by which later runs find it. */
export const MARKER = '<!-- salp-ci-previews -->'
const ASSETS = 'https://raw.githubusercontent.com/salplabs/actions/main/assets'
const GUIDE = 'https://salp.app/docs/cli/ci'
/** Four fit beside each other on GitHub's page, and two on phones. */
const CARD_WIDTH = 156

export const size = bytes =>
  bytes >= 1048576
    ? `${(bytes / 1048576).toFixed(1)} MiB`
    : `${Math.max(1, Math.round(bytes / 1024))} KiB`

const NAMES = {
  mcaddon: 'Add-on',
  mcpack: 'Pack',
  mcworld: 'Test world',
  mctemplate: 'World template'
}
const EFFECTS = {
  mcaddon: 'Replaces earlier builds of this pull request.',
  mcpack: 'Replaces earlier builds of this pull request.',
  mcworld: 'Imports as a new world.',
  mctemplate: 'New worlds from this template use this build.'
}
const formatOf = name => name.split('.').pop()
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`

/** Banner of each state, named like its image. The text stands in for it. */
const STATES = {
  waiting: 'Waiting for the build',
  approval: 'Waiting for approval',
  building: 'Building',
  ready: 'Ready to play',
  passed: 'Checks passed',
  failed: 'Build failed',
  cancelled: 'Build cancelled',
  skipped: 'Not built',
  expired: 'Download expired',
  merged: 'Merged',
  closed: 'Closed'
}

/** Artwork of each file format. */
const ART = { mcaddon: 'addon', mcpack: 'pack', mcworld: 'world', mctemplate: 'template' }

/** Show filenames when the format alone cannot distinguish the downloads. */
export function downloadCards(previews, links) {
  const formats = previews.map(preview => formatOf(preview.name))
  return previews.map((preview, index) => {
    const format = formats[index]
    const file = formats.indexOf(format) !== formats.lastIndexOf(format)
    return {
      art: ART[format],
      format,
      name: preview.name,
      bytes: preview.bytes,
      link: links[preview.name] ?? preview.url,
      title: file ? preview.name : NAMES[format],
      file
    }
  })
}

/** The state a later run compares with, in the comment itself. */
const META = /^<!-- salp-preview:(\{[^\n]*\}) -->$/m
export function readMeta(body) {
  try {
    const meta = JSON.parse(META.exec(body)?.[1])
    return Number.isSafeInteger(meta.workflow) ? meta : undefined
  } catch {
    return undefined
  }
}

/** A folded section. GitHub puts no space below the heading itself. */
const fold = (title, lines) => [
  `<details><summary><b>${title}</b></summary><br>`,
  '',
  ...lines,
  '',
  '</details>',
  ''
]

const WAYS = [
  ['+', 'added'],
  ['!', 'modified'],
  ['-', 'removed']
]

/** What changed, in the colours of a diff: `+ Entities 3` is green, `! Textures 1` orange. */
function changed(changes) {
  if (!changes?.length) return []
  const total = changes.reduce((sum, item) => sum + item.added + item.modified + item.removed, 0)
  const width = Math.max(...changes.map(item => item.kind.length))
  const lines = WAYS.flatMap(([sign, way]) =>
    changes
      .filter(item => item[way])
      .map(item => `${sign} ${item.kind.padEnd(width)} ${String(item[way]).padStart(4)}`)
  )
  return fold(plural(total, 'changed file'), ['```diff', ...lines, '```'])
}

/** `4.2 MiB (+320 KiB)`, or without the difference if there is none. */
function sizeText(bytes, delta) {
  if (delta === undefined || Math.abs(delta) < 512) return size(bytes)
  return `${size(bytes)} (${delta > 0 ? '+' : '−'}${size(Math.abs(delta))})`
}

/** The files' sizes, compared with those of the base that have one. */
function sizes(previews, details) {
  if (!previews.length) return []
  return fold(
    'Build size',
    previews.map(({ name, bytes }) => `- \`${name}\` ${sizeText(bytes, details?.sizes?.get(name))}`)
  )
}

/** `4 models, 12 textures`: the two kinds that say most. */
const visualNote = counts =>
  Object.entries(counts)
    .filter(([, count]) => count)
    .slice(0, 2)
    .map(([kind, count]) => plural(count, kind))
    .join(', ')

/**
 * Linked cards in a line of text, which wraps where a table would not. Their
 * titles are in the pictures. Files of one kind look the same, so those are
 * also listed by name.
 */
function gallery(tiles) {
  const cards = tiles.map(
    ({ art, link, title, note }) =>
      `<a href="${link}"><img src="${ASSETS}/${art}.svg" alt="${note ? `${title}, ${note}` : title}" width="${CARD_WIDTH}"></a>`
  )
  const named = tiles.filter(({ file }) => file)
  return [
    `<p>${cards.join(' ')}</p>`,
    '',
    ...named.map(({ link, title }) => `- [${title}](${link})`),
    ...(named.length ? [''] : [])
  ]
}

/** `9 Jan 2027`, the same in every time zone's comment. */
const day = date =>
  new Date(date).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC'
  })

/**
 * The comment for `snapshot`. Only `ready` and `failed` builds of the pull
 * request's latest commit have links, so nobody installs an older build from it.
 */
export function commentBody({ snapshot, details, links = {}, page, visuals, fork, isPrivate }) {
  const { state, pr, run, previews } = snapshot
  const sha = String(pr.head.sha).slice(0, 7)
  const commit = `[\`${sha}\`](${pr.html_url}/commits/${pr.head.sha})`
  const logs = run ? `[Logs](${run.html_url})` : undefined
  const direct = previews.length > 0 && previews.every(preview => links[preview.name])
  const meta = {
    pr: pr.number,
    workflow: snapshot.workflow,
    run: run?.id,
    attempt: run?.run_attempt,
    sha: pr.head.sha,
    state,
    files: previews.length,
    ...(direct ? { direct } : {})
  }
  const lines = [
    MARKER,
    `<!-- salp-preview:${JSON.stringify(meta)} -->`,
    `<img src="${ASSETS}/${state}.svg" alt="Minecraft preview: ${STATES[state]}" width="100%">`,
    ''
  ]
  const check = details?.check
  const found = ['error', 'warning'].filter(word => check?.[`${word}s`])
  const checks = found.map(word => plural(check[`${word}s`], word)).join(', ')
  // GitHub shows the findings on their lines there.
  if (found.length)
    lines.push(
      `<a href="${pr.html_url}/files"><img src="${ASSETS}/${found[0]}s.svg" alt="${checks}: show in changes" width="100%"></a>`,
      ''
    )

  const say = {
    approval: 'Someone with write access has to approve the workflow run.',
    cancelled: 'Rerun the workflow to get a build.',
    expired: 'Rerun the workflow to get new files.',
    merged: `You can delete the “PR ${pr.number}” packs from Minecraft.`,
    closed: `You can delete the “PR ${pr.number}” packs from Minecraft.`,
    failed: previews.length
      ? 'These files were built before the workflow failed. They may not work.'
      : check?.errors
        ? undefined
        : 'No files were built. The logs say why.'
  }[state]
  if (say) lines.push(say, '')

  if (previews.length && fork)
    lines.push(
      '> [!WARNING]',
      '> This build is from a fork. Only install it if you trust the changes.',
      ''
    )
  const tiles = downloadCards(previews, links)
  const hosted =
    state === 'ready' && previews.length
      ? phoneLink({ snapshot, links, fork, isPrivate })
      : undefined
  const phone = hosted ?? page
  if (phone) tiles.push({ art: 'phone', link: phone, title: 'Phone', note: 'QR codes' })
  if (visuals)
    tiles.push({
      art: 'visuals',
      link: visuals.link,
      title: 'Before and after',
      note: visualNote(visuals.counts)
    })
  if (tiles.length) lines.push(...gallery(tiles))
  if (previews.length) {
    lines.push(access({ direct, isPrivate, previews }), '')
    lines.push(...fold('How to install', install(previews, hosted && page)))
  }
  lines.push(...changed(details?.changes), ...sizes(previews, details))
  lines.push([commit, logs].filter(Boolean).join(' · '))
  return lines.join('\n').trimEnd()
}

/** Who can download, and for how long. */
function access({ direct, isPrivate, previews }) {
  // Whoever reads a private repository's comment has access to its files too.
  const login = 'You need to be logged in to GitHub to download these files.'
  if (direct) return isPrivate ? login : 'You can download these files without a GitHub account.'
  const expires = previews
    .map(preview => preview.expires)
    .filter(Boolean)
    .sort()[0]
  return `${login}${expires ? ` They expire on ${day(expires)}.` : ''}`
}

const DEVICES = [
  ['Android', 'Open the downloaded file and choose Minecraft.'],
  [
    'iPhone, iPad',
    'Download in Safari, tap the file in the Files app, then share it to Minecraft.'
  ],
  ['Windows', 'Double-click the downloaded file.']
]

function install(previews, offline) {
  const formats = [...new Set(previews.map(preview => formatOf(preview.name)))]
  return [
    ...(offline ? [`[Download the offline QR page](${offline})`, ''] : []),
    ...DEVICES.map(([device, steps]) => `- **${device}:** ${steps}`),
    '',
    'Then turn on the packs in a world’s settings.',
    '',
    ...formats.map(format => `- **${NAMES[format]}:** ${EFFECTS[format]}`),
    `- **Still the old version?** Close Minecraft and import the file again. [Guide](${GUIDE})`
  ]
}

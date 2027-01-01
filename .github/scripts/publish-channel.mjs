#!/usr/bin/env node
/**
 * Point a prerelease update channel at a published release. Each channel keeps
 * its `latest.json` on a rolling `channel-<name>` prerelease so updaters have
 * one fixed URL; that release holds no installers. CI-only: requires `gh`.
 */
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { ROOT, run } from './commands.mjs'
import { main } from './performance.mjs'

export const CHANNEL_MARKER = 'Built from commit '

export function channelNotes(channel, tag, commit, data) {
  return [
    `Update manifest for the ${channel} channel, currently ${tag}.`,
    `Download installers from the ${tag} release; this release only serves \`latest.json\`.`,
    '',
    `${CHANNEL_MARKER}${commit} with data commit ${data}.`
  ].join('\n')
}

/** Prerelease tags of one channel beyond the newest `keep`, given tags newest first. */
export function prunedTags(tags, channel, keep) {
  return tags.filter(tag => tag.includes(`-${channel}.`)).slice(keep)
}

await main(import.meta.main, async () => {
  const { values } = parseArgs({
    options: {
      channel: { type: 'string' },
      tag: { type: 'string' },
      directory: { type: 'string', default: join(ROOT, 'dist') },
      repository: { type: 'string', default: process.env.GITHUB_REPOSITORY ?? 'salplabs/salp' },
      commit: { type: 'string', default: process.env.GITHUB_SHA },
      data: { type: 'string' },
      keep: { type: 'string' }
    }
  })
  if (!['beta', 'nightly'].includes(values.channel))
    throw new Error('--channel must be beta or nightly')
  if (!values.tag || !values.commit || !values.data)
    throw new Error('--tag, --commit and --data are required')
  const gh = (...args) =>
    run('gh', [...args, '--repo', values.repository], { stdio: 'pipe', encoding: 'utf8' })
  publishChannel(values, gh)
})

export function publishChannel(values, gh) {
  const release = `channel-${values.channel}`
  const notes = channelNotes(values.channel, values.tag, values.commit, values.data)
  try {
    gh('release', 'view', release, '--json', 'tagName')
  } catch {
    gh(
      'release',
      'create',
      release,
      '--prerelease',
      '--latest=false',
      '--target',
      values.commit,
      '--title',
      `${values.channel[0].toUpperCase()}${values.channel.slice(1)} update channel`,
      '--notes',
      'Waiting for the first update manifest.'
    )
  }
  gh('release', 'upload', release, join(values.directory, 'latest.json'), '--clobber')
  gh('release', 'edit', release, '--notes', notes)
  if (values.keep) {
    const tags = gh('release', 'list', '--limit', '200', '--json', 'tagName', '-q', '.[].tagName')
      .stdout.split('\n')
      .filter(Boolean)
    for (const tag of prunedTags(tags, values.channel, Number(values.keep)))
      gh('release', 'delete', tag, '--cleanup-tag', '--yes')
  }
  console.log(`${release} → ${values.tag}`)
}

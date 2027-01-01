#!/usr/bin/env node
/** Publish a built package to npm, unless an earlier run already did. */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { isMain, run } from './commands.mjs'
import { checkTag, isLatest, releaseChannel, remoteTags } from './release.mjs'

/** What `npm install` gives people who ask for no version has to stay the newest stable release. */
export function distTag(tag, tags) {
  const channel = releaseChannel(tag)
  if (channel === 'nightly') throw new Error('Nightly builds are not published to npm')
  if (channel === 'beta') return 'beta'
  return isLatest(tag, tags) ? 'latest' : `release-${tag.slice(1).split('.', 2).join('.')}`
}

/** npm answers 404 for a version it doesn't have. Any other error must not count as that. */
export async function isPublished(name, version, request = fetch) {
  const { ok, status } = await request(`https://registry.npmjs.org/${name}/${version}`)
  if (!ok && status !== 404) throw new Error(`npm answered ${status} for ${name} ${version}`)
  return ok
}

if (isMain(import.meta.url)) {
  try {
    const { values } = parseArgs({
      options: {
        directory: { type: 'string' },
        tag: { type: 'string', default: process.env.GITHUB_REF_NAME }
      }
    })
    if (!values.directory)
      throw new Error(
        'Usage: node .github/scripts/publish-npm.mjs --directory PACKAGE --tag vVERSION'
      )
    const version = checkTag(values.tag)
    const directory = resolve(values.directory)
    const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
    if (manifest.version !== version)
      throw new Error(`${manifest.name} is ${manifest.version}, not ${version}`)
    if (await isPublished(manifest.name, version))
      console.log(`${manifest.name} ${version} is published`)
    else
      run('npm', ['publish', '--access', 'public', '--tag', distTag(values.tag, remoteTags())], {
        cwd: directory
      })
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

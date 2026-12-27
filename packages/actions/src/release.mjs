/** An opt-in job after the read-only build. Only download artifacts by ID from this run. */
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { downloadedFiles, uploadAssets } from './assets.mjs'
import { github, input, setOutput } from './lib.mjs'
import { MINECRAFT_FILE } from './minecraft.mjs'
import { MAX_FILES } from './report.mjs'

export function selection(env) {
  const match = /^refs\/tags\/(v(\d+)\.(\d+)\.(\d+))$/.exec(env.GITHUB_REF)
  if (
    env.GITHUB_EVENT_NAME !== 'push' ||
    env.SALP_TAG_DELETED === 'true' ||
    !match ||
    match.slice(2).some(n => Number(n) > 65535)
  )
    throw new Error('Expected a version tag push such as v1.2.3')
  const exports = JSON.parse(input('exports', env))
  if (!Array.isArray(exports) || !exports.length || exports.length > MAX_FILES)
    throw new Error('Pass the exports output of a successful Salp build')
  const names = new Set()
  const ids = new Set()
  for (const { file, id } of exports) {
    if (
      typeof file !== 'string' ||
      !MINECRAFT_FILE.test(file) ||
      (typeof id !== 'string' && !Number.isSafeInteger(id)) ||
      !/^[1-9]\d*$/.test(String(id)) ||
      !Number.isSafeInteger(Number(id)) ||
      names.has(file) ||
      ids.has(String(id))
    )
      throw new Error('Invalid or duplicate Minecraft export')
    names.add(file)
    ids.add(String(id))
  }
  return { tag: match[1], names: [...names], ids: [...ids].join(',') }
}

export async function attach(api, env) {
  const { tag, names } = selection(env)
  const files = downloadedFiles(input('directory', env), names)
  if (files.size !== names.length) throw new Error('Missing Minecraft downloads')
  const repo = env.GITHUB_REPOSITORY
  const root = `/repos/${repo}`
  // The releases list also includes unpublished drafts for this token.
  const matches = (await api.paginate(`${root}/releases`)).filter(r => r.tag_name === tag)
  if (matches.length > 1) throw new Error(`Multiple releases for ${tag}`)
  let release = matches[0]
  if (release) {
    const assets = await api.paginate(`${root}/releases/${release.id}/assets`)
    for (const asset of assets) {
      const file = files.get(asset.name)
      if (!file) continue
      const digest = 'sha256:' + createHash('sha256').update(readFileSync(file)).digest('hex')
      if (asset.digest !== digest) throw new Error(`Refusing to overwrite ${asset.name} on ${tag}`)
      files.delete(asset.name)
    }
    if (files.size && release.immutable) throw new Error(`Release ${tag} is immutable`)
  }
  // Resolve the full tag ref (including annotated tags) again before writing.
  const commit = await api.get(`${root}/commits/tags/${tag}`)
  if (!env.GITHUB_SHA || commit.sha !== env.GITHUB_SHA)
    throw new Error(`Tag ${tag} moved since the build`)
  release ??= await api.request('POST', `${root}/releases`, { tag_name: tag, draft: true })
  await uploadAssets(api, repo, release, files)
  console.log(`Release ${tag}: ${release.html_url}`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (process.argv[2] === 'select') {
    const { ids } = selection(process.env)
    setOutput('ids', ids)
    setOutput('directory', mkdtempSync(join(process.env.RUNNER_TEMP, 'salp-release-')))
  } else if (process.argv[2] === 'attach') {
    await attach(github({ token: input('token') }), process.env)
  } else throw new Error('Unknown release step')
}

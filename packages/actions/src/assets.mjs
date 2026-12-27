import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const MAX_ASSET = 1024 * 1024 * 1024

/** Downloaded files, matched exactly to the artifact names that were asked for. */
export function downloadedFiles(directory, names) {
  const wanted = new Set(names)
  const found = new Map()
  const visit = (path, depth) => {
    for (const name of readdirSync(path)) {
      const child = join(path, name)
      const stat = lstatSync(child)
      if (stat.isSymbolicLink()) throw new Error(`Unexpected link in downloaded previews: ${name}`)
      if (stat.isDirectory() && depth < 2) visit(child, depth + 1)
      else if (stat.isFile() && wanted.has(name)) {
        if (found.has(name)) throw new Error(`Duplicate downloaded preview ${name}`)
        if (stat.size > MAX_ASSET) throw new Error(`${name} is too large to publish`)
        found.set(name, child)
      }
    }
  }
  if (existsSync(directory)) visit(directory, 0)
  return found
}

export async function uploadAssets(
  api,
  repo,
  release,
  files,
  uploads = 'https://uploads.github.com'
) {
  const links = {}
  for (const [name, path] of files) {
    const asset = await api.request(
      'POST',
      `${uploads}/repos/${repo}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`,
      readFileSync(path),
      { 'content-type': 'application/octet-stream' }
    )
    // GitHub may rename a file, and links are looked up by the artifact's name.
    links[name] = asset.browser_download_url
  }
  return links
}

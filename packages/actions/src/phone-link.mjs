import { MINECRAFT_FILE } from './minecraft.mjs'

const BASE = 'https://preview.salp.app/phone'
const MAX_HASH = 3800
const positive = value => Number.isSafeInteger(value) && value > 0

/** Only stable GitHub IDs and export metadata. Never include a token or signed URL. */
export function phoneLink({ snapshot, links = {}, fork, isPrivate }) {
  const { pr, run, previews } = snapshot
  const files = previews.map(({ id, name, bytes }) => [id, name, bytes])
  const data = [
    pr.base.repo.full_name,
    pr.number,
    pr.head.sha.slice(0, 7),
    run.id,
    !!fork,
    isPrivate !== false,
    previews.every(file => !!links[file.name]),
    files
  ]
  const hash = '#1.' + Buffer.from(JSON.stringify(data)).toString('base64url')
  // Only link the hosted page if it can reproduce the exact destinations.
  const parsed = readPhoneLink(hash)
  if (
    !parsed ||
    previews.some(
      ({ name, url }, i) =>
        (links[name] ?? url) !== (parsed.links[name] ?? parsed.snapshot.previews[i].url)
    )
  )
    return
  return BASE + hash
}

/** Fragments can be authored by anyone. Construct every destination here. */
export function readPhoneLink(hash) {
  if (hash.length > MAX_HASH || !/^#1\.[a-zA-Z0-9_-]+$/.test(hash)) return
  try {
    const binary = atob(hash.slice(3).replaceAll('-', '+').replaceAll('_', '/'))
    const text = new TextDecoder('utf-8', { fatal: true }).decode(
      Uint8Array.from(binary, c => c.charCodeAt(0))
    )
    const [repo, number, sha, run, fork, isPrivate, direct, files] = JSON.parse(text)
    if (
      typeof repo !== 'string' ||
      !/^[a-zA-Z0-9-]{1,39}\/[a-zA-Z0-9_.-]{1,100}$/.test(repo) ||
      /\/\.{1,2}$/.test(repo) ||
      !positive(number) ||
      !positive(run) ||
      typeof sha !== 'string' ||
      !/^[a-f0-9]{7}$/.test(sha) ||
      ![fork, isPrivate, direct].every(flag => typeof flag === 'boolean') ||
      (fork && direct) ||
      !Array.isArray(files) ||
      !files.length ||
      files.length > 12
    )
      return
    const base = `https://github.com/${repo}`
    const pr = {
      number,
      html_url: `${base}/pull/${number}`,
      head: { sha },
      base: { repo: { full_name: repo } }
    }
    const links = {}
    const previews = []
    for (const [id, name, bytes] of files) {
      if (
        !positive(id) ||
        typeof name !== 'string' ||
        !MINECRAFT_FILE.test(name) ||
        !Number.isSafeInteger(bytes) ||
        bytes < 0 ||
        previews.some(f => f.id === id || f.name === name)
      )
        return
      if (direct)
        links[name] = `${base}/releases/download/salp-pr-${number}/${encodeURIComponent(name)}`
      previews.push({ id, name, bytes, url: `${base}/actions/runs/${run}/artifacts/${id}` })
    }
    return { snapshot: { pr, previews }, links, fork, isPrivate }
  } catch {
    return undefined
  }
}

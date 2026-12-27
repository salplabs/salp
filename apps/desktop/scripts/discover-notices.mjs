/** Build-time upstream discovery with an ignored, reusable cache. */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { sha256, noticeName, fullLicenseText } from './license-notices.mjs'

const cacheDirs = new Map()
/**
 * Entries are pinned to commits/versions and verified on read, so every worktree of a
 * checkout shares the main checkout's cache instead of re-fetching from rate-limited APIs.
 */
export function legalCacheDir(root) {
  if (process.env.SALP_LICENSES_CACHE) return resolve(process.env.SALP_LICENSES_CACHE)
  let dir = cacheDirs.get(root)
  if (dir) return dir
  let checkout = root
  try {
    const common = execFileSync(
      'git',
      ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim()
    if (basename(common) === '.git') checkout = dirname(common)
  } catch {
    // Source archives without git keep a checkout-local cache.
  }
  dir = join(checkout, 'target/legal/cache')
  cacheDirs.set(root, dir)
  return dir
}

export function cachedText(root, url, cacheKey = '') {
  const path = join(legalCacheDir(root), sha256(url + cacheKey) + '.json')
  if (existsSync(path)) {
    const cached = JSON.parse(readFileSync(path, 'utf8'))
    if (cached.url !== url || cached.sha256 !== sha256(cached.text))
      throw new Error(`Changed cached license: ${url}`)
    return cached.text
  }
  if (process.env.SALP_LICENSES_OFFLINE === '1')
    throw new Error(`License cache miss while offline: ${url}`)
  const text = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      [
        'const url = process.argv[1];',
        'const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;',
        "const headers = token && new URL(url).host === 'api.github.com' ? { authorization: `Bearer ${token}` } : {};",
        'const response = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });',
        "const hint = (response.status === 403 || response.status === 429) && !token ? ' (rate limited; set GITHUB_TOKEN or GH_TOKEN)' : '';",
        'if (!response.ok) throw new Error(`HTTP ${response.status}: ${url}${hint}`);',
        'process.stdout.write(await response.text());'
      ].join(' '),
      url
    ],
    {
      encoding: 'utf8',
      timeout: 35000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe']
    }
  )
  if (!text.trim() || Buffer.byteLength(text) > 2 * 1024 * 1024)
    throw new Error(`Invalid upstream license: ${url}`)
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify({ url, text, sha256: sha256(text) }))
  renameSync(temporary, path)
  return text
}

export function githubNotices(root, repository, revision, cacheKey = '') {
  const repo = repository
    ?.replace(/^git\+/, '')
    .replace(/^git:\/\//, 'https://')
    .match(/github\.com[/:]([^/]+\/[^/#?]+)/)?.[1]
    ?.replace(/\.git$/, '')
  if (!repo) throw new Error(`Cannot discover upstream notices for ${repository}`)
  const commit = /^[a-f0-9]{40}$/.test(revision ?? '')
    ? revision
    : JSON.parse(
        cachedText(
          root,
          `https://api.github.com/repos/${repo}/commits/${revision || 'HEAD'}`,
          cacheKey
        )
      ).sha
  const tree = JSON.parse(
    cachedText(root, `https://api.github.com/repos/${repo}/git/trees/${commit}`)
  )
  const notices = []
  const entries = [...(tree.tree ?? [])]
  for (const directory of entries.filter(
    file => file.type === 'tree' && /^(?:licenses?|notices?)$/i.test(file.path)
  )) {
    const nested = JSON.parse(
      cachedText(root, `https://api.github.com/repos/${repo}/git/trees/${directory.sha}`)
    )
    entries.push(
      ...nested.tree
        .filter(file => file.type === 'blob')
        .map(file => ({ ...file, path: `${directory.path}/${file.path}` }))
    )
  }
  for (const file of entries) {
    if (file.type !== 'blob' || !noticeName.test(file.path.split('/').pop())) continue
    const source = `https://raw.githubusercontent.com/${repo}/${commit}/${file.path}`
    const text = cachedText(root, source)
    notices.push({
      name: file.path,
      text,
      source,
      sha256: sha256(text),
      full: fullLicenseText(file.path.split('/').pop(), text)
    })
  }
  return notices
}

export function npmNotices(root, metadata) {
  // Registry gitHead ties omitted package notices to the published source revision.
  const release = JSON.parse(
    cachedText(root, `https://registry.npmjs.org/${metadata.name}/${metadata.version}`)
  )
  return githubNotices(
    root,
    typeof release.repository === 'string' ? release.repository : release.repository?.url,
    release.gitHead
  )
}

export function declaredNotices(root, pkg) {
  const expression = pkg.license?.replace(/[()]/g, '').replaceAll('/', ' OR ').trim()
  const term = '[A-Za-z0-9.-]+(?: WITH [A-Za-z0-9.-]+)?'
  if (!expression || !new RegExp(`^${term}(?: (?:OR|AND) ${term})*$`).test(expression))
    throw new Error(`Cannot discover full license terms for ${pkg.name}@${pkg.version}`)
  // Include every declared alternative and exception, and preserve the
  // publisher's manifest declarations. SPDX publishes exception texts beside
  // license texts.
  const ids = expression.split(/ (?:OR|AND|WITH) /)
  const result = [...new Set(ids)].map(id => {
    const source = `https://raw.githubusercontent.com/spdx/license-list-data/v3.27.0/text/${id}.txt`
    const text = cachedText(root, source)
    return { name: `LICENSE-${id}.txt`, text, source, sha256: sha256(text), full: true }
  })
  const text =
    `${pkg.name}@${pkg.version}\nSource: ${pkg.repository ?? pkg.source}\nDeclared license: ${pkg.license}\nDeclared authors: ${(pkg.authors ?? []).join(', ')}\n\n` +
    readFileSync(pkg.manifest_path, 'utf8')
  result.push({
    name: 'MANIFEST-NOTICE.txt',
    text,
    source: pkg.source,
    sha256: sha256(text),
    full: false
  })
  return result
}

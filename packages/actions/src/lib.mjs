/** Shared helpers for the Salp GitHub Actions. No dependencies: the actions run
 * straight from source on any runner with Node, without a build or install. */
import { appendFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

export const RELEASES = 'salplabs/salp'

/** Release asset names, as `.github/scripts/package-cli.mjs` publishes them. */
export const PLATFORMS = {
  'darwin-arm64': 'darwin-aarch64',
  'darwin-x64': 'darwin-x86_64',
  'linux-x64': 'linux-x86_64',
  'win32-x64': 'windows-x86_64'
}

export function input(name, env = process.env) {
  return (env[`INPUT_${name.replace(/[ -]/g, '_').toUpperCase()}`] ?? '').trim()
}

/** Append `name=value` to a GitHub file command, safe for multi-line values. */
export function command(file, name, value, env = process.env) {
  const path = env[file]
  if (!path) return
  const text = String(value)
  if (!text.includes('\n')) return appendFileSync(path, `${name}=${text}\n`)
  const delimiter = `salp_${randomUUID()}`
  appendFileSync(path, `${name}<<${delimiter}\n${text}\n${delimiter}\n`)
}

export const setOutput = (name, value, env) => command('GITHUB_OUTPUT', name, value, env)

/** An exact version, or `latest` when none is given. */
export function normalizeVersion(value) {
  const text = String(value ?? '').trim() || 'latest'
  if (text === 'latest') return text
  const version = text.replace(/^v/, '')
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version))
    throw new Error(
      `Salp version must be an exact version such as 0.15.0 or "latest", not "${value}"`
    )
  return version
}

/** Minimal GitHub REST client over fetch. */
export function github({ token, api = 'https://api.github.com', fetch = globalThis.fetch }) {
  const request = async (method, path, body, headers = {}) => {
    const response = await fetch(path.startsWith('http') ? path : `${api}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'salp-actions',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body && !(body instanceof Uint8Array) ? { 'content-type': 'application/json' } : {}),
        ...headers
      },
      body:
        body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body)
    })
    if (response.status === 204) return undefined
    const text = await response.text()
    if (!response.ok) {
      const error = new Error(
        `GitHub API ${method} ${path} failed with ${response.status}: ${text.slice(0, 300)}`
      )
      error.status = response.status
      throw error
    }
    return text ? JSON.parse(text) : undefined
  }
  return {
    request,
    get: path => request('GET', path),
    async paginate(path, key) {
      const items = []
      for (let page = 1; page <= 50; page++) {
        const separator = path.includes('?') ? '&' : '?'
        const data = await request('GET', `${path}${separator}per_page=100&page=${page}`)
        const batch = key ? data[key] : data
        items.push(...batch)
        if (batch.length < 100) break
      }
      return items
    }
  }
}

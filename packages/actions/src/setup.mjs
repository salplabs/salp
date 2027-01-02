/** Install a released Salp CLI: checksum-verified and cached per runner. */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PLATFORMS, RELEASES, github, input, normalizeVersion, setOutput } from './lib.mjs'

const MAX_ARCHIVE = 1024 * 1024 * 1024

export function platform(system = process.platform, arch = process.arch) {
  const name = PLATFORMS[`${system}-${arch}`]
  if (!name) throw new Error(`Salp does not publish a CLI for ${system}-${arch}`)
  return name
}

/** The SHA-256 a `SHA256SUMS` file lists for exactly this asset. */
export function expectedChecksum(sums, asset) {
  const matches = sums
    .split(/\r?\n/)
    .map(line => line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/))
    .filter(match => match && match[2] === asset)
  if (matches.length !== 1) throw new Error(`SHA256SUMS does not list ${asset} exactly once`)
  return matches[0][1].toLowerCase()
}

async function download(url, token, fetch) {
  const response = await fetch(url, {
    headers: {
      'user-agent': 'salp-actions',
      ...(token && new URL(url).hostname === 'github.com'
        ? { authorization: `Bearer ${token}` }
        : {})
    },
    redirect: 'follow'
  })
  if (!response.ok) throw new Error(`Downloading ${url} failed with ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.length > MAX_ARCHIVE) throw new Error(`${url} is larger than expected`)
  return bytes
}

/** The latest stable version, or the newest alpha, beta or release candidate until there is one. */
async function latestVersion({ token, repository, fetch }) {
  const { get } = github({ token, fetch })
  const release = await get(`/repos/${repository}/releases/latest`).catch(error => {
    if (error.status !== 404) throw error
  })
  if (release) return normalizeVersion(release.tag_name)
  const manifest = await download(
    `https://github.com/${repository}/releases/download/channel-beta/latest.json`,
    token,
    fetch
  )
  return normalizeVersion(JSON.parse(new TextDecoder().decode(manifest)).version)
}

export async function install({
  version,
  repository = RELEASES,
  token,
  toolCache = process.env.RUNNER_TOOL_CACHE || join(tmpdir(), 'salp-tools'),
  fetch = globalThis.fetch,
  system = process.platform,
  arch = process.arch,
  run = execFileSync
}) {
  const target = platform(system, arch)
  if (version === 'latest') {
    version = await latestVersion({ token, repository, fetch })
  }
  const binary = system === 'win32' ? 'salp.exe' : 'salp'
  const directory = join(toolCache, 'salp', version, target)
  const marker = join(directory, '.complete')
  if (existsSync(marker))
    return { version, directory, binary: join(directory, binary), cached: true }

  const base = `https://github.com/${repository}/releases/download/v${version}`
  const asset = `salp-${target}.tar.gz`
  const [archive, sums] = await Promise.all([
    download(`${base}/${asset}`, token, fetch),
    download(`${base}/SHA256SUMS`, token, fetch)
  ])
  const actual = createHash('sha256').update(archive).digest('hex')
  if (actual !== expectedChecksum(new TextDecoder().decode(sums), asset))
    throw new Error(`Checksum verification failed for ${asset}`)

  const stage = mkdtempSync(join(tmpdir(), 'salp-setup-'))
  try {
    writeFileSync(join(stage, asset), archive)
    const files = join(stage, 'files')
    mkdirSync(files)
    // Relative paths: GNU tar from Git for Windows reads `C:\…` as a remote host.
    run('tar', ['-xzf', asset, '-C', 'files'], { cwd: stage })
    const names = readdirSync(files)
    for (const name of [binary, 'LICENSE'])
      if (!names.includes(name)) throw new Error(`The release archive is missing ${name}`)
    if (names.filter(name => /^salp-bedrock-.*\.bin$/.test(name)).length !== 1)
      throw new Error('The release archive is missing its Bedrock resource')
    for (const name of names)
      if (!statSync(join(files, name)).isFile()) throw new Error(`Unexpected archive entry ${name}`)
    rmSync(directory, { recursive: true, force: true })
    mkdirSync(dirname(directory), { recursive: true })
    cpSync(files, directory, { recursive: true })
    const env = { ...process.env }
    delete env.SALP_BEDROCK_DATA
    run(join(directory, binary), ['check-data'], { env, stdio: 'inherit' })
    writeFileSync(marker, `${version}\n`)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
  return { version, directory, binary: join(directory, binary), cached: false }
}

async function main(env = process.env) {
  const workingDirectory = resolve(
    env.GITHUB_WORKSPACE || '.',
    input('working-directory', env) || '.'
  )
  const cliPath = input('cli-path', env)
  let result
  if (cliPath) {
    const binary = resolve(workingDirectory, cliPath)
    if (!existsSync(binary)) throw new Error(`cli-path ${binary} does not exist`)
    const version = execFileSync(binary, ['--version'], { encoding: 'utf8' })
      .trim()
      .split(/\s+/)
      .pop()
    result = { version, directory: dirname(binary), binary, cached: true }
  } else {
    const version = normalizeVersion(input('version', env))
    if (version === 'latest')
      console.log('Installing the latest Salp. Set the version input for repeatable checks.')
    result = await install({
      version,
      repository: input('repository', env) || RELEASES,
      token: input('token', env) || undefined
    })
  }
  if (env.GITHUB_PATH) writeFileSync(env.GITHUB_PATH, `${result.directory}\n`, { flag: 'a' })
  setOutput('version', result.version, env)
  setOutput('path', result.binary, env)
  setOutput('cache-hit', String(result.cached), env)
  console.log(
    `Salp ${result.version} is ready at ${basename(result.binary)} in ${result.directory}`
  )
  return result
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href)
  main().catch(error => {
    console.log(`::error title=Salp setup::${String(error.message).replaceAll('\n', '%0A')}`)
    process.exitCode = 1
  })

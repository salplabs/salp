import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { command, normalizeVersion } from '../src/lib.mjs'
import { expectedChecksum, install, platform } from '../src/setup.mjs'

const dirs = []
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'salp-action-'))
  dirs.push(dir)
  return dir
}
afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })))

describe('versions and platforms', () => {
  it('takes exact versions and defaults to the latest', () => {
    expect(normalizeVersion('v0.15.0')).toBe('0.15.0')
    expect(normalizeVersion('0.15.0-beta.1')).toBe('0.15.0-beta.1')
    expect(normalizeVersion('')).toBe('latest')
    expect(normalizeVersion('latest')).toBe('latest')
    expect(() => normalizeVersion('0.15')).toThrow(/exact version/)
  })

  it('maps runners to published platforms', () => {
    expect(platform('linux', 'x64')).toBe('linux-x86_64')
    expect(platform('darwin', 'arm64')).toBe('darwin-aarch64')
    expect(platform('win32', 'x64')).toBe('windows-x86_64')
    expect(() => platform('linux', 'arm64')).toThrow(/does not publish/)
    expect(() => platform('darwin', 'x64')).toThrow(/does not publish/)
  })

  it('reads exactly one checksum for the asset', () => {
    const sum = 'a'.repeat(64)
    expect(
      expectedChecksum(
        `${sum}  salp-linux-x86_64.tar.gz\n${'b'.repeat(64)}  other\n`,
        'salp-linux-x86_64.tar.gz'
      )
    ).toBe(sum)
    expect(() =>
      expectedChecksum(`${sum}  salp-linux-x86_64.tar.gz.sig\n`, 'salp-linux-x86_64.tar.gz')
    ).toThrow()
    expect(() => expectedChecksum(`${sum}  x\n${sum}  x\n`, 'x')).toThrow()
  })

  it('writes multi-line outputs with a delimiter', () => {
    const file = join(temp(), 'output')
    writeFileSync(file, '')
    command('GITHUB_OUTPUT', 'one', 'value', { GITHUB_OUTPUT: file })
    command('GITHUB_OUTPUT', 'two', 'a\nb', { GITHUB_OUTPUT: file })
    const text = readFileSync(file, 'utf8')
    expect(text.startsWith('one=value\ntwo<<salp_')).toBe(true)
    expect(text).toContain('\na\nb\n')
  })
})

describe('install', () => {
  const archive = new TextEncoder().encode('archive-bytes')
  const digest = createHash('sha256').update(archive).digest('hex')
  const fetcher =
    (sums, requests = []) =>
    async url => {
      requests.push(url)
      if (url.endsWith('/releases/latest'))
        return new Response(JSON.stringify({ tag_name: 'v0.15.0' }), { status: 200 })
      if (url.endsWith('SHA256SUMS')) return new Response(sums, { status: 200 })
      if (url.endsWith('.tar.gz')) return new Response(archive, { status: 200 })
      return new Response('', { status: 404 })
    }
  const extract =
    (names, calls = []) =>
    (file, args, options) => {
      calls.push([file, args, options])
      if (file === 'tar') {
        expect(args).toEqual(['-xzf', expect.stringMatching(/^salp-.*\.tar\.gz$/), '-C', 'files'])
        for (const name of names) writeFileSync(join(options.cwd, args[3], name), name)
      }
    }

  it('verifies, installs, checks data and reuses the cached version', async () => {
    const toolCache = temp()
    const requests = []
    const calls = []
    const options = {
      version: 'latest',
      toolCache,
      fetch: fetcher(`${digest}  salp-linux-x86_64.tar.gz\n`, requests),
      system: 'linux',
      arch: 'x64',
      run: extract(['salp', 'LICENSE', 'salp-bedrock-0.15.0.bin'], calls)
    }
    const first = await install(options)
    expect(first).toMatchObject({ version: '0.15.0', cached: false })
    expect(requests).toContain(
      'https://github.com/salplabs/salp/releases/download/v0.15.0/salp-linux-x86_64.tar.gz'
    )
    expect(calls.at(-1)[1]).toEqual(['check-data'])
    expect(existsSync(join(first.directory, '.complete'))).toBe(true)
    const second = await install({ ...options, version: '0.15.0' })
    expect(second.cached).toBe(true)
  })

  it('installs the newest prerelease until there is a stable release', async () => {
    const files = fetcher(`${digest}  salp-linux-x86_64.tar.gz\n`)
    const options = {
      version: 'latest',
      toolCache: temp(),
      system: 'linux',
      arch: 'x64',
      run: extract(['salp', 'LICENSE', 'salp-bedrock-0.2.0-beta.3.bin'])
    }
    const answer = status => async url => {
      if (url.endsWith('/releases/latest')) return new Response('', { status })
      if (url.endsWith('/channel-beta/latest.json'))
        return Response.json({ version: '0.2.0-beta.3' })
      return files(url)
    }
    expect(await install({ ...options, fetch: answer(404) })).toMatchObject({
      version: '0.2.0-beta.3'
    })
    // Another error says nothing about whether there is a stable release.
    await expect(install({ ...options, fetch: answer(403) })).rejects.toThrow(/403/)
  })

  it('refuses a mismatched checksum or an incomplete archive', async () => {
    const base = { version: '0.15.0', system: 'linux', arch: 'x64' }
    await expect(
      install({
        ...base,
        toolCache: temp(),
        fetch: fetcher(`${'0'.repeat(64)}  salp-linux-x86_64.tar.gz\n`),
        run: extract(['salp', 'LICENSE', 'salp-bedrock-0.15.0.bin'])
      })
    ).rejects.toThrow(/Checksum/)
    const toolCache = temp()
    await expect(
      install({
        ...base,
        toolCache,
        fetch: fetcher(`${digest}  salp-linux-x86_64.tar.gz\n`),
        run: extract(['salp', 'LICENSE'])
      })
    ).rejects.toThrow(/Bedrock resource/)
    expect(existsSync(join(toolCache, 'salp', '0.15.0'))).toBe(false)
  })
})

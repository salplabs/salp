import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished, test } from 'vite-plus/test'
import { fetchCrates, fetchForCi } from './fetch-crates.mjs'

/** What Git reads in the environment that Cargo gets. */
function setting(name, env) {
  return execFileSync('git', ['config', '--get', name], { env, encoding: 'utf8' }).trim()
}

function home() {
  const folder = mkdtempSync(join(tmpdir(), 'salp-home-'))
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }))
  return { PATH: process.env.PATH, HOME: folder, USERPROFILE: folder, GIT_CONFIG_NOSYSTEM: '1' }
}

test('Windows checks out crates with long paths and leaves the Git settings alone', () => {
  const env = home()
  let folder
  fetchCrates({
    platform: 'win32',
    env,
    runner: (command, args, options) => {
      folder = options.env.XDG_CONFIG_HOME
      assert.deepEqual([command, ...args], ['cargo', 'fetch', '--locked', '--target', 'host-tuple'])
      assert.equal(setting('core.longpaths', options.env), 'true')
    }
  })
  assert.equal(existsSync(folder), false)
  assert.throws(() => setting('core.longpaths', { ...env, XDG_CONFIG_HOME: '' }))
})

test('the private Git settings keep a proxy that the user configured', () => {
  const env = { ...home(), APPDATA: mkdtempSync(join(tmpdir(), 'salp-appdata-')) }
  onTestFinished(() => rmSync(env.APPDATA, { recursive: true, force: true }))
  mkdirSync(join(env.APPDATA, 'git'))
  writeFileSync(join(env.APPDATA, 'git/config'), '[http]\n\tproxy = http://localhost:8080\n')
  fetchCrates({
    platform: 'win32',
    env,
    runner: (_command, _args, options) => {
      assert.equal(setting('http.proxy', options.env), 'http://localhost:8080')
      assert.equal(setting('core.longpaths', options.env), 'true')
    }
  })
})

test('a failed download removes the private settings and stops the build', () => {
  const failure = new Error('offline')
  let folder
  assert.throws(
    () =>
      fetchCrates({
        platform: 'win32',
        env: home(),
        runner: (_command, _args, options) => {
          folder = options.env.XDG_CONFIG_HOME
          throw failure
        }
      }),
    error => error === failure
  )
  assert.equal(existsSync(folder), false)
})

test('other systems need no extra step', () => {
  fetchCrates({ platform: 'darwin', runner: () => assert.fail('must not run Cargo') })
})

test('CI downloads the crates of every target and waits for GitHub to come back', () => {
  for (const platform of ['darwin', 'win32']) {
    const calls = []
    const waits = []
    fetchForCi({
      platform,
      env: home(),
      wait: seconds => waits.push(seconds),
      runner: (command, args) => {
        calls.push([command, ...args].join(' '))
        if (calls.length < 3) throw new Error('offline')
      }
    })
    assert.deepEqual(calls, Array(3).fill('cargo fetch --locked'))
    assert.deepEqual(waits, [10, 20])
  }
  const failure = new Error('offline')
  const runner = () => {
    throw failure
  }
  assert.throws(
    () => fetchForCi({ platform: 'linux', wait: () => {}, runner }),
    error => error === failure
  )
})

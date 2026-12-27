import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Deterministic regular-file inventory; directory symlinks are not traversed. */
export const files = root =>
  readdirSync(resolve(root), { withFileTypes: true })
    .flatMap(entry => {
      const path = join(resolve(root), entry.name)
      return entry.isDirectory() ? files(path) : entry.isFile() ? [path] : []
    })
    .sort()

export const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex')
export function writeJson(path, value) {
  mkdirSync(dirname(resolve(path)), { recursive: true })
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
}
export function required(values, ...keys) {
  for (const key of keys) if (!values[key]) throw new Error(`Missing --${key}`)
  return values
}
export function main(meta, action, { errorExitCode = 1 } = {}) {
  if (process.argv[1] && meta === pathToFileURL(resolve(process.argv[1])).href) {
    Promise.resolve()
      .then(action)
      .catch(error => {
        console.error(error.message)
        process.exitCode = error.exitCode ?? errorExitCode
      })
  }
}
export async function stopChild(child, graceMs = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise(resolve => {
    const timer = setTimeout(() => child.kill('SIGKILL'), graceMs)
    child.once('close', () => {
      clearTimeout(timer)
      resolve()
    })
    child.kill('SIGTERM')
  })
}
/** Capture without shell quoting or output limits; terminate children on timeout/interruption. */
export async function run(command, args = [], { check = true, timeout, ...options } = {}) {
  const spawnCommand = process.platform === 'win32' ? (await import('cross-spawn')).spawn : spawn
  return new Promise((resolve, reject) => {
    const child = spawnCommand(command, args.map(String), {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...options
    })
    let stdout = '',
      stderr = '',
      failure,
      timer
    child.stdout?.on('data', data => {
      stdout += data
    })
    child.stderr?.on('data', data => {
      stderr += data
    })
    const interrupt = signal => {
      failure = new Error(`${command} interrupted by ${signal}`)
      void stopChild(child)
    }
    const signals = ['SIGINT', 'SIGTERM'].map(signal => {
      const listener = () => interrupt(signal)
      process.once(signal, listener)
      return [signal, listener]
    })
    if (timeout)
      timer = setTimeout(() => {
        failure = new Error(`${command} timed out after ${timeout}ms`)
        void stopChild(child, 1000)
      }, timeout)
    child.once('error', error => {
      failure = error
    })
    child.once('close', (status, signal) => {
      clearTimeout(timer)
      for (const [signal, listener] of signals) process.removeListener(signal, listener)
      if (!failure && check && status !== 0)
        failure = new Error(`${command} exited ${status ?? signal}\n${stdout}\n${stderr}`)
      if (failure) reject(failure)
      else resolve({ status, signal, stdout, stderr })
    })
  })
}

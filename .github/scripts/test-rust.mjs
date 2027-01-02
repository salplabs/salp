#!/usr/bin/env node
/**
 * Test the workspace like `cargo test`, which runs one test program after another and leaves most
 * of the processor idle. This compiles all of them in one go and runs several at once. The data
 * that they read comes from the compiler of the same build, so no crate is compiled twice.
 */
import { spawn } from 'node:child_process'
import { dirname, relative } from 'node:path'
import { availableParallelism } from 'node:os'
import { ROOT, run } from './commands.mjs'
import { main } from './performance.mjs'

const DATA_COMPILER = 'package_bedrock_data'
/** Takes longest, so the others run next to it instead of waiting for it at the end. */
const LONGEST = 'salp_bedrock_catalog'

/** The programs in the JSON messages of `cargo test --no-run`. */
export function programs(messages) {
  const tests = []
  let dataCompiler
  for (const line of messages.split('\n')) {
    if (!line.startsWith('{')) continue
    const { reason, executable, profile, target, manifest_path: manifest } = JSON.parse(line)
    if (reason !== 'compiler-artifact' || !executable) continue
    if (profile.test) tests.push({ executable, name: target.name, directory: dirname(manifest) })
    else if (target.name === DATA_COMPILER) dataCompiler = executable
  }
  if (!tests.length || !dataCompiler) throw new Error('Cargo built no tests or no data compiler')
  tests.sort((a, b) => Number(b.name === LONGEST) - Number(a.name === LONGEST))
  return { tests, dataCompiler }
}

/** Run `tests`, `atOnce` at a time, and print what each wrote when it ends. Return the failed. */
export async function runTests(tests, { atOnce, log = text => process.stdout.write(text) }) {
  const queue = [...tests]
  const failed = []
  const worker = async () => {
    for (let test = queue.shift(); test; test = queue.shift()) {
      const start = performance.now()
      const output = []
      const code = await new Promise(resolve => {
        // As Cargo sets it. Some tests find their files with it.
        const env = { ...process.env, CARGO_MANIFEST_DIR: test.directory }
        const child = spawn(test.executable, test.args ?? [], { cwd: test.directory, env })
        child.stdout.on('data', data => output.push(data))
        child.stderr.on('data', data => output.push(data))
        child.on('error', error => output.push(Buffer.from(`${error.message}\n`)))
        child.on('close', resolve)
      })
      const seconds = ((performance.now() - start) / 1000).toFixed(1)
      const name = `${test.name} (${relative(ROOT, test.directory)})`
      const text = Buffer.concat(output).toString()
      if (code === 0) {
        // A test may launch its own copy of the binary. The parent reports last.
        let passed = 0
        for (const match of text.matchAll(/^test result: ok\. (\d+) passed/gm))
          passed = Number(match[1])
        log(`ok ${name}: ${passed} passed in ${seconds} s\n`)
      } else {
        failed.push(name)
        log(`FAILED ${name} after ${seconds} s, exit code ${code}\n${text}\n`)
      }
    }
  }
  await Promise.all(Array.from({ length: atOnce }, worker))
  return failed
}

await main(import.meta.main, async () => {
  // Clippy checks the examples, which have no tests and take long to build.
  const built = run(
    'cargo',
    [
      ...['test', '--workspace', '--exclude', 'salp_desktop', '--lib', '--bins', '--tests'],
      ...['--no-run', '--message-format', 'json-render-diagnostics', ...process.argv.slice(2)]
    ],
    { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }
  )
  const { tests, dataCompiler } = programs(built.stdout)
  run(dataCompiler)
  // Each program also uses several threads.
  const atOnce = Math.max(2, Math.ceil(availableParallelism() / 2))
  const failed = await runTests(tests, { atOnce })
  if (failed.length) throw new Error(`Failed tests in:\n${failed.join('\n')}`)
  console.log(`${tests.length} test programs passed.`)
})

import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'
import { programs, runTests } from './test-rust.mjs'

const artifact = (name, isTest, executable = `/target/${name}`) =>
  JSON.stringify({
    reason: 'compiler-artifact',
    target: { name },
    profile: { test: isTest },
    manifest_path: `/crates/${name}/Cargo.toml`,
    executable
  })

test('finds the test programs and the data compiler, and starts with the longest', () => {
  const messages = [
    artifact('salp_json', true),
    artifact('salp_json', false, null),
    artifact('salp', false),
    artifact('package_bedrock_data', false),
    artifact('salp_bedrock_catalog', true),
    '{"reason":"build-finished","success":true}',
    ''
  ]
  const { tests, dataCompiler } = programs(messages.join('\n'))
  assert.deepEqual(
    tests.map(({ name, directory }) => [name, directory]),
    [
      ['salp_bedrock_catalog', '/crates/salp_bedrock_catalog'],
      ['salp_json', '/crates/salp_json']
    ]
  )
  assert.equal(dataCompiler, '/target/package_bedrock_data')
  assert.throws(() => programs(messages[0]), /no data compiler/)
  assert.throws(() => programs(messages[3]), /no tests/)
})

test('runs every program, shows the output of the failed ones and names them', async () => {
  const directory = import.meta.dirname
  const program = (name, script) => ({
    name,
    directory,
    executable: process.execPath,
    args: ['-e', script]
  })
  const lines = []
  const failed = await runTests(
    [
      program('broken', 'console.log("assertion failed"); process.exit(101)'),
      program('crashed', 'process.kill(process.pid, "SIGKILL")'),
      { ...program('missing', ''), executable: '/does/not/exist' },
      program(
        'fine',
        'console.log("test result: ok. 1 passed; 0 failed"); console.log("test result: ok. 3 passed; 0 failed")'
      ),
      program('folder', 'process.exit(process.env.CARGO_MANIFEST_DIR === process.cwd() ? 0 : 1)')
    ],
    { atOnce: 2, log: text => lines.push(text) }
  )
  assert.deepEqual(failed.map(name => name.split(' ')[0]).sort(), ['broken', 'crashed', 'missing'])
  assert.equal(lines.length, 5)
  assert.match(lines.join(''), /assertion failed/)
  assert.match(lines.join(''), /ok fine \([^)]*\): 3 passed in/)
})

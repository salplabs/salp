import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { cliError, profiles, findings } from './workflow'

test('profiles include built-ins once and pick up JSONC overrides', () => {
  assert.deepEqual(profiles('{/* test */"salp":{"profiles":{"dev":{},"preview":{}}}}'), [
    'dev',
    'release',
    'server',
    'device',
    'ci',
    'preview'
  ])
  assert.deepEqual(profiles('{}'), profiles('{"salp":{"profiles":[]}}'))
})
test('check accepts zero-based locations, file-only warnings and clean reports', () => {
  const diagnostics = [
    {
      path: 'RP/texts/en_US.lang',
      rule: 'missing-separator',
      severity: 'error',
      message: 'Missing =',
      range: { start: { line: 0, character: 2 }, end: { line: 0, character: 5 } }
    },
    { path: 'config.json', message: 'Missing field', severity: 'warning', rule: 'config' }
  ]
  assert.deepEqual(findings(JSON.stringify({ diagnostics })), diagnostics)
  assert.deepEqual(findings('{"diagnostics":[]}'), [])
  assert.throws(() => findings('{}'))
})

test('a check that cannot run reports its own reason', () => {
  const failed = { version: 1, command: 'check', success: false, error: { message: 'Bad config.' } }
  assert.throws(() => findings(JSON.stringify(failed)), { message: 'Bad config.' })
  const withHelp = { ...failed, error: { message: 'Bad config.', help: 'Add a name.' } }
  assert.throws(() => findings(JSON.stringify(withHelp)), { message: 'Bad config. Add a name.' })
})

test('a failed command shows the reason instead of the command line', () => {
  const fail = (stderr: string) =>
    cliError(Object.assign(new Error('Command failed: salp create x'), { stderr })).message
  assert.equal(
    fail(
      'salp::create::already_exists\n\n  × project directory `x` already exists\n  help: choose another name or replace this direct child\n        directory\n'
    ),
    'project directory `x` already exists. choose another name or replace this direct child directory'
  )
  assert.equal(
    fail('\n  × a long reason\n  │ that wraps\n  ╰─▶ cause\n'),
    'a long reason that wraps'
  )
  assert.equal(
    fail(
      '  × Invalid config\n   ╭─[config.json:1:10]\n 1 │ {"name": 3}\n   ·          ─\n   ╰────\n'
    ),
    'Invalid config'
  )
  assert.equal(fail('  × Bad config.\n  help: Add a name.\n'), 'Bad config. Add a name.')
  assert.equal(fail('plain failure\n'), 'plain failure')
  assert.equal(fail(''), 'Command failed: salp create x')
})

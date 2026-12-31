import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vite-plus/test'
import {
  coldFunctions,
  describeOrder,
  functions,
  key,
  link,
  orderReport,
  readOrder,
  resolveOrder
} from './cli-order.mjs'

const MAP = `# Sections:
0x100001000 0x8000 __TEXT __text
0x100009000 0x0010 __TEXT __const
# Symbols:
0x100001000 0x0020 [  1] _main
0x100005000 0x4000 [  2] _middle
0x100001020 0x3FE0 [  2] __RNvCsabc_4salp4slow
0x100009000 0x0010 [  2] data
# Dead Stripped Symbols:
0x100001000 0x0040 [  2] removed`

test('a map lists the functions in the order they are linked', () => {
  assert.deepEqual(
    functions(MAP).map(({ name }) => name),
    ['_main', '__RNvCsabc_4salp4slow', '_middle']
  )
})

test('a function keeps its key when only the crate hashes change', () => {
  assert.equal(key('__RNvCsabc_4salp4slow'), key('__RNvCsX9Zq0_4salp4slow'))
  assert.notEqual(key('__RNvCsabc_4salp4slow'), key('__RNvCsabc_4salp4fast'))
  const found = resolveOrder(
    [key('_middle'), 'missing!', key('__RNvCsnew_4salp4slow')],
    functions(MAP)
  )
  assert.deepEqual(found, { names: ['_middle', '__RNvCsabc_4salp4slow'], known: 2, total: 3 })
})

test('each cold page names the function that opened it once', () => {
  const linked = functions(MAP)
  const cold = coldFunctions([0x1004, 0x4000, 0x4100, 0x9004], linked, new Set(['_main']))
  assert.deepEqual([...cold], ['__RNvCsabc_4salp4slow'])
})

test('a stale order is reported and never fails', () => {
  assert.match(describeOrder({ known: 95, total: 100 }), /95 of 100[^.]*$/)
  assert.match(describeOrder({ known: 60, total: 100 }), /out of date: run/)
  assert.match(describeOrder({ error: 'no space' }), /not applied, no space/)
  assert.match(describeOrder({}), /none recorded/)
})

test.runIf(process.platform === 'darwin')(
  'the linker applies an order or keeps the plain link',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'salp-order-test-'))
    try {
      const source = join(dir, 'main.c')
      writeFileSync(
        source,
        ['a', 'b', 'c']
          .map(
            name =>
              `__attribute__((noinline)) int ${name}(int x) { return x * ${name.charCodeAt(0)} ^ 3; }`
          )
          .join('\n') + '\nint main(int n, char **v) { (void)v; return a(n) + b(n) + c(n) == 7; }\n'
      )
      const map = join(dir, 'map')
      const output = join(dir, 'main')
      const args = ['-O1', source, '-o', output, `-Wl,-map,${map}`]
      const order = join(dir, 'order.txt')
      const placed = () =>
        functions(readFileSync(map, 'utf8'))
          .map(({ name }) => name)
          .filter(name => /^_[abc]$/.test(name))
          .join('')
      const runs = () => assert.equal(spawnSync(output).status, 0)

      writeFileSync(order, `# comment\n${['_c', '_gone', '_a'].map(key).join('\n')}\n`)
      assert.equal(readOrder(readFileSync(order, 'utf8')).length, 3)
      assert.equal(await link(args, order), 0)
      assert.equal(placed(), '_c_a_b')
      assert.match(orderReport(map), /2 of 3 .*out of date/)
      runs()

      assert.equal(await link(args, join(dir, 'missing.txt')), 0)
      assert.equal(placed(), '_a_b_c')
      assert.match(orderReport(map), /not applied/)
      runs()

      writeFileSync(source, 'int main(void) { return')
      assert.notEqual(await link(args, order), 0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
)

import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'
import { checkSizes, codeSizes, releaseEnvironment } from './cli-size.mjs'
import { commands } from './verify.mjs'

test('only linked instructions count toward the owning crate', () => {
  const map = `# Object files:
[  1] /build/salp.salp.1234-cgu.0.rcgu.o
[  2] /build/salp.salp_service-aabb.salp_service.1234-cgu.0.rcgu.o
[  3] /build/salp.other-aabb.other.1234-cgu.0.rcgu.o
# Sections:
0x1000 0x0100 __TEXT __text
0x1100 0x0010 __TEXT __const
# Symbols:
0x1000 0x0020 [  1] main
0x1020 0x0040 [  2] a
0x1060 0x0080 [  2] b
0x10E0 0x0020 [  3] c
0x1100 0x0010 [  2] data
# Dead Stripped Symbols:
0x1020 0x0040 [  2] removed`
  const sizes = codeSizes(map, 1024)
  assert.deepEqual(sizes, { executable: 1024, text: 256, salp_cli: 32, salp_service: 192 })
  checkSizes(sizes, sizes)
  assert.throws(() => checkSizes(sizes, { salp_service: 191 }), /salp_service.*by 1/)
  assert.throws(() => checkSizes(sizes, { executable: 1023 }), /executable.*by 1/)
  assert.throws(() => checkSizes(codeSizes('', 1024)), /missing size/)
})

test('release verification measures the CLI, including offline', () => {
  const checks = mode =>
    commands(mode, 'rust', true).filter(command => command.includes('.github/scripts/cli-size.mjs'))
  assert.deepEqual(checks('release'), [
    [process.execPath, '.github/scripts/cli-size.mjs', '--offline']
  ])
  assert.deepEqual(checks('quick'), [])
})

test('release settings keep the flags a caller already uses', () => {
  const env = releaseEnvironment('/rust', { RUSTFLAGS: '-Ctarget-cpu=apple-m1', HOME: '/home' })
  assert.equal(env.HOME, '/home')
  assert.equal(env.RUSTC_BOOTSTRAP, '1')
  assert.match(env.RUSTFLAGS, /^-Ctarget-cpu=apple-m1 -Zuse-sync-unwind=yes /)
  assert.match(env.RUSTFLAGS, /--ld-path=\/rust\/lib\/rustlib\/.*\/ld64\.lld /)
  assert.doesNotMatch(releaseEnvironment('/rust', {}).RUSTFLAGS, /undefined/)
})

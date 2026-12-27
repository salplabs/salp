import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { onTestFinished, test } from 'vite-plus/test'
import { generateMacosIcon, iconCommands } from './generate-macos-icon.mjs'

test('the native icon grid retains the 824px body and every standard/retina size', () => {
  const commands = iconCommands('/source.png', '/output.icns', '/work')
  assert.deepEqual(commands.slice(0, 2), [
    [
      'sips',
      ['--resampleHeightWidth', '824', '824', '/source.png', '--out', join('/work', 'body.png')]
    ],
    [
      'sips',
      [
        '--padToHeightWidth',
        '1024',
        '1024',
        join('/work', 'body.png'),
        '--out',
        join('/work', 'icon.png')
      ]
    ]
  ])
  assert.deepEqual(
    commands.slice(2, -1).map(([, args]) => [Number(args[1]), basename(args.at(-1))]),
    [
      [16, 'icon_16x16.png'],
      [32, 'icon_16x16@2x.png'],
      [32, 'icon_32x32.png'],
      [64, 'icon_32x32@2x.png'],
      [128, 'icon_128x128.png'],
      [256, 'icon_128x128@2x.png'],
      [256, 'icon_256x256.png'],
      [512, 'icon_256x256@2x.png'],
      [512, 'icon_512x512.png'],
      [1024, 'icon_512x512@2x.png']
    ]
  )
  assert.deepEqual(commands.at(-1), [
    'iconutil',
    ['--convert', 'icns', '--output', '/output.icns', join('/work', 'icon.iconset')]
  ])
})

test('failed native conversion removes temporary files and leaves the source intact', () => {
  const root = mkdtempSync(join(tmpdir(), 'salp-icon-test-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source.png')
  writeFileSync(source, 'original')
  let work
  assert.throws(
    () =>
      generateMacosIcon({
        source,
        output: join(root, 'output.icns'),
        platform: 'darwin',
        toolAvailable: () => true,
        execute: (_command, args) => {
          work = dirname(args.at(-1))
          assert.equal(existsSync(work), true)
          return { status: 1 }
        }
      }),
    /sips exited with 1/
  )
  assert.equal(existsSync(work), false)
  assert.equal(readFileSync(source, 'utf8'), 'original')
})

test('unsupported platforms and missing native tools fail before conversion', () => {
  assert.throws(() => generateMacosIcon({ platform: 'linux' }), /requires macOS/)
  assert.throws(
    () => generateMacosIcon({ platform: 'darwin', toolAvailable: () => false }),
    /Missing required macOS tool: sips/
  )
})

test.skipIf(process.platform !== 'darwin' || process.env.SALP_TEST_NATIVE_ICONS !== '1')(
  'native macOS tools generate a valid temporary icns without touching Tauri icons',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'salp-native-icon-'))
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    const source = resolve(import.meta.dirname, '../src-tauri/icons/icon.png')
    const original = readFileSync(source),
      output = join(root, 'test.icns')
    generateMacosIcon({ source, output })
    const bytes = readFileSync(output)
    assert.equal(bytes.subarray(0, 4).toString(), 'icns')
    assert.equal(bytes.readUInt32BE(4), bytes.length)
    assert.deepEqual(readFileSync(source), original)
  }
)

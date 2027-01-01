import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseContentLog } from './contentLog'

function locationOf(message: string, paths: readonly string[], root: string) {
  const result = parseContentLog(`[Scripting][error]-${message}\n`, paths, root, true)
  const [path, diagnostics] = [...result][0]!
  if (!path) return null
  const start = diagnostics[0]!.range?.start
  return { path, line: start && start.line + 1, column: start && start.character + 1 }
}

const files = ['BP/entities/bee.json', 'RP/textures/bee.png', 'BP/scripts/main.ts']
describe('Minecraft content diagnostics', () => {
  it.each([
    'TypeError: failed    at interact (BP/scripts/main.ts:12:3)    at tick (BP/scripts/main.ts:20:1)',
    'TypeError: failed\n    at interact (BP/scripts/main.ts:12:3)\n\nCaused by: Error: nested\n    at tick (BP/scripts/main.ts:20:1)',
    'TypeError: failed\ninteract@BP/scripts/main.ts:12:3\ntick@BP/scripts/main.ts:20:1',
    'TypeError: failed\n    at interact (BP/scripts/main.ts:12:3) | value: unexpected'
  ])('retains complete scripting messages and stacks: %s', message => {
    const raw = `22:00:00[Scripting][error]-${message}\n22:00:01[Scripting][inform]-next record\n`
    const diagnostics = [...parseContentLog(raw, files, '', true).values()].flat()
    expect(diagnostics[0]).toMatchObject({
      message,
      summary: 'TypeError: failed',
      raw: raw.slice(0, raw.indexOf('22:00:01'))
    })
    expect(diagnostics[1]?.message).toBe('next record')
  })
  it('splits locations and envelopes separated by tabs, as the regexes allow', () => {
    const result = parseContentLog(
      '[Json][warning]\tBP/entities/bee.json\tUnexpected\n[Json][error]-BP/entities/bee.json |\tminecraft:bee | broken\n',
      files,
      '',
      true
    )
    expect(result.get('BP/entities/bee.json')).toMatchObject([
      { message: 'Unexpected', context: 'bee.json' },
      { message: 'broken', context: 'BP/entities/bee.json · minecraft:bee' }
    ])
  })
  it('keeps errors with different stack frames separate', () => {
    const result = parseContentLog(
      '[Scripting][error]-Error: failed\n    at first (a.js:1)\n[Scripting][error]-Error: failed\n    at second (b.js:2)\n',
      [],
      '',
      true
    )
    expect(result.get('')).toHaveLength(2)
    expect(result.get('')?.map(item => item.summary)).toEqual(['Error: failed', 'Error: failed'])
  })
  it.each([
    'Error: failed    at onPlayerInteract (salp/blocks.js:31)',
    'Error: failed\n    at native (native)\n    at onPlayerInteract (salp/blocks.js:31)',
    'Error: failed\nonPlayerInteract@salp/blocks.js:31',
    'Error: failed\n    at salp/blocks.js:31'
  ])('groups runtime script frames under the matching project file: %s', message => {
    const result = parseContentLog(
      `[Scripting][error]-${message}\n`,
      ['BP/scripts/salp/blocks.js'],
      '',
      true
    )
    expect(result.has('')).toBe(false)
    expect(result.get('BP/scripts/salp/blocks.js')).toMatchObject([
      { message, range: { start: { line: 30, character: 0 } } }
    ])
  })
  it('prefers the first resolvable frame over files mentioned in the error', () => {
    const message =
      'Cannot load BP/entities/bee.json\n    at external (missing.js:9)\n    at main (scripts/main.ts:12:3)\n    at caller (scripts/other.ts:30:4)'
    expect(locationOf(message, [...files, 'BP/scripts/other.ts'], '')).toEqual({
      path: 'BP/scripts/main.ts',
      line: 12,
      column: 3
    })
  })
  it('does not guess ambiguous scripts, generated TypeScript positions, or foreign pack paths', () => {
    expect(
      locationOf(
        'Error\n    at fn (salp/blocks.js:31)',
        ['BP/scripts/salp/blocks.js', 'OtherBP/scripts/salp/blocks.js'],
        ''
      )
    ).toBeNull()
    expect(
      locationOf('Error\n    at fn (salp/blocks.js:31)', ['BP/scripts/salp/blocks.ts'], '')
    ).toBeNull()
    expect(locationOf('Error\n    at fn (OtherBP/scripts/main.ts:31)', files, '')).toBeNull()
    expect(
      locationOf('Error\n    at fn (/other/BP/scripts/main.ts:31)', files, '/project')
    ).toBeNull()
    expect(locationOf('Error\n    at fn (main.ts:0)', files, '')).toBeNull()
  })
  it('retains all levels, continuations, repeats, and pending live writes', () => {
    const result = parseContentLog(
      '[2026-10-13 12:00:00][Json][error]-entities/bee.json:4:2 bad\n  Expected number\n[Json][info]-loaded\n[Json][error]-entities/bee.json:4:2 bad\n  Expected number\n[Texture][warning]-missing\n[Json][error]-unfinished',
      files
    )
    expect(result.get('BP/entities/bee.json')).toMatchObject([
      {
        provider: 'minecraft',
        severity: 1,
        occurrences: 2,
        message: 'bad\n  Expected number',
        range: { start: { line: 3, character: 1 } }
      }
    ])
    expect(result.get('')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ severity: 2, message: 'missing' }),
        expect.objectContaining({ severity: 3, message: 'loaded' }),
        expect.objectContaining({ severity: 3, logLevel: 'pending' })
      ])
    )
  })
  it('parses the bare clock prefixes and inform boundaries in exported Bedrock logs', () => {
    const text = [
      '22:05:38[Scripting][verbose]-Plugin Discovered [Example]',
      '22:05:38[Components][error]-block_definitions | /var/mobile/games/com.mojang/development_behavior_packs/BP | blocks/table.jsonc | components | Invalid component',
      '22:05:40[Recipes][error]-recipes/blocks/table.json | example:table | Recipe result malformed',
      '22:05:40[Json][error]-Missing referenced asset example:copper',
      '22:05:40[Json][error]-Missing referenced asset example:copper',
      '22:05:40[Scripting][warning]-Custom component is not being used',
      '22:10:57[Scripting][error]-ArgumentOutOfBoundsError: amount',
      '    at onPlayerInteract (salp/blocks.js:31)',
      '22:19:56[Scripting][inform]-true true false',
      '22:19:56[Scripting][error]-'
    ].join('\n\r\n')
    const result = parseContentLog(
      text,
      ['BP/blocks/table.jsonc', 'BP/recipes/blocks/table.json'],
      '',
      true,
      0,
      new Map([['/var/mobile/games/com.mojang/development_behavior_packs/BP', 'BP']])
    )
    const diagnostics = [...result.values()].flat()
    expect(diagnostics).toHaveLength(8)
    expect(diagnostics.filter(item => item.severity === 1)).toHaveLength(4)
    expect(
      diagnostics.find(item => item.message === 'Missing referenced asset example:copper')
        ?.occurrences
    ).toBe(2)
    expect(
      diagnostics.find(item => item.source === 'Minecraft · Scripting' && item.severity === 1)
        ?.message
    ).toBe('ArgumentOutOfBoundsError: amount\n\n    at onPlayerInteract (salp/blocks.js:31)')
    expect(
      diagnostics.find(item => item.logLevel === 'error' && item.source === 'Minecraft · Scripting')
        ?.summary
    ).toBe('ArgumentOutOfBoundsError: amount')
    expect(diagnostics.find(item => item.logLevel === 'inform')).toMatchObject({
      severity: 3,
      message: 'true true false'
    })
    expect(diagnostics.find(item => item.logLevel === 'verbose')).toMatchObject({
      severity: 4,
      message: 'Plugin discovered: Example'
    })
    expect(
      diagnostics.find(item => String(item.message).startsWith('Incomplete error'))
    ).toMatchObject({ severity: 3, raw: '22:19:56[Scripting][error]-' })
    expect(diagnostics.reduce((sum, item) => sum + (item.raw?.length ?? 0), 0)).toBe(text.length)
    expect(result.get('BP/blocks/table.jsonc')).toHaveLength(1)
    expect(result.get('BP/recipes/blocks/table.json')).toHaveLength(1)
  })

  it('marks findings not reported again since the build boundary as stale', () => {
    const before = [
      '22:05:40[Json][error]-Missing referenced asset fixed',
      '22:05:40[Json][error]-Missing referenced asset kept',
      ''
    ].join('\n')
    const after = [
      '22:19:22[Json][error]-Missing referenced asset kept',
      '22:19:25[Scripting][inform]-latest',
      ''
    ].join('\n')
    const diagnostics = [
      ...parseContentLog(before + after, [], '', true, before.length).values()
    ].flat()
    const find = (message: string) => diagnostics.find(item => item.message === message)
    expect(find('Missing referenced asset fixed')?.stale).toBe(true)
    expect(find('Missing referenced asset kept')).toMatchObject({ occurrences: 2 })
    expect(find('Missing referenced asset kept')?.stale).toBeUndefined()
    expect(find('latest')?.stale).toBeUndefined()
  })
  it('marks nothing stale without a build boundary, including script-free logs', () => {
    const diagnostics = [
      ...parseContentLog('[Json][error]-bad\n[Json][error]-worse\n', [], '', true).values()
    ].flat()
    expect(diagnostics.some(item => item.stale)).toBe(false)
  })
  it('measures the boundary in the original text, after a byte-order mark', () => {
    const text = '\uFEFF[Json][error]-old\n[Json][error]-new\n'
    const diagnostics = [
      ...parseContentLog(text, [], '', true, text.indexOf('[Json][error]-new')).values()
    ].flat()
    expect(diagnostics.map(item => [item.message, item.stale ?? false])).toEqual([
      ['old', true],
      ['new', false]
    ])
  })

  it('does not invent locations for identifiers or ambiguous assets', () => {
    expect(locationOf('Unknown demo:bee', files, '')).toBeNull()
    expect(locationOf('entities/bee.json', [...files, 'OtherBP/entities/bee.json'], '')).toBeNull()
    expect(
      parseContentLog('[Json][error]-entities/bee.json broken\n', files).get(
        'BP/entities/bee.json'
      )![0]!.range
    ).toBeUndefined()
  })
  it('maps authored and bare pack-relative paths, including Windows paths', () => {
    expect(locationOf('C:\\project\\BP\\scripts\\main.ts:12:3', files, 'C:/project')).toEqual({
      path: 'BP/scripts/main.ts',
      line: 12,
      column: 3
    })
    expect(
      locationOf('development_behavior_packs/OtherPack/entities/bee.json', files, '')
    ).toBeNull()
    expect(locationOf('/other/BP/entities/bee.json', files, '/project')).toBeNull()
    expect(
      locationOf('C:\\My Project\\BP\\entities\\bee.json:3', files, 'C:/My Project')?.path
    ).toBe('BP/entities/bee.json')
    expect(locationOf('Unable to parse BP/entities/bee.json:4', files, '')?.path).toBe(
      'BP/entities/bee.json'
    )
    expect(locationOf('textures/bee.png', files, '')?.path).toBe('RP/textures/bee.png')
  })
  it('accepts final unterminated entries for imported files', () => {
    expect(parseContentLog('[Json][error]-bad', [], '', true).get('')).toHaveLength(1)
  })
})

it('shows the actual component error without repeating device paths or object envelopes', () => {
  const path =
    '/var/mobile/Containers/Data/Application/example/Documents/games/com.mojang/development_behavior_packs/BP'
  const raw = `22:05:38[Components][error]-block_definitions | ${path} | blocks/table.jsonc | ${path} | blocks/table.jsonc | example:table | components | To use component 'minecraft:geometry', use json format version 1.19.40 or higher\n`
  const [diagnostic] = parseContentLog(
    raw,
    ['BP/blocks/table.jsonc'],
    '',
    true,
    0,
    new Map([[path, 'BP']])
  ).get('BP/blocks/table.jsonc')!
  expect(diagnostic).toMatchObject({
    message: "To use component 'minecraft:geometry', use json format version 1.19.40 or higher",
    context: 'blocks/table.jsonc · example:table · components',
    firstTimestamp: '22:05:38',
    lastTimestamp: '22:05:38',
    raw
  })
  expect(String(diagnostic!.message)).not.toContain('/var/mobile')
})

it('separates JSON property context and preserves pipes inside scripted messages', () => {
  const diagnostics = [
    ...parseContentLog(
      '[Json][error]- -> components -> minecraft:repairable -> repair_items[0] -> items[0]: Missing referenced asset example:copper\n[Scripting][error]-Unexpected value: a | b\n',
      [],
      '',
      true
    ).values()
  ].flat()
  expect(diagnostics[0]).toMatchObject({
    message: 'Missing referenced asset example:copper',
    context: 'components → minecraft:repairable → repair_items[0] → items[0]'
  })
  expect(diagnostics[1]?.message).toBe('Unexpected value: a | b')
})

it('retains unknown levels and unrecognized output without appending them to preceding errors', () => {
  const raw =
    'Unrecognized startup output\r\n22:00:00[Json][error]-Bad property\r\n22:00:01[Engine][notice]-An unfamiliar level\r\n22:00:02[Broken header\r\n'
  const diagnostics = [...parseContentLog(raw, [], '', true).values()].flat()
  expect(diagnostics).toHaveLength(4)
  expect(diagnostics.find(item => item.severity === 1)?.message).toBe('Bad property')
  expect(diagnostics.find(item => item.logLevel === 'notice')).toMatchObject({
    severity: 3,
    message: 'An unfamiliar level'
  })
  expect(diagnostics.reduce((sum, item) => sum + (item.raw?.length ?? 0), 0)).toBe(raw.length)
})

it('preserves every repeated raw record and keeps different object contexts separate', () => {
  const first = '22:00:00[Recipes][error]-recipes/a.json | example:a | Recipe result malformed\n'
  const second = '22:00:01[Recipes][error]-recipes/a.json | example:a | Recipe result malformed\n'
  const other = '22:00:02[Recipes][error]-recipes/b.json | example:b | Recipe result malformed\n'
  const diagnostics = [...parseContentLog(first + second + other, [], '', true).values()].flat()
  expect(diagnostics).toHaveLength(2)
  expect(diagnostics[0]).toMatchObject({
    message: 'Recipe result malformed',
    context: 'recipes/a.json · example:a',
    occurrences: 2,
    firstTimestamp: '22:00:00',
    lastTimestamp: '22:00:01',
    raw: first + second
  })
})

// Sanitized real iOS export: preserve its line endings, repeats and truncated tail.
it('retains all 105 records from a real mobile export with concise diagnostics', () => {
  const text = readFileSync(
    new URL('../../test/fixtures/bedrock-mobile-content-log.txt', import.meta.url),
    'utf8'
  )
  const diagnostics = [
    ...parseContentLog(
      text,
      [
        'BP/blocks/table.jsonc',
        'BP/blocks/grinder.jsonc',
        'BP/recipes/blocks/table.json',
        'BP/recipes/blocks/grinder.json'
      ],
      '',
      true
    ).values()
  ].flat()
  expect(diagnostics.filter(item => item.severity === 1)).toHaveLength(17)
  expect(diagnostics.filter(item => item.severity === 2)).toHaveLength(1)
  expect(diagnostics.filter(item => item.severity! > 2)).toHaveLength(3)
  expect(diagnostics.reduce((sum, item) => sum + (item.occurrences ?? 1), 0)).toBe(105)
  expect(diagnostics.reduce((sum, item) => sum + (item.raw?.length ?? 0), 0)).toBe(text.length)
  expect(diagnostics.find(item => item.source === 'Minecraft · Components')?.message).toBe(
    "To use component 'minecraft:geometry', use json format version 1.19.40 or higher"
  )
  expect(
    diagnostics.some(
      item =>
        String(item.message).startsWith('block_definitions') ||
        String(item.message).startsWith('->')
    )
  ).toBe(false)
})

it('never attaches a matching file in a named foreign pack to the project', () => {
  const raw =
    '[Json][error]-Other World | actor_definitions | C:/com.mojang/behavior_packs/other_pack | entities/toad.json | demo:toad | minecraft:entity | bad field\n'
  const result = parseContentLog(raw, ['BP/entities/toad.json'], 'C:/projects/my_project', true)
  expect(result.has('BP/entities/toad.json')).toBe(false)
  expect(parseContentLog(raw, ['BP/entities/toad.json']).has('BP/entities/toad.json')).toBe(false)
  expect(result.get('')).toMatchObject([
    { message: 'bad field', packFolder: 'C:/com.mojang/behavior_packs/other_pack', raw }
  ])
})

// Windows records from Blockception/Minecraft-bedrock-json-schemas#553
// and FeedFall8/Hydra#12, with user, pack and world names removed.
it('reads GDK and UWP paths and keeps identifiers ahead of component context', () => {
  const gdk =
    '%APPDATA%/Minecraft Bedrock/Users/Shared/games/com.mojang/development_behavior_packs/BP'
  const uwp =
    '%LOCALAPPDATA%/Packages/Microsoft.MinecraftUWP_8wekyb3d8bbwe/LocalState/games/com.mojang/development_behavior_packs/Other BP'
  const raw = `[Blocks][error]-block_definitions | ${gdk} | blocks/block.b.json |  -> components -> minecraft:tags: expected an array\n10:35:18[Json][error]-Test World | actor_definitions | ${uwp} | minecraft:command_block_minecart | minecraft:entity | components | minecraft:timer | random_time_choices | random_time_choices | unknown child schema option type.  Allowed types:  'array'\n`
  const result = parseContentLog(
    raw,
    ['BP/blocks/block.b.json'],
    'C:/project',
    true,
    0,
    new Map([[gdk, 'BP']])
  )
  expect(result.get('BP/blocks/block.b.json')).toMatchObject([
    { message: 'expected an array', packFolder: gdk }
  ])
  expect(result.get('')).toMatchObject([
    {
      message: "unknown child schema option type.  Allowed types:  'array'",
      packFolder: uwp,
      context:
        'minecraft:command_block_minecart · minecraft:entity · components · minecraft:timer · random_time_choices'
    }
  ])
})

it('preserves server records and distinguishes matching paths in multiple source packs', () => {
  const folder = 'behavior_packs/renamed'
  const raw = `[2025-02-02 12:34:56:789 ERROR] [Json] actor_definitions | ${folder} | entities/bee.json | demo:bee | bad field\n`
  const result = parseContentLog(
    raw,
    [...files, 'Second/entities/bee.json'],
    '/project',
    true,
    0,
    new Map([[folder, 'Second']])
  )
  expect(result.get('Second/entities/bee.json')).toMatchObject([
    { severity: 1, message: 'bad field', raw }
  ])
})

// Bedrock Dedicated Server console from itzg/docker-minecraft-bedrock-server#436.
it('reads the dedicated server timestamp and preserves script output', () => {
  const raw =
    '[2024-07-11 13:01:28:284 INFO] [Scripting] [DATABASE]: Creating new database instance for table: entities!'
  expect(parseContentLog(raw, [], '', true).get('')).toMatchObject([
    {
      logLevel: 'info',
      message: '[DATABASE]: Creating new database instance for table: entities!',
      raw
    }
  ])
})

it('confines paths with spaces to their identified source, including root packs', () => {
  const folder = 'C:/Projects/My Project/Build Output'
  const raw = `[Json][error]-actor_definitions | ${folder} | entities/my bee.json:4:2 | demo:bee | bad field\n`
  const files = ['My BP/entities/my bee.json']
  const result = parseContentLog(raw, files, '', true, 0, new Map([[folder, 'My BP']]))
  expect(result.get(files[0]!)).toMatchObject([
    { message: 'bad field', range: { start: { line: 3, character: 1 } } }
  ])
  expect(parseContentLog(raw, files, '', true, 0, new Map([[folder, '']])).has('')).toBe(true)
})

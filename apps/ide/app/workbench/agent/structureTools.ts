import type { McStructureBlock } from '@salpland/ide-runtime/protocol'
import {
  blockLabel,
  type StructureBox,
  type StructureGrid,
  type StructureOperation,
  type StructureSize,
  type StructureToolkit,
  type StructureView
} from './structureToolkit'
import type { AgentVisualHost } from './visualToolkit'
import { projectPath } from './projectPaths'
import type { AgentWorkspace, ToolOutput } from './tools'

type StructureHost = AgentVisualHost & { toolkit: StructureToolkit }

const MAX_OUTPUT = 60_000
const MAX_IMAGE_CHARS = 700_000
/** Slice characters after `.` for air; palettes longer than this share `?`. */
const CHARACTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789#%&*+=@$~^'

const fail = (output: string): ToolOutput => ({ ok: false, output })

async function hostOf(workspace: AgentWorkspace): Promise<StructureHost | ToolOutput> {
  const host = await workspace.visuals?.('structure')
  return host?.toolkit.id === 'structure'
    ? (host as StructureHost)
    : fail('Structure tools are not available in this IDE.')
}

function structurePath(raw: unknown): string | ToolOutput {
  const path = typeof raw === 'string' ? projectPath(raw) : null
  if (!path || !/\.mcstructure$/i.test(path))
    return fail('path must be a project-relative .mcstructure file.')
  return path
}

function boxOf(
  input: Record<string, unknown>,
  size: StructureSize
): StructureBox | undefined | ToolOutput {
  const from = input.from as number[] | undefined,
    to = input.to as number[] | undefined
  if (!from && !to) return undefined
  if (!from || !to) return fail('Pass both from and to, or neither.')
  for (const cell of [from, to])
    if (cell.some((value, axis) => value >= size[axis]!))
      return fail(`[${cell.join(', ')}] is outside the ${size.join('×')} structure.`)
  return {
    min: [0, 1, 2].map(axis => Math.min(from[axis]!, to[axis]!)) as StructureSize,
    max: [0, 1, 2].map(axis => Math.max(from[axis]!, to[axis]!)) as StructureSize
  }
}

const VOID: McStructureBlock = { name: 'minecraft:structure_void', states: {}, version: 0 }

/** Cells per palette index, and the indices used (-1 for void) in the order cells first use them. */
function countCells(cells: Int32Array, paletteSize: number) {
  const counts = new Uint32Array(paletteSize)
  const used: number[] = []
  let voidCount = 0
  for (let offset = 0; offset < cells.length; offset++) {
    const index = cells[offset]!
    if ((index < 0 ? voidCount++ : counts[index]!++) === 0) used.push(index)
  }
  return used.map(index => ({ index, count: index < 0 ? voidCount : counts[index]! }))
}

type CensusEntry = { label: string; block: McStructureBlock; count: number }

/** Counts per palette entry, merged by label (a palette may repeat a block) and sorted by use. */
function census(grid: StructureGrid): CensusEntry[] {
  const entries = new Map<string, CensusEntry>()
  for (const { index, count } of countCells(grid.cells, grid.palette.length)) {
    const block = index < 0 ? VOID : grid.palette[index]!
    const label = blockLabel(block)
    const entry = entries.get(label)
    if (entry) entry.count += count
    else entries.set(label, { label, block, count })
  }
  return [...entries.values()].sort((a, b) => b.count - a.count)
}

const isAir = (block: McStructureBlock | undefined) =>
  !block || block.name === 'minecraft:air' || block.name === 'minecraft:structure_void'

function filledBounds(grid: StructureGrid): StructureBox | null {
  const { cells, palette } = grid
  const [sx, sy, sz] = grid.size
  const filled = Uint8Array.from(palette, block => (isAir(block) ? 0 : 1))
  let minX = sx,
    minY = sy,
    minZ = sz,
    maxX = -1,
    maxY = -1,
    maxZ = -1
  let offset = 0
  for (let x = 0; x < sx; x++)
    for (let y = 0; y < sy; y++)
      for (let z = 0; z < sz; z++) {
        const index = cells[offset++]!
        if (index < 0 || !filled[index]) continue
        if (x < minX) minX = x
        if (y < minY) minY = y
        if (z < minZ) minZ = z
        maxX = x
        if (y > maxY) maxY = y
        if (z > maxZ) maxZ = z
      }
  return maxX < 0 ? null : { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] }
}

function describe(path: string, grid: StructureGrid, limit = 32, entries = census(grid)): string[] {
  const [sx, sy, sz] = grid.size
  const bounds = filledBounds(grid)
  const solid = entries
    .filter(entry => !isAir(entry.block))
    .reduce((sum, entry) => sum + entry.count, 0)
  return [
    `${path}: ${sx}×${sy}×${sz} (x×y×z), ${(sx * sy * sz).toLocaleString()} cells, ${solid.toLocaleString()} non-air blocks.`,
    'Blocks are from the primary layer; secondary-layer blocks are preserved but not shown or edited.',
    bounds
      ? `Non-air bounds: [${bounds.min.join(', ')}] to [${bounds.max.join(', ')}].`
      : 'The structure is empty.',
    `Palette by use${entries.length > limit ? ` (top ${limit} of ${entries.length})` : ''}:`,
    ...entries
      .slice(0, limit)
      .map(entry => `  ${entry.count.toString().padStart(7)} ${entry.label}`)
  ]
}

async function render(
  host: StructureHost,
  grid: StructureGrid,
  views: readonly StructureView[],
  box?: StructureBox,
  cutY?: number
): Promise<ToolOutput['images']> {
  const frames = await host.toolkit.render(grid, { views, box, cutY })
  for (const cell of [480, 384, 256, 192]) {
    const data = await host.render(frames, cell)
    if (data.length <= MAX_IMAGE_CHARS) return [{ mimeType: 'image/png', data }]
  }
  return []
}

async function readStructure(
  workspace: AgentWorkspace,
  host: StructureHost,
  path: string,
  effective: boolean
) {
  // Read-only tools include unsaved Structure Studio edits; writes refuse dirty files instead.
  const bytes =
    effective && host.readBytes
      ? await host.readBytes(path)
      : ((await workspace.readBytes?.(path)) ?? null)
  if (!bytes) return null
  const snapshot = new Uint8Array(bytes)
  return { bytes: snapshot, grid: await host.toolkit.read(snapshot) }
}

async function structureRevision(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))
  return `sha256:${[...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('')}`
}

async function currentStructure(
  workspace: AgentWorkspace,
  host: StructureHost,
  path: string,
  bytes: Uint8Array,
  revision: string | undefined
): Promise<boolean> {
  if (!host.isCurrent() || workspace.isCurrent?.() === false || host.revision?.(path) !== revision)
    return false
  const current = host.readBytes ? await host.readBytes(path) : await workspace.readBytes?.(path)
  return (
    !!current &&
    current.length === bytes.length &&
    current.every((value, index) => value === bytes[index]) &&
    host.isCurrent() &&
    workspace.isCurrent?.() !== false &&
    host.revision?.(path) === revision
  )
}

function structurePage(
  path: string,
  grid: StructureGrid,
  input: Record<string, unknown>,
  box: StructureBox | undefined,
  revision: string
): ToolOutput {
  const min = box?.min ?? [0, 0, 0],
    max = box?.max ?? grid.size.map(value => value - 1)
  const requested = input.layers as number[] | undefined
  if (requested?.some(y => y < min[1]! || y > max[1]!))
    return fail('layers must be inside the selected from/to region.')
  const layers = requested
    ? [...new Set(requested)].sort((left, right) => left - right)
    : Array.from({ length: max[1]! - min[1]! + 1 }, (_, index) => min[1]! + index)
  const width = max[0]! - min[0]! + 1,
    depth = max[2]! - min[2]! + 1
  const [, sy, sz] = grid.size
  const values = new Int32Array(width * depth * layers.length)
  let filled = 0
  for (const y of layers)
    for (let z = min[2]!; z <= max[2]!; z++)
      for (let x = min[0]!; x <= max[0]!; x++) values[filled++] = grid.cells[(x * sy + y) * sz + z]!
  const labels = grid.palette.map(blockLabel)
  const label = (index: number) => (index < 0 ? 'void' : labels[index]!)
  const counts = new Map<string, number>()
  for (const { index, count } of countCells(values, grid.palette.length))
    counts.set(label(index), (counts.get(label(index)) ?? 0) + count)
  const summary = [...counts].sort(([left], [right]) => left.localeCompare(right))
  const mode = input.mode ?? (requested ? 'detail' : 'summary')
  const total = mode === 'summary' ? summary.length : values.length
  const offset = (input.offset as number) ?? 0
  let returned = Math.min(
    total - Math.min(offset, total),
    (input.limit as number) ?? (mode === 'summary' ? 32 : 4096)
  )
  let output = ''
  while (true) {
    const selected = values.slice(offset, offset + returned)
    const palette = Object.fromEntries(
      [...new Set(selected)].map(index => [`p${index}`, label(index)])
    )
    const runs: { id: string; count: number }[] = []
    for (const index of selected) {
      const id = `p${index}`,
        previous = runs.at(-1)
      if (previous?.id === id) previous.count++
      else runs.push({ id, count: 1 })
    }
    output = JSON.stringify({
      path,
      revision,
      size: grid.size,
      region: { min, max },
      layers,
      mode,
      order:
        'Y levels in layers, then Z, then X (X fastest); detail offsets count cells, summary offsets count palette entries',
      width,
      depth,
      regionCells: values.length,
      offset,
      returned,
      total,
      complete: offset + returned >= total,
      next_offset: offset + returned < total ? offset + returned : null,
      ...(mode === 'summary'
        ? {
            counts: summary
              .slice(offset, offset + returned)
              .map(([block, count]) => ({ block, count }))
          }
        : { palette, runs }),
      coverage:
        'Primary block layer only. void is distinct from air. Secondary blocks, entities and block-entity NBT are not represented in cell runs. Legacy slices are available by omitting mode/offset/limit.'
    })
    if (output.length <= 11_000) break
    if (returned <= 1)
      return fail('One entry exceeds the bounded inspection page; use a smaller region.')
    returned = Math.max(1, Math.floor(returned / 2))
  }
  return {
    ok: true,
    output,
    data: {
      version: 1,
      revisions: [{ path, after: revision }],
      completeness: {
        complete: offset + returned >= total,
        returned,
        total,
        offset,
        ...(offset + returned < total ? { nextOffset: offset + returned } : {})
      }
    }
  }
}

export async function inspectStructure(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolOutput> {
  const host = await hostOf(workspace)
  if ('output' in host) return host
  const path = structurePath(input.path)
  if (typeof path !== 'string') return path
  const revision = host.revision?.(path)
  const loaded = await readStructure(workspace, host, path, true)
  if (!loaded) return fail(`Structure not found: ${path}`)
  const fingerprint = await structureRevision(loaded.bytes)
  if (input.expected_revision !== undefined && input.expected_revision !== fingerprint)
    return {
      ok: false,
      output: 'Structure changed between pages. Inspect again from offset 0.',
      data: { version: 1, error: { code: 'CONFLICT', retryable: true } }
    }
  const { grid } = loaded
  const [sx, sy, sz] = grid.size
  const box = boxOf(input, grid.size)
  if (box && 'output' in box) return box
  if (input.mode !== undefined || input.offset !== undefined || input.limit !== undefined) {
    const result = structurePage(path, grid, input, box, fingerprint)
    return (await currentStructure(workspace, host, path, loaded.bytes, revision))
      ? result
      : {
          ok: false,
          output: 'Structure changed during inspection. Retry with current sources.',
          data: { version: 1, error: { code: 'SOURCE_CHANGED', retryable: true } }
        }
  }
  const min = box?.min ?? [0, 0, 0],
    max = box?.max ?? [sx - 1, sy - 1, sz - 1]
  const width = max[0] - min[0] + 1,
    depth = max[2] - min[2] + 1
  const requested = input.layers as number[] | undefined
  if (requested?.some(y => y >= sy)) return fail(`layers must be Y levels from 0 to ${sy - 1}.`)
  const small = width <= 48 && depth <= 48 && width * depth * (max[1] - min[1] + 1) <= 8192
  const layers =
    requested ??
    (small ? Array.from({ length: max[1] - min[1] + 1 }, (_, offset) => min[1] + offset) : [])

  const used = census(grid)
  const lines = describe(path, grid, 48, used)
  const entries = used.filter(entry => !isAir(entry.block))
  const characters = new Map(
    entries.map((entry, position) => [entry.label, CHARACTERS[position] ?? '?'])
  )
  if (grid.jigsaws.length)
    lines.push(
      `Jigsaw blocks (${grid.jigsaws.length}): ${grid.jigsaws
        .slice(0, 32)
        .map(jigsaw => `[${jigsaw.at.join(', ')}] facing ${jigsaw.facing}`)
        .join(
          '; '
        )}${grid.jigsaws.length > 32 ? '; …' : ''}. Connector names, targets and pools are not read here; set them with EditStructure's jigsaw operation.`
    )
  if (grid.entities.length)
    lines.push(
      `Entities (${grid.entities.length}): ${grid.entities
        .slice(0, 16)
        .map(
          entity =>
            `${entity.identifier} at [${entity.position.map(value => Math.round(value * 10) / 10).join(', ')}]`
        )
        .join('; ')}${grid.entities.length > 16 ? '; …' : ''}.`
    )
  if (layers.length) {
    lines.push(
      '',
      `Slice key: . air or void${entries
        .slice(0, CHARACTERS.length)
        .map(entry => `, ${characters.get(entry.label)} ${entry.label}`)
        .join('')}${entries.length > CHARACTERS.length ? ', ? any other block' : ''}.`
    )
    lines.push(
      `Each slice is one Y level seen from above: rows are z ${min[2]}…${max[2]} (north to south), columns are x ${min[0]}…${max[0]} (west to east).`
    )
    const paletteCharacters = grid.palette.map(block =>
      isAir(block) ? '.' : (characters.get(blockLabel(block)) ?? '?')
    )
    // As joined below: every line and the break before it.
    let outputLength = lines.reduce((sum, line) => sum + line.length + 1, -1)
    const push = (line: string) => {
      lines.push(line)
      outputLength += line.length + 1
    }
    for (const y of layers) {
      push(`y=${y}:`)
      for (let z = min[2]; z <= max[2]; z++) {
        let row = ''
        for (let x = min[0]; x <= max[0]; x++) {
          const index = grid.cells[(x * sy + y) * sz + z]!
          row += index < 0 ? '.' : paletteCharacters[index]!
        }
        push(`  ${row}`)
      }
      if (outputLength > MAX_OUTPUT)
        return fail(
          'The slices exceed the result budget. Request fewer layers or a smaller from/to box.'
        )
    }
  } else {
    lines.push(
      '',
      'Pass layers (Y levels) and optionally from/to to print top-down slices of this structure.'
    )
  }
  if (!(await currentStructure(workspace, host, path, loaded.bytes, revision)))
    return {
      ok: false,
      output: 'Structure changed during inspection. Retry with current sources.',
      data: { version: 1, error: { code: 'SOURCE_CHANGED', retryable: true } }
    }
  return {
    ok: true,
    output: lines.join('\n'),
    data: {
      version: 1,
      revisions: [{ path, after: fingerprint }],
      completeness: {
        complete:
          entries.length <= CHARACTERS.length &&
          grid.jigsaws.length <= 32 &&
          grid.entities.length <= 16 &&
          layers.length === sy &&
          width === sx &&
          depth === sz,
        reason:
          'Legacy slices merge air/void and cap their key. Use mode=detail for lossless primary-cell pages; mode=summary for region counts.'
      }
    }
  }
}

export async function editStructure(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolOutput> {
  const host = await hostOf(workspace)
  if ('output' in host) return host
  const kit = host.toolkit
  const path = structurePath(input.path)
  if (typeof path !== 'string') return path
  const operations = (input.operations ?? []) as StructureOperation[]
  const create = input.create as { size: StructureSize; fill?: string } | undefined
  const resize = input.resize as StructureSize | undefined
  if (!operations.length && !create && !resize) return fail('Pass operations, create or resize.')
  const palette = new Map(Object.entries((input.palette ?? {}) as Record<string, string>))

  const existing = (await workspace.readBytes?.(path))?.slice() ?? null
  if (
    input.expected_revision !== undefined &&
    (!existing || (await structureRevision(existing)) !== input.expected_revision)
  )
    return {
      ok: false,
      output:
        'Structure changed since inspection. Inspect again before retrying. Nothing was written.',
      data: { version: 1, error: { code: 'CONFLICT', retryable: true } }
    }
  if (existing && create)
    return fail(`${path} already exists. Omit create to edit it, or choose a new path.`)
  if (!existing && !create)
    return fail(
      `${path} does not exist. Pass create: { size: [x, y, z] } to start a new structure.`
    )
  const volume = (size: StructureSize) => size[0] * size[1] * size[2]
  for (const size of [create?.size, resize])
    if (size && volume(size) > kit.maxBlocks)
      return fail(
        `The agent tools edit structures of at most ${kit.maxBlocks.toLocaleString()} blocks; ${size.join('×')} has ${volume(size).toLocaleString()}.`
      )
  const known = operations.length || create?.fill !== undefined ? await kit.knownBlocks(host) : null

  let bytes: Uint8Array
  if (create) {
    let fill: McStructureBlock | undefined
    if (create.fill !== undefined) {
      const parsed = kit.parseBlock(create.fill, palette)
      if (typeof parsed === 'string') return fail(`create.fill: ${parsed}`)
      if (!parsed)
        return fail(
          'create.fill cannot be void; start with air and set void cells with operations.'
        )
      if (known && parsed.name !== 'minecraft:air' && !known.has(parsed.name))
        return fail(`create.fill: unknown block ${parsed.name}. Nothing was written.`)
      fill = parsed
    }
    bytes = await kit.create(create.size, fill)
  } else {
    bytes = existing!
  }
  if (resize) bytes = await kit.resize(bytes, resize)
  const grid = await kit.read(bytes)
  const outcome = kit.applyOperations({ grid, operations, palette, known })
  if (typeof outcome === 'string') return fail(`${outcome}\nNothing was written.`)
  if (outcome.edits.length) bytes = await kit.write(bytes, outcome.edits)
  if (existing && !outcome.edits.length && !resize)
    return { ok: true, output: `${path} already matches; nothing was written.` }

  if (workspace.writeStructure) await workspace.writeStructure(path, bytes, existing)
  else if (!existing) await workspace.writeBytes(path, bytes)
  else return fail('This IDE cannot overwrite structures.')

  const copies = operations.some(operation => operation.op === 'copy' || operation.op === 'stack')
  const lines = [
    `${existing ? 'Edited' : 'Created'} ${path}: ${operations.length} operation${operations.length === 1 ? '' : 's'}, ${outcome.changed.toLocaleString()} cell${outcome.changed === 1 ? '' : 's'} changed${resize ? `, resized to ${resize.join('×')}` : ''}.`,
    ...describe(path, grid).slice(1),
    copies
      ? 'copy and stack duplicate blocks and their states, not container contents, jigsaw connector fields or other block data.'
      : '',
    !/(?:^|\/)structures\//i.test(path)
      ? "Bedrock loads structures from a behavior pack's structures/ folder."
      : '',
    known ? '' : 'Block identifiers were not checked: the block library is unavailable.'
  ].filter(Boolean)
  if (input.view === false) return { ok: true, output: lines.join('\n') }
  try {
    const images = await render(host, grid, ['isometric'])
    lines.push(
      images?.length
        ? 'The preview shows the result in flat material colors. Use ViewStructure for other angles or cut_y to look inside.'
        : 'The structure was saved, but the preview exceeds the image budget.'
    )
    return { ok: true, output: lines.join('\n'), images }
  } catch {
    lines.push(
      'The structure was saved, but its preview could not be rendered. Use InspectStructure to check the result.'
    )
    return { ok: true, output: lines.join('\n') }
  }
}

export async function viewStructure(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolOutput> {
  const host = await hostOf(workspace)
  if ('output' in host) return host
  const path = structurePath(input.path)
  if (typeof path !== 'string') return path
  const revision = host.revision?.(path)
  const loaded = await readStructure(workspace, host, path, true)
  if (!loaded) return fail(`Structure not found: ${path}`)
  const { grid } = loaded
  const box = boxOf(input, grid.size)
  if (box && 'output' in box) return box
  const views = (input.views ?? ['isometric']) as StructureView[]
  const cutY = input.cut_y as number | undefined
  const images = await render(host, grid, views, box, cutY)
  if (!images?.length)
    return fail(
      'The preview exceeds the image budget. Request fewer views or a smaller from/to box.'
    )
  if (!(await currentStructure(workspace, host, path, loaded.bytes, revision)))
    return {
      ok: false,
      output: 'Structure changed during rendering. Retry with current sources.',
      data: {
        version: 1,
        error: { code: 'SOURCE_CHANGED', retryable: true },
        checks: [{ kind: 'preview', state: 'not_run' }]
      }
    }
  return {
    ok: true,
    output: [
      ...describe(path, grid, 16),
      `Views: ${views.join(', ')}${cutY !== undefined ? `; blocks above y=${cutY} hidden` : ''}${box ? `; showing [${box.min.join(', ')}] to [${box.max.join(', ')}]` : ''}.`,
      'Blocks are flat material colors with lighter tops; translucent blocks such as glass and water are see-through. Top views put north up and x increasing to the right, like InspectStructure slices.'
    ].join('\n'),
    images,
    data: { version: 1, checks: [{ kind: 'preview', state: 'passed' }] }
  }
}

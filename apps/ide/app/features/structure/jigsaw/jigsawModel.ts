import type {
  FaceDirection,
  JigsawGraph,
  JigsawGraphConnector,
  JigsawGraphElement,
  JigsawGraphPool,
  JigsawGraphStructure,
  JigsawGraphStructureSet,
  JigsawGraphTemplate
} from '@salpland/ide-runtime/protocol'

/** What the inspector shows. Pieces in the preview resolve to elements. */
export type JigsawSelection =
  | { kind: 'structure'; path: string }
  | { kind: 'set'; path: string }
  | { kind: 'pool'; identifier: string }
  | { kind: 'element'; pool: string; index: number }
  | { kind: 'template'; path: string }
  | { kind: 'connector'; template: string; position: [number, number, number] }

export type ConnectorCheck =
  /** A jigsaw block as it was placed: it neither attaches nor receives anything. */
  | { status: 'unset' }
  /** Receives connections only. */
  | { status: 'receiver' }
  | { status: 'ok'; matches: number }
  | { status: 'missing-pool'; pool: string }
  | { status: 'empty-pool'; pool: string }
  | { status: 'no-match'; pool: string; target: string }

type JigsawIssue = {
  severity: 'error' | 'warning'
  message: string
  select: JigsawSelection
  fix?: JigsawFix
}

export type JigsawFix =
  | { kind: 'create-pool'; identifier: string; label: string }
  | {
      kind: 'set-target'
      template: string
      position: [number, number, number]
      target: string
      label: string
    }

const POOL_COLORS = [
  0x38bdf8, 0xf472b6, 0xa3e635, 0xfbbf24, 0xc084fc, 0x2dd4bf, 0xfb923c, 0x818cf8, 0xf87171, 0x4ade80
]

/** Stable color per pool so a pool keeps its color across seeds. */
export function poolColor(identifier: string): number {
  let hash = 0
  for (let index = 0; index < identifier.length; index++)
    hash = (hash * 31 + identifier.charCodeAt(index)) >>> 0
  return POOL_COLORS[hash % POOL_COLORS.length]!
}

export function cssColor(color: number): string {
  return `#${color.toString(16).padStart(6, '0')}`
}

/** `BP/structures/demo/hall.mcstructure` → `demo/hall`, the pool `location`. */
export function structureLocation(path: string, behaviorPackRoot: string): string {
  const root = behaviorPackRoot.replace(/\/+$/, '')
  const prefix = root ? `${root}/structures/` : 'structures/'
  const relative = path.startsWith(prefix) ? path.slice(prefix.length) : path
  return relative.replace(/\.mcstructure$/i, '')
}

export function templateLabel(path: string | null | undefined): string {
  if (!path) return 'No structure'
  return path
    .split('/')
    .pop()!
    .replace(/\.mcstructure$/i, '')
}

/** Identifier without namespace, for compact chips. */
export function shortIdentifier(identifier: string): string {
  return identifier.includes(':') ? identifier.slice(identifier.indexOf(':') + 1) : identifier
}

export function samePosition(left: readonly number[], right: readonly number[]): boolean {
  return left[0] === right[0] && left[1] === right[1] && left[2] === right[2]
}

export function selectionKey(selection: JigsawSelection | null): string {
  if (!selection) return ''
  switch (selection.kind) {
    case 'structure':
    case 'set':
    case 'template':
      return `${selection.kind}:${selection.path}`
    case 'pool':
      return `pool:${selection.identifier}`
    case 'element':
      return `element:${selection.pool}#${selection.index}`
    case 'connector':
      return `connector:${selection.template}@${selection.position.join(',')}`
  }
}

/** Indexed lookups over one graph snapshot. */
export class JigsawModel {
  readonly pools = new Map<string, JigsawGraphPool>()
  readonly templates = new Map<string, JigsawGraphTemplate>()

  constructor(
    readonly graph: JigsawGraph,
    readonly structurePath?: string
  ) {
    for (const pool of graph.pools) this.pools.set(pool.identifier, pool)
    for (const template of graph.templates) this.templates.set(template.path, template)
  }

  get behaviorPackRoot(): string {
    return this.graph.behaviorPackRoot
  }

  structureByPath(path: string): JigsawGraphStructure | undefined {
    return this.graph.structures.find(structure => structure.path === path)
  }

  structure(identifier: string): JigsawGraphStructure | undefined {
    return this.graph.structures.find(structure => structure.identifier === identifier)
  }

  get activeStructure(): JigsawGraphStructure | undefined {
    return this.structurePath ? this.structureByPath(this.structurePath) : undefined
  }

  /** All possible physical pools behind an alias, scoped to one definition. */
  resolvePoolIdentifiers(identifier: string, structure = this.activeStructure): string[] {
    const resolved = new Set<string>()
    const seen = new Set<string>()
    const pending = [identifier]
    while (pending.length) {
      const next = pending.shift()!
      if (!next || seen.has(next)) continue
      seen.add(next)
      const targets = structure?.poolAliases?.[next]
      if (targets) pending.push(...targets)
      else resolved.add(next)
    }
    return [...resolved]
  }

  /** Pools and fallbacks, expanding aliases and stopping at cycles. */
  poolChain(identifier: string, structure = this.activeStructure): JigsawGraphPool[] {
    const chain: JigsawGraphPool[] = []
    const seen = new Set<string>()
    const pending = [identifier]
    while (pending.length) {
      for (const next of this.resolvePoolIdentifiers(pending.shift()!, structure)) {
        if (seen.has(next)) continue
        seen.add(next)
        const pool = this.pools.get(next)
        if (!pool) continue
        chain.push(pool)
        if (pool.fallback) pending.push(pool.fallback)
      }
    }
    return chain
  }

  /** Templates a pool can place, with the element that places each. */
  poolTemplates(
    identifier: string
  ): Array<{ element: JigsawGraphElement; template: JigsawGraphTemplate | undefined }> {
    const pool = this.pools.get(identifier)
    if (!pool) return []
    return pool.elements
      .filter(element => element.structurePath)
      .map(element => ({ element, template: this.templates.get(element.structurePath!) }))
  }

  totalWeight(pool: JigsawGraphPool): number {
    return pool.elements.reduce((sum, element) => sum + element.weight, 0)
  }

  /** Chance (0–1) that an element is tried first when its pool is drawn. */
  share(pool: JigsawGraphPool, element: JigsawGraphElement): number {
    const total = this.totalWeight(pool)
    return total > 0 ? element.weight / total : 0
  }

  /** Connector names that the pieces of a pool (and its fallbacks) offer. */
  offeredNames(identifier: string, structure = this.activeStructure): string[] {
    const names = new Set<string>()
    for (const pool of this.poolChain(identifier, structure)) {
      for (const { template } of this.poolTemplates(pool.identifier)) {
        for (const connector of template?.connectors ?? []) {
          if (connector.data.name) names.add(connector.data.name)
        }
      }
    }
    return [...names].sort()
  }

  /** Every target name some connector looks for, for naming new connectors. */
  wantedNames(): string[] {
    const names = new Set<string>()
    for (const template of this.graph.templates) {
      for (const connector of template.connectors) {
        if (connector.data.target) names.add(connector.data.target)
      }
    }
    return [...names].sort()
  }

  /** Whether a connector has or looks for exactly this name. */
  hasConnectorName(name: string): boolean {
    return this.graph.templates.some(template =>
      template.connectors.some(({ data }) => data.name === name || data.target === name)
    )
  }

  /** The structure sets that place a structure in the world. */
  setsOf(identifier: string): JigsawGraphStructureSet[] {
    return this.graph.structureSets.filter(set =>
      set.structures.some(entry => entry.identifier === identifier)
    )
  }

  /**
   * What to propose for a piece's connectors: what the piece already uses, then
   * what most connectors in the pack use.
   */
  connectorDefaults(template: JigsawGraphTemplate): { name: string; finalState: string } {
    const common = (field: 'name' | 'finalState', skip: (value: string) => boolean) => {
      const counts = new Map<string, number>()
      for (const entry of [template, ...this.graph.templates])
        for (const connector of entry.connectors) {
          const value = connector.data[field]
          if (skip(value)) continue
          // The piece's own connectors outweigh the rest of the pack.
          counts.set(value, (counts.get(value) ?? 0) + (entry === template ? 1000 : 1))
        }
      return [...counts].sort((left, right) => right[1] - left[1])[0]?.[0] ?? ''
    }
    return {
      name: common('name', value => !value),
      finalState: common('finalState', value => !value || value === 'minecraft:air')
    }
  }

  checkConnector(
    connector: JigsawGraphConnector,
    structure = this.activeStructure
  ): ConnectorCheck {
    const pool = connector.data.targetPool
    if (!pool) return { status: !connector.data.name ? 'unset' : 'receiver' }
    const chain = this.poolChain(pool, structure)
    if (!chain.length) return { status: 'missing-pool', pool }
    let placeable = 0
    let matches = 0
    for (const entry of chain) {
      for (const { template } of this.poolTemplates(entry.identifier)) {
        if (!template) continue
        placeable++
        matches += template.connectors.filter(
          candidate => candidate.data.name === connector.data.target
        ).length
      }
    }
    if (!placeable) return { status: 'empty-pool', pool }
    if (!matches) return { status: 'no-match', pool, target: connector.data.target }
    return { status: 'ok', matches }
  }

  /** Who references a pool: structures, connectors and fallbacks. */
  poolUsage(identifier: string): {
    structures: string[]
    connectors: number
    fallbackOf: string[]
  } {
    let connectors = 0
    for (const template of this.graph.templates) {
      connectors += template.connectors.filter(
        connector => connector.data.targetPool === identifier
      ).length
    }
    return {
      structures: this.graph.structures
        .filter(structure => structure.startPool === identifier)
        .map(structure => structure.identifier),
      connectors,
      fallbackOf: this.graph.pools
        .filter(pool => pool.fallback === identifier)
        .map(pool => pool.identifier)
    }
  }

  /** Problems that stop pieces from generating, most severe first. */
  issues(structure: JigsawGraphStructure | undefined): JigsawIssue[] {
    if (!structure) return []
    const issues: JigsawIssue[] = []
    const select: JigsawSelection = { kind: 'structure', path: structure.path }
    if (
      !this.resolvePoolIdentifiers(structure.startPool, structure).some(identifier =>
        this.pools.has(identifier)
      )
    ) {
      issues.push({
        severity: 'error',
        message: structure.startPool
          ? `Start pool ${structure.startPool} does not exist.`
          : 'Choose a start pool.',
        select,
        ...(structure.startPool
          ? {
              fix: {
                kind: 'create-pool',
                identifier: structure.startPool,
                label: 'Create pool'
              } as const
            }
          : {})
      })
    } else if (structure.startJigsawName) {
      const offered = this.offeredNames(structure.startPool, structure)
      if (!offered.includes(structure.startJigsawName)) {
        issues.push({
          severity: 'warning',
          message: `No start piece has a connector named ${structure.startJigsawName}.`,
          select
        })
      }
    }
    const checkedTemplates = new Set<string>()
    for (const identifier of structure.pools) {
      const pool = this.pools.get(identifier)
      if (!pool) continue
      if (!pool.elements.length && !pool.fallback) {
        issues.push({
          severity: 'warning',
          message: `Pool ${identifier} has no pieces.`,
          select: { kind: 'pool', identifier }
        })
      }
      if (
        pool.fallback &&
        !this.resolvePoolIdentifiers(pool.fallback, structure).some(identifier =>
          this.pools.has(identifier)
        )
      ) {
        issues.push({
          severity: 'error',
          message: `Fallback pool ${pool.fallback} of ${identifier} does not exist.`,
          select: { kind: 'pool', identifier },
          fix: { kind: 'create-pool', identifier: pool.fallback, label: 'Create pool' }
        })
      }
      for (const element of pool.elements) {
        if (!element.structurePath) continue
        const template = this.templates.get(element.structurePath)
        if (!template) {
          issues.push({
            severity: 'error',
            message: `${templateLabel(element.structurePath)} is not a structure file in this pack.`,
            select: { kind: 'element', pool: identifier, index: element.index }
          })
          continue
        }
        if (template.error) {
          issues.push({
            severity: 'error',
            message: `${templateLabel(template.path)} could not be read: ${template.error}`,
            select: { kind: 'element', pool: identifier, index: element.index }
          })
          continue
        }
        if (checkedTemplates.has(template.path)) continue
        checkedTemplates.add(template.path)
        const unset = template.connectors.filter(
          connector => this.checkConnector(connector, structure).status === 'unset'
        ).length
        if (unset) {
          issues.push({
            severity: 'warning',
            message: `${templateLabel(template.path)} has ${unset} connector${unset === 1 ? '' : 's'} to set up.`,
            select: { kind: 'element', pool: identifier, index: element.index }
          })
        }
        for (const connector of template.connectors) {
          const check = this.checkConnector(connector, structure)
          const at: JigsawSelection = {
            kind: 'connector',
            template: template.path,
            position: connector.position
          }
          if (check.status === 'missing-pool') {
            const message = `${templateLabel(template.path)} targets missing pool ${check.pool}.`
            // One fix serves every side of a piece that targets the same pool.
            if (issues.some(issue => issue.message === message)) continue
            issues.push({
              severity: 'error',
              message,
              select: at,
              fix: { kind: 'create-pool', identifier: check.pool, label: 'Create pool' }
            })
          } else if (check.status === 'empty-pool') {
            // The pool reports it itself unless a fallback stands in for its pieces.
            const message = `${templateLabel(template.path)} targets ${check.pool}, which has no pieces.`
            if (
              !this.pools.get(check.pool)?.fallback ||
              issues.some(issue => issue.message === message)
            )
              continue
            issues.push({
              severity: 'warning',
              message,
              select: at
            })
          } else if (check.status === 'no-match') {
            const offered = this.offeredNames(check.pool, structure)
            issues.push({
              severity: 'error',
              message: check.target
                ? `No piece in ${check.pool} has a connector named ${check.target}.`
                : `A connector in ${templateLabel(template.path)} has no target name.`,
              select: at,
              ...(offered.length === 1
                ? {
                    fix: {
                      kind: 'set-target',
                      template: template.path,
                      position: connector.position,
                      target: offered[0]!,
                      label: `Use ${shortIdentifier(offered[0]!)}`
                    } as const
                  }
                : {})
            })
          }
        }
      }
    }
    return issues.sort((left, right) =>
      left.severity === right.severity ? 0 : left.severity === 'error' ? -1 : 1
    )
  }
}

export const FACE_VECTORS: Record<FaceDirection, { x: number; y: number; z: number }> = {
  west: { x: -1, y: 0, z: 0 },
  east: { x: 1, y: 0, z: 0 },
  down: { x: 0, y: -1, z: 0 },
  up: { x: 0, y: 1, z: 0 },
  north: { x: 0, y: 0, z: -1 },
  south: { x: 0, y: 0, z: 1 }
}

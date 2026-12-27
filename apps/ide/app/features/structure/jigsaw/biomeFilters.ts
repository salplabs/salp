/** How a group's conditions combine. */
export type BiomeMatch = 'any_of' | 'all_of' | 'none_of'
export type BiomeGroup = { kind: 'group'; match: BiomeMatch; children: readonly BiomeNode[] }
/** One test as the file has it, so whatever else it says is kept. */
export type BiomeTest = { kind: 'test'; raw: Readonly<Record<string, unknown>> }
export type BiomeNode = BiomeGroup | BiomeTest

export const BIOME_TAG_TEST = 'has_biome_tag'
const MATCHES: readonly BiomeMatch[] = ['all_of', 'any_of', 'none_of']
const NEGATED = ['!=', '<>', 'not']

type ValueKind = 'text' | 'number' | 'boolean' | readonly string[]
/** The tests that say something about a place, not about a mob in it. */
export const BIOME_TESTS: readonly { value: string; label: string; kind: ValueKind }[] = [
  { value: BIOME_TAG_TEST, label: 'Biome tag', kind: 'text' },
  { value: 'is_biome', label: 'Biome', kind: 'text' },
  {
    value: 'is_temperature_type',
    label: 'Climate',
    kind: ['cold', 'mild', 'ocean', 'warm']
  },
  { value: 'is_temperature_value', label: 'Temperature', kind: 'number' },
  { value: 'is_humid', label: 'Humid', kind: 'boolean' },
  { value: 'is_snow_covered', label: 'Snow-covered', kind: 'boolean' }
]

export const testName = (node: BiomeTest) => String(node.raw.test ?? '')
export const testKind = (name: string): ValueKind =>
  BIOME_TESTS.find(test => test.value === name)?.kind ?? 'text'
export const isNegated = (node: BiomeTest) => NEGATED.includes(String(node.raw.operator ?? '=='))

export function biomeTest(test: string, value: unknown, operator = '=='): BiomeTest {
  return { kind: 'test', raw: { test, ...(operator === '==' ? {} : { operator }), value } }
}
export const biomeTag = (tag: string) => biomeTest(BIOME_TAG_TEST, tag)

/** The same test with other fields; the default operator is left out. */
export function changeTest(node: BiomeTest, change: Record<string, unknown>): BiomeTest {
  const raw = { ...node.raw, ...change }
  if (raw.operator === '==') delete raw.operator
  return { kind: 'test', raw }
}

const group = (match: BiomeMatch, children: readonly BiomeNode[]): BiomeGroup => ({
  kind: 'group',
  match,
  children
})

function parseNode(value: unknown): BiomeNode[] {
  if (Array.isArray(value)) return [group('all_of', value.flatMap(parseNode))]
  if (!value || typeof value !== 'object') return []
  // One object may hold a test and groups side by side; all of them have to pass.
  const rest: Record<string, unknown> = {}
  const parts: BiomeNode[] = []
  for (const [key, entry] of Object.entries(value)) {
    const match = MATCHES.find(match => match === key)
    if (match && Array.isArray(entry)) parts.push(group(match, entry.flatMap(parseNode)))
    else rest[key] = entry
  }
  if (Object.keys(rest).length) parts.unshift({ kind: 'test', raw: rest })
  return parts.length > 1 ? [group('all_of', parts)] : parts
}

/** A definition's `biome_filters` as one group; no conditions mean every biome. */
export function parseBiomeFilter(value: unknown): BiomeGroup {
  let root = group('all_of', parseNode(value))
  for (;;) {
    const [only, more] = root.children
    if (more || only?.kind !== 'group') break
    // A group around a single group adds nothing, unless it turns it around.
    if (root.match === 'none_of') break
    root = only
  }
  if (root.match === 'none_of' || root.children.length > 1) return root
  // With one condition both mean the same. A second biome is an alternative to it, but a
  // second exclusion has to hold as well: "not a or not b" is true everywhere.
  const [only] = root.children
  return group(only?.kind === 'test' && isNegated(only) ? 'all_of' : 'any_of', root.children)
}

const writeNode = (node: BiomeNode): Record<string, unknown> =>
  node.kind === 'test' ? { ...node.raw } : { [node.match]: node.children.map(writeNode) }

/** The value for the file; undefined when every biome is allowed. */
export function writeBiomeFilter(root: BiomeGroup): unknown[] | undefined {
  if (!root.children.length) return undefined
  return root.match === 'all_of' || (root.match === 'any_of' && root.children.length === 1)
    ? root.children.map(writeNode)
    : [writeNode(root)]
}

const readable = (value: unknown) => String(value ?? '').replace(/_/g, ' ')
function describeNode(node: BiomeNode): string {
  if (node.kind === 'group') return `(${describeGroup(node)})`
  const name = testName(node)
  const text =
    name === BIOME_TAG_TEST || name === 'is_biome'
      ? readable(node.raw.value)
      : readable(name).replace(/^is /, '')
  return isNegated(node) || node.raw.value === false ? `not ${text}` : text
}
function describeGroup(root: BiomeGroup): string {
  const parts = root.children.map(describeNode)
  return root.match === 'none_of'
    ? `not ${parts.join(', ')}`
    : parts.join(root.match === 'any_of' ? ' or ' : ' and ')
}
/** The filter in a few words, for a section's title line. */
export const biomeSummary = (root: BiomeGroup) =>
  root.children.length ? describeGroup(root) : 'Every biome'

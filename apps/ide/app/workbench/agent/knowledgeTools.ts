import type {
  JsonEditorDynamicProperty,
  JsonEditorModel,
  JsonEditorProperty
} from '@salpland/ide-runtime/protocol'
import type { KnowledgeRequest, KnowledgeResponse } from '@salpland/ide-runtime/browser'

/** Bedrock knowledge for the agent: schemas from the language server, docs and vanilla samples from the Rust service. */
export type AgentKnowledgeHost = {
  /** Schema models at `pointers` of `source`, analysed as if it were the file at `path`. */
  schemaModels(
    path: string,
    source: string,
    pointers: readonly string[],
    recursive: boolean
  ): Promise<readonly (JsonEditorModel | null)[]>
  request(request: KnowledgeRequest): Promise<KnowledgeResponse>
}

const MAX_LINES = 260
const MAX_VALUES = 24

export function pointerSegments(pointer: string): string[] {
  const trimmed = pointer.trim()
  if (!trimmed || trimmed === '/') return []
  return trimmed
    .replace(/^\//, '')
    .split('/')
    .map(segment => segment.replace(/~1/g, '/').replace(/~0/g, '~'))
}

export function toPointer(segments: readonly string[]): string {
  return segments.length
    ? `/${segments.map(segment => segment.replace(/~/g, '~0').replace(/\//g, '~1')).join('/')}`
    : ''
}

/**
 * The smallest document that reaches `pointer` under `format_version`. No identifiers are copied from real
 * files, so the language server never sees a duplicate while the lookup runs.
 */
export function schemaSkeleton(
  pointer: string,
  formatVersion: string | null
): Record<string, unknown> {
  const segments = pointerSegments(pointer)
  const root: Record<string, unknown> = formatVersion ? { format_version: formatVersion } : {}
  if (segments[0] !== undefined) root[segments[0]] = branch(segments, 1)
  return root
}

/** The value stored under `segments[index - 1]`: an object, or an array when the next step is an index. */
function branch(segments: readonly string[], index: number): unknown {
  const segment = segments[index]
  if (segment === undefined) return {}
  if (/^\d+$/.test(segment)) {
    const array: unknown[] = Array.from({ length: Number(segment) }, () => ({}))
    array.push(branch(segments, index + 1))
    return array
  }
  return { [segment]: branch(segments, index + 1) }
}

function sentence(text: string | null | undefined, max = 160): string {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  const first = /^(.+?[.!?])(\s|$)/.exec(clean)?.[1] ?? clean
  return first.length > max ? `${first.slice(0, max - 1)}…` : first
}

function describeProperty(
  property: JsonEditorProperty,
  depth: number,
  indent: string,
  lines: string[]
) {
  if (lines.length >= MAX_LINES || property.do_not_suggest) return
  const facts: string[] = []
  if (property.types.length) facts.push(property.types.join(' | '))
  const values = property.value_options.length
    ? property.value_options.map(option => JSON.stringify(option.value))
    : property.values.map(value => JSON.stringify(value))
  if (values.length)
    facts.push(
      `one of ${values.slice(0, MAX_VALUES).join(', ')}${values.length > MAX_VALUES ? ` …+${values.length - MAX_VALUES}` : ''}`
    )
  if (property.default !== undefined && property.default !== null)
    facts.push(`default ${JSON.stringify(property.default)}`)
  if (property.required) facts.push('required')
  if (property.deprecated) facts.push('deprecated')
  const about =
    sentence(property.description ?? property.markdown_description) ||
    (property.title && property.title !== property.name ? property.title : '')
  lines.push(
    `${indent}- ${property.name}${facts.length ? ` (${facts.join(', ')})` : ''}${about ? ` — ${about}` : ''}`
  )
  if (depth > 1) {
    for (const child of property.properties)
      describeProperty(child, depth - 1, `${indent}  `, lines)
    if (property.items?.properties.length) {
      lines.push(`${indent}  items:`)
      for (const child of property.items.properties)
        describeProperty(child, depth - 1, `${indent}    `, lines)
    }
  }
}

function describeDynamic(dynamic: JsonEditorDynamicProperty): string {
  const keys = [
    ...dynamic.property_name_values,
    ...dynamic.key_patterns.map(pattern => `/${pattern}/`)
  ].slice(0, MAX_VALUES)
  const types = dynamic.value_types.length ? `: ${dynamic.value_types.join(' | ')}` : ''
  const about = sentence(dynamic.description) || dynamic.title || ''
  return `Also accepts other keys${keys.length ? ` (${keys.join(', ')})` : ''}${types}${about ? ` — ${about}` : ''}`
}

export function formatSchema(input: {
  path: string
  pointer: string
  formatVersion: string | null
  model: JsonEditorModel | null
  parent: JsonEditorModel | null
  depth: number
}): { ok: boolean; output: string } {
  const { path, pointer, model, parent } = input
  const where = pointer || '/'
  if (!model || !model.fileType) {
    return {
      ok: false,
      output: `Salp has no schema for ${path}. Check the pack folder and file name (e.g. BP/entities/<name>.json, RP/entity/<name>.entity.json).`
    }
  }
  const header = `Schema for ${path} (${model.fileType}) at ${where}${input.formatVersion ? `, format_version ${input.formatVersion}` : ''}`
  const lines = [header]
  if (model.truncated)
    lines.push(
      'This schema projection is incomplete because it reached the request budget. Request a narrower pointer to expand omitted descendants; missing fields are not proof that a property is unsupported.'
    )
  const name = pointerSegments(pointer).at(-1)
  const self = name ? parent?.properties.find(property => property.name === name) : undefined
  if (self) {
    const about = self.description ?? self.markdown_description
    lines.push(
      `${self.title && self.title !== self.name ? `${self.name} (${self.title})` : self.name}${about ? ` — ${about.replace(/\s+/g, ' ').trim()}` : ''}`
    )
    if (self.deprecated) lines.push('Deprecated.')
  }
  const properties = model.properties.filter(property => !property.do_not_suggest)
  if (properties.length) {
    lines.push(`Properties (${properties.length}):`)
    for (const property of properties) describeProperty(property, input.depth, '', lines)
    if (lines.length >= MAX_LINES) lines.push(`…more properties. Narrow the pointer to see them.`)
  }
  if (model.allowsDynamicProperties && model.dynamicProperties)
    lines.push(describeDynamic(model.dynamicProperties))
  if (!model.truncated && !properties.length && !model.dynamicProperties && !self) {
    return {
      ok: false,
      output: `${header}\nNothing is defined at this location. Check the pointer, or look up its parent to see what is allowed there.`
    }
  }
  return { ok: true, output: lines.join('\n') }
}

export function formatKnowledge(response: KnowledgeResponse): string {
  switch (response.type) {
    case 'docs': {
      if (!response.results.length)
        return 'No Bedrock documentation matched. Try other words, or a component or identifier name.'
      const items = response.results.map(
        (result, index) =>
          `${index + 1}. ${result.title} [${result.source === 'learn' ? 'Microsoft Learn' : result.source === 'wiki' ? 'Bedrock Wiki' : 'bedrock.dev'}]\n   ${result.url}${result.snippet ? `\n   ${result.snippet}` : ''}`
      )
      return `${items.join('\n')}\nRead a page with BedrockDocs { url }.`
    }
    case 'doc':
      return `# ${response.title}\nSource: ${response.url}\n\n${response.markdown}${response.truncated ? '\n\n(The page was shortened.)' : ''}`
    case 'vanilla': {
      if (!response.files.length)
        return 'No vanilla file matches that identifier. Try the name without a namespace, e.g. bee or oak_log.'
      const version = response.version ? ` (bedrock-samples ${response.version})` : ''
      const files = response.files.map(file => `- ${file.path}`).join('\n')
      const primary = response.primary
        ? `\n\n${response.primary.path}:\n\`\`\`json\n${response.primary.text}\n\`\`\`${response.primary.truncated ? '\n(Shortened.)' : ''}`
        : ''
      return `Vanilla files${version}:\n${files}${primary}\nRead another with VanillaExample { path }.`
    }
    case 'vanillaFile':
      return `${response.path} (${response.url}):\n\`\`\`json\n${response.text}\n\`\`\`${response.truncated ? '\n(Shortened.)' : ''}`
    case 'vanillaImage':
      return `${response.path} (${response.url}). View it with ViewTexture { vanilla }.`
  }
}

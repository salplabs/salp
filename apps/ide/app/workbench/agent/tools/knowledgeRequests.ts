import type { ToolResult } from '@salplabs/agent-host/toolBroker'
import type { AgentWorkspace } from '../changes/workspace'
import { done, numberOf, requirePath, textOf } from './toolInput'
import { parseJsonc } from './jsonc'
import {
  formatKnowledge,
  formatSchema,
  pointerSegments,
  toPointer,
  type AgentKnowledgeHost
} from './knowledgeTools'
import { schemaLookupContext } from './schemaContext'

function knowledgeOf(workspace: AgentWorkspace): AgentKnowledgeHost | ToolResult {
  return workspace.knowledge ?? done('Bedrock knowledge is not available in this IDE.', false)
}

async function formatVersionOf(
  workspace: AgentWorkspace,
  path: string,
  effectiveSource: string | null
): Promise<string | null> {
  const read = async (file: string, source?: string | null) => {
    const text = source === undefined ? await workspace.readText(file) : source
    if (text === null || text.length > 128_000) return null
    try {
      const value = parseJsonc(text) as { format_version?: unknown }
      return typeof value?.format_version === 'string' ? value.format_version : null
    } catch {
      return null
    }
  }
  const own = await read(path, effectiveSource)
  if (own) return own
  const slash = path.lastIndexOf('/')
  const folder = slash < 0 ? '' : path.slice(0, slash)
  try {
    let inspected = 0
    for (const entry of await workspace.listDirectory(folder)) {
      if (entry.kind !== 'file' || !entry.name.endsWith('.json')) continue
      if (++inspected > 16) break
      const sibling = await read(folder ? `${folder}/${entry.name}` : entry.name)
      if (sibling) return sibling
    }
  } catch {
    // A planned folder may not exist yet.
  }
  return null
}

export async function lookupSchema(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const knowledge = knowledgeOf(workspace)
  if ('output' in knowledge) return knowledge
  const path = requirePath(input)
  if (typeof path !== 'string') return path
  if (!/\.json$/i.test(path))
    return done('LookupSchema reads JSON files. Use a path ending in .json.', false)
  const pointer = toPointer(pointerSegments(textOf(input, 'pointer') ?? ''))
  const depth = Math.min(3, Math.max(1, numberOf(input, 'depth') ?? 1))
  const effectiveSource = await workspace.readText(path)
  const formatVersion =
    textOf(input, 'format_version')?.trim() ||
    (await formatVersionOf(workspace, path, effectiveSource))
  const context = schemaLookupContext(pointer, formatVersion, effectiveSource)
  const segments = pointerSegments(context.pointer)
  const parent = segments.length ? toPointer(segments.slice(0, -1)) : null
  const [model, parentModel] = await knowledge.schemaModels(
    path,
    context.source,
    parent === null ? [context.pointer] : [context.pointer, parent],
    depth > 1
  )
  const result = formatSchema({
    path,
    pointer,
    formatVersion,
    model: model ?? null,
    parent: parentModel ?? null,
    depth
  })
  const notes = [...context.notes]
  if (!context.complete && !result.ok && model?.fileType)
    notes.push(
      'Incomplete context means an empty projection is not proof that this property is unsupported.'
    )
  return Object.assign(
    done([result.output, ...notes.map(note => `Context: ${note}`)].join('\n'), result.ok),
    {
      data: {
        version: 1 as const,
        completeness: {
          complete: result.ok && context.complete && !model?.truncated,
          returned: model?.properties.length ?? 0,
          ...(notes.length
            ? { reason: notes.join(' ') }
            : model?.truncated
              ? { reason: 'Schema projection reached the request budget.' }
              : {})
        }
      }
    }
  )
}

export async function bedrockDocs(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const knowledge = knowledgeOf(workspace)
  if ('output' in knowledge) return knowledge
  const url = textOf(input, 'url')?.trim()
  const query = textOf(input, 'query')?.trim()
  if (!url && !query) return done('Pass query to search or url to read a page.', false)
  const response = await knowledge.request(
    url ? { type: 'readDoc', url } : { type: 'searchDocs', query: query!, limit: 6 }
  )
  return done(formatKnowledge(response))
}

export async function vanillaExample(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const knowledge = knowledgeOf(workspace)
  if ('output' in knowledge) return knowledge
  const edition = input.preview === true ? ('preview' as const) : ('stable' as const)
  const path = textOf(input, 'path')?.trim()
  const identifier = textOf(input, 'identifier')?.trim()
  if (!path && !identifier)
    return done('Pass identifier to search, or path to read a listed file.', false)
  const response = await knowledge.request(
    path
      ? { type: 'readVanilla', path, edition }
      : { type: 'vanillaExample', identifier: identifier!, edition }
  )
  return done(formatKnowledge(response))
}

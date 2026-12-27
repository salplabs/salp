type BundledNotices = {
  coverage: string
  missing: string[]
  inventory?: { target: string; binaries: Array<{ name: string; version: string }> }
  notices: Array<{ id: string; text: string; components?: string[] }>
}

const BUNDLED_NOTICES_URL = '/licenses/notices.json'
const MAX_PAYLOAD_BYTES = 12 * 1024 * 1024
const MAX_NOTICES = 3000

/** Reads the offline notice payload emitted next to the frontend bundle. */
export async function loadBundledNotices(
  fetcher: (url: string) => Promise<Pick<Response, 'ok' | 'status' | 'text'>> = fetch
): Promise<BundledNotices> {
  const response = await fetcher(BUNDLED_NOTICES_URL)
  if (!response.ok) throw new Error(`Notices unavailable (${response.status})`)
  const text = await response.text()
  if (new TextEncoder().encode(text).length > MAX_PAYLOAD_BYTES)
    throw new Error('Notice payload is too large')
  const data = JSON.parse(text)
  if (
    data.version !== 1 ||
    typeof data.coverage !== 'string' ||
    !Array.isArray(data.missing) ||
    data.missing.some((item: unknown) => typeof item !== 'string') ||
    !Array.isArray(data.notices) ||
    data.notices.length > MAX_NOTICES ||
    data.notices.some(
      (item: unknown) =>
        !item ||
        typeof item !== 'object' ||
        typeof (item as { id?: unknown }).id !== 'string' ||
        typeof (item as { text?: unknown }).text !== 'string'
    )
  )
    throw new Error('Invalid bundled notice format')
  if (
    data.inventory &&
    (typeof data.inventory.target !== 'string' ||
      !Array.isArray(data.inventory.binaries) ||
      data.inventory.binaries.length > 16 ||
      data.inventory.binaries.some(
        (item: unknown) =>
          !item ||
          typeof item !== 'object' ||
          typeof (item as { name?: unknown }).name !== 'string' ||
          typeof (item as { version?: unknown }).version !== 'string'
      ))
  )
    throw new Error('Invalid bundled component inventory')
  return data as BundledNotices
}

const RULE = '='.repeat(78)

/** Plain-text rendering for a read-only editor tab: a summary followed by every full text. */
export function formatBundledNotices(payload: BundledNotices, version?: string): string {
  const lines = [
    `Salp${version ? ` ${version}` : ''}: licenses and third-party notices`,
    '',
    payload.coverage
  ]
  const binaries = payload.inventory?.binaries ?? []
  if (binaries.length) {
    lines.push('', `Native components (${payload.inventory!.target}):`)
    for (const item of binaries) lines.push(`  ${item.name} ${item.version}`)
  }
  if (payload.missing.length) {
    lines.push('', 'Notice text unavailable:')
    for (const id of payload.missing) lines.push(`  ${id}`)
  }
  lines.push('', `Contents (${payload.notices.length}):`)
  for (const item of payload.notices) lines.push(`  ${item.id}`)
  for (const item of payload.notices) {
    const components = item.components ?? [item.id]
    lines.push('', '', RULE, item.id)
    if (components.length !== 1 || components[0] !== item.id)
      lines.push(`Components: ${components.join(', ')}`)
    lines.push(RULE, '', item.text.replace(/\s+$/, ''))
  }
  return `${lines.join('\n')}\n`
}

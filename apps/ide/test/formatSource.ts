/** Stands in for the language worker's formatter: JSON indented as `salp.format.indent` asks. */
export async function formatSource(input: { path: string; source: string; config?: string }) {
  const indent = JSON.parse(input.config || '{}').salp?.format?.indent
  return input.path.endsWith('.json')
    ? `${JSON.stringify(JSON.parse(input.source), null, indent ?? '\t')}\n`
    : null
}

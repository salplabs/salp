export type BenchmarkAdapter = {
  filter(query: string): void
  select(id: string): void
  decorate(value: boolean): void
  settle(): Promise<void>
  dispose(): void
}
const fixtureRows = Array.from({ length: 10_000 }, (_, index) => ({
  id: `file-${index}`,
  label: `entity_${String(index).padStart(5, '0')}.json`
}))
export const filteredRows = (query: string) => fixtureRows.filter(row => row.label.includes(query))

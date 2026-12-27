/**
 * Microbench: linear files.find getFile vs dense URI→index Workspace.getFile.
 * Run:
 *   pnpm -C apps/ide exec vp test --config scripts/workspace-getFile-performance.vitest.ts
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { Text } from '@codemirror/state'
import { expect, it } from 'vitest'
import { LSPClient, Workspace, type WorkspaceFile } from '@salpland/codemirror-lsp'

type BenchFile = WorkspaceFile & { marker: number }

function stubFile(uri: string, marker: number): BenchFile {
  return {
    uri,
    languageId: 'plaintext',
    version: 0,
    doc: Text.of(['']),
    marker,
    getView: () => null
  }
}

class IndexedWorkspace extends Workspace {
  files: BenchFile[] = []
  syncFiles() {
    return []
  }
  openFile() {}
  closeFile() {}
  seed(files: BenchFile[]) {
    for (const file of files) this.trackFile(file)
  }
}

function linearGetFile(files: readonly BenchFile[], uri: string): BenchFile | null {
  return files.find(file => file.uri === uri) ?? null
}

function percentile(samples: number[], ratio: number): number {
  const ordered = samples.slice().sort((a, b) => a - b)
  return ordered[Math.min(ordered.length - 1, Math.floor(ordered.length * ratio))]!
}

function measure(
  label: string,
  n: number,
  run: () => number
): {
  label: string
  n: number
  totalMs: number
  p50Ms: number
  p95Ms: number
  checksum: number
} {
  const warmups = 20
  const iterations = 80
  for (let index = 0; index < warmups; index++) run()
  const samples: number[] = []
  let checksum = 0
  for (let index = 0; index < iterations; index++) {
    const started = performance.now()
    checksum += run()
    samples.push(performance.now() - started)
  }
  return {
    label,
    n,
    totalMs: samples.reduce((sum, value) => sum + value, 0),
    p50Ms: percentile(samples, 0.5),
    p95Ms: percentile(samples, 0.95),
    checksum
  }
}

it('measures linear vs indexed getFile at N=64/256/1024', () => {
  const output = process.env.BENCH_OUTPUT ?? '/opt/cursor/artifacts/workspace-getFile-bench.jsonl'
  mkdirSync('/opt/cursor/artifacts', { recursive: true })
  const rows: ReturnType<typeof measure>[] = []

  for (const n of [64, 256, 1024] as const) {
    const files = Array.from({ length: n }, (_, index) =>
      stubFile(`file:///pack/doc_${String(index).padStart(4, '0')}.json`, index)
    )
    const uris = files.map(file => file.uri)
    // Hit every URI once per sample, ending on the last (worst linear case).
    const probe = [...uris.slice().reverse(), ...uris]

    const linear = measure('linear-find', n, () => {
      let sum = 0
      for (const uri of probe) sum += linearGetFile(files, uri)?.marker ?? -1
      return sum
    })

    const workspace = new IndexedWorkspace(new LSPClient())
    workspace.seed(files)
    const indexed = measure('indexed-map', n, () => {
      let sum = 0
      for (const uri of probe) sum += (workspace.getFile(uri) as BenchFile | null)?.marker ?? -1
      return sum
    })

    expect(indexed.checksum).toBe(linear.checksum)
    expect(workspace.getFile(uris[n - 1]!)?.uri).toBe(uris[n - 1])
    expect(workspace.getFile('file:///missing')).toBeNull()
    rows.push(linear, indexed)
    appendFileSync(output, `${JSON.stringify(linear)}\n${JSON.stringify(indexed)}\n`)
  }

  const linear1024 = rows.find(row => row.label === 'linear-find' && row.n === 1024)!
  const indexed1024 = rows.find(row => row.label === 'indexed-map' && row.n === 1024)!
  expect(indexed1024.p50Ms).toBeLessThan(linear1024.p50Ms)

  console.log(JSON.stringify({ output, rows }, null, 2))
})

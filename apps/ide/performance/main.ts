import '../app/assets/css/main.css'
import '../solid/app-shell.tokens.css'
import type { BenchmarkAdapter } from './contracts'

const framework = 'solid'
const { mount } = await import('./solid')
const target = document.getElementById('fixture')!
const result = document.getElementById('result')!
const run = document.getElementById('run')! as HTMLButtonElement
const title = document.getElementById('framework')!
title.textContent = framework
let adapter: BenchmarkAdapter | undefined
const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
function layout() {
  target.getBoundingClientRect()
  for (const row of target.querySelectorAll('[role=treeitem]')) row.getBoundingClientRect()
}
function summary(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  return {
    count: sorted.length,
    p50: sorted[Math.floor(sorted.length * 0.5)],
    p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))],
    min: sorted[0],
    max: sorted.at(-1),
    samples: values
  }
}
run.addEventListener('click', async () => {
  run.disabled = true
  result.textContent = 'Running…'
  const measurements: Record<string, number[]> = {
    mount: [],
    filter: [],
    selection: [],
    decorations: []
  }
  try {
    // The native tree module is loaded before timing. Keep fixture inputs
    // constant across repeated runs.
    for (let index = 0; index < 23; index++) {
      adapter?.dispose()
      await frame()
      const start = performance.now()
      adapter = await mount(target)
      await adapter.settle()
      layout()
      if (index >= 3) measurements.mount!.push(performance.now() - start)
    }
    for (const [name, operation] of [
      ['filter', (index: number) => adapter!.filter(index % 2 ? '' : 'entity_000')],
      ['selection', (index: number) => adapter!.select(`file-${index % 10}`)],
      ['decorations', (index: number) => adapter!.decorate(index % 2 === 0)]
    ] as const) {
      adapter.filter('')
      await adapter.settle()
      for (let index = 0; index < 60; index++) {
        await frame()
        const start = performance.now()
        operation(index)
        await adapter.settle()
        layout()
        if (index >= 10) measurements[name]!.push(performance.now() - start)
      }
    }
    result.textContent = JSON.stringify(
      {
        framework,
        mode: import.meta.env.PROD ? 'production' : 'development',
        userAgent: navigator.userAgent,
        viewport: [innerWidth, innerHeight],
        fixture: { files: 10000, viewport: [600, 400], rowHeight: 26, overscan: 8 },
        scope:
          'Real explorer tree/row components: state update + framework flush + forced layout; excludes filesystem, ranking, paint and full IDE startup.',
        renderedRows: target.querySelectorAll('[role=treeitem]').length,
        results: Object.fromEntries(
          Object.entries(measurements).map(([key, values]) => [key, summary(values)])
        )
      },
      null,
      2
    )
  } catch (error) {
    result.textContent = String(error)
  } finally {
    run.disabled = false
  }
})
adapter = await mount(target)

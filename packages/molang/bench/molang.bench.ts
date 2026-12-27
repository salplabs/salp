import { describe, test } from 'vite-plus/test'
import benchmark from '../../../testdata/molang/benchmark.json'
import { Compiler } from '../src/compiler'
import { Molang } from '../src/index'

/**
 * The corpus is shared as JSON so other runners can consume the exact same
 * expressions without depending on Deno or copying benchmark strings.
 */
const EXPR_MEDIUM = benchmark.pipeline

const environment = {
  variable: { hand_bob: 0, t: 0 },
  query: {
    life_time: () => 0.1,
    is_on_ground: () => 1,
    is_alive: () => 1,
    position_delta: () => 2
  }
}

describe('Pipeline', () => {
  new Molang(environment)
  const compiler = new Compiler(environment, false)
  test('shared Rust instructions and host binding', async ({ bench }) => {
    await bench('shared Rust instructions and host binding', () => {
      compiler.parse(EXPR_MEDIUM)
    }).run()
  })
})

for (const { name, source: expression } of benchmark.corpus) {
  describe(`Corpus/${name}`, () => {
    const linker = new Compiler(environment, false)
    const full = new Molang(environment, { useCache: false })
    const cached = new Molang(environment, { useCache: true })
    cached.execute(expression)
    const cold = new Molang(environment, { useCache: true })
    const program = cached.compile(expression)
    const dynamic = new Molang(environment, { useCache: true, dynamicPaths: true })
    const dynamicProgram = dynamic.compile(expression)

    // Rust instructions are cached per source, so this measures host linking.
    test('link only', async ({ bench }) => {
      await bench('link only', () => {
        linker.parse(expression)
      }).run()
    })
    test('compile and first execution', async ({ bench }) => {
      await bench('compile and first execution', () => {
        cold.clearCache()
        cold.compile(expression).execute(environment)
      }).run()
    })
    test('compiled program', async ({ bench }) => {
      await bench('compiled program', () => {
        program.run(environment)
      }).run()
    })
    test('dynamic compiled program', async ({ bench }) => {
      await bench('dynamic compiled program', () => {
        dynamicProgram.run(environment)
      }).run()
    })
    test('full execution', async ({ bench }) => {
      await bench('full execution', () => {
        full.execute(expression)
      }).run()
    })
    test('cached execution', async ({ bench }) => {
      await bench('cached execution', () => {
        cached.execute(expression)
      }).run()
    })
  })
}

describe('Micro/eval', () => {
  const full = new Molang(environment, { useCache: false })
  const cached = new Molang(environment, { useCache: true })
  const expressions = benchmark.micro

  for (const [name, expression] of Object.entries(expressions)) {
    cached.execute(expression)
    test(`${name} full`, async ({ bench }) => {
      await bench(`${name} full`, () => {
        full.execute(expression)
      }).run()
    })
    test(`${name} cached`, async ({ bench }) => {
      await bench(`${name} cached`, () => {
        cached.execute(expression)
      }).run()
    })
  }
})

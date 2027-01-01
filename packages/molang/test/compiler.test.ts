import { describe, expect, it, vi } from 'vite-plus/test'
import { Molang, onIndexedWrite, type MolangEnvironment } from '../src/index'

describe('shared Rust compiler and JavaScript instruction linker', () => {
  it('initializes the Rust compiler lazily for the first parse in either mode', async () => {
    vi.resetModules()
    const { Molang: FreshMolang } = await import('../src/index')
    const initialization = vi.spyOn(WebAssembly, 'Module')
    try {
      const runtime = new FreshMolang()
      expect(initialization).not.toHaveBeenCalled()
      expect(runtime.execute('2+3')).toBe(5)
      expect(runtime.execute('v.x=0;loop(3,{v.x=v.x+1;});return v.x;')).toBe(3)
      expect(runtime.compile('2+3').staticValue).toBe(5)
      expect(initialization).toHaveBeenCalledTimes(1)
    } finally {
      initialization.mockRestore()
    }
  })

  it('links decimal source spans with native preview semantics', () => {
    const runtime = new Molang()
    for (const [source, value] of [
      ['. 25F', 0.25],
      ['-001.5f', -1.5],
      ['(0.12345678901234567)', Number('0.12345678901234567')],
      ['true + false + null', 1],
      ['1.2.3', 0]
    ] as const)
      expect(runtime.execute(source), source).toEqual(value)
  })

  it('identifies only host variable write targets from linked instructions', () => {
    const molang = new Molang()
    const first = molang.compile(
      'v.flags[0] ? v.ids[v.index[0]] = 1; for_each(variable.item[0], [1], { t.copy = v.item; });'
    )
    expect(molang.compile('v.read[0]').assignedVariables).toBeUndefined()
    expect(first.indexedAssignments).toBe(true)
    const observe = vi.fn()
    const variable = { flags: [1], index: [2], ids: [], item: [] }
    const env = { variable, [onIndexedWrite]: observe }
    new Molang(env, { useCache: true }).execute(first.source)
    expect(observe.mock.calls).toEqual([
      [variable.ids, 2, 0],
      [variable.item, 0, 0]
    ])
    expect(molang.compile('v.pose.lift = 3;').assignedVariables).toEqual(new Set(['pose']))
    expect(molang.compile("return 'v.missing = 2;';").assignedVariables).toBeUndefined()
  })

  it('retains the original containers of statically bound writes', () => {
    const box = { n: 1 }
    const environment = { variable: { box } }
    const molang = new Molang(environment)
    const source = 'v.box.n=v.box.n+1;'
    const program = molang.compile(source)
    environment.variable.box = { n: 0 }
    expect(molang.compile('v.box.n').boundObjects).toBeUndefined()
    expect(
      new Molang(environment, { dynamicPaths: true }).compile(source).boundObjects
    ).toBeUndefined()
    expect(program.boundObjects).toEqual(new Set([box]))
    program.run(environment)
    expect(box.n).toBe(2)
    expect(environment.variable.box.n).toBe(0)
  })

  it('parses uncached and cached execution through the same Rust frontend', () => {
    const sources = [
      '1.2.3',
      '.1.2?2:3',
      '1-- 2',
      '1---2',
      'v.x++',
      "'unterminated",
      'v.x=@',
      ';; v.y = 2;; return v.y;',
      'return 5',
      'TRUE + False',
      'q.subject -> q.value * 2',
      'q.subject -> q.value * q.subject -> q.value',
      'q.missing -> q.value',
      'v.list = [1, 2]; v.list[1] = 7; return v.list[1];'
    ]
    const environment = () => ({ query: { value: 3, subject: { query: { value: 4 } } } })
    for (const source of sources) {
      const uncached = new Molang(environment()).execute(source)
      expect(new Molang(environment(), { useCache: true }).execute(source), source).toEqual(
        uncached
      )
      expect(
        new Molang(environment(), { useCache: true, dynamicPaths: true }).execute(source),
        source
      ).toEqual(uncached)
    }
  })

  it('rebinds replaced host scopes on every uncached execution', () => {
    const environment = { variable: { value: 1 } }
    const runtime = new Molang(environment)
    expect(runtime.execute('v.value')).toBe(1)
    environment.variable = { value: 2 }
    expect(runtime.execute('v.value')).toBe(2)
  })

  it.each([false, true])(
    'binds executeIn reads and writes to its argument (cached=%s)',
    useCache => {
      const original = { variable: { x: 1 } }
      const other = { variable: { x: 9 } }
      const runtime = new Molang(original, { useCache })
      expect(runtime.execute('v.x')).toBe(1)
      expect(runtime.executeIn('v.x', other)).toBe(9)
      runtime.executeIn('v.x=4;', other)
      expect(other.variable.x).toBe(4)
      expect(runtime.execute('v.x')).toBe(1)
      expect(runtime.executeIn('v.x', { 'variable.x': 5 })).toBe(5)
    }
  )

  it('aliases only the scope in dynamic paths, flat keys and slots', () => {
    const env = { variable: { t: 7, temp: 9 } }
    const runtime = new Molang(env, {
      useCache: true,
      dynamicPaths: true,
      slots: { 'variable.t': 0 }
    })
    expect(runtime.execute('v.t')).toBe(7)
    expect(runtime.executeIn('v.t', { 'variable.t': 11 })).toBe(11)
    expect(runtime.compile('v.t').run(env, new Float64Array([13]))).toBe(13)
  })

  it('updates both the slot and the environment for a for_each target', () => {
    const env = { variable: { sum: 0, item: 0 } }
    const runtime = new Molang(env, { dynamicPaths: true, slots: { 'variable.item': 0 } })
    const slots = new Float64Array(1)
    const program = runtime.compile('for_each(v.item,[2,3],{v.sum=v.sum+v.item;});return v.sum;')
    expect(program.run(env, slots)).toBe(5)
    expect(slots[0]).toBe(3)
    expect(env.variable.item).toBe(3)
  })

  it.each([false, true])('propagates a return in a redirect (cached=%s)', useCache => {
    const runtime = new Molang({ query: { subject: {} } }, { useCache })
    expect(runtime.execute('q.subject -> { return 7; }')).toBe(7)
  })

  it.each([false, true])(
    'reads absent array elements without creating arrays (cached=%s)',
    useCache => {
      const variable = {}
      const runtime = new Molang({ variable }, { useCache })
      expect(runtime.execute('v.items[0]')).toBe(0)
      expect(variable).not.toHaveProperty('items')
      expect(runtime.execute('v.items[0](); return v.items ?? 3;')).toBe(3)
      expect(variable).not.toHaveProperty('items')
    }
  )

  it('prepares fresh environments even for constant compiled programs', () => {
    const environment: MolangEnvironment = {}
    expect(new Molang().compile('2 + 3').execute(environment)).toBe(5)
    expect(typeof (environment.math as Record<string, unknown>).sqrt).toBe('function')
  })

  it.each([0, 1])('returns the selected conditional branch when is_alive is %s', is_alive => {
    const environment = { query: { is_alive } }
    const source = 'q.is_alive ? RETURN 2 : RETURN 3;'
    const runtime = new Molang(environment)
    expect(runtime.compile(source).execute(environment)).toBe(is_alive ? 2 : 3)
    expect(runtime.execute(source)).toBe(is_alive ? 2 : 3)
  })

  it('preserves suppressed return metadata and eager path binding', () => {
    const environment = { variable: {} }
    const program = new Molang(environment).compile('return v.created.value')
    expect(program.run(environment)).toBe(0)
    expect(program.isStatic).toBe(false)
    expect(program.staticValue).toBeUndefined()
    expect(environment.variable).toEqual({ created: {} })
  })

  it('keeps numeric normalization and invalid-source compile behavior', () => {
    const runtime = new Molang({}, { useCache: true })
    expect(runtime.compile('1.2.3').staticValue).toBe(0)
    expect(runtime.execute('1.2.3')).toBe(0)
    for (const source of ['.1.2+1', '!.1.2', '.1.2 == 0']) expect(runtime.execute(source)).toBe(0)
    expect(runtime.execute('.1.2?2:3')).toBe(2)
    expect(runtime.execute('1-- 2')).toBe(3)
    expect(runtime.execute('1---2')).toBe(-1)
    expect(() => runtime.compile('v.x=@')).toThrow()
    expect(runtime.execute('1/0')).toBe(0)
    expect(runtime.execute('1/0.00000001')).toBe(0)
    expect(runtime.execute('math.inverse_lerp(0, 0, 1)')).toBe(Infinity)
    expect(runtime.execute('1 - 1')).toBe(0)
  })

  it('keeps replacement functions and math overrides live', () => {
    const environment = { math: { sqrt: (_value: number) => 7 }, query: { value: () => 1 } }
    const runtime = new Molang(environment, { useCache: true })
    const program = runtime.compile('math.sqrt(9) + query.value()')
    expect(program.run(environment)).toBe(8)
    environment.math.sqrt = () => 11
    environment.query.value = () => 2
    expect(program.run(environment)).toBe(13)
  })

  it('clears the last-program shortcut when static host scopes are replaced', () => {
    const environment = { variable: { value: 1 } }
    const runtime = new Molang(environment, { useCache: true })
    expect(runtime.execute('v.value')).toBe(1)
    environment.variable = { value: 2 }
    runtime.clearCache()
    expect(runtime.execute('v.value')).toBe(2)
  })

  it('does not capture an earlier host scope in shared dynamic instructions', () => {
    const first = { variable: { value: 3 }, math: { sqrt: () => 5 } }
    const second = { variable: { value: 8 }, math: { sqrt: () => 11 } }
    const a = new Molang(first, { dynamicPaths: true, useCache: true })
    const b = new Molang(second, { dynamicPaths: true, useCache: true })
    expect(a.execute('v.value + math.sqrt(9)')).toBe(8)
    expect(b.execute('v.value + math.sqrt(9)')).toBe(19)
  })

  it('evaluates slotted dynamic programs from Float64Array slots and falls back when omitted', () => {
    const slotMap = {
      'variable.particle_age': 0,
      'variable.particle_lifetime': 1,
      'variable.particle_random_1': 2
    }
    const env = { variable: { particle_age: 9, particle_lifetime: 3, particle_random_1: 0.5 } }
    const runtime = new Molang(env, {
      useCache: true,
      dynamicPaths: true,
      flatPaths: false,
      slots: slotMap
    })
    const expr = runtime.compile('0.25 + (1 - v.particle_age / v.particle_lifetime) * 0.5')
    const slots = new Float64Array([1, 4, 0.75])
    expect(expr.run(env, slots)).toBeCloseTo(0.625, 10)
    slots[0] = 2
    expect(expr.run(env, slots)).toBeCloseTo(0.5, 10)
    // Without a slot buffer, falls back to reading environment.variable.
    expect(expr.run(env)).toBeCloseTo(0.25 + (1 - 9 / 3) * 0.5, 10)

    // Assignments update both the slot buffer and environment.variable.
    const assign = runtime.compile(
      'v.particle_age = 3; return v.particle_age + math.round(v.particle_random_1 * 4);'
    )
    expect(assign.run(env, slots)).toBe(6)
    expect(slots[0]).toBe(3)
    expect(env.variable.particle_age).toBe(3)
  })

  it.each([
    'v.x=0; loop(8,{v.x=v.x+1; v.x>2?break;}); return v.x;',
    'v.x=0; loop(8,{v.x=v.x+1;continue;v.x=99;}); return v.x;',
    'v.x=0; loop(8,{loop(8,{break;});v.x=v.x+1;}); return v.x;',
    'loop(8,{loop(8,{return 5;});});return 99;'
  ])('preserves nested escape propagation: %s', source => {
    const expected = source.includes('return 5') ? 5 : source.includes('>2') ? 3 : 8
    for (const useCache of [false, true])
      expect(new Molang({}, { useCache }).execute(source)).toBe(expected)
  })

  it('links large flat programs across WASM memory growth', () => {
    const values = new Molang({}, { useCache: true }).execute(
      `[${Array(5000).fill('1').join(',')}]`
    )
    expect(Array.isArray(values) && values.length).toBe(5000)
    expect(new Molang().execute('2+3')).toBe(5)
  })

  it.each([
    ['prefix nesting', '!'.repeat(1000) + '1'],
    ['instruction nesting', '1+'.repeat(8190) + '1'],
    ['call nesting', 'v.x' + '()'.repeat(5000)],
    ['index nesting', 'v.x' + '[0]'.repeat(4000)],
    ['token count', '1;'.repeat(10000)],
    ['source size', '1'.repeat(262145)]
  ])('rejects %s without breaking the next compilation', (_label, source) => {
    const runtime = new Molang({}, { useCache: true })
    expect(runtime.execute(source)).toBe(0)
    expect(runtime.execute('2+3')).toBe(5)
  })
})

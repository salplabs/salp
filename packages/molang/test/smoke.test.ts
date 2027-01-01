import { describe, expect, it } from 'vite-plus/test'
import { Molang, molangRandomBuiltins, type MolangEnvironment } from '../src/index'

describe('Molang execution', () => {
  it('evaluates arithmetic and leading decimals', () => {
    const molang = new Molang()
    expect(molang.execute('.05 + 1')).toBe(1.05)
    expect(molang.execute('1 + 1 * 2')).toBe(3)
  })

  it.each([false, true])(
    'keeps decimal parsing and string validation consistent (cached=%s)',
    useCache => {
      const molang = new Molang({}, { useCache })
      expect(molang.execute('0.12 == .12')).toBe(1)
      expect(molang.execute('1.23 == 1.23f')).toBe(1)
      expect(molang.execute("'unterminated")).toBe(0)
      expect(molang.execute("'first\nsecond'")).toBe('first\nsecond')
    }
  )

  it('keeps cached paths live', () => {
    const environment = { variable: { value: 1 } }
    const molang = new Molang(environment, { useCache: true })
    expect(molang.execute('v.value')).toBe(1)
    environment.variable.value = 2
    expect(molang.execute('v.value')).toBe(2)
  })

  it('resolves cached paths against a swappable execution context', () => {
    const environment = { variable: { value: 1, nested: { value: 2 } } }
    const molang = new Molang(environment, { useCache: true, dynamicPaths: true })
    const first = { variable: { value: 3, nested: { value: 4 } } }
    const second = { variable: { value: 5, nested: { value: 6 } } }

    expect(molang.executeIn('v.value + v.nested.value', first)).toBe(7)
    expect(molang.executeIn('v.value + v.nested.value', second)).toBe(11)
    expect(molang.executeIn('v.nested.value = v.value + 2; return v.nested.value;', first)).toBe(5)
    expect(first.variable.nested.value).toBe(5)
  })

  it('executes a compiled program against independent nested scopes', () => {
    const molang = new Molang(undefined, { useCache: true, dynamicPaths: true })
    const program = molang.compile('v.value + v.nested.value')
    const first = { variable: { value: 2, nested: { value: 3 } } }
    const second = { variable: { value: 5, nested: { value: 7 } } }

    expect(program.execute(first)).toBe(5)
    expect(program.execute(second)).toBe(12)

    const assignment = molang.compile('v.nested.value = v.value + 1; return v.nested.value;')
    expect(assignment.execute(first)).toBe(3)
    expect(assignment.execute(second)).toBe(6)
    expect(first.variable.nested.value).toBe(3)
    expect(second.variable.nested.value).toBe(6)
  })

  it('keeps cached calls and missing-object assignments live', () => {
    const environment = {
      query: { value: () => 1 },
      variable: {}
    }
    const molang = new Molang(environment, { useCache: true })
    expect(molang.execute('query.value() + v.created.value')).toBe(1)
    environment.query!.value = () => 2
    expect(molang.execute('query.value() + v.created.value')).toBe(2)
    expect(molang.execute('v.created.value = 4; return v.created.value;')).toBe(4)
  })

  it('supports assignments, arrays, loops, and foreach', () => {
    const environment = { texture: { values: [1, 2, 3, 4] } }
    const molang = new Molang(environment)
    expect(
      molang.execute(
        'v.total=0;for_each(v.item,texture.values,{v.total=v.total+v.item;});return v.total;'
      )
    ).toBe(10)
    expect(molang.execute('v.values[0]=7;return v.values[0];')).toBe(7)
  })

  it.each([false, true])('bounds array writes before filling gaps (cached=%s)', useCache => {
    const values = [1]
    const molang = new Molang({ variable: { values, index: 65536 } }, { useCache })
    for (const source of [
      'v.values[v.index]=7;',
      'v.values[v.index][0]=7;',
      'for_each(v.values[v.index],[7],{break;});'
    ]) {
      molang.execute(source)
      expect(values, source).toHaveLength(1)
    }
    molang.execute('v.values[v.index-1]=7;')
    expect(values).toHaveLength(65536)
    expect(values[65534]).toBeNull()
    expect(values[65535]).toBe(7)

    // Hosts can supply larger arrays. Updating an existing element does not grow them.
    values.push(0)
    molang.execute('v.values[v.index]=8;')
    expect(values[65536]).toBe(8)
  })

  it.each([false, true])('limits for_each even when its input grows (cached=%s)', useCache => {
    const variable = { values: [1], count: 0 }
    const molang = new Molang({ variable }, { useCache })
    molang.execute(
      'for_each(v.item,v.values,{v.count=v.count+1;v.count>1024?break;v.values[v.count]=1;});'
    )
    expect(variable.count).toBe(1024)
  })

  it('reports assignments in the first array element and call argument', () => {
    const molang = new Molang({ query: { identity: (value: number) => value } })
    expect(molang.compile('[v.value = 1]').hasAssignments).toBe(true)
    expect(molang.compile('q.identity(v.value = 1)').hasAssignments).toBe(true)
    expect(molang.compile('[1, 2]').hasAssignments).toBe(false)
  })

  it('keeps static array results fresh and normalizes constant metadata', () => {
    const molang = new Molang()
    const program = molang.compile('[1, 2]')
    const first = program.execute({}) as number[]
    first[0] = 99
    expect(program.execute({})).toEqual([1, 2])
    expect(program.isStatic).toBe(true)
    expect(molang.compile('1 + 2 * 3').staticValue).toBe(7)
    expect(molang.compile('0 / 0').staticValue).toBe(0)
    expect(molang.compile('[][0]').staticValue).toBe(0)
    expect(molang.compile('v.value').isStatic).toBe(false)
  })

  it.each([false, true])(
    'keeps nested control-flow expressions and indexed targets live (cached=%s)',
    useCache => {
      const molang = new Molang(
        {
          variable: { values: [0, 0], total: 0 },
          query: { identity: (value: number) => value }
        },
        { useCache }
      )
      expect(molang.execute('v.values[{ return 3; }] = 9; return 7;')).toBe(0)
      expect(
        molang.execute(
          'v.total=0;loop(4,{v.total=v.total+1;v.total==2?continue;v.total==3?break;});return v.total;'
        )
      ).toBe(3)
      expect(molang.execute('q.identity({return 5;});return 9;')).toBe(5)
      expect(molang.execute('v.created[0][1]=7;return v.created[0][1];')).toBe(7)
      expect(
        molang.execute('for_each(v.values[1],[2,3],{v.total=v.values[1];});return v.total;')
      ).toBe(3)
      expect(molang.execute('loop(1025,{v.total=1;});return 7;')).toBe(0)
    }
  )

  it('specializes cached control-flow programs without changing semantics', () => {
    const environment = { variable: { total: 0 } }
    const molang = new Molang(environment, { useCache: true })
    const source = 'v.total=0;loop(8,{v.total=v.total+1;});return v.total;'
    expect(molang.execute(source)).toBe(8)
    expect(molang.execute(source)).toBe(8)
  })

  it('calls host functions and math builtins', () => {
    const molang = new Molang({
      query: {
        value: () => 3,
        add: (a: number, b: number) => a + b
      }
    })
    expect(molang.execute('query.add(math.pow(2,3),query.value)')).toBe(11)
    expect(molang.execute('math.sin(90)')).toBeCloseTo(1)
  })

  it('wraps fractional angles at the half turn', () => {
    const molang = new Molang()
    expect(molang.execute('math.min_angle(179.5)')).toBe(179.5)
    expect(molang.execute('math.min_angle(-180.5)')).toBe(179.5)
    expect(molang.execute('math.min_angle(180)')).toBe(-180)
  })

  it('eases through the midpoint and reaches the endpoint of a circular transition', () => {
    const molang = new Molang()
    expect(molang.execute('math.ease_in_out_circ(0,1,0.5)')).toBe(0.5)
    expect(molang.execute('math.ease_in_out_circ(0,1,0.75)')).toBeCloseTo((1 + Math.sqrt(0.75)) / 2)
    expect(molang.execute('math.ease_in_out_circ(0,1,1)')).toBe(1)
  })

  it.each([false, true])(
    'handles signed zero in copy_sign and equal bounds in inverse_lerp with variables (cached=%s)',
    useCache => {
      const environment: MolangEnvironment = {
        variable: { a: -3, b: 0, calls: 0 },
        query: {
          track: () => {
            ;(environment.variable as { calls: number }).calls += 1
            return 7
          }
        }
      }
      const molang = new Molang(environment, { useCache })
      expect(molang.execute('math.copy_sign(v.a, v.b)')).toBe(3)
      ;(environment.variable as { a: number; b: number }).a = 3
      ;(environment.variable as { a: number; b: number }).b = -0
      expect(molang.execute('math.copy_sign(v.a, v.b)')).toBe(-3)
      expect(molang.execute('math.inverse_lerp(5, 5, query.track()) + 1')).toBe(Infinity)
      expect(molang.execute('math.inverse_lerp(5, 5, 5) + 1')).toBe(0)
      expect((environment.variable as { calls: number }).calls).toBe(1)
    }
  )

  it('preserves custom math overrides', () => {
    const molang = new Molang({ math: { sqrt: () => 7 } })
    expect(molang.execute('math.sqrt(9)')).toBe(7)
  })

  it('returns zero for invalid or failing preview expressions', () => {
    const molang = new Molang({
      query: {
        fail: () => {
          throw new Error('no')
        }
      }
    })
    expect(molang.execute('query.fail()')).toBe(0)
    expect(molang.execute('v.x=@')).toBe(0)
    expect(molang.execute('1.2.3')).toBe(0)
  })

  it('coerces numeric values and creates missing objects', () => {
    const environment: MolangEnvironment = { variable: { value: '2' } }
    const molang = new Molang(environment)
    expect(molang.execute('v.created.value = v.value + 3; return v.created.value;')).toBe(5)
    expect(molang.execute("v.value = 'not a number'; return v.value + 3;")).toBe(3)
  })

  it('keeps control flow and identifiers case-insensitive', () => {
    const environment: MolangEnvironment = { variable: { total: 0 } }
    const molang = new Molang(environment)
    expect(
      molang.execute('v.total=0; LoOp(4,{ v.total=v.total+1; continue; }); return v.total;')
    ).toBe(4)
    expect(molang.execute('MaTh.SQRT(9)')).toBe(3)
  })

  it.each([false, true])(
    'matches Bedrock precedence, resource array wrapping, and RNG bounds (cached=%s)',
    useCache => {
      const env: MolangEnvironment = {
        variable: { a: 0, b: 10, d: 42, plain: [10, 20] },
        array: { skins: ['a', 'b', 'c'] }
      }
      const molang = new Molang(env, { useCache })
      // `/` binds tighter than `*`: 6 * (1 / 0) = 0
      expect(molang.execute('6 * 1 / 0')).toBe(0)
      // `??` binds looser than `?:`
      expect(molang.execute('v.a ? v.b : v.missing ?? v.d')).toBe(42)
      expect(() => molang.compile('v.a ? v.b ?? v.c : v.d')).toThrow()
      // `array.*` clamps negative/non-finite indices to 0 and wraps positive indices modulo length;
      // generic arrays stay out-of-bounds 0
      expect(molang.execute('array.skins[3]')).toBe('a')
      expect(molang.execute('array.skins[5]')).toBe('c')
      expect(molang.execute('array.skins[-1]')).toBe('a')
      expect(molang.execute('array.skins[math.sqrt(-1)]')).toBe('a')
      expect(molang.execute('v.plain[5]')).toBe(0)

      // Inverted bounds, floored die_roll bounds, and uniform random_integer distribution
      const samples = [0, 0.49, 0.51, 0.999999]
      let index = 0
      const seeded = new Molang(
        { math: molangRandomBuiltins(() => samples[index++ % samples.length]!) },
        { useCache }
      )
      expect(seeded.execute('math.random(5, 2)')).toBe(2)
      expect(seeded.execute('math.random_integer(3, 2)')).toBe(2)
      expect(seeded.execute('math.random_integer(3, 2)')).toBe(3)
      expect(seeded.execute('math.random_integer(3, 2)')).toBe(3)
      expect(seeded.execute('math.die_roll(2.9, 4.9, 4.1)')).toBe(8)
    }
  )
})

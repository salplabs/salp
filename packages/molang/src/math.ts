type Numeric = (...args: never[]) => number

const number = (value: unknown) => {
  if (typeof value === 'number') return value
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string') {
    const result = Number(value)
    return Number.isNaN(result) ? 0 : result
  }
  return 0
}

const arg = (value: unknown) => number(value)
const clamp = (value: number, min: number, max: number) => {
  if (Number.isNaN(value)) return min
  if (value > max) return max
  if (value < min) return min
  return value
}
const F32_EPSILON = 2 ** -23

const roundHalfAwayFromZero = (value: number) => {
  if (!Number.isFinite(value)) return value
  const truncated = Math.trunc(value)
  const fraction = value - truncated
  if (fraction >= 0.5) return truncated + 1
  if (fraction <= -0.5) return truncated - 1
  return truncated
}

const clampUnitDrift = (value: number) => {
  if (value > 1 && value <= 1.0005) return 1
  if (value < -1 && value >= -1.0005) return -1
  return value
}

const minAngle = (value: number) => {
  let result = value % 360
  result = (result + 360) % 360
  if (result >= 180) result -= 360
  return result
}

const lerpRotate = (start: number, end: number, amount: number) =>
  start + amount * minAngle(end - start)

const orderedBounds = (a: number, b: number): [number, number] => (a <= b ? [a, b] : [b, a])

const randomIntegerInRange = (lo: number, hi: number, r: number) => {
  const top = hi * -F32_EPSILON + 1 + hi
  const value = Math.floor((1 - r) * lo + r * top)
  if (value < lo) return lo
  if (value > hi) return hi
  return value
}

const easeOutBounce = (t: number) => {
  const n1 = 7.5625
  const d1 = 2.75
  if (t < 1 / d1) return n1 * t * t
  if (t < 2 / d1) {
    const next = t - 1.5 / d1
    return n1 * next * next + 0.75
  }
  if (t < 2.5 / d1) {
    const next = t - 2.25 / d1
    return n1 * next * next + 0.9375
  }
  const next = t - 2.625 / d1
  return n1 * next * next + 0.984375
}

const easeInElastic = (t: number) => {
  if (t === 0 || t === 1) return t
  return -(2 ** (10 * t - 10)) * Math.sin(((t * 10 - 10.75) * (Math.PI * 2)) / 3)
}
const easeOutElastic = (t: number) => {
  if (t === 0 || t === 1) return t
  return 2 ** (-10 * t) * Math.sin(((t * 10 - 0.75) * (Math.PI * 2)) / 3) + 1
}

function ease(name: string, t: number): number {
  switch (name) {
    case 'ease_in_quad':
      return t * t
    case 'ease_out_quad':
      return t * (2 - t)
    case 'ease_in_out_quad':
      return t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t
    case 'ease_in_cubic':
      return t ** 3
    case 'ease_out_cubic':
      return (t - 1) ** 3 + 1
    case 'ease_in_out_cubic':
      return t < 0.5 ? 4 * t ** 3 : ((2 * t - 2) ** 3 + 2) / 2
    case 'ease_in_quart':
      return t ** 4
    case 'ease_out_quart':
      return 1 - (t - 1) ** 4
    case 'ease_in_out_quart':
      return t < 0.5 ? 8 * t ** 4 : 1 - 8 * (t - 1) ** 4
    case 'ease_in_quint':
      return t ** 5
    case 'ease_out_quint':
      return (t - 1) ** 5 + 1
    case 'ease_in_out_quint':
      return t < 0.5 ? 16 * t ** 5 : ((2 * t - 2) ** 5 + 2) / 2
    case 'ease_in_sine':
      return 1 - Math.cos((t * Math.PI) / 2)
    case 'ease_out_sine':
      return Math.sin((t * Math.PI) / 2)
    case 'ease_in_out_sine':
      return -(Math.cos(Math.PI * t) - 1) / 2
    case 'ease_in_expo':
      return 2 ** (10 * (t - 1))
    case 'ease_out_expo':
      return 1 - 2 ** (-10 * t)
    case 'ease_in_out_expo':
      return t < 0.5 ? 2 ** (20 * t - 10) / 2 : (2 - 2 ** (-20 * t + 10)) / 2
    case 'ease_in_circ':
      return 1 - Math.sqrt(1 - t * t)
    case 'ease_out_circ':
      return Math.sqrt(1 - (t - 1) ** 2)
    case 'ease_in_out_circ':
      return t < 0.5
        ? (1 - Math.sqrt(1 - 4 * t * t)) / 2
        : (1 + Math.sqrt(1 - (2 * t - 2) ** 2)) / 2
    case 'ease_out_bounce':
      return easeOutBounce(t)
    case 'ease_in_bounce':
      return 1 - easeOutBounce(1 - t)
    case 'ease_in_out_bounce':
      return t < 0.5 ? (1 - easeOutBounce(1 - 2 * t)) / 2 : (1 + easeOutBounce(2 * t - 1)) / 2
    case 'ease_in_back':
      return 2.70158 * t ** 3 - 1.70158 * t ** 2
    case 'ease_out_back':
      return 1 + 2.70158 * (t - 1) ** 3 + 1.70158 * (t - 1) ** 2
    case 'ease_in_out_back': {
      const c = 1.70158 * 1.525
      return t < 0.5
        ? ((2 * t) ** 2 * ((c + 1) * 2 * t - c)) / 2
        : ((2 * t - 2) ** 2 * ((c + 1) * (2 * t - 2) + c) + 2) / 2
    }
    case 'ease_in_elastic':
      return easeInElastic(t)
    case 'ease_out_elastic':
      return easeOutElastic(t)
    default:
      return 0
  }
}

const rollCount = (value: number) => {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.min(1024, Math.trunc(value))
}

/**
 * `math.random` and its relatives over a unit random source. Hosts that need
 * repeatable results, such as a particle preview that scrubs, pass a seeded
 * source and install these in their environment's `math`.
 */
export function molangRandomBuiltins(randomUnit: () => number): Record<string, Numeric> {
  return {
    random: (a, b) => {
      const [lo, hi] = orderedBounds(arg(a), arg(b))
      return lo + randomUnit() * (hi - lo)
    },
    random_integer: (a, b) => {
      const [lo, hi] = orderedBounds(arg(a), arg(b))
      return randomIntegerInRange(lo, hi, randomUnit())
    },
    die_roll: (sum, low, high) => {
      let total = 0
      const count = rollCount(arg(sum))
      const [lo, hi] = orderedBounds(Math.floor(arg(low)), Math.floor(arg(high)))
      for (let i = 0; i < count; i++) total += lo + randomUnit() * (hi - lo)
      return total
    },
    die_roll_integer: (sum, low, high) => {
      let total = 0
      const count = rollCount(arg(sum))
      const [lo, hi] = orderedBounds(Math.floor(arg(low)), Math.floor(arg(high)))
      for (let i = 0; i < count; i++) total += randomIntegerInRange(lo, hi, randomUnit())
      return total
    }
  }
}

export const mathBuiltins: Record<string, Numeric> = {
  pi: () => Math.PI,
  abs: a => Math.abs(arg(a)),
  ceil: a => Math.ceil(arg(a)),
  floor: a => Math.floor(arg(a)),
  round: a => roundHalfAwayFromZero(arg(a)),
  trunc: a => Math.trunc(arg(a)),
  sqrt: a => Math.sqrt(arg(a)),
  exp: a => Math.exp(arg(a)),
  ln: a => Math.log(arg(a)),
  pow: (a, b) => Math.pow(arg(a), arg(b)),
  min: (a, b) => {
    const left = arg(a)
    const right = arg(b)
    return left < right ? left : right
  },
  max: (a, b) => {
    const left = arg(a)
    const right = arg(b)
    return left > right ? left : right
  },
  clamp: (a, b, c) => clamp(arg(a), arg(b), arg(c)),
  mod: (a, b) => {
    const divisor = arg(b)
    return divisor === 0 ? 0 : arg(a) % divisor
  },
  sin: a => Math.sin((arg(a) * Math.PI) / 180),
  cos: a => Math.cos((arg(a) * Math.PI) / 180),
  asin: a => (Math.asin(clampUnitDrift(arg(a))) * 180) / Math.PI,
  acos: a => (Math.acos(clampUnitDrift(arg(a))) * 180) / Math.PI,
  atan: a => (Math.atan(arg(a)) * 180) / Math.PI,
  atan2: (a, b) => (Math.atan2(arg(a), arg(b)) * 180) / Math.PI,
  lerp: (a, b, c) => {
    const start = arg(a)
    return start + (arg(b) - start) * arg(c)
  },
  lerprotate: (a, b, c) => lerpRotate(arg(a), arg(b), arg(c)),
  hermite_blend: a => {
    const t = arg(a)
    return (3 - 2 * t) * t * t
  },
  min_angle: a => minAngle(arg(a)),
  ...molangRandomBuiltins(Math.random),
  sign: a => (arg(a) < 0 ? -1 : 1),
  copy_sign: (a, b) => {
    const sign = arg(b)
    return Math.abs(arg(a)) * (sign < 0 || Object.is(sign, -0) ? -1 : 1)
  },
  inverse_lerp: (a, b, c) => {
    const start = arg(a)
    return (arg(c) - start) / (arg(b) - start)
  }
}

for (const name of [
  'quad',
  'cubic',
  'quart',
  'quint',
  'sine',
  'expo',
  'circ',
  'bounce',
  'back',
  'elastic'
]) {
  for (const direction of ['in', 'out', 'in_out']) {
    const full = `ease_${direction}_${name}`
    if (full === 'ease_in_out_elastic') {
      mathBuiltins[full] = (startValue, endValue, amount) => {
        const start = arg(startValue)
        const delta = arg(endValue) - start
        const t = arg(amount)
        if (t === 0) return start
        if (2 * t === 2) return start + delta
        const v = 2 * t - 1
        const s = Math.sin(((v - 0.075) * Math.PI * 2) / 0.3)
        return 2 * t < 1
          ? start - 0.5 * delta * 2 ** (10 * v) * s
          : start + (0.5 * delta * 2 ** (-10 * v) * s + delta)
      }
      continue
    }
    mathBuiltins[full] = (startValue, endValue, amount) => {
      const start = arg(startValue)
      const end = arg(endValue)
      return start + (end - start) * ease(full, arg(amount))
    }
  }
}

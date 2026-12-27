export class SeededRandom {
  private state: number

  constructor(seed = 0) {
    this.state = seed >>> 0 || 0x6d2b79f5
  }

  reset(seed = 0): this {
    this.state = seed >>> 0 || 0x6d2b79f5
    return this
  }

  next(): number {
    let value = this.state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    this.state = value >>> 0
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }

  range(min: number, max: number): number {
    return min + (max - min) * this.next()
  }

  fork(): SeededRandom {
    return new SeededRandom(Math.floor(this.next() * 0xffffffff))
  }
}

export function mockParticleRenderer<K extends string>(
  counts: { renderer: number } & Record<K, number>,
  disposeKey: K
) {
  return class {
    constructor() {
      counts.renderer++
    }
    setPixelRatio() {}
    setSize() {}
    render() {}
    dispose() {
      counts[disposeKey]++
    }
  }
}

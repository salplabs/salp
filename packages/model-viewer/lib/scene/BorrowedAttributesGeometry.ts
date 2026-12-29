import { BufferGeometry } from 'three'

type Attribute = BufferGeometry['attributes'][string]

/** Own the index/extra attributes while borrowing live model vertex buffers. */
export class BorrowedAttributesGeometry extends BufferGeometry {
  constructor(private borrowed: Readonly<Record<string, Attribute>> = {}) {
    super()
    for (const [name, attribute] of Object.entries(borrowed)) this.setAttribute(name, attribute)
  }

  override copy(source: BufferGeometry): this {
    // BufferGeometry.copy clones attributes; those copies have their own owner.
    this.borrowed = {}
    return super.copy(source)
  }

  override dispose(): void {
    const detached: Array<[string, Attribute]> = []
    for (const [name, attribute] of Object.entries(this.borrowed)) {
      if (this.getAttribute(name) !== attribute) continue
      this.deleteAttribute(name)
      detached.push([name, attribute])
    }
    try {
      // Three removes every exposed attribute from its GPU cache on disposal.
      // Expose only the resources owned by this geometry to that listener.
      super.dispose()
    } finally {
      for (const [name, attribute] of detached) {
        if (!this.getAttribute(name)) this.setAttribute(name, attribute)
      }
    }
  }
}

import { BufferGeometry } from '@salpland/scene'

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
      // Disposal listeners may release only buffers owned by this geometry.
      super.dispose()
    } finally {
      for (const [name, attribute] of detached) {
        if (!this.getAttribute(name)) this.setAttribute(name, attribute)
      }
    }
  }
}

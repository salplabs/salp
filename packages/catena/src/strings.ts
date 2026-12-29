/**
 * Every text of a graph once, as a small number. Comparing two labels or names compares numbers,
 * and whatever is known about a name lives in an array instead of a map.
 */
export class Strings {
  private readonly ids = new Map<string, number>([['', 0]])
  private readonly texts = ['']

  get size(): number {
    return this.texts.length
  }

  id(text: string): number {
    let id = this.ids.get(text)
    if (id === undefined) {
      id = this.texts.length
      this.ids.set(text, id)
      this.texts.push(text)
    }
    return id
  }

  /** The number of a text, or -1 if nothing had this text so far. */
  find(text: string): number {
    return this.ids.get(text) ?? -1
  }

  text(id: number): string {
    return this.texts[id]!
  }
}

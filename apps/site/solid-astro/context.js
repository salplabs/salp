const contexts = new WeakMap()

export function getContext(result) {
  if (contexts.has(result)) return contexts.get(result)
  const ctx = {
    c: 0,
    get id() {
      return `s${this.c.toString()}`
    }
  }
  contexts.set(result, ctx)
  return ctx
}

export function incrementId(ctx) {
  const id = ctx.id
  ctx.c++
  return id
}

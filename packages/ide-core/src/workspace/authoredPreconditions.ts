/** Exact authored inputs; disk absence is distinct from an empty file. */
export type AuthoredFilePrecondition = {
  path: string
  disk: Uint8Array | null
  document: { source: string; revision: number } | null
  overlay: Uint8Array | null
}

/** Text computed from a read must still see that source when its queued write starts. */
export type AuthoredTextPrecondition = { source: string | null }

export class AuthoredPlanConflict extends Error {
  constructor(readonly path: string) {
    super(`${path} changed since it was read. Preview or read it again before writing.`)
    this.name = 'AuthoredPlanConflict'
  }
}

export function sameAuthoredBytes(left: Uint8Array | null, right: Uint8Array | null): boolean {
  return left === null || right === null
    ? left === right
    : left.length === right.length && left.every((value, index) => value === right[index])
}

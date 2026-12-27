import { describe, expect, it } from 'vitest'
import { selectablePatchHunks, toggleHunkSelection } from './gitDiffSelection'

const patch =
  'diff --git a/a.txt b/a.txt\nindex 123..456 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n same\n-old\n+new\n@@ -10 +10 @@\n-before\n+after\n'

describe('partial staging selection', () => {
  it('retains server patch line numbers and toggles whole hunks independently', () => {
    const hunks = selectablePatchHunks(patch)
    expect(hunks).toHaveLength(2)
    expect(hunks[0]!.lines.filter(line => line.changed).map(line => line.number)).toEqual([7, 8])
    const selected = toggleHunkSelection(new Set([11]), hunks[0]!)
    expect([...selected]).toEqual([11, 7, 8])
    expect([...toggleHunkSelection(selected, hunks[0]!)]).toEqual([11])
  })

  it('offers whole-file staging for structural transitions and binary files', () => {
    for (const header of [
      'new file mode 100644',
      'deleted file mode 100644',
      'rename from a.txt',
      'old mode 100644',
      'GIT binary patch',
      'index 123..456 160000'
    ]) {
      expect(selectablePatchHunks(`${header}\n${patch}`)).toEqual([])
    }
  })
})

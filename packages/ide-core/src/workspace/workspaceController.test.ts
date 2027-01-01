import { isOperationRetired } from './capturedOperation'
import { ResourceTransactions } from './resourceTransactions'
import { expect, it, vi } from 'vite-plus/test'
import { WorkspaceController } from './workspaceController'

function controller(resources: () => Array<{ flush(): Promise<void> }>) {
  return new WorkspaceController({
    resources,
    getDocument: () => undefined,
    retainDocument: () => {
      throw new Error('unexpected retention')
    },
    readText: async () => ''
  })
}

it('denies readonly storage effects on admission and again after queued writes', async () => {
  let readonly = false
  let release!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  const workspace = new WorkspaceController({
    resources: () => [],
    getDocument: () => undefined,
    retainDocument: () => {
      throw new Error('unexpected retention')
    },
    readText: async () => '',
    isReadonly: path => readonly && path === 'preview.json'
  })
  const write = vi.fn(async () => {})
  const first = workspace.write('preview.json', () => gate)
  const queued = workspace.write('./preview.json', write)
  readonly = true
  const settled = expect(queued).rejects.toThrow('read only')
  release()
  await Promise.allSettled([first])
  await settled
  expect(write).not.toHaveBeenCalled()
  await expect(workspace.write('preview.json', write)).rejects.toThrow('read only')
})

it('owns authored storage across session replacements and rejects a foreign filesystem', () => {
  const workspace = controller(() => [])
  const fs = {}
  const first = { id: 'same', fs }
  expect(workspace.bindAuthoredProject(first)).toBe(true)
  expect(workspace.bindAuthoredProject({ ...first })).toBe(true)
  expect(workspace.authoredProject).toEqual(first)
  expect(workspace.bindAuthoredProject({ id: 'same', fs: {} })).toBe(false)
  expect(workspace.bindAuthoredProject({ id: 'other', fs })).toBe(false)
  expect(workspace.ownsAuthoredProject(first)).toBe(true)
  workspace.reset()
  expect(workspace.authoredProject).toBeNull()
  expect(workspace.bindAuthoredProject({ id: 'other', fs })).toBe(true)
  workspace.close()
  expect(workspace.bindAuthoredProject(first)).toBe(false)
})

it('revokes pending captured operations and their sources when the activation resets', async () => {
  const workspace = controller(() => [])
  const operation = workspace.captureOperation()
  const sources = operation.sources
  let finish!: (value: number) => void
  const pending = operation.run(
    () =>
      new Promise<number>(resolve => {
        finish = resolve
      })
  )
  const stale = expect(pending).rejects.toThrow('Workspace operation is stale')
  workspace.reset()
  finish(42)
  await stale
  expect(operation.isCurrent()).toBe(false)
  expect(operation.sources).toBe(sources)
  expect(workspace.sources).not.toBe(sources)
  const forbidden = vi.fn()
  await expect(operation.run(forbidden)).rejects.toThrow('stale')
  expect(forbidden).not.toHaveBeenCalled()
  expect(workspace.captureOperation().isCurrent()).toBe(true)
})

it('keeps current failures and replaces late failures with the captured host stale error', async () => {
  const workspace = controller(() => [])
  let current = true
  const stale = new Error('Host activation ended')
  const operation = workspace.captureOperation(
    () => current,
    () => stale
  )
  const failure = new Error('disk')
  await expect(
    operation.run(() => {
      throw failure
    })
  ).rejects.toBe(failure)
  let fail!: (error: Error) => void
  const pending = operation.run(
    () =>
      new Promise<void>((_, reject) => {
        fail = reject
      })
  )
  const result = expect(pending).rejects.toBe(stale)
  current = false
  fail(failure)
  await result
})

it('revokes captures when their source owner closes independently', () => {
  const workspace = controller(() => [])
  const operation = workspace.captureOperation()
  workspace.sources.dispose()
  expect(operation.isCurrent()).toBe(false)
  expect(() => operation.assertCurrent()).toThrow('stale')
})

it('flushes resources acquired while the barrier is in flight', async () => {
  const added = { flush: vi.fn(async () => {}) }
  const resources: Array<{ flush(): Promise<void> }> = []
  const first = {
    flush: vi.fn(async () => {
      if (!resources.includes(added)) resources.push(added)
    })
  }
  resources.push(first)
  const workspace = controller(() => [...resources])
  await workspace.flush()
  expect(added.flush).toHaveBeenCalledOnce()
})

it('rejects a flush belonging to a reset workspace', async () => {
  let finish!: () => void
  const resource = {
    flush: () =>
      new Promise<void>(resolve => {
        finish = resolve
      })
  }
  const workspace = controller(() => [resource])
  const pending = workspace.flush()
  workspace.reset()
  finish()
  await expect(pending).rejects.toThrow('stale')
})

function stagingDocument(
  transactions: ResourceTransactions,
  initial: string,
  publishSource: () => Promise<void>,
  flush = async () => {}
) {
  const document = {
    source: { value: initial },
    revision: { value: 0 },
    flush,
    createTransaction: (scope?: object) => transactions.create(scope),
    transactionEntries: () => [],
    reserveTransaction: () => ({ ready: Promise.resolve(), release() {} }),
    canStageTransaction: () => false,
    stageTransaction: () => {},
    canStageSource: () => true,
    stageSource: (next: string) => {
      document.source.value = next
      document.revision.value++
      return true
    },
    publishSource
  }
  return document
}

it('only consults live plan members for workspace undo', async () => {
  const transactions = new ResourceTransactions()
  const create = () =>
    stagingDocument(
      transactions,
      'before',
      async () => {},
      vi.fn(async () => {})
    )
  const closed = create()
  const live = create()
  const unrelated = create()
  const documents = new Map([
    ['a', closed],
    ['b', live],
    ['c', unrelated]
  ])
  const workspace = new WorkspaceController({
    resources: () => [...documents.values()],
    getDocument: path => documents.get(path),
    retainDocument: () => {
      throw new Error('unexpected retention')
    },
    readText: async () => ''
  })
  await workspace.applyPlan(['a', 'b'], files =>
    files.map(({ path, source }) => ({ path, before: source, after: 'after', replacements: 1 }))
  )
  documents.delete('a')
  const history = vi.spyOn(closed, 'transactionEntries')
  await workspace.undo()
  expect(history).not.toHaveBeenCalled()
  expect(closed.flush).toHaveBeenCalledOnce()
  expect(live.flush).toHaveBeenCalledTimes(2)
  expect(unrelated.flush).not.toHaveBeenCalled()
})

it('waits for every replacement publication and reports all failures', async () => {
  let finish!: () => void
  const failures = [new Error('first'), new Error('second')]
  const transactions = new ResourceTransactions()
  const create = (publishSource: () => Promise<void>) =>
    stagingDocument(transactions, 'before', publishSource)
  const documents = new Map([
    [
      'a',
      create(() => {
        throw failures[0]
      })
    ],
    [
      'b',
      create(async () => {
        await new Promise<void>(resolve => {
          finish = resolve
        })
        throw failures[1]
      })
    ]
  ])
  const workspace = new WorkspaceController({
    resources: () => [...documents.values()],
    getDocument: path => documents.get(path),
    retainDocument: () => {
      throw new Error('unexpected retention')
    },
    readText: async () => ''
  })
  const replacement = workspace.replace(['a', 'b'], { pattern: 'before' }, 'after', async () =>
    ['a', 'b'].map(path => ({ path, before: 'before', after: 'after', replacements: 1 }))
  )
  let completed = false
  const result = replacement.catch(error => {
    completed = true
    return error
  })
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  expect(completed).toBe(false)
  finish()
  expect(await result).toMatchObject({ errors: failures })
  expect([...documents.values()].map(document => document.source.value)).toEqual(['after', 'after'])
})

it('serializes writes by normalized path and rejects queued writes after reset', async () => {
  const workspace = controller(() => [])
  let finish!: () => void
  const first = workspace.write(
    './RP\\a.png',
    () =>
      new Promise<void>(resolve => {
        finish = resolve
      })
  )
  const secondWrite = vi.fn(async () => {})
  const second = workspace.write('RP/a.png', secondWrite)
  const firstResult = expect(first).resolves.toBeUndefined()
  const secondResult = expect(second).rejects.toSatisfy(isOperationRetired)
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  expect(secondWrite).not.toHaveBeenCalled()
  workspace.reset()
  finish()
  await Promise.all([firstResult, secondResult])
  expect(secondWrite).not.toHaveBeenCalled()
})

it.each(['reset', 'close'] as const)(
  'preserves an admitted storage failure after %s without affecting the next activation',
  async retire => {
    const workspace = controller(() => [])
    let reject!: (error: Error) => void
    const failure = new Error('Disk write failed')
    const write = workspace.write(
      'a',
      () =>
        new Promise<void>((_resolve, fail) => {
          reject = fail
        })
    )
    const result = expect(write).rejects.toBe(failure)
    await vi.waitFor(() => expect(reject).toBeTypeOf('function'))
    workspace[retire]()
    const revision = workspace.storageRevision
    reject(failure)
    await result
    expect(workspace.storageRevision).toBe(revision)
    if (retire === 'reset') await expect(workspace.waitForWrites()).resolves.toBeUndefined()
  }
)

it('allows another write after failure and keeps case-distinct paths independent', async () => {
  const workspace = controller(() => [])
  await expect(
    workspace.write('a', async () => {
      throw new Error('disk')
    })
  ).rejects.toThrow('disk')
  await expect(workspace.write('a', async () => 1)).resolves.toBe(1)
  let finish!: () => void
  const pending = workspace.write(
    'a',
    () =>
      new Promise<void>(resolve => {
        finish = resolve
      })
  )
  await expect(workspace.write('A', async () => 2)).resolves.toBe(2)
  finish()
  await pending
})

it('includes active physical writes in the workspace flush barrier', async () => {
  const workspace = controller(() => [])
  let finish!: () => void
  const write = workspace.write(
    'a',
    () =>
      new Promise<void>(resolve => {
        finish = resolve
      })
  )
  let flushed = false
  const flush = workspace.flush().then(() => {
    flushed = true
  })
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  expect(flushed).toBe(false)
  finish()
  await Promise.all([write, flush])
  expect(flushed).toBe(true)
})

it('waits only for saved storage and leaves draft resources and overlays untouched', async () => {
  const flush = vi.fn(async () => {
    throw new Error('Draft must not be flushed')
  })
  const workspace = controller(() => [{ flush }])
  const revision = workspace.storageRevision
  workspace.sources.set('RP/draft.png', new Uint8Array([1]))
  await workspace.waitForWrites()
  expect(flush).not.toHaveBeenCalled()
  expect(workspace.storageRevision).toBe(revision)
  expect(workspace.sources.capture()).toEqual([
    { path: 'RP/draft.png', kind: 'binary-overlay', bytes: new Uint8Array([1]) }
  ])
})

it('invalidates a saved revision when a write is admitted and when it completes', async () => {
  const workspace = controller(() => [])
  const revision = workspace.storageRevision
  let finish!: () => void
  const write = workspace.write(
    'RP/a.json',
    () =>
      new Promise<void>(resolve => {
        finish = resolve
      })
  )
  expect(workspace.storageRevision).toBe(revision + 1)
  let finished = false
  const barrier = workspace.waitForWrites().then(() => {
    finished = true
  })
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  expect(finished).toBe(false)
  finish()
  await Promise.all([write, barrier])
  expect(finished).toBe(true)
  expect(workspace.storageRevision).toBe(revision + 2)
})

it('keeps failures from writes admitted and completed while another write is draining', async () => {
  const workspace = controller(() => [])
  let finish!: () => void
  const slowWrite = workspace.write(
    'a',
    () =>
      new Promise<void>(resolve => {
        finish = resolve
      })
  )
  let finished = false
  const barrier = workspace.waitForWrites().catch(error => {
    finished = true
    return error
  })
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  const failure = new Error('Disk write failed')
  await expect(
    workspace.write('b', async () => {
      throw failure
    })
  ).rejects.toBe(failure)
  expect(finished).toBe(false)
  finish()
  await slowWrite
  expect(await barrier).toMatchObject({ errors: [failure] })
})

it.each(['flush', 'waitForWrites'] as const)(
  '%s keeps a failed write behind a later reservation of the same path',
  async barrierName => {
    const workspace = controller(() => [])
    const failure = new Error('First write failed')
    const first = workspace.write('a', async () => {
      throw failure
    })
    const firstResult = expect(first).rejects.toBe(failure)
    const second = workspace.write('a', async () => {})
    const barrier = workspace[barrierName]()
    await expect(barrier).rejects.toMatchObject({ errors: [failure] })
    await Promise.all([firstResult, second])
    await expect(workspace[barrierName]()).resolves.toBeUndefined()
  }
)

it('blocks saveAll when a write fails while a resource is flushing', async () => {
  const persist = vi.fn(async () => {})
  const failure = new Error('Write failed')
  const resource = {
    flush: async () => {
      await workspace
        .write('a', async () => {
          throw failure
        })
        .catch(() => undefined)
    }
  }
  const workspace = controller(() => [resource])
  await expect(workspace.saveAll({ persist })).rejects.toMatchObject({ errors: [failure] })
  expect(persist).not.toHaveBeenCalled()
})

it('reports a write failure propagated through resource flush only once', async () => {
  const failure = new Error('Write failed')
  const resource = {
    flush: () =>
      workspace.write('a', async () => {
        throw failure
      })
  }
  const workspace = controller(() => [resource])
  await expect(workspace.flush()).rejects.toMatchObject({ errors: [failure] })
})

it('flushes new editor work admitted by a follow-up write before persisting', async () => {
  let draft = 'old'
  let saved = ''
  let pending = ''
  const resource = {
    flush: vi.fn(async () => {
      if (pending) draft = pending
    })
  }
  const workspace = controller(() => [resource])
  resource.flush.mockImplementationOnce(async () => {
    void workspace.write('first', async () => {
      await new Promise<void>(resolve => setImmediate(resolve))
      pending = 'new'
      void workspace.write('second', () => new Promise<void>(resolve => setImmediate(resolve)))
    })
  })
  await workspace.saveAll({
    persist: async () => {
      saved = draft
    }
  })
  expect(saved).toBe('new')
})

it('rejects a saved-storage barrier after reset without advancing the new storage revision on old completion', async () => {
  const workspace = controller(() => [])
  let finish!: () => void
  const write = workspace.write(
    'a',
    () =>
      new Promise<void>(resolve => {
        finish = resolve
      })
  )
  const writeResult = expect(write).resolves.toBeUndefined()
  const barrier = workspace.waitForWrites()
  const barrierResult = expect(barrier).rejects.toThrow('stale')
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  workspace.reset()
  const revision = workspace.storageRevision
  finish()
  await Promise.all([writeResult, barrierResult])
  expect(workspace.storageRevision).toBe(revision)
})

it.each(['rename', 'delete', 'rescan'] as const)(
  'includes %s in the saved-storage barrier and revision',
  async kind => {
    const workspace = controller(() => [])
    const revision = workspace.storageRevision
    let finish!: () => void
    const wait = () =>
      new Promise<void>(resolve => {
        finish = resolve
      })
    const mutation =
      kind === 'rename'
        ? workspace.renamePath('a', 'b', {
            renameOnDisk: wait,
            publishMutation: async () => {},
            remap: () => {}
          })
        : kind === 'delete'
          ? workspace.deletePath('a', {
              removeOnDisk: wait,
              publishMutation: async () => {},
              closeOpen: () => {}
            })
          : workspace.rescan('', { publishMutation: wait })
    expect(workspace.storageRevision).toBe(revision + 1)
    let finished = false
    const barrier = workspace.waitForWrites().then(() => {
      finished = true
    })
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    expect(finished).toBe(false)
    finish()
    await Promise.all([mutation, barrier])
    expect(finished).toBe(true)
    expect(workspace.storageRevision).toBe(revision + 2)
  }
)

it('drains resources and captures physical write failures before rejecting the barrier', async () => {
  const failures = [new Error('disk'), new Error('resource')]
  let finishResource!: () => void
  let failWrite!: (reason: Error) => void
  const workspace = controller(() => [
    {
      flush: () => {
        throw failures[1]
      }
    },
    {
      flush: () =>
        new Promise<void>(resolve => {
          finishResource = resolve
        })
    }
  ])
  const write = workspace.write(
    'a',
    () =>
      new Promise<void>((_, reject) => {
        failWrite = reject
      })
  )
  const writeResult = write.catch(error => error)
  await vi.waitFor(() => expect(failWrite).toBeTypeOf('function'))
  let settled = false
  const barrier = workspace.flush().catch(error => {
    settled = true
    return error
  })
  failWrite(failures[0]!)
  await writeResult
  expect(settled).toBe(false)
  finishResource()
  expect(await barrier).toMatchObject({ errors: failures })
})

it('moves open resources after the files and before the workspace updates', async () => {
  const workspace = controller(() => [])
  const steps: string[] = []
  workspace.sources.set('a.png', new Uint8Array([1]))
  await workspace.renamePath('a.png', 'b.png', {
    renameOnDisk: async () => void steps.push('disk'),
    remap: (from, to) => void steps.push(`${from} to ${to}`),
    async publishMutation() {
      steps.push('workspace')
      expect(workspace.sources.getBytes('b.png')).toEqual(new Uint8Array([1]))
    }
  })
  expect(steps).toEqual(['disk', 'a.png to b.png', 'workspace'])
})

it('does not remap when rename disk fails', async () => {
  const workspace = controller(() => [])
  const remap = vi.fn()
  await expect(
    workspace.renamePath('a.json', 'b.json', {
      renameOnDisk: async () => {
        throw new Error('busy')
      },
      publishMutation: async () => {},
      remap
    })
  ).rejects.toThrow('busy')
  expect(remap).not.toHaveBeenCalled()
})

it('leaves resources at the new path when only the workspace update fails', async () => {
  const workspace = controller(() => [])
  const remap = vi.fn()
  await expect(
    workspace.renamePath('a.json', 'b.json', {
      renameOnDisk: async () => {},
      publishMutation: async () => {
        throw new Error('session closed')
      },
      remap
    })
  ).rejects.toThrow(/Filesystem rename succeeded.*workspace update failed/)
  expect(remap).toHaveBeenCalledExactlyOnceWith('a.json', 'b.json')
})

it('closes open resources only after delete mutation succeeds', async () => {
  const workspace = controller(() => [])
  const closeOpen = vi.fn()
  await workspace.deletePath('a.json', {
    removeOnDisk: async () => {},
    publishMutation: async () => {},
    closeOpen
  })
  expect(closeOpen).toHaveBeenCalledWith('a.json')
})

it('surfaces mutation failure after a successful delete without closing resources', async () => {
  const workspace = controller(() => [])
  const closeOpen = vi.fn()
  await expect(
    workspace.deletePath('a.json', {
      removeOnDisk: async () => {},
      publishMutation: async () => {
        throw new Error('session closed')
      },
      closeOpen
    })
  ).rejects.toThrow(/Filesystem delete succeeded.*workspace update failed/)
  expect(closeOpen).not.toHaveBeenCalled()
})

it('rejects rename after the workspace is closed', async () => {
  const workspace = controller(() => [])
  workspace.close()
  await expect(
    workspace.renamePath('a.json', 'b.json', {
      renameOnDisk: async () => {},
      publishMutation: async () => {},
      remap: () => {}
    })
  ).rejects.toThrow('stale')
})

it('flushes then persists through saveAll under one activation', async () => {
  const flush = vi.fn(async () => {})
  const resource = { flush }
  const workspace = controller(() => [resource])
  const prepare = vi.fn(async () => {})
  const persist = vi.fn(async () => {})
  await workspace.saveAll({ prepare, persist })
  expect(prepare).toHaveBeenCalledOnce()
  expect(flush).toHaveBeenCalledOnce()
  expect(persist).toHaveBeenCalledOnce()
  expect(prepare.mock.invocationCallOrder[0]!).toBeLessThan(flush.mock.invocationCallOrder[0]!)
  expect(flush.mock.invocationCallOrder[0]!).toBeLessThan(persist.mock.invocationCallOrder[0]!)
})

it('rejects saveAll after reset', async () => {
  const workspace = controller(() => [])
  let finish!: () => void
  const pending = workspace.saveAll({
    prepare: () =>
      new Promise<void>(resolve => {
        finish = resolve
      }),
    persist: async () => {}
  })
  workspace.reset()
  finish()
  await expect(pending).rejects.toThrow('stale')
})

it('flushes then reverts through discardDirty', async () => {
  const flush = vi.fn(async () => {})
  const resource = { flush }
  const workspace = controller(() => [resource])
  const revert = vi.fn(async () => {})
  await workspace.discardDirty({ revert })
  expect(flush).toHaveBeenCalledOnce()
  expect(revert).toHaveBeenCalledOnce()
  expect(flush.mock.invocationCallOrder[0]!).toBeLessThan(revert.mock.invocationCallOrder[0]!)
})

it('publishes rescan under the current activation', async () => {
  const workspace = controller(() => [])
  const publishMutation = vi.fn(async () => {})
  await workspace.rescan('BP', { publishMutation })
  expect(publishMutation).toHaveBeenCalledWith('BP')
})

it('exposes a revision that advances on reset', () => {
  const workspace = controller(() => [])
  const first = workspace.revision
  workspace.reset()
  expect(workspace.revision).toBe(first + 1)
})

it('remaps dirty assets and invalidates clean caches across rename, rescan, and delete', async () => {
  const workspace = controller(() => [])
  workspace.sources.set('RP/live.png', new Uint8Array([2]))
  workspace.sources.setDocument('RP/clean.png', new Uint8Array([1]))
  await workspace.renamePath('RP', 'Pack', {
    renameOnDisk: async () => {},
    publishMutation: async () => {},
    remap: () => {}
  })
  expect(workspace.sources.getBytes('RP/live.png')).toBeNull()
  expect(workspace.sources.getBytes('RP/clean.png')).toBeNull()
  expect(workspace.sources.getBytes('Pack/live.png')).toEqual(new Uint8Array([2]))
  workspace.sources.setDocument('Pack/cached.png', new Uint8Array([3]))
  await workspace.rescan('', { publishMutation: async () => {} })
  expect(workspace.sources.getBytes('Pack/cached.png')).toBeNull()
  expect(workspace.sources.getBytes('Pack/live.png')).toEqual(new Uint8Array([2]))
  await workspace.deletePath('Pack', {
    removeOnDisk: async () => {},
    publishMutation: async () => {},
    closeOpen: () => {}
  })
  expect(workspace.sources.capture()).toEqual([])
})

it('checks retained resource rename admission before filesystem or publication effects', async () => {
  const prepareRename = vi.fn(() => {
    throw new Error('Storage owner is still open')
  })
  const workspace = new WorkspaceController({
    resources: () => [{ prepareRename }],
    getDocument: () => undefined,
    retainDocument: () => {
      throw new Error('unexpected retention')
    },
    readText: async () => ''
  })
  const renameOnDisk = vi.fn(async () => {})
  const publishMutation = vi.fn(async () => {})
  const remap = vi.fn()
  await expect(
    workspace.renamePath('a', 'b', { renameOnDisk, publishMutation, remap })
  ).rejects.toThrow('Storage owner is still open')
  expect(prepareRename).toHaveBeenCalledWith('a', 'b')
  expect(renameOnDisk).not.toHaveBeenCalled()
  expect(publishMutation).not.toHaveBeenCalled()
  expect(remap).not.toHaveBeenCalled()
})

it.each(['owner', 'disk', 'publication', 'remap', 'stale'] as const)(
  'releases admitted rename reservations after a %s failure',
  async stage => {
    const release = vi.fn()
    const workspace = new WorkspaceController({
      resources: () => [
        { prepareRename: () => release },
        {
          prepareRename: () => {
            if (stage === 'owner') throw new Error('owner failed')
            return undefined
          }
        }
      ],
      getDocument: () => undefined,
      retainDocument: () => {
        throw new Error('unexpected retention')
      },
      readText: async () => ''
    })
    await expect(
      workspace.renamePath('a', 'b', {
        renameOnDisk: async () => {
          if (stage === 'disk') throw new Error('disk failed')
          if (stage === 'stale') workspace.reset()
        },
        publishMutation: async () => {
          if (stage === 'publication') throw new Error('publication failed')
        },
        remap: () => {
          if (stage === 'remap') throw new Error('remap failed')
        }
      })
    ).rejects.toThrow()
    expect(release).toHaveBeenCalledOnce()
  }
)

it('reserves overlapping multi-path writes in admission order without blocking unrelated paths', async () => {
  const workspace = controller(() => [])
  let release!: () => void
  const order: string[] = []
  const first = workspace.writeMany(['a', 'b'], async () => {
    order.push('first')
    await new Promise<void>(resolve => {
      release = resolve
    })
  })
  const second = workspace.writeMany(['b', 'a'], async () => {
    order.push('second')
  })
  const unrelated = workspace.write('c', async () => {
    order.push('unrelated')
  })
  await unrelated
  expect(order).toEqual(['first', 'unrelated'])
  release()
  await Promise.all([first, second])
  expect(order).toEqual(['first', 'unrelated', 'second'])
})

it('reports deduplicated reads and actual publication completions without splitting atomic staging', async () => {
  const transactions = new ResourceTransactions()
  let finish!: () => void
  const progress = vi.fn()
  const documents = new Map<string, ReturnType<typeof create>>()
  function create(path: string) {
    return stagingDocument(transactions, 'before', async () => {
      expect([...documents.values()].map(document => document.source.value)).toEqual([
        'after',
        'after'
      ])
      if (path === 'b')
        await new Promise<void>(resolve => {
          finish = resolve
        })
    })
  }
  documents.set('a', create('a'))
  documents.set('b', create('b'))
  const workspace = new WorkspaceController({
    resources: () => [...documents.values()],
    getDocument: path => documents.get(path),
    retainDocument: () => {
      throw new Error('unexpected retention')
    },
    readText: async () => ''
  })
  const applying = workspace.replace(
    ['a', 'a', 'b'],
    {},
    'after',
    async () =>
      ['a', 'b'].map(path => ({ path, before: 'before', after: 'after', replacements: 1 })),
    progress
  )
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  expect(progress.mock.calls.map(([event]) => event)).toEqual([
    { phase: 'read', completed: 0, total: 2 },
    { phase: 'read', completed: 1, total: 2, path: 'a' },
    { phase: 'read', completed: 2, total: 2, path: 'b' },
    { phase: 'plan', completed: 0, total: 2 },
    { phase: 'publish', completed: 0, total: 2 },
    { phase: 'publish', completed: 1, total: 2, path: 'a' }
  ])
  finish()
  expect(await applying).toBe(2)
  expect(progress).toHaveBeenLastCalledWith({ phase: 'publish', completed: 2, total: 2, path: 'b' })
})

it('reads and flushes applyPlan targets concurrently while preserving plan order', async () => {
  const transactions = new ResourceTransactions()
  const readResolvers = new Map<string, (value: string) => void>()
  const readStarted: string[] = []
  let inFlight = 0
  let maxInFlight = 0
  const documents = new Map<string, ReturnType<typeof makeDoc>>()

  const makeDoc = (initial: string) =>
    stagingDocument(
      transactions,
      initial,
      vi.fn(async () => {}),
      vi.fn(async () => {})
    )

  const workspace = new WorkspaceController({
    resources: () => [...documents.values()],
    getDocument: path => documents.get(path),
    retainDocument: (path, source) => {
      const doc = makeDoc(source)
      documents.set(path, doc)
      return doc
    },
    readText: path => {
      readStarted.push(path)
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      return new Promise<string>(resolve => {
        readResolvers.set(path, value => {
          inFlight--
          resolve(value)
        })
      })
    }
  })

  const plannedOrder: string[] = []
  const progress = vi.fn()
  const applying = workspace.applyPlan(
    ['first.ts', 'second.ts', 'third.ts'],
    async docs => {
      plannedOrder.push(...docs.map(doc => doc.path))
      return docs.map(doc => ({
        path: doc.path,
        before: doc.source,
        after: `${doc.source}!`,
        replacements: 1
      }))
    },
    progress
  )

  await vi.waitFor(() => expect(readStarted).toHaveLength(3))
  expect(maxInFlight).toBe(3)
  // Resolve out of order to verify plan() still receives documents in target order.
  readResolvers.get('third.ts')!('3')
  readResolvers.get('first.ts')!('1')
  readResolvers.get('second.ts')!('2')

  expect(await applying).toBe(3)
  expect(plannedOrder).toEqual(['first.ts', 'second.ts', 'third.ts'])
  expect(progress).toHaveBeenCalledWith({
    phase: 'read',
    completed: 3,
    total: 3,
    path: 'second.ts'
  })
})

import { createLifetime } from '~/runtime/owner'
import { createStore } from '@solidjs/signals'
import { whenSettled } from '~/runtime/settled'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SidebarHost } from '../../app/shared/sidebarHost'
import { useWorkbenchSidebar } from './sidebarBridge'

const scopes: ReturnType<typeof createLifetime>[] = []
afterEach(() => scopes.splice(0).forEach(scope => scope.dispose()))
function fixture() {
  const [data, updateData] = createStore({
    focusRequest: { pane: 'worlds', serial: 1, section: 'server' }
  })
  const host = {
    fs: {},
    projectName: 'Project',
    projectKey: 'project',
    focusRequest: data.focusRequest,
    problems: new Map([['one.json', { severity: 1, count: 2 }]]),
    git: { id: 'first-git' },
    openFile: vi.fn(),
    listProjectFiles: vi.fn(() => ['one.json'])
  }
  const scope = createLifetime()
  scopes.push(scope)
  const bridge = scope.run(() => useWorkbenchSidebar(host as unknown as SidebarHost))!
  return { host, bridge, scope, updateData }
}
describe('shared sidebar session bridge', () => {
  it('follows the focus request and shows no services', async () => {
    const view = fixture()
    const snapshot = view.bridge.state
    expect('fs' in snapshot).toBe(false)
    expect('git' in snapshot).toBe(false)
    expect(snapshot).toMatchObject({
      projectName: 'Project',
      projectKey: 'project',
      hasProject: true
    })
    view.updateData(draft => {
      draft.focusRequest.serial = 2
    })
    await whenSettled()
    expect(snapshot.focusRequest).toMatchObject({ pane: 'worlds', serial: 2, section: 'server' })
  })

  it('resolves retained service wrappers against the current method and preserves the host receiver', () => {
    const view = fixture()
    const retainedOpen = view.bridge.services.openFile
    const current = vi.fn(function (this: unknown, path: string) {
      expect(this).toBe(view.host)
      return path
    })
    view.host.openFile = current
    retainedOpen('current.json')
    expect(current).toHaveBeenCalledWith('current.json')
    expect(view.bridge.services.getGit()).toBe(view.host.git)
    view.host.git = { id: 'second-git' }
    expect(view.bridge.services.getGit()).toBe(view.host.git)
    expect(view.bridge.services.listProjectFiles()).toEqual(['one.json'])
  })

  it('makes retained session services inert after their canonical owner is disposed', () => {
    const view = fixture()
    const open = view.bridge.services.openFile
    view.scope.dispose()
    open('stale.json')
    expect(view.host.openFile).not.toHaveBeenCalled()
    expect(view.bridge.services.getGit()).toBeNull()
  })
})

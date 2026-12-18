// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, hostError, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { Snapshot, TunnelForm } from './protocol'

const base: Snapshot = {
  report: {
    adb: { port: 5037, up: true, error: null },
    tunnels: [
      {
        id: 't1',
        name: 'devbox',
        target: 'user@10.0.0.5',
        enabled: true,
        running: true,
        pids: [100],
        error: null,
        forwards: [{ name: 'adb', type: 'adb', kind: 'socket', remote: '/home/user/.adb/adb.sock', local: 5037, ok: true }]
      }
    ],
    config: 'C:\\Users\\me\\.orca-tunnel\\tunnels.json'
  },
  busy: null,
  queued: 0,
  output: '[devbox] already running (PID 100).',
  failed: false,
  at: 1,
  paused: [],
  config: [
    {
      id: 't1',
      name: 'devbox',
      enabled: true,
      username: 'user',
      host: '10.0.0.5',
      ssh_port: 22,
      adb_remote: '~/.adb/adb.sock',
      identity_file: ''
    }
  ],
  configPath: 'C:\\Users\\me\\.orca-tunnel\\tunnels.json',
  configError: null,
  script: 'C:\\plugin\\scripts\\tunnel.ps1',
  lang: 'zh'
}

test('shows each tunnel and its state, with no export hint for a socket', async () => {
  const host = mockHost({ requests: { 'tunnel.snapshot': base } })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '已連線' }))
  assert.ok(view.find({ text: '有回應' }))
  assert.ok(view.find({ type: 'IconButton', label: '新增通道' }))
  assert.equal(view.find({ text: /ADB_SERVER_SOCKET|在工作站上/ }), null)
  assert.ok(view.find({ type: 'IconButton', label: '停止' }))
  for (const text of ['全部啟動', '全部停止', '重新檢查']) assert.equal(view.find({ type: 'Button', text }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('stop asks the worker, and a post redraws', async () => {
  const runs: unknown[] = []
  const host = mockHost({
    requests: {
      'tunnel.snapshot': base,
      'tunnel.run': (input) => {
        runs.push(input)
        return { ...base, busy: 'stop' }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'IconButton', label: '停止' })
  assert.deepEqual(runs, [{ action: 'stop', id: 't1' }])
  const down = { ...base, paused: ['t1'], report: { ...base.report!, tunnels: [{ ...base.report!.tunnels[0], running: false, pids: [] }] } }
  await view.post('tunnel.changed', down)
  assert.ok(view.find({ text: '已手動停止' }))
  assert.ok(view.find({ type: 'IconButton', label: '啟動' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('adds a tunnel, showing the worker refusal first', async () => {
  const saved: TunnelForm[] = []
  const host = mockHost({
    requests: {
      'tunnel.snapshot': { ...base, config: [], report: { ...base.report!, tunnels: [] } },
      'tunnel.save': (f) => {
        if (!f.username) throw hostError('invalid_params', '請填遠端帳號')
        saved.push(f)
        return base
      }
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ label: '還沒有通道' }))
  await view.press({ type: 'Button', text: '新增通道' })
  await view.type({ label: '遠端主機' }, '10.0.0.5')
  await view.press({ type: 'Button', text: '儲存' })
  assert.ok(view.find({ text: /請填遠端帳號/ }))
  await view.type({ label: '遠端帳號' }, 'user')
  await view.press({ type: 'Button', text: '儲存' })
  assert.equal(saved.length, 1)
  assert.equal(saved[0].adb_remote, '~/.adb/adb.sock')
  assert.equal(saved[0].ssh_port, '22')
  assert.equal(view.find({ label: '遠端主機' }), null)
  assert.ok(view.find({ text: 'devbox' }))
  await view.unmount()
})

test('remove needs a second press', async () => {
  const removed: string[] = []
  const host = mockHost({
    requests: {
      'tunnel.snapshot': base,
      'tunnel.remove': ({ id }) => {
        removed.push(id)
        return base
      }
    }
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'IconButton', label: '刪除' })
  assert.deepEqual(removed, [])
  await view.press({ type: 'Button', text: '取消' })
  assert.equal(view.find({ type: 'Button', text: '確定刪除？' }), null)
  await view.press({ type: 'IconButton', label: '刪除' })
  await view.press({ type: 'Button', text: '確定刪除？' })
  assert.deepEqual(removed, ['t1'])
  await view.unmount()
})

test('the port warning shows only while the remote adb is a port', async () => {
  const host = mockHost({ requests: { 'tunnel.snapshot': base } })
  const view = await mount(panel, { host })
  await view.press({ type: 'IconButton', label: '新增通道' })
  const warning = { text: /同一台主機的其他帳號也連得到/ }
  assert.equal(view.find(warning), null)
  await view.type({ label: '遠端 adb' }, '5037', { replace: true })
  assert.ok(view.find(warning))
  await view.type({ label: '遠端 adb' }, '~/.adb/adb.sock', { replace: true })
  assert.equal(view.find(warning), null)
  await view.unmount()
})

test('English when the worker picks English, and the panel sends Orca\'s locale', async () => {
  const seen: unknown[] = []
  const host = mockHost({
    requests: {
      'tunnel.snapshot': (input) => {
        seen.push(input)
        return { ...base, lang: 'en' as const }
      }
    }
  })
  const view = await mount(panel, { host, locale: 'en-US' })
  assert.deepEqual(seen, [{ locale: 'en-US' }])
  assert.ok(view.find({ text: 'Connected' }))
  assert.ok(view.find({ text: 'Responding' }))
  assert.ok(view.find({ type: 'IconButton', label: 'Stop' }))
  await view.press({ type: 'IconButton', label: 'Add tunnel' })
  assert.ok(view.find({ label: 'Remote host' }))
  await view.type({ label: 'Remote adb' }, '5037', { replace: true })
  assert.ok(view.find({ text: /other accounts on the same host/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

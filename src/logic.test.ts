import { assert, test } from 'orca/testing'
import { resolveLang } from './i18n'
import { adbHint, checkForm, dropped, parseOutput, pickReconnect, sshGone, summarize, tunnelKind } from './logic'
import type { Report, TunnelState } from './protocol'

const tunnel = (over: Partial<TunnelState> = {}): TunnelState => ({
  id: 't1',
  name: 'devbox',
  target: 'user@10.0.0.5',
  enabled: true,
  running: true,
  pids: [100],
  error: null,
  forwards: [{ name: 'adb', type: 'adb', kind: 'socket', remote: '/home/user/.adb/adb.sock', local: 5037, ok: true }],
  ...over
})
const report = (...tunnels: TunnelState[]): Report => ({
  adb: { port: 5037, up: true, error: null },
  tunnels,
  config: 'C:\\Users\\me\\.orca-tunnel\\tunnels.json'
})

test('parses the JSON line and keeps the rest as output', () => {
  // PowerShell 5.1 can print a one-item array as the item itself.
  const json = JSON.stringify({
    adb: { port: 5037, up: true, error: null },
    services: [],
    tunnels: { id: 't1', name: 'devbox', target: 'u@h', enabled: true, running: true, pids: 42, error: '', forwards: { name: 'adb', type: 'adb', kind: 'socket', remote: '/x', local: 5037, ok: true } },
    config: 'C:\\cfg.json'
  })
  const { report: r, output } = parseOutput(`[devbox] Started PID 42.\nJSON: ${json}\nRemote probe OKAY: True`)
  assert.equal(output, '[devbox] Started PID 42.\n\nRemote probe OKAY: True')
  assert.ok(r)
  assert.equal(r!.tunnels.length, 1)
  assert.deepEqual(r!.tunnels[0].pids, [42])
  assert.equal(r!.tunnels[0].forwards.length, 1)
  assert.equal(r!.tunnels[0].error, null)
  assert.equal(r!.config, 'C:\\cfg.json')
})

test('no JSON line or broken JSON gives no report', () => {
  assert.equal(parseOutput('boom').report, null)
  assert.equal(parseOutput('JSON: {nope').report, null)
})

test('tunnel kinds', () => {
  assert.equal(tunnelKind(tunnel()), 'up')
  assert.equal(tunnelKind(tunnel({ forwards: [{ ...tunnel().forwards[0], ok: false }] })), 'partial')
  assert.equal(tunnelKind(tunnel({ running: false })), 'down')
  assert.equal(tunnelKind(tunnel({ running: false }), true), 'paused')
  assert.equal(tunnelKind(tunnel({ running: false, enabled: false })), 'off')
  assert.equal(tunnelKind(tunnel({ running: false, enabled: false, error: 'bad' })), 'down')
  assert.equal(tunnelKind(undefined), 'unknown')
})

test('status bar summary takes the worst tunnel that should run', () => {
  assert.equal(summarize(report(tunnel()), [], null, 'en').tone, 'success')
  assert.equal(summarize(report(tunnel()), [], null, 'en').text, 'ADB')
  const two = report(tunnel(), tunnel({ id: 't2', name: 'b', running: false }))
  assert.equal(summarize(two, [], null, 'en').tone, 'danger')
  assert.equal(summarize(two, [], null, 'en').text, 'ADB 1/2')
  // Stopped by hand: not counted as down.
  assert.equal(summarize(two, ['t2'], null, 'en').tone, 'success')
  assert.equal(summarize(report(), [], null, 'en').tone, 'neutral')
  assert.equal(summarize(null, [], 'start', 'en').text, 'ADB …')
})

test('reconnect picks an enabled, down, not paused tunnel once a minute', () => {
  const r = report(tunnel(), tunnel({ id: 't2', running: false }), tunnel({ id: 't3', running: false, enabled: false }))
  assert.equal(pickReconnect(r, [], {}, 1_000_000), 't2')
  assert.equal(pickReconnect(r, ['t2'], {}, 1_000_000), null)
  assert.equal(pickReconnect(r, [], { t2: 1_000_000 - 30_000 }, 1_000_000), null)
  assert.equal(pickReconnect(r, [], { t2: 1_000_000 - 60_000 }, 1_000_000), 't2')
  assert.equal(pickReconnect(null, [], {}, 1), null)
})

test('drops are tunnels that stopped running without a stop by hand', () => {
  const before = report(tunnel(), tunnel({ id: 't2' }))
  const after = report(tunnel({ running: false }), tunnel({ id: 't2', running: false }))
  assert.deepEqual(dropped(before, after, ['t2']).map((t) => t.id), ['t1'])
  assert.deepEqual(dropped(null, after, []), [])
})

test('a full check is due when a running tunnel lost an ssh process', () => {
  const alive = (pid: number) => pid !== 200
  assert.equal(sshGone(report(tunnel()), alive), false)
  assert.equal(sshGone(report(tunnel(), tunnel({ id: 't2', pids: [200] })), alive), true)
  assert.equal(sshGone(report(tunnel({ pids: [100, 200] })), alive), true)
  // Not running, or no pid reported: nothing to look at.
  assert.equal(sshGone(report(tunnel({ running: false, pids: [200] })), alive), false)
  assert.equal(sshGone(report(tunnel({ pids: [] })), alive), false)
  assert.equal(sshGone(null, alive), false)
})

test('form checks', () => {
  const base = { id: null, name: '', username: 'user', host: '10.0.0.5', ssh_port: '', adb_remote: '~/.adb/adb.sock', identity_file: '' }
  const ok = checkForm(base, 'en')
  assert.ok('value' in ok)
  if ('value' in ok) {
    assert.equal(ok.value.ssh_port, 22)
    assert.deepEqual(ok.value.adb, { socket: '~/.adb/adb.sock' })
  }
  const port = checkForm({ ...base, adb_remote: '15037' }, 'en')
  assert.ok('value' in port && 'port' in (port.value.adb ?? {}))
  assert.ok('error' in checkForm({ ...base, username: '' }, 'en'))
  assert.ok('error' in checkForm({ ...base, host: 'a b' }, 'en'))
  assert.ok('error' in checkForm({ ...base, ssh_port: '70000' }, 'en'))
  assert.ok('error' in checkForm({ ...base, adb_remote: 'relative/path.sock' }, 'en'))
  assert.ok('error' in checkForm({ ...base, adb_remote: '~/a b.sock' }, 'en'))
  assert.ok('error' in checkForm({ ...base, adb_remote: '' }, 'en'))
  const quoted = checkForm({ ...base, identity_file: '"C:\\keys\\id_ed25519"' }, 'en')
  assert.ok('value' in quoted && quoted.value.identity_file === 'C:\\keys\\id_ed25519')
})

test('adb hint for the workstation', () => {
  assert.equal(adbHint('~/.adb/adb.sock', 'en'), '')
  assert.ok(adbHint('15037', 'en').startsWith('adb -P 15037'))
  assert.equal(adbHint('', 'en'), '')
})

test('language: the setting wins, auto follows the locale', () => {
  assert.equal(resolveLang('auto', 'zh-TW'), 'zh')
  assert.equal(resolveLang('auto', 'zh-Hant'), 'zh')
  assert.equal(resolveLang('auto', 'en-US'), 'en')
  assert.equal(resolveLang('auto', 'ja-JP'), 'en')
  assert.equal(resolveLang(undefined, undefined), 'en')
  assert.equal(resolveLang('en', 'zh-TW'), 'en')
  assert.equal(resolveLang('zh-TW', 'en-US'), 'zh')
})

test('summary and form errors in both languages', () => {
  const r = report(tunnel())
  assert.match(summarize(r, [], null, 'en').tooltip, /Connected/)
  assert.match(summarize(r, [], null, 'zh').tooltip, /已連線/)
  const empty = { id: null, name: '', username: '', host: 'h', ssh_port: '22', adb_remote: '~/.adb/adb.sock', identity_file: '' }
  assert.deepEqual(checkForm(empty, 'en'), { error: 'Enter the remote user' })
  assert.deepEqual(checkForm(empty, 'zh'), { error: '請填遠端帳號' })
})

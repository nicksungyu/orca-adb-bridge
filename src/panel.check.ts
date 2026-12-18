// `orca plugin check` renders the panel once per scenario. The worker runs tunnel.ps1, which a check
// must not do, so each scenario answers the panel's requests itself.
import { defineCheck } from 'orca/testing'
import type { Snapshot } from './protocol'

const empty: Snapshot = {
  report: { adb: { port: 5037, up: false, error: null }, tunnels: [], config: 'C:\\Users\\me\\.orca-tunnel\\tunnels.json' },
  busy: null,
  queued: 0,
  output: 'No tunnels set up yet.',
  failed: false,
  at: 1,
  paused: [],
  config: [],
  configPath: 'C:\\Users\\me\\.orca-tunnel\\tunnels.json',
  configError: null,
  script: 'C:\\plugin\\scripts\\tunnel.ps1',
  lang: 'en'
}

const one: Snapshot = {
  ...empty,
  report: {
    ...empty.report!,
    adb: { port: 5037, up: true, error: null },
    tunnels: [
      {
        id: 't1',
        name: 'devbox',
        target: 'user@10.0.0.5',
        enabled: true,
        running: false,
        pids: [],
        error: 'ssh exited early (port in use, auth or network error)',
        forwards: [{ name: 'adb', type: 'adb', kind: 'socket', remote: '~/.adb/adb.sock', local: 5037, ok: false }]
      }
    ]
  },
  config: [
    { id: 't1', name: 'devbox', enabled: true, username: 'user', host: '10.0.0.5', ssh_port: 22, adb_remote: '~/.adb/adb.sock', identity_file: '' }
  ]
}

// If check also starts the worker, it must not connect or reconnect anything on this machine.
const quiet = { autoStart: false, autoReconnect: false, notifyOnDrop: false }

export default defineCheck({
  empty: { settings: quiet, requests: { 'tunnel.snapshot': empty } },
  down: { settings: quiet, requests: { 'tunnel.snapshot': one } },
  downZh: { settings: quiet, requests: { 'tunnel.snapshot': { ...one, lang: 'zh' } } }
})

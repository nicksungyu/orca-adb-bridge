// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { Lang } from './i18n'

/** One forward of a running tunnel, as tunnel.ps1 reports it. */
export type ForwardState = {
  name: string
  type: string
  kind: string
  remote: string | number
  local: number
  ok: boolean
}
/** One tunnel (one ssh connection to one host), as tunnel.ps1 reports it. */
export type TunnelState = {
  id: string
  name: string
  target: string
  enabled: boolean
  running: boolean
  pids: number[]
  error: string | null
  forwards: ForwardState[]
}
/** What `tunnel.ps1 -Json` prints on its `JSON:` line. */
export type Report = {
  adb: { port: number; up: boolean; error: string | null }
  tunnels: TunnelState[]
  config: string
}
/** A tunnel's settings in tunnels.json, the fields the panel shows and edits. */
export type TunnelConfig = {
  id: string
  name: string
  enabled: boolean
  username: string
  host: string
  ssh_port: number
  /** adb_socket, or adb_remote_port as text; empty when neither is set. */
  adb_remote: string
  identity_file: string
}
/** The form the panel sends to add (id null) or change a tunnel. */
export type TunnelForm = {
  id: string | null
  name: string
  username: string
  host: string
  ssh_port: string
  adb_remote: string
  identity_file: string
}
/** Everything the panel draws. */
export type Snapshot = {
  report: Report | null
  /** A person's start / stop running now, or null. Background runs (auto-start, reconnect, refresh)
   *  and the periodic check never show here, so they don't disable the panel. */
  busy: string | null
  /** Tasks waiting behind it. */
  queued: number
  /** tunnel.ps1's last output, without the JSON line. */
  output: string
  failed: boolean
  /** When the last run finished (ms), 0 before the first. */
  at: number
  /** Ids stopped by hand: auto-reconnect leaves them down until started again. */
  paused: string[]
  config: TunnelConfig[]
  configPath: string
  configError: string | null
  /** The tunnel.ps1 in use. */
  script: string
  /** The language the panel, status bar and notifications use (the `language` setting, or Orca's). */
  lang: Lang
}

export type RunInput = { action: 'start' | 'stop'; id: string }

declare module 'orca' {
  interface PluginRequests {
    /** `locale`: Orca's interface language, which the `auto` language setting follows. */
    'tunnel.snapshot': { input: { locale?: string }; output: Snapshot }
    /** Queues the action and answers at once; `tunnel.changed` follows as it runs. */
    'tunnel.run': { input: RunInput; output: Snapshot }
    /** Checks and saves the form (invalid_params with the reason), then starts or checks it. */
    'tunnel.save': { input: TunnelForm; output: Snapshot }
    'tunnel.remove': { input: { id: string }; output: Snapshot }
  }
  interface PluginPanelEvents {
    'tunnel.changed': Snapshot
  }
}

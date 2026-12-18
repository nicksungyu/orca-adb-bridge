// Pure helpers shared by the worker and the panel (no Node, no Orca calls), so tests can run them.
import type { Report, TunnelConfig, TunnelForm, TunnelState } from './protocol'

/** up: connected and every forward answers; partial: connected, some forward doesn't answer (e.g. the
 *  adb server is off); down: should run but doesn't (or a settings error); paused: stopped by hand;
 *  off: not enabled and not running; unknown: no report yet. */
export type Kind = 'up' | 'partial' | 'down' | 'paused' | 'off' | 'unknown'
export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export const KIND_TEXT: Record<Kind, string> = {
  up: '已連線',
  partial: '已連線，部分轉發沒有回應',
  down: '未連線',
  paused: '已手動停止',
  off: '停用',
  unknown: '檢查中…'
}
export const KIND_TONE: Record<Kind, Tone> = {
  up: 'success',
  partial: 'warning',
  down: 'danger',
  paused: 'neutral',
  off: 'neutral',
  unknown: 'neutral'
}

export const DEFAULT_SOCKET = '~/.adb/adb.sock'
export const RECONNECT_MS = 60_000

const arr = <T>(v: T | T[] | null | undefined): T[] => (Array.isArray(v) ? v : v == null ? [] : [v])

/** Splits tunnel.ps1's output into the report on its `JSON:` line and the rest. PowerShell 5.1's
 *  ConvertTo-Json may turn a one-item array into the item, so arrays are made arrays again. */
export function parseOutput(text: string): { report: Report | null; output: string } {
  const m = /^JSON: (.*)$/m.exec(text)
  const output = text.replace(/^JSON: .*$/m, '').trim()
  if (!m) return { report: null, output }
  try {
    const raw = JSON.parse(m[1])
    const tunnels: TunnelState[] = arr(raw.tunnels).map((t: TunnelState) => ({
      ...t,
      pids: arr(t.pids),
      forwards: arr(t.forwards),
      error: t.error || null
    }))
    return { report: { adb: raw.adb, tunnels, config: String(raw.config ?? '') }, output }
  } catch {
    return { report: null, output }
  }
}

export function tunnelKind(t: TunnelState | undefined, paused = false): Kind {
  if (!t) return 'unknown'
  if (!t.running) {
    if (paused && t.enabled) return 'paused'
    return t.error || t.enabled ? 'down' : 'off'
  }
  return t.forwards.length && t.forwards.every((f) => f.ok) ? 'up' : 'partial'
}

/** The status bar item: worst state of the tunnels that should run. */
export function summarize(
  report: Report | null,
  paused: readonly string[],
  busy: string | null
): { text: string; tone: Tone; tooltip: string } {
  if (!report) return { text: busy ? 'ADB …' : 'ADB', tone: 'neutral', tooltip: 'ADB Bridge：檢查中…' }
  const kinds = report.tunnels.map((t) => ({ t, k: tunnelKind(t, paused.includes(t.id)) }))
  const on = kinds.filter(({ k }) => k !== 'off' && k !== 'paused')
  const up = on.filter(({ k }) => k === 'up').length
  const tone: Tone = !on.length
    ? 'neutral'
    : on.some(({ k }) => k === 'down')
      ? 'danger'
      : on.some(({ k }) => k === 'partial')
        ? 'warning'
        : 'success'
  const lines = kinds.map(({ t, k }) => `${t.name}：${KIND_TEXT[k]}${t.error && !t.running ? `（${t.error}）` : ''}`)
  if (!report.tunnels.length) lines.push('還沒有通道：在 ADB Bridge 面板新增')
  lines.push(`adb server 127.0.0.1:${report.adb.port}：${report.adb.up ? '執行中' : '沒有執行'}`)
  const count = on.length > 1 ? ` ${up}/${on.length}` : ''
  return { text: `ADB${count}${busy ? ' …' : ''}`, tone, tooltip: `ADB Bridge\n${lines.join('\n')}` }
}

/** The next tunnel to reconnect: enabled, down, not stopped by hand, not tried within RECONNECT_MS. */
export function pickReconnect(
  report: Report | null,
  paused: readonly string[],
  tried: Readonly<Record<string, number>>,
  now: number
): string | null {
  const t = report?.tunnels.find(
    (x) => x.enabled && !x.running && !paused.includes(x.id) && now - (tried[x.id] ?? 0) >= RECONNECT_MS
  )
  return t ? t.id : null
}

/** True when a tunnel reported running has lost an ssh process (by `alive`): time for a full check. */
export function sshGone(report: Report | null, alive: (pid: number) => boolean): boolean {
  return Boolean(report?.tunnels.some((t) => t.running && t.pids.length > 0 && !t.pids.every(alive)))
}

/** Tunnels that were running and now are not (and were not stopped by hand). */
export function dropped(before: Report | null, after: Report | null, paused: readonly string[]): TunnelState[] {
  if (!before || !after) return []
  const was = new Set(before.tunnels.filter((t) => t.running).map((t) => t.id))
  return after.tunnels.filter((t) => was.has(t.id) && !t.running && !paused.includes(t.id))
}

const SOCKET_RE = /^(\/|~\/)[^\s:'"\\$`]+$/
export const socketOk = (s: string): boolean => SOCKET_RE.test(s) && s.length <= 100
export const portOk = (s: string): boolean => /^\d+$/.test(s) && +s >= 1 && +s <= 65535

/** What the person types on the workstation to reach this PC's adb server. Nothing for a socket:
 *  tunnel.ps1 puts ADB_SERVER_SOCKET in the workstation's ~/.bashrc itself. */
export function adbHint(adbRemote: string): string {
  return portOk(adbRemote) ? `adb -P ${adbRemote} devices   # 同一台主機的其他帳號也連得到` : ''
}

export type CheckedForm = {
  name: string
  username: string
  host: string
  ssh_port: number
  adb: { socket: string } | { port: number }
  identity_file: string
}

/** Checks the form. */
export function checkForm(f: TunnelForm): { error: string } | { value: CheckedForm } {
  const name = f.name.trim()
  const username = f.username.trim()
  const host = f.host.trim()
  const port = f.ssh_port.trim() || '22'
  const adb = f.adb_remote.trim()
  const identity = f.identity_file.trim().replace(/^"(.*)"$/, '$1')
  if (!username) return { error: '請填遠端帳號' }
  if (/[\s@:'"]/.test(username)) return { error: '遠端帳號不能有空白、@、: 或引號' }
  if (!host) return { error: '請填遠端主機' }
  if (/[\s@'"]/.test(host)) return { error: '遠端主機不能有空白、@ 或引號' }
  if (!portOk(port)) return { error: 'SSH port 要是 1–65535' }
  if (name.length > 64) return { error: '名稱最多 64 個字' }
  if (!adb) return { error: `請填遠端 adb：socket 路徑（建議 ${DEFAULT_SOCKET}）或 port 號` }
  let a: CheckedForm['adb']
  if (portOk(adb)) a = { port: Number(adb) }
  else if (socketOk(adb)) a = { socket: adb }
  else return { error: '遠端 adb 要是 port 號，或 / 或 ~/ 開頭、沒有空白、: 和引號的 socket 路徑（最多 100 字）' }
  return { value: { name, username, host, ssh_port: Number(port), adb: a, identity_file: identity } }
}

/** A tunnels.json entry as the panel sees it. */
export function viewConfig(t: Record<string, unknown>): TunnelConfig {
  const s = (v: unknown) => (v == null ? '' : String(v))
  return {
    id: s(t.id),
    name: s(t.name),
    enabled: t.enabled !== false,
    username: s(t.username),
    host: s(t.host),
    ssh_port: Number(t.ssh_port) || 22,
    adb_remote: s(t.adb_socket) || s(t.adb_remote_port),
    identity_file: s(t.identity_file)
  }
}

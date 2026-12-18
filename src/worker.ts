// The plugin's worker: a separate Node process that Orca keeps running while the plugin is enabled
// (it owns a status bar item). It drives scripts/tunnel.ps1:
//   tunnel.ps1 -Action start|stop|status [-Id <id>] -Json
// which starts / stops `ssh -N -R <remote>:127.0.0.1:5037 user@host` and prints one `JSON:` line
// with the state of every tunnel. Settings live in %USERPROFILE%\.orca-tunnel\tunnels.json; tunnels are
// found by the ssh command line.
// Every CHECK_MS the worker looks, without leaving this PC, whether each running tunnel's ssh process is
// still there; every PROBE_MS, or at once when one is gone, a background `status` also logs in to each
// host to probe its forwards. Neither runs in the task queue (like SFTP Commander's host poll): they
// never show as busy, skip a round while anything else runs, and redraw only when something changed.
import type { OrcaWorkerApi } from 'orca/worker'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Lang, resolveLang, STRINGS, type Strings } from './i18n'
import {
  checkForm,
  dropped,
  parseOutput,
  pickReconnect,
  sshGone,
  summarize,
  tunnelKind,
  viewConfig
} from './logic'
import type { Report, RunInput, Snapshot, TunnelForm } from './protocol'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const BUNDLED_SCRIPT = join(ROOT, 'scripts', 'tunnel.ps1')
const RUN_TIMEOUT_MS = 180_000
/** Local check: are the tunnels' ssh processes still there (starts no process, logs in nowhere). */
const CHECK_MS = 10_000
/** Full check: tunnel.ps1 status, which logs in to each host with a running tunnel to probe it. */
const PROBE_MS = 60_000
const STATUS_ID = 'tunnel'

type Json = Record<string, unknown>

/** The interface text in use, also for runProgram below; set from the `language` setting. */
let msgs: Strings = STRINGS.en

// ---- environment for powershell ----

// A plugin worker gets a trimmed environment (PATH, HOME, APPDATA, LOCALAPPDATA, ...). PowerShell
// and tunnel.ps1 also need these, so they are filled in when missing.
function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  // Orca runs the worker as Node through its own binary; a child must not inherit that.
  delete env.ELECTRON_RUN_AS_NODE
  const has = (k: string) => Object.keys(env).some((x) => x.toUpperCase() === k.toUpperCase() && env[x])
  const put = (k: string, v: string) => {
    if (!has(k)) env[k] = v
  }
  const home = homedir()
  const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  put('USERPROFILE', home)
  put('HOMEDRIVE', home.slice(0, 2))
  put('HOMEPATH', home.slice(2))
  put('SystemRoot', sysRoot)
  put('windir', sysRoot)
  put('SystemDrive', sysRoot.slice(0, 2))
  put('ComSpec', join(sysRoot, 'System32', 'cmd.exe'))
  put('PATHEXT', '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC')
  put('ProgramData', 'C:\\ProgramData')
  put('ProgramFiles', 'C:\\Program Files')
  put('ProgramFiles(x86)', 'C:\\Program Files (x86)')
  return env
}

function powershellExe(): string {
  const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  const p = join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return existsSync(p) ? p : 'powershell.exe'
}

/** Runs a program and gathers stdout + stderr. tunnel.ps1 starts ssh and adb with Start-Process, so
 *  they never hold our pipes; still, a run ends shortly after the process exits even if one did. */
function runProgram(program: string, args: string[], timeoutMs: number): Promise<{ code: number; text: string }> {
  return new Promise((resolve) => {
    let text = ''
    let done = false
    const finish = (code: number, extra = '') => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ code, text: (text + extra).replace(/\r\n/g, '\n') })
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(program, args, { env: childEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      resolve({ code: -1, text: msgs.cannotRun(program, String(e)) })
      return
    }
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (d: string) => (text += d))
    child.stderr?.on('data', (d: string) => (text += d))
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {}
      finish(-1, `\n${msgs.timedOut(timeoutMs / 1000)}`)
    }, timeoutMs)
    child.on('error', (e) => finish(-1, `\n${msgs.cannotRun(program, e.message)}`))
    child.on('exit', (code) => setTimeout(() => finish(code ?? -1), 1500))
    child.on('close', (code) => finish(code ?? -1))
  })
}

// ---- the worker ----

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const setting = async <T>(key: string, fallback: T): Promise<T> => {
    try {
      const v = await orca.settings.get(key)
      return (v === undefined || v === null ? fallback : v) as T
    } catch {
      return fallback
    }
  }
  const scriptPath = async () => {
    const custom = String(await setting('scriptPath', '')).trim().replace(/^"(.*)"$/, '$1')
    return custom || BUNDLED_SCRIPT
  }
  const configPathDefault = join(homedir(), '.orca-tunnel', 'tunnels.json')

  const state = {
    report: null as Report | null,
    busy: null as string | null,
    queued: 0,
    output: '',
    failed: false,
    at: 0,
    script: BUNDLED_SCRIPT,
    lang: 'en' as Lang
  }

  // The `language` setting; `auto` follows Orca's interface language, which the panel reports
  // (a worker cannot read it), and the system's until a panel has been open.
  let uiLocale = Intl.DateTimeFormat().resolvedOptions().locale
  /** Picks the language again; true when it changed. */
  async function refreshLang(): Promise<boolean> {
    const lang = resolveLang(await setting('language', 'auto'), uiLocale)
    msgs = STRINGS[lang]
    if (lang === state.lang) return false
    state.lang = lang
    return true
  }
  // Stopped by hand (this Orca run): left down by auto-reconnect until started by hand.
  const paused = new Set<string>()
  // Last auto-reconnect attempt per tunnel.
  const tried: Record<string, number> = {}
  let stopped = false
  let checkTimer: ReturnType<typeof setInterval> | null = null

  const configPath = () => state.report?.config || configPathDefault

  function readConfig(): { cfg: Json; error: string | null } {
    const p = configPath()
    if (!existsSync(p)) return { cfg: { adb_port: 5037, tunnels: [] }, error: null }
    try {
      const cfg = JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, '')) as Json
      cfg.tunnels = Array.isArray(cfg.tunnels) ? cfg.tunnels : cfg.tunnels ? [cfg.tunnels] : []
      return { cfg, error: null }
    } catch (e) {
      return { cfg: { tunnels: [] }, error: msgs.cannotRead(p, (e as Error).message) }
    }
  }
  function writeConfig(cfg: Json): void {
    const p = configPath()
    const tmp = `${p}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8')
    renameSync(tmp, p)
  }

  function snapshot(): Snapshot {
    const { cfg, error } = readConfig()
    return {
      report: state.report,
      busy: state.busy,
      queued: state.queued,
      output: state.output,
      failed: state.failed,
      at: state.at,
      paused: [...paused],
      config: (cfg.tunnels as Json[]).filter((t) => t && typeof t === 'object').map(viewConfig),
      configPath: configPath(),
      configError: error,
      script: state.script,
      lang: state.lang
    }
  }

  async function publish(): Promise<void> {
    if (stopped) return
    const s = summarize(state.report, [...paused], state.busy, state.lang)
    try {
      await orca.host.call('statusBar.update', { id: STATUS_ID, text: s.text, tone: s.tone, tooltip: s.tooltip, icon: 'link' })
    } catch (e) {
      orca.log(`statusBar.update: ${(e as Error).message}`)
    }
    try {
      orca.panels.post('tunnel.changed', snapshot())
    } catch {}
  }

  // Tasks (start, stop, refresh, reconnect) run tunnel.ps1 one at a time, queued behind each other.
  // The periodic check is not a task: see check().
  let tail: Promise<void> = Promise.resolve()
  let inTask = false
  /** Bumped by every scheduled task: a check that started before it throws its result away. */
  let taskSeq = 0
  /** When the last full report (every tunnel.ps1 run probes the running tunnels) came in. */
  let lastFull = 0
  function schedule(task: () => Promise<void>): Promise<void> {
    state.queued++
    taskSeq++
    void publish()
    const p = tail.then(async () => {
      state.queued--
      if (stopped) return
      inTask = true
      try {
        await task()
      } finally {
        inTask = false
      }
    })
    tail = p.catch((e) => orca.log(`task failed: ${(e as Error)?.stack ?? e}`))
    return tail
  }

  /** Runs tunnel.ps1 once and parses its output. */
  async function exec(
    action: 'start' | 'stop' | 'status',
    extra: string[]
  ): Promise<{ code: number; report: Report | null; output: string }> {
    const script = await scriptPath()
    state.script = script
    if (!existsSync(script)) return { code: -1, report: null, output: msgs.scriptMissing(script) }
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Action', action, '-Json', ...extra]
    const { code, text } = await runProgram(powershellExe(), args, RUN_TIMEOUT_MS)
    const { report, output } = parseOutput(text.trim())
    return { code, report, output: output || (code === 0 ? msgs.noOutput : msgs.exitCode(code)) }
  }

  async function notifyDrops(before: Report | null, after: Report | null): Promise<void> {
    const lost = dropped(before, after, [...paused])
    if (!lost.length || !(await setting('notifyOnDrop', true))) return
    try {
      await orca.host.call('notifications.show', {
        title: msgs.dropTitle,
        body: lost.map((t) => msgs.dropItem(t.name, t.target)).join(msgs.listSep)
      })
    } catch {}
  }

  /** Runs tunnel.ps1 once inside a task. A person's start / stop (`fg`) shows `label` in the panel and
   *  status bar and disables the panel's buttons meanwhile; background runs (auto-start, reconnect,
   *  the refresh after a settings change) don't. */
  async function run(action: 'start' | 'stop' | 'status', extra: string[], label: string, fg = false): Promise<void> {
    if (fg) {
      state.busy = label
      await publish()
    }
    const before = state.report
    const r = await exec(action, extra)
    if (r.report) state.report = r.report
    lastFull = Date.now()
    state.output = r.output
    state.failed = r.code !== 0 || !r.report
    state.at = Date.now()
    if (fg) state.busy = null
    orca.log(`${label}: exit ${r.code}${r.report ? '' : ' (no JSON)'}`)
    // A drop found by a background run (a person's start / stop says so itself).
    if (!fg) await notifyDrops(before, r.report)
    await publish()
    queueReconnect()
  }

  /** Whether a process still exists (signal 0 only tests; EPERM means it exists but isn't ours). */
  function alive(pid: number): boolean {
    try {
      process.kill(pid, 0)
      return true
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'EPERM'
    }
  }

  let checking = false
  /** The periodic check, every CHECK_MS. It runs beside the tasks rather than in the queue, so the panel
   *  never waits for it; a round is skipped while a task or the previous check still runs. Most rounds
   *  only look whether the ssh processes are still there; the full `status` runs every PROBE_MS, or at
   *  once when one is gone. Only the state is updated (the last output stays the last action's unless
   *  the check fails), and the panel and status bar are redrawn only when that changed. */
  async function check(): Promise<void> {
    if (stopped || checking || inTask || state.queued) return
    if (Date.now() - lastFull < PROBE_MS && !sshGone(state.report, alive)) {
      queueReconnect()
      return
    }
    checking = true
    const seq = taskSeq
    try {
      const before = state.report
      const r = await exec('status', [])
      // A task queued meanwhile has, or soon will have, a newer report.
      if (stopped || seq !== taskSeq) return
      lastFull = Date.now()
      const sig = JSON.stringify([state.report, state.output])
      if (r.report) state.report = r.report
      else {
        state.output = r.output
        state.failed = true
        state.at = Date.now()
      }
      if (JSON.stringify([state.report, state.output]) !== sig) {
        orca.log(`check: exit ${r.code}${r.report ? ', state changed' : ' (no JSON)'}`)
        await notifyDrops(before, r.report)
        await publish()
      }
    } catch (e) {
      orca.log(`check failed: ${(e as Error)?.stack ?? e}`)
    } finally {
      checking = false
    }
    queueReconnect()
  }

  /** After each run or check: one down tunnel per pass, each at most once per RECONNECT_MS. */
  function queueReconnect(): void {
    setTimeout(async () => {
      if (stopped || inTask || state.queued || checking) return
      if (!(await setting('autoReconnect', true))) return
      const id = pickReconnect(state.report, [...paused], tried, Date.now())
      if (!id) return
      tried[id] = Date.now()
      const t = state.report?.tunnels.find((x) => x.id === id)
      orca.log(`reconnect ${t?.name ?? id}`)
      void schedule(() => run('start', ['-Id', id, '-Reconnect'], 'reconnect'))
    }, 0)
  }

  /** A person's start / stop of one tunnel: a stop pauses it, a start resumes it. */
  function manual(action: RunInput['action'], id: string): Promise<void> {
    if (action === 'stop') paused.add(id)
    else {
      paused.delete(id)
      delete tried[id]
    }
    return schedule(() => run(action, ['-Id', id], action, true))
  }

  function summaryText(): string {
    const r = state.report
    if (!r) return state.output || msgs.noStatus
    const lines = r.tunnels.map((t) =>
      msgs.tunnelLine(t.name, msgs.kind[tunnelKind(t, paused.has(t.id))], t.error && !t.running ? t.error : null)
    )
    if (!lines.length) lines.push(msgs.noTunnels)
    return lines.join('\n')
  }

  // ---- panel requests ----

  orca.panels.handle('tunnel.snapshot', async (input) => {
    if (input?.locale && input.locale !== uiLocale) {
      uiLocale = input.locale
      if (await refreshLang()) await publish()
    }
    return snapshot()
  })
  orca.settings.onDidChange(() => {
    void refreshLang().then((changed) => (changed ? publish() : undefined))
  })

  orca.panels.handle('tunnel.run', ({ action, id }) => {
    if (!['start', 'stop'].includes(action)) throw Object.assign(new Error(`unknown action ${action}`), { code: 'invalid_params' })
    if (!id) throw Object.assign(new Error('missing id'), { code: 'invalid_params' })
    void manual(action, id)
    return snapshot()
  })

  orca.panels.handle('tunnel.save', (form: TunnelForm) => {
    const { cfg, error } = readConfig()
    if (error) throw Object.assign(new Error(error), { code: 'conflict' })
    const tunnels = cfg.tunnels as Json[]
    const existing = form.id ? tunnels.find((t) => t?.id === form.id) : undefined
    if (form.id && !existing) throw Object.assign(new Error(msgs.tunnelGone), { code: 'conflict' })
    const checked = checkForm(form, state.lang)
    if ('error' in checked) throw Object.assign(new Error(checked.error), { code: 'invalid_params' })
    const v = checked.value
    const t: Json = existing ?? { id: `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, enabled: true, forwards: [] }
    t.name = v.name
    t.username = v.username
    t.host = v.host
    t.ssh_port = v.ssh_port
    t.identity_file = v.identity_file
    delete t.adb_socket
    delete t.adb_remote_port
    if ('socket' in v.adb) t.adb_socket = v.adb.socket
    else t.adb_remote_port = v.adb.port
    if (!existing) tunnels.push(t)
    writeConfig(cfg)
    const id = String(t.id)
    const wasRunning = Boolean(state.report?.tunnels.find((x) => x.id === id)?.running)
    // New: start it; running: restart it with the new settings (tunnel.ps1 replaces a changed one).
    if ((!existing && t.enabled !== false) || wasRunning) void manual('start', id)
    else void schedule(() => run('status', [], 'status'))
    return snapshot()
  })

  orca.panels.handle('tunnel.remove', ({ id }) => {
    void schedule(async () => {
      // Also when not running: -Forget takes the tunnel's ADB_SERVER_SOCKET out of the target's ~/.bashrc.
      await run('stop', ['-Id', id, '-Forget'], 'stop', true)
      const { cfg, error } = readConfig()
      if (error) {
        state.output = error
        state.failed = true
        await publish()
        return
      }
      cfg.tunnels = (cfg.tunnels as Json[]).filter((t) => t?.id !== id)
      writeConfig(cfg)
      paused.delete(id)
      await run('status', [], 'status')
    })
    return snapshot()
  })

  // ---- commands (palette and status bar) ----

  // The status bar item: shows the panel through the orca CLI (a worker has no host method for it);
  // when that fails, the summary is shown instead.
  orca.commands.register('tunnel.open', () => openPanel())
  async function openPanel(): Promise<string | undefined> {
    const key = await pluginKey()
    if (key) {
      for (const cli of orcaClis()) {
        const r = await runProgram(cli, ['plugin', 'open', key, '--panel', 'adb-bridge', '--json'], 20_000)
        if (r.code === 0) return undefined
        orca.log(`${cli} plugin open: exit ${r.code} ${r.text.trim().slice(0, 300)}`)
        if (!/ENOENT|無法執行|Cannot run/.test(r.text)) break
      }
    }
    return summaryText()
  }

  let cachedKey: string | null = null
  async function pluginKey(): Promise<string | null> {
    if (cachedKey) return cachedKey
    for (const cli of orcaClis()) {
      const r = await runProgram(cli, ['plugin', 'list', '--json'], 20_000)
      if (r.code !== 0) continue
      try {
        const list = JSON.parse(r.text).result?.plugins ?? []
        const mine = list.find(
          (p: { pluginKey: string; panels?: { id: string }[] }) =>
            /(^|\.)adb-bridge$/.test(p.pluginKey) && (p.panels ?? []).some((x) => x.id === 'adb-bridge')
        )
        if (mine) return (cachedKey = mine.pluginKey)
      } catch {}
    }
    return null
  }
  function orcaClis(): string[] {
    const list: string[] = []
    if (process.env.ORCA_CLI_COMMAND) list.push(process.env.ORCA_CLI_COMMAND)
    const beside = join(dirname(process.execPath), 'resources', 'bin', 'orca.exe')
    if (existsSync(beside)) list.push(beside)
    const local = join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
    if (existsSync(local)) list.push(local)
    list.push('orca.exe')
    return [...new Set(list)]
  }

  // ---- start ----

  await refreshLang()
  await publish()
  const autoStart = await setting('autoStart', true)
  if (autoStart) {
    // tunnels.json may not exist yet: status creates it (from an older config, or empty).
    void schedule(() => run('start', ['-Auto'], 'auto-start'))
  }
  // Right away when nothing was started (otherwise skipped: the auto-start reports the state).
  void check()
  checkTimer = setInterval(() => void check(), CHECK_MS)

  deactivateHook = () => {
    stopped = true
    if (checkTimer) clearInterval(checkTimer)
  }
}

let deactivateHook: (() => void) | null = null
/** The ssh tunnels keep running after Orca quits; the next start finds them. */
export function deactivate(): void {
  deactivateHook?.()
}

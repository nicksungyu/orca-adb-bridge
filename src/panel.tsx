// The ADB Bridge panel: every tunnel with its state, start / stop, and a form to add or change one.
// No build step: Orca strips the types and compiles the JSX when the panel loads.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  EmptyState,
  Grid,
  Heading,
  IconButton,
  Input,
  KeyValue,
  plugin,
  read,
  Row,
  set,
  Spinner,
  Stack,
  Text,
  update,
  type PanelContext
} from 'orca'
import { adbHint, DEFAULT_SOCKET, KIND_TEXT, KIND_TONE, portOk, tunnelKind } from './logic'
import type { RunInput, Snapshot, TunnelConfig, TunnelForm } from './protocol'

const snap = atom<Snapshot | null>(null)
/** The form while adding (id null) or changing a tunnel; null when closed. */
const form = atom<TunnelForm | null>(null)
const formError = atom('')
const saving = atom(false)
/** A tunnel whose 刪除 was pressed once: the second press removes it. */
const confirmRemove = atom<string | null>(null)
const requestError = atom('')

const LONG = { timeoutMs: 30_000 }

function fail(e: unknown): void {
  set(requestError, e instanceof Error ? e.message : String(e))
}

function runAction(action: RunInput['action'], id: string): void {
  set(requestError, '')
  plugin
    .request('tunnel.run', { action, id }, LONG)
    .then((s) => set(snap, s))
    .catch(fail)
}

function openForm(t: TunnelConfig | null): void {
  set(formError, '')
  set(confirmRemove, null)
  set(
    form,
    t
      ? {
          id: t.id,
          name: t.name,
          username: t.username,
          host: t.host,
          ssh_port: String(t.ssh_port),
          adb_remote: t.adb_remote,
          identity_file: t.identity_file
        }
      : { id: null, name: '', username: '', host: '', ssh_port: '22', adb_remote: DEFAULT_SOCKET, identity_file: '' }
  )
}

async function save(): Promise<void> {
  const f = read(form)
  if (!f || read(saving)) return
  set(saving, true)
  set(formError, '')
  try {
    set(snap, await plugin.request('tunnel.save', f, LONG))
    set(form, null)
  } catch (e) {
    set(formError, e instanceof Error ? e.message : String(e))
  } finally {
    set(saving, false)
  }
}

function remove(id: string): void {
  if (read(confirmRemove) !== id) {
    set(confirmRemove, id)
    return
  }
  set(confirmRemove, null)
  plugin
    .request('tunnel.remove', { id }, LONG)
    .then((s) => set(snap, s))
    .catch(fail)
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('tunnel.changed', (s) => set(snap, s)))
  void plugin
    .request('tunnel.snapshot')
    .then((s) => set(snap, s))
    .catch(fail)
}

const field = (key: keyof Omit<TunnelForm, 'id'>) => (value: string) =>
  update(form, (f) => (f ? { ...f, [key]: value } : f))

function FormCard() {
  const f = read(form)
  if (!f) return null
  const err = read(formError)
  return (
    <Card title={f.id ? `編輯 ${f.name || f.host}` : '新增通道'}>
      <Stack gap="sm">
        <Input label="名稱" placeholder="例如 devbox（空白 = 主機位址）" value={f.name} onChange={field('name')} />
        <Grid columns={2} gap="sm">
          <Input label="遠端帳號" placeholder="例如 user" value={f.username} onChange={field('username')} />
          <Input label="遠端主機" placeholder="IP 或主機名稱" value={f.host} onChange={field('host')} />
          <Input label="SSH port" placeholder="22" value={f.ssh_port} onChange={field('ssh_port')} />
          <Input
            label="金鑰檔（選填）"
            placeholder="空白 = ssh 預設金鑰"
            value={f.identity_file}
            onChange={field('identity_file')}
            onSubmit={() => void save()}
          />
        </Grid>
        <Input
          label="遠端 adb"
          placeholder={`${DEFAULT_SOCKET}（建議）或 port 號`}
          value={f.adb_remote}
          onChange={field('adb_remote')}
          onSubmit={() => void save()}
        />
        {portOk(f.adb_remote.trim()) ? (
          <Text tone="warning" size="xs">
            填 port 時，同一台主機的其他帳號也連得到。只想自己用，請填 socket 路徑。
          </Text>
        ) : null}
        {err ? <Callout tone="danger">{err}</Callout> : null}
        <Row gap="xs">
          <Button tone="accent" variant="solid" icon="check" disabled={read(saving)} onPress={() => void save()}>
            {read(saving) ? '儲存中…' : '儲存'}
          </Button>
          <Button variant="ghost" onPress={() => set(form, null)}>
            取消
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

/** The path one forward takes: the workstation's socket or port, over ssh -R, to this PC's adb server.
 *  Health shows only while the tunnel runs; otherwise the route is drawn from the saved settings. */
function Route({ remote, local, ok }: { remote: string; local: number; ok: boolean | null }) {
  const end = /^\d+$/.test(remote) ? `127.0.0.1:${remote}` : remote
  return (
    <Box background="muted" radius="sm" padding="sm" gap="xs">
      <Row justify="between" align="center" gap="sm">
        <Text size="xs" muted>
          工作站
        </Text>
        <Code>{end || '(未設定)'}</Code>
      </Row>
      <Text size="xs" muted>
        ↓ ssh -R
      </Text>
      <Row justify="between" align="center" gap="sm">
        <Text size="xs" muted>
          這台
        </Text>
        <Row gap="xs" align="center">
          <Code>{`127.0.0.1:${local}`}</Code>
          {ok === null ? null : (
            <Text size="xs" weight="medium" tone={ok ? 'success' : 'danger'}>
              {ok ? '有回應' : '沒有回應'}
            </Text>
          )}
        </Row>
      </Row>
    </Box>
  )
}

function TunnelCard({ t, s }: { t: TunnelConfig; s: Snapshot }) {
  const st = s.report?.tunnels.find((x) => x.id === t.id)
  const isPaused = s.paused.includes(t.id)
  const kind = st ? tunnelKind(st, isPaused) : 'unknown'
  const tone = KIND_TONE[kind]
  const running = Boolean(st?.running)
  const hint = adbHint(t.adb_remote)
  const busy = s.busy !== null
  const confirming = read(confirmRemove) === t.id
  const forwards = st?.forwards.length
    ? st.forwards.map((f) => ({ key: f.name, remote: String(f.remote), local: f.local, ok: running ? f.ok : null }))
    : [{ key: 'adb', remote: t.adb_remote, local: s.report?.adb.port ?? 5037, ok: null }]
  return (
    <Box border={tone === 'neutral' ? true : tone} radius="md" padding="md" gap="sm" background="card">
      <Row justify="between" align="center" gap="sm">
        <Text size="md" weight="semibold" truncate>
          {t.name || t.host}
        </Text>
        <Badge tone={tone}>{KIND_TEXT[kind]}</Badge>
      </Row>
      <Text size="sm" muted truncate>
        {`${t.username}@${t.host}${t.ssh_port !== 22 ? ` -p ${t.ssh_port}` : ''}`}
      </Text>
      {forwards.map((f) => (
        <Route key={f.key} remote={f.remote} local={f.local} ok={f.ok} />
      ))}
      {st?.error && !running ? <Callout tone="danger">{st.error}</Callout> : null}
      {hint ? (
        <Stack gap="xs">
          <Text size="xs" muted>
            在工作站上：
          </Text>
          <Code block>{hint}</Code>
        </Stack>
      ) : null}
      <Row justify="end" align="center" gap="xs">
        {confirming ? (
          <>
            <Button size="sm" variant="ghost" onPress={() => set(confirmRemove, null)}>
              取消
            </Button>
            <Button size="sm" tone="danger" variant="solid" icon="delete" disabled={busy} onPress={() => remove(t.id)}>
              確定刪除？
            </Button>
          </>
        ) : (
          <>
            {running ? (
              <IconButton icon="stop" label="停止" variant="ghost" disabled={busy} onPress={() => runAction('stop', t.id)} />
            ) : (
              <IconButton
                icon="play"
                label="啟動"
                variant="ghost"
                tone="accent"
                disabled={busy}
                onPress={() => runAction('start', t.id)}
              />
            )}
            <IconButton icon="edit" label="編輯" variant="ghost" onPress={() => openForm(t)} />
            <IconButton icon="delete" label="刪除" variant="ghost" disabled={busy} onPress={() => remove(t.id)} />
          </>
        )}
      </Row>
    </Box>
  )
}

export default function Panel() {
  const s = read(snap)
  const err = read(requestError)
  if (!s) {
    return (
      <Stack gap="md">
        <Heading>ADB Bridge</Heading>
        {err ? <Callout tone="danger">{err}</Callout> : <Spinner label="讀取中" />}
      </Stack>
    )
  }
  const busy = s.busy !== null
  const formOpen = read(form) !== null
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>ADB Bridge</Heading>
        {s.config.length && !formOpen ? (
          <IconButton icon="add" label="新增通道" variant="ghost" onPress={() => openForm(null)} />
        ) : null}
      </Row>
      {busy ? <Spinner label={`${s.busy}${s.queued ? `（後面還有 ${s.queued} 個）` : ''}…`} /> : null}
      {err ? <Callout tone="danger">{err}</Callout> : null}
      {s.configError ? <Callout tone="danger">{s.configError}</Callout> : null}
      {s.config.length ? (
        s.config.map((t) => <TunnelCard key={t.id} t={t} s={s} />)
      ) : formOpen ? null : (
        <EmptyState icon="link" title="還沒有通道" description="新增一條，讓工作站上的 adb 連回這台的 adb server。">
          <Button icon="add" tone="accent" variant="solid" onPress={() => openForm(null)}>
            新增通道
          </Button>
        </EmptyState>
      )}
      <FormCard />
      <Stack gap="xs">
        <Collapsible title="最近一次輸出" description={s.at ? new Date(s.at).toLocaleTimeString() : undefined}>
          <Code block>{s.output || '(還沒有)'}</Code>
        </Collapsible>
        <Collapsible title="檔案位置">
          <KeyValue
            items={[
              { label: '設定檔', value: s.configPath, code: true },
              { label: '腳本', value: s.script, code: true }
            ]}
          />
        </Collapsible>
      </Stack>
    </Stack>
  )
}

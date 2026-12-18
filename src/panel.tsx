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
  env,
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
import { resolveLang, STRINGS, type Strings } from './i18n'
import { adbHint, DEFAULT_SOCKET, KIND_TONE, portOk, tunnelKind } from './logic'
import type { RunInput, Snapshot, TunnelConfig, TunnelForm } from './protocol'

const snap = atom<Snapshot | null>(null)
/** The form while adding (id null) or changing a tunnel; null when closed. */
const form = atom<TunnelForm | null>(null)
const formError = atom('')
const saving = atom(false)
/** A tunnel whose delete was pressed once: the second press removes it. */
const confirmRemove = atom<string | null>(null)
const requestError = atom('')

const LONG = { timeoutMs: 30_000 }

/** The worker's choice once a snapshot is in (it knows the `language` setting); Orca's language before. */
const lang = () => read(snap)?.lang ?? resolveLang('auto', env.locale)
const text = (): Strings => STRINGS[lang()]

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
    .request('tunnel.snapshot', { locale: env.locale })
    .then((s) => set(snap, s))
    .catch(fail)
}

const field = (key: keyof Omit<TunnelForm, 'id'>) => (value: string) =>
  update(form, (f) => (f ? { ...f, [key]: value } : f))

function FormCard() {
  const f = read(form)
  if (!f) return null
  const err = read(formError)
  const m = text()
  return (
    <Card title={f.id ? m.editTitle(f.name || f.host) : m.addTunnel}>
      <Stack gap="sm">
        <Input label={m.name} placeholder={m.namePlaceholder} value={f.name} onChange={field('name')} />
        <Grid columns={2} gap="sm">
          <Input label={m.user} placeholder={m.userPlaceholder} value={f.username} onChange={field('username')} />
          <Input label={m.host} placeholder={m.hostPlaceholder} value={f.host} onChange={field('host')} />
          <Input label={m.sshPort} placeholder="22" value={f.ssh_port} onChange={field('ssh_port')} />
          <Input
            label={m.key}
            placeholder={m.keyPlaceholder}
            value={f.identity_file}
            onChange={field('identity_file')}
            onSubmit={() => void save()}
          />
        </Grid>
        <Input
          label={m.adb}
          placeholder={m.adbPlaceholder(DEFAULT_SOCKET)}
          value={f.adb_remote}
          onChange={field('adb_remote')}
          onSubmit={() => void save()}
        />
        {portOk(f.adb_remote.trim()) ? (
          <Text tone="warning" size="xs">
            {m.portWarning}
          </Text>
        ) : null}
        {err ? <Callout tone="danger">{err}</Callout> : null}
        <Row gap="xs">
          <Button tone="accent" variant="solid" icon="check" disabled={read(saving)} onPress={() => void save()}>
            {read(saving) ? m.saving : m.save}
          </Button>
          <Button variant="ghost" onPress={() => set(form, null)}>
            {m.cancel}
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
  const m = text()
  return (
    <Box background="muted" radius="sm" padding="sm" gap="xs">
      <Row justify="between" align="center" gap="sm">
        <Text size="xs" muted>
          {m.workstation}
        </Text>
        <Code>{end || m.notSet}</Code>
      </Row>
      <Text size="xs" muted>
        ↓ ssh -R
      </Text>
      <Row justify="between" align="center" gap="sm">
        <Text size="xs" muted>
          {m.thisPc}
        </Text>
        <Row gap="xs" align="center">
          <Code>{`127.0.0.1:${local}`}</Code>
          {ok === null ? null : (
            <Text size="xs" weight="medium" tone={ok ? 'success' : 'danger'}>
              {ok ? m.responding : m.notResponding}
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
  const m = text()
  const hint = adbHint(t.adb_remote, lang())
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
        <Badge tone={tone}>{m.kind[kind]}</Badge>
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
            {m.onWorkstation}
          </Text>
          <Code block>{hint}</Code>
        </Stack>
      ) : null}
      <Row justify="end" align="center" gap="xs">
        {confirming ? (
          <>
            <Button size="sm" variant="ghost" onPress={() => set(confirmRemove, null)}>
              {m.cancel}
            </Button>
            <Button size="sm" tone="danger" variant="solid" icon="delete" disabled={busy} onPress={() => remove(t.id)}>
              {m.confirmRemove}
            </Button>
          </>
        ) : (
          <>
            {running ? (
              <IconButton icon="stop" label={m.stop} variant="ghost" disabled={busy} onPress={() => runAction('stop', t.id)} />
            ) : (
              <IconButton
                icon="play"
                label={m.start}
                variant="ghost"
                tone="accent"
                disabled={busy}
                onPress={() => runAction('start', t.id)}
              />
            )}
            <IconButton icon="edit" label={m.edit} variant="ghost" onPress={() => openForm(t)} />
            <IconButton icon="delete" label={m.remove} variant="ghost" disabled={busy} onPress={() => remove(t.id)} />
          </>
        )}
      </Row>
    </Box>
  )
}

export default function Panel() {
  const s = read(snap)
  const err = read(requestError)
  const m = text()
  if (!s) {
    return (
      <Stack gap="md">
        <Heading>ADB Bridge</Heading>
        {err ? <Callout tone="danger">{err}</Callout> : <Spinner label={m.loading} />}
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
          <IconButton icon="add" label={m.addTunnel} variant="ghost" onPress={() => openForm(null)} />
        ) : null}
      </Row>
      {busy ? <Spinner label={`${m.busy[s.busy!] ?? s.busy}${s.queued ? m.queued(s.queued) : ''}…`} /> : null}
      {err ? <Callout tone="danger">{err}</Callout> : null}
      {s.configError ? <Callout tone="danger">{s.configError}</Callout> : null}
      {s.config.length ? (
        s.config.map((t) => <TunnelCard key={t.id} t={t} s={s} />)
      ) : formOpen ? null : (
        <EmptyState icon="link" title={m.emptyTitle} description={m.emptyText}>
          <Button icon="add" tone="accent" variant="solid" onPress={() => openForm(null)}>
            {m.addTunnel}
          </Button>
        </EmptyState>
      )}
      <FormCard />
      <Stack gap="xs">
        <Collapsible
          title={m.lastOutput}
          description={s.at ? new Date(s.at).toLocaleTimeString(lang() === 'zh' ? 'zh-TW' : 'en-US') : undefined}
        >
          <Code block>{s.output || m.noOutputYet}</Code>
        </Collapsible>
        <Collapsible title={m.files}>
          <KeyValue
            items={[
              { label: m.settingsFile, value: s.configPath, code: true },
              { label: m.script, value: s.script, code: true }
            ]}
          />
        </Collapsible>
      </Stack>
    </Stack>
  )
}

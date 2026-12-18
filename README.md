# ADB Bridge

An [Orca](https://github.com/stablyai/orca) plugin. **Windows only.**

[繁體中文](README.zh-TW.md)

ADB Bridge shares this Windows PC's adb server (`127.0.0.1:5037`) with a remote Linux workstation
over an SSH reverse tunnel (`ssh -N -R`), so `adb` on the workstation uses the devices plugged into
this PC. On the workstation the tunnel ends in a unix socket (recommended, e.g. `~/.adb/adb.sock`,
which only your account can open) or a port on `127.0.0.1`.

Orca's built-in SSH port forwarding only goes one way (`-L`), so this plugin adds the reverse tunnel.

## Requirements

- Windows, with the OpenSSH client (`ssh`) and `adb` on `PATH`.
- Orca 1.4.274 or later.
- A Linux workstation you can log in to with an SSH key. The tunnel runs with `BatchMode=yes`, so
  password logins don't work; a key with a passphrase must be loaded in `ssh-agent`.

## Install

```sh
orca plugin install nicksungyu/orca-adb-bridge
```

Orca lists what the plugin may do and asks you to approve it.

## Features

- Status bar item **ADB**: green = connected, yellow = a forward is not responding, red = not
  connected. Hover for each tunnel; click to open the panel.
- Panel: each tunnel's state and route (workstation socket → `ssh -R` → this PC's adb server),
  start / stop, add / edit / delete.
- `ADB_SERVER_SOCKET` on the workstation is set for you when the remote end is a socket: starting the
  tunnel adds `export ADB_SERVER_SOCKET=localfilesystem:$HOME/.adb/adb.sock` at the top of the
  workstation's `~/.bashrc`, in a block marked `# >>> orca adb-bridge: adb >>>` (before the usual
  "not interactive: return", so `ssh workstation adb ...` gets it too). New shells have it; in an open
  one run `source ~/.bashrc`.
  - A line you wrote yourself for the same socket is left as it is; one for another socket is left
    alone and reported in the output.
  - The first change keeps a copy in `~/.bashrc.orca-tunnel.bak`.
  - Deleting the tunnel removes the block.
- Background checks: every 10 s the plugin checks on this PC that each tunnel's ssh process is still
  there; every 60 s, or at once when one is gone, it logs in to each workstation to probe the tunnel.
  A dropped tunnel is noticed within 10 s and reconnected.
- Connects when Orca starts, reconnects a dropped tunnel (at most once a minute per tunnel; tunnels
  you stopped stay stopped) and notifies you when one drops.
- Command palette: **ADB Bridge: Open panel**.
- Settings (Settings → Plugins → ADB Bridge): language (follow Orca, English or Traditional Chinese), connect on
  start, reconnect, notify on drop, `tunnel.ps1` path.

## How it works

The plugin's worker (`src/worker.ts`, a Node process Orca runs) calls `scripts/tunnel.ps1`:

```
powershell -File scripts/tunnel.ps1 -Action start|stop|status [-Id <id>] -Json
```

`tunnel.ps1` removes a stale socket file on the workstation (sshd defaults to
`StreamLocalBindUnlink no`), expands `~/` to the remote home, starts the local adb server when needed,
then starts a hidden `ssh -N -R ...` with `Start-Process` and sets `ADB_SERVER_SOCKET` in the
workstation's `~/.bashrc`. Tunnels keep running after Orca quits; the next start picks them up.
Deleting a tunnel runs `-Action stop -Forget`, which also removes that block.

Settings live in `%USERPROFILE%\.orca-tunnel\tunnels.json`, outside the plugin folder so saving
doesn't reload the plugin. Tunnels are found by their ssh command line.

## Development

```sh
orca plugin validate .
orca plugin test .            # src/*.test.ts(x)
orca plugin check .           # draws the panel once per src/panel.check.ts scenario
orca plugin dev load . --approve <fingerprint>
orca plugin logs local.adb-bridge
orca plugin dev request . tunnel.snapshot
```

## License

[MIT](LICENSE)

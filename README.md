# ADB Bridge

An [Orca](https://github.com/stablyai/orca) plugin. **Windows only.**

[English](#english) · [繁體中文](#繁體中文)

## English

ADB Bridge shares this Windows PC's adb server (`127.0.0.1:5037`) with a remote Linux workstation
over an SSH reverse tunnel (`ssh -N -R`), so `adb` on the workstation uses the devices plugged into
this PC. On the workstation the tunnel ends in a unix socket (recommended, e.g. `~/.adb/adb.sock`,
which only your account can open) or a port on `127.0.0.1`.

Orca's built-in SSH port forwarding only goes one way (`-L`), so this plugin adds the reverse tunnel.

### Requirements

- Windows, with the OpenSSH client (`ssh`) and `adb` on `PATH`.
- Orca 1.4.274 or later.
- A Linux workstation you can log in to with an SSH key. The tunnel runs with `BatchMode=yes`, so
  password logins don't work; a key with a passphrase must be loaded in `ssh-agent`.

### Install

```sh
orca plugin install nicksungyu/orca-adb-bridge
```

Orca lists what the plugin may do and asks you to approve it.

### Features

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
- Settings (Settings → Plugins → ADB Bridge): language (follow Orca, English, 繁體中文), connect on
  start, reconnect, notify on drop, `tunnel.ps1` path.

### How it works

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

## 繁體中文

ADB Bridge 用 SSH 反向通道（`ssh -N -R`）把這台 Windows 的 adb server（`127.0.0.1:5037`）分享給遠端
Linux 工作站，讓工作站上的 `adb` 直接用這台接著的裝置。工作站那端可以是 unix socket（建議，例如
`~/.adb/adb.sock`，只有你的帳號開得到）或 `127.0.0.1` 上的 port。

Orca 內建的 SSH port forward 只有本地方向（`-L`），沒有反向通道，所以用這個外掛補上。

### 需求

- Windows，並且 `PATH` 裡有 OpenSSH client（`ssh`）和 `adb`。
- Orca 1.4.274 以上。
- 能用 SSH 金鑰登入的 Linux 工作站。通道以 `BatchMode=yes` 執行，不能用密碼登入；有 passphrase
  的金鑰要先載入 `ssh-agent`。

### 安裝

```sh
orca plugin install nicksungyu/orca-adb-bridge
```

Orca 會列出外掛需要的權限，請你核准。

### 功能

- 狀態列「ADB」：綠 = 已連線、黃 = 部分轉發沒回應、紅 = 未連線；滑過看每條通道，點一下開面板。
- 面板：每條通道的狀態與路徑（工作站 socket → `ssh -R` → 這台的 adb server）、啟動 / 停止、
  新增 / 編輯 / 刪除。
- 遠端 adb 用 socket 時，自動設定工作站的 `ADB_SERVER_SOCKET`：通道啟動時把
  `export ADB_SERVER_SOCKET=localfilesystem:$HOME/.adb/adb.sock` 加到工作站 `~/.bashrc` 的最前面
  （標記成 `# >>> orca adb-bridge: adb >>>` 區塊，放在「非互動 shell 就 return」之前，所以
  `ssh 工作站 adb ...` 也有）。新開的終端機直接生效，已經開著的要執行一次 `source ~/.bashrc`。
  - 已經有自己寫的同一個 socket 就不加；自己寫的是別的 socket 就不動，只在輸出裡提醒。
  - 第一次修改前會備份成 `~/.bashrc.orca-tunnel.bak`。
  - 刪除通道時會把這個區塊拿掉。
- 背景檢查：每 10 秒在本機確認通道的 ssh 程序還在；每 60 秒（或 ssh 程序不見時立刻）登入工作站
  探測一次。通道斷了 10 秒內就會發現並重連。
- Orca 啟動時自動連線、斷線自動重連（同一條至少間隔 60 秒；手動停止的不重連）、斷線時通知。
- 命令面板：「ADB Bridge: Open panel／開啟面板」。
- 設定（Settings → Plugins → ADB Bridge）：介面語言（跟隨 Orca、English、繁體中文）、自動連線、
  自動重連、斷線通知、`tunnel.ps1` 路徑。

### 運作方式

外掛的 worker（`src/worker.ts`，Orca 以獨立的 Node 程序執行）呼叫 `scripts/tunnel.ps1`：

```
powershell -File scripts/tunnel.ps1 -Action start|stop|status [-Id <id>] -Json
```

`tunnel.ps1` 會先清掉遠端殘留的 socket 檔（sshd 預設 `StreamLocalBindUnlink no`）、把 `~/` 換成遠端
的絕對路徑、需要時啟動本機 adb server，再用 `Start-Process` 開一個隱藏的 `ssh -N -R ...`，成功後設定
工作站 `~/.bashrc` 的 `ADB_SERVER_SOCKET`。Orca 關掉後通道還在，下次啟動會直接接手。刪除通道時執行
`-Action stop -Forget`，順便拿掉那段設定。

設定檔是 `%USERPROFILE%\.orca-tunnel\tunnels.json`，放在外掛資料夾外，存檔時外掛才不會重新載入。
通道是靠 ssh 程序的命令列找的。

## Development / 開發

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

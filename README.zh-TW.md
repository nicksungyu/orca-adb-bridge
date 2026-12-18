# ADB Bridge

[Orca](https://github.com/stablyai/orca) 外掛，**僅支援 Windows**。

[English](README.md)

ADB Bridge 用 SSH 反向通道（`ssh -N -R`）把這台 Windows 的 adb server（`127.0.0.1:5037`）分享給遠端
Linux 工作站，讓工作站上的 `adb` 直接用這台接著的裝置。工作站那端可以是 unix socket（建議，例如
`~/.adb/adb.sock`，只有你的帳號開得到）或 `127.0.0.1` 上的 port。

Orca 內建的 SSH port forward 只有本地方向（`-L`），沒有反向通道，所以用這個外掛補上。

## 需求

- Windows，並且 `PATH` 裡有 OpenSSH client（`ssh`）和 `adb`。
- Orca 1.4.274 以上。
- 能用 SSH 金鑰登入的 Linux 工作站。通道以 `BatchMode=yes` 執行，不能用密碼登入；有 passphrase
  的金鑰要先載入 `ssh-agent`。

## 安裝

```sh
orca plugin install nicksungyu/orca-adb-bridge
```

Orca 會列出外掛需要的權限，請你核准。

## 功能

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
- 命令面板：「ADB Bridge: Open panel」。
- 設定（Settings → Plugins → ADB Bridge，設定名稱是英文）：
  - Language：介面語言，可選 Follow Orca（跟隨 Orca）、English、繁體中文
  - Connect when Orca starts：Orca 啟動時自動連線
  - Reconnect when a tunnel drops：斷線自動重連
  - Notify when a tunnel drops：斷線時通知
  - tunnel.ps1 path：`tunnel.ps1` 路徑

## 運作方式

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

## 開發

```sh
orca plugin validate .
orca plugin test .            # src/*.test.ts(x)
orca plugin check .           # 每個 src/panel.check.ts 情境畫一次面板
orca plugin dev load . --approve <fingerprint>
orca plugin logs local.adb-bridge
orca plugin dev request . tunnel.snapshot
```

## 授權

[MIT](LICENSE)

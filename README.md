# ADB Bridge（Orca 外掛）

把這台 Windows 的 adb server（`127.0.0.1:5037`）用 `ssh -N -R` 轉到遠端工作站，讓工作站上的 `adb`
直接用這台接著的裝置。遠端那端可以是 unix socket（建議，例如 `~/.adb/adb.sock`，只有你的帳號開得到）
或 `127.0.0.1` 上的 port。

Orca 內建的 SSH port forward 只有本地方向（`-L`），沒有反向通道，所以用這個外掛補上。

## 功能

- 狀態列「ADB」：綠 = 已連線、黃 = 部分轉發沒回應、紅 = 斷線；滑過看每條通道，點一下開面板。
- 右側欄面板：每條通道的狀態、各轉發的探測結果、啟動 / 停止、新增 / 編輯 / 刪除。
- 工作站的 `ADB_SERVER_SOCKET` 自動設定（遠端 adb 用 socket 時）：通道啟動時把
  `export ADB_SERVER_SOCKET=localfilesystem:$HOME/.adb/adb.sock` 加到工作站 `~/.bashrc` 的最前面
  （標記成 `# >>> orca adb-bridge: adb >>>` 區塊，放在「非互動 shell 就 return」之前，所以 `ssh 工作站 adb ...` 也有），
  新開的終端機直接生效，已經開著的要執行一次 `source ~/.bashrc`。
  - 已經有自己寫的同樣這行就不加；自己寫的是別的 socket 就不動，只在輸出裡提醒。
  - 第一次修改前會備份成 `~/.bashrc.orca-tunnel.bak`。
  - 刪除通道時會把這個區塊拿掉。
- 背景檢查：每 10 秒在本機確認通道的 ssh 程序還在（不啟動任何程式、不登入工作站）；每 60 秒做一次完整檢查
  （每條執行中的通道 ssh 登入工作站探測一次），ssh 程序不見時立刻做。ssh 程序一結束，10 秒內就會發現並重連。
  檢查不會讓面板等待，狀態有變才更新畫面；只有你按的啟動 / 停止會讓面板顯示執行中。
- Orca 啟動時自動連線、斷線自動重連（同一條至少間隔 60 秒；手動停止的不重連）、斷線時通知。
- 命令面板：`ADB Bridge：開啟面板`。
- 設定（Settings → Plugins → ADB Bridge）：自動連線、自動重連、斷線通知、`tunnel.ps1` 路徑。

## 運作方式

外掛的 worker（`src/worker.ts`，Orca 以獨立的 Node 程序執行）呼叫 `scripts/tunnel.ps1`：

```
powershell -File scripts/tunnel.ps1 -Action start|stop|status [-Id <id>] -Json
```

`tunnel.ps1` 會先清掉遠端殘留的 socket 檔
（sshd 預設 `StreamLocalBindUnlink no`）、把 `~/` 換成遠端的絕對路徑、需要時啟動本機 adb server，
再用 `Start-Process` 開一個隱藏的 `ssh -N -R ...`，成功後設定工作站 `~/.bashrc` 的 `ADB_SERVER_SOCKET`。
所以 Orca 關掉後通道還在，下次啟動會直接接手。刪除通道時 worker 呼叫 `-Action stop -Forget`，順便拿掉那段設定。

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

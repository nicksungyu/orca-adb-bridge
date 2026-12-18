param(
    [ValidateSet('start', 'status', 'stop', 'adb-start')][string]$Action = 'start',
    [string]$Id = '',   # one tunnel (its "id" in tunnels.json); empty = start: every enabled one, stop/status: all
    [switch]$Json,       # also print one "JSON: {...}" line with the state (read by main.js)
    [switch]$Auto,       # passed on app launch; start behaves the same
    [switch]$Reconnect,  # passed by main.js's auto-reconnect; start behaves the same
    [switch]$Forget      # stop: the tunnel is being deleted, so also take its ADB_SERVER_SOCKET out of the target's ~/.bashrc
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
# Straight to stdout: functions below return values, so their messages must not go down the pipeline.
function Say($s) { [Console]::Out.WriteLine($s) }

# Settings are kept outside the plugin folder so saves don't reload the plugin.
#   %USERPROFILE%\.orca-tunnel\tunnels.json    this plugin's settings: several tunnels, each to its own host
#                                             (edited by the panel)
$configDir = Join-Path $env:USERPROFILE '.orca-tunnel'
New-Item -ItemType Directory -Force $configDir | Out-Null
$cfgPath = Join-Path $configDir 'tunnels.json'
function Val($v, $d) { if ($null -eq $v -or "$v" -eq '') { $d } else { $v } }
function Read-Json($path) { [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8) | ConvertFrom-Json }

# First run: an empty list.
if (-not (Test-Path $cfgPath)) {
    [IO.File]::WriteAllText($cfgPath, ([ordered]@{ adb_port = 5037; tunnels = @() } | ConvertTo-Json -Depth 6))
}

$c = Read-Json $cfgPath
$adbPort = [int](Val $c.adb_port 5037)

# A tunnel: one ssh connection to one host. The local adb server is forwarded to either
#   adb_socket       a unix socket on the target (absolute or ~/ path): only its owner can open it, so other
#                    users of a shared host neither reach this PC's devices nor take the name (recommended), or
#   adb_remote_port  a tcp port on the target's 127.0.0.1, which every user of the target can open.
# "forwards" holds extra tcp forwards ({ name, remote_port, local_host?, local_port }).
# A forward's Kind is 'socket' (Remote = path) or 'port' (Remote = number); Type is 'adb' or 'tcp'.
$socketPattern = '^(/|~/)[^\s:''"\\$`]+$'
function Get-Spec($f) {
    if ($f.Kind -eq 'socket') { "$($f.Remote):$($f.LocalHost):$($f.Local)" } else { "127.0.0.1:$($f.Remote):$($f.LocalHost):$($f.Local)" }
}
function New-Tunnel($t) {
    $err = $null
    $fw = @()
    if ($t.adb_socket) {
        $sock = "$($t.adb_socket)".Trim()
        if ($sock -notmatch $socketPattern) { $err ="adb_socket must be an absolute or ~/ path without spaces, ':' or quotes" }
        elseif ($sock.Length -gt 100) { $err = 'adb_socket path is too long (unix sockets allow about 100 characters)' }
        else { $fw += [pscustomobject]@{ Name = 'adb'; Type = 'adb'; Kind = 'socket'; Remote = $sock; LocalHost = '127.0.0.1'; Local = $adbPort } }
    }
    elseif ($t.adb_remote_port) { $fw += [pscustomobject]@{ Name = 'adb'; Type = 'adb'; Kind = 'port'; Remote = [int]$t.adb_remote_port; LocalHost = '127.0.0.1'; Local = $adbPort } }
    foreach ($f in @($t.forwards)) {
        if ($null -eq $f) { continue }
        $lh = Val $f.local_host '127.0.0.1'
        if ("$(Val $f.type 'tcp')" -ne 'tcp') { $err = "forwards[] are tcp only (adb uses adb_remote_port)" }
        elseif ($lh -eq 'localhost') { $err = "local_host must not be 'localhost' (use 127.0.0.1)" }
        elseif (-not $f.remote_port -or -not $f.local_port) { $err = 'each forward needs remote_port and local_port' }
        else { $fw += [pscustomobject]@{ Name = (Val $f.name "fwd$($f.remote_port)"); Type = 'tcp'; Kind = 'port'; Remote = [int]$f.remote_port; LocalHost = $lh; Local = [int]$f.local_port } }
    }
    if (-not $t.username -or -not $t.host) { $err = 'username / host missing' }
    elseif (-not $fw -and -not $err) { $err = 'nothing to forward (set the adb socket or port)' }
    $dupe = $fw | Group-Object Remote | Where-Object Count -gt 1 | Select-Object -First 1
    if ($dupe) { $err = "remote port $($dupe.Name) is used twice" }
    $sshPort = [int](Val $t.ssh_port 22)
    $opts = @('-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-p', $sshPort)
    if ($t.identity_file) { $opts += @('-i', "$($t.identity_file)") }
    [pscustomobject]@{
        Id = "$($t.id)"; Name = "$(Val $t.name $t.host)"; Enabled = ($t.enabled -ne $false)
        Target = "$($t.username)@$($t.host)"; SshPort = $sshPort; Identity = "$($t.identity_file)"; Opts = $opts
        Forwards = $fw; Specs = @($fw | ForEach-Object { Get-Spec $_ }); Error = $err
    }
}
$tunnels = @(foreach ($t in @($c.tunnels)) { if ($null -ne $t) { New-Tunnel $t } })
if ($Id -and -not ($tunnels | Where-Object Id -eq $Id)) { Say "No tunnel with id '$Id' in $cfgPath"; exit 1 }

function Test-Listening($port) { [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) }

# ssh -N -R processes; a tunnel owns those to its target that carry one of its remote ports or sockets.
function Get-SshProcs {
    $script:procs = @(Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" |
        Where-Object { $_.CommandLine -match '\s-N\s+-R\s+(127\.0\.0\.1:\d+|/\S+):' } |
        ForEach-Object { [pscustomobject]@{ Pid = $_.ProcessId; Cmd = $_.CommandLine
                                            Specs = @([regex]::Matches($_.CommandLine, '\s-R\s+(\S+)') | ForEach-Object { $_.Groups[1].Value }) } })
}
# Whether an -R spec belongs to one of T's forwards. A ~/ socket path is matched by its tail, since a running
# ssh carries the expanded path and the target's home is only known after asking it.
function Test-Owned($T, $spec) {
    foreach ($f in $T.Forwards) {
        if ($f.Kind -eq 'port') { if ($spec -match '^127\.0\.0\.1:(\d+):' -and [int]$Matches[1] -eq $f.Remote) { return $true } }
        elseif ($spec -match '^(/[^:]+):') {
            $p = $Matches[1]
            if ($f.Remote.StartsWith('~/')) { if ($p.EndsWith($f.Remote.Substring(1))) { return $true } }
            elseif ($p -eq $f.Remote) { return $true }
        }
    }
    $false
}
function Get-Procs($T) {
    @($script:procs | Where-Object {
        $p = $_
        $p.Cmd -match "\s$([regex]::Escape($T.Target))(\s|$)" -and @($p.Specs | Where-Object { Test-Owned $T $_ }).Count -gt 0 })
}

# ssh with stderr folded into the text (and not turned into a terminating error).
function Invoke-Ssh($T, $cmd) {
    $ErrorActionPreference = 'Continue'
    $o = & ssh @($T.Opts) $T.Target $cmd 2>&1 | ForEach-Object { "$_" }
    [pscustomobject]@{ Code = $LASTEXITCODE; Out = ($o -join "`n") }
}

# A bash script run on the target, sent base64-encoded so no quoting survives PowerShell -> ssh -> login shell.
function Invoke-RemoteBash($T, $script) {
    $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($script -replace "`r", '')))
    Invoke-Ssh $T "echo $b64 | base64 -d | bash"
}

# A remote port held by the target's own adb server: one that `adb` started there by itself while the tunnel
# was down (with nothing on 5037, the adb client launches a server). Such a server is stopped so the tunnel can
# take the port back. Anything else on the port (another user, another program, an sshd forward) is left alone.
# Returns the PID it stopped, or an error message ("ERR ...").
function Clear-RemoteAdb($T, $port) {
    $r = Invoke-RemoteBash $T @"
p=$port
pid=`$(ss -ltnp "sport = :`$p" 2>/dev/null | grep -o 'pid=[0-9]*' | head -n1 | cut -d= -f2)
[ -n "`$pid" ] || { echo "RESULT other"; exit 0; }
[ -O /proc/`$pid ] || { echo "RESULT other"; exit 0; }
cmd=`$(tr '\0' ' ' < /proc/`$pid/cmdline 2>/dev/null)
case "`$cmd" in
  *adb*fork-server*) ;;
  *) echo "RESULT busy `$pid `$cmd"; exit 0 ;;
esac
kill `$pid
for i in `$(seq 1 25); do
  ss -ltn "sport = :`$p" | tail -n +2 | grep -q . || { echo "RESULT freed `$pid"; exit 0; }
  sleep 0.2
done
echo "RESULT stuck `$pid"
"@
    if ($r.Out -match '(?m)^RESULT freed (\d+)') { return [int]$Matches[1] }
    if ($r.Out -match '(?m)^RESULT busy (\d+) (.*)$') { return "ERR held by PID $($Matches[1]) ($($Matches[2].Trim())), not an adb server" }
    if ($r.Out -match '(?m)^RESULT stuck (\d+)') { return "ERR adb server PID $($Matches[1]) did not let go of the port" }
    if ($r.Out -match '(?m)^RESULT other') { return 'ERR held by another user or program' }
    "ERR could not check the owner: $($r.Out)"
}

# Readies an absolute socket path on the target for `ssh -R`, which can't bind over an existing file (the
# target's sshd has StreamLocalBindUnlink no by default, and sshd leaves the file behind when a tunnel ends):
#   - creates the folder (owner-only) if missing,
#   - stops this account's own adb server on that socket: `adb` with ADB_SERVER_SOCKET set starts one there
#     by itself when the tunnel is down,
#   - removes the old socket file, also freeing it from a dead session of this account. It is this account's
#     own socket (checked), so nobody else's tunnel is touched.
# Returns nothing, or an error message.
function Clear-RemoteSocket($T, $path) {
    $r = Invoke-RemoteBash $T @"
p='$path'
d=`$(dirname "`$p")
if [ ! -d "`$d" ]; then mkdir -p "`$d" && chmod 700 "`$d" || { echo "RESULT nodir"; exit 0; }; fi
[ -O "`$d" ] || { echo "RESULT dirnotmine"; exit 0; }
for pid in `$(pgrep -u "`$(id -u)" -x adb); do
  tr '\0' ' ' < /proc/`$pid/cmdline 2>/dev/null | grep -qF "localfilesystem:`$p fork-server" && kill `$pid && echo "STOPPED `$pid"
done
if [ -e "`$p" ] || [ -L "`$p" ]; then
  [ -S "`$p" ] || { echo "RESULT notsocket"; exit 0; }
  [ -O "`$p" ] || { echo "RESULT notmine"; exit 0; }
  rm -f "`$p" || { echo "RESULT stuck"; exit 0; }
fi
echo "RESULT ok"
"@
    foreach ($m in [regex]::Matches($r.Out, '(?m)^STOPPED (\d+)')) { Say "[$($T.Name)] Stopped the target's own adb server (PID $($m.Groups[1].Value)) on $path." }
    if ($r.Out -match '(?m)^RESULT ok') { return }
    if ($r.Out -match '(?m)^RESULT nodir') { return "could not create the folder for $path" }
    if ($r.Out -match '(?m)^RESULT dirnotmine') { return "the folder of $path belongs to another user" }
    if ($r.Out -match '(?m)^RESULT notsocket') { return "$path exists and is not a socket" }
    if ($r.Out -match '(?m)^RESULT notmine') { return "$path belongs to another user" }
    if ($r.Out -match '(?m)^RESULT stuck') { return "could not remove the old $path" }
    "could not prepare ${path}: $($r.Out)"
}

# Keeps ADB_SERVER_SOCKET in the target's ~/.bashrc, so adb there finds the tunnel without anyone typing an
# export. 'set' puts it in a marked block at the very top (before the usual "not interactive: return", so
# `ssh host adb ...` gets it too); 'unset' takes this script's block for that socket out again. A line the
# person wrote is left alone: with the same socket nothing is added, with another one it is reported.
# The first change keeps a copy in ~/.bashrc.orca-tunnel.bak. Only says what happened: never fails a tunnel.
$adbEnvScript = @'
# In: p (the adb socket, absolute or ~/), op (set | unset). Out: one "RESULT ..." line.
f="$HOME/.bashrc"
b='# >>> orca adb-bridge: adb >>>'
e='# <<< orca adb-bridge: adb <<<'
# The plugin's id before it was renamed: a block with these markers is read (and rewritten) as its own.
ob='# >>> orca reverse-tunnel: adb >>>'
oe='# <<< orca reverse-tunnel: adb <<<'
case $p in '~/'*) p="$HOME/${p#'~/'}" ;; esac
case $p in "$HOME"/*) v='localfilesystem:$HOME/'"${p#"$HOME"/}" ;; *) v="localfilesystem:$p" ;; esac
d=$(mktemp -d) || { echo "RESULT fail cannot make a temp folder"; exit 0; }
trap 'rm -rf "$d"' EXIT
if [ -f "$f" ]; then cat "$f" > "$d/old"; else : > "$d/old"; fi
awk -v ob="$ob" -v oe="$oe" -v b="$b" -v e="$e" '$0==ob{$0=b} $0==oe{$0=e} 1' "$d/old" > "$d/cur" && mv "$d/cur" "$d/old"
[ "$(grep -cxF "$b" "$d/old")" = "$(grep -cxF "$e" "$d/old")" ] || { echo "RESULT fail the plugin's block in ~/.bashrc has lost a marker line"; exit 0; }
# The file without this script's block, and the export line in that block.
awk -v b="$b" -v e="$e" '$0==b{s=1;next} $0==e{s=0;next} !s' "$d/old" > "$d/rest"
mine=$(awk -v b="$b" -v e="$e" '$0==b{s=1;next} $0==e{s=0;next} s && /ADB_SERVER_SOCKET=/' "$d/old")
if [ "$op" = unset ]; then
  # Only a block for this socket: another tunnel to this account may have written its own since.
  [ "$mine" = "export ADB_SERVER_SOCKET=$v" ] || { echo "RESULT same"; exit 0; }
  cp "$d/rest" "$d/new"
else
  own=$(grep -E '^[[:space:]]*(export[[:space:]]+)?ADB_SERVER_SOCKET=' "$d/rest" | tail -n 1)
  if [ -n "$own" ]; then
    # A line the person wrote: compare what it means ($HOME and ~ expanded, quotes and comment dropped).
    x=${own#*ADB_SERVER_SOCKET=}; x=${x%%#*}; x=${x//\"/}; x=${x//\'/}
    x=${x//'${HOME}'/$HOME}; x=${x//'$HOME'/$HOME}
    x=$(printf '%s' "$x" | sed 's/[[:space:]]*$//')
    case $x in 'localfilesystem:~/'*) x="localfilesystem:$HOME/${x#'localfilesystem:~/'}" ;; esac
    [ "$x" = "localfilesystem:$p" ] || { echo "RESULT other $x"; exit 0; }
    cp "$d/rest" "$d/new"
  else
    { printf '%s\n' "$b" '# Added by the Orca ADB Bridge plugin: adb here uses the adb server of the PC at the other end.' "export ADB_SERVER_SOCKET=$v" "$e"; cat "$d/rest"; } > "$d/new"
  fi
fi
cmp -s "$d/old" "$d/new" && { echo "RESULT same"; exit 0; }
[ ! -f "$f" ] || [ -e "$f.orca-tunnel.bak" ] || cp -p "$f" "$f.orca-tunnel.bak"
# Written in place: keeps the file's owner, mode and a symlink (dotfile managers).
cat "$d/new" > "$f" || { echo "RESULT fail cannot write ~/.bashrc"; exit 0; }
echo "RESULT changed"
'@
function Set-RemoteAdbEnv($T, $path, $op) {
    $r = Invoke-RemoteBash $T ("p='$path'`nop='$op'`n" + $adbEnvScript)
    $line = @("$($r.Out)" -split "`n" | Where-Object { $_ -like 'RESULT *' }) | Select-Object -Last 1
    switch -Regex ($line) {
        '^RESULT same' { return }
        '^RESULT changed' {
            if ($op -eq 'unset') { Say "[$($T.Name)] Removed ADB_SERVER_SOCKET from ~/.bashrc on $($T.Target)." }
            else { Say "[$($T.Name)] ADB_SERVER_SOCKET is set in ~/.bashrc on $($T.Target): new shells there have it (in an open one: source ~/.bashrc)." }
            return
        }
        '^RESULT other (.*)' { Say "[$($T.Name)] Warning: ~/.bashrc on $($T.Target) sets ADB_SERVER_SOCKET=$($Matches[1]), not this tunnel's socket; left as it is."; return }
        '^RESULT fail (.*)' { Say "[$($T.Name)] Warning: ~/.bashrc on $($T.Target) not updated: $($Matches[1])"; return }
    }
    Say "[$($T.Name)] Warning: ~/.bashrc on $($T.Target) not updated: $($r.Out)"
}

# One ssh round trip, run by bash whatever the login shell is (/dev/tcp is a bash feature).
# adb forwards: a real adb request (a socket one through python3; without python3, whether sshd listens on
# the socket). tcp forwards: only whether the target listens on the port; they are not connected to, because
# opening and dropping connections piles up unauthenticated sessions in a server like sshd until it stops
# answering. A tcp forward is up when the target listens and so does this PC.
# Returns ok per forward, by its index in T.Forwards.
function Test-Probe($T) {
    $py = 'import socket,sys' + "`n" + 's=socket.socket(socket.AF_UNIX);s.settimeout(3);s.connect(sys.argv[1]);s.sendall(b"000chost:version");sys.stdout.write(s.recv(4).decode())'
    $lines = @()
    for ($i = 0; $i -lt $T.Forwards.Count; $i++) {
        $f = $T.Forwards[$i]
        if ($f.Type -ne 'adb') { continue }
        if ($f.Kind -eq 'socket') {
            $p = if ($f.Remote.StartsWith('~/')) { '$HOME/' + $f.Remote.Substring(2) } else { $f.Remote }
            $lines += "p=`"$p`"; r=`$(python3 -c '$py' `"`$p`" 2>/dev/null)"
            $lines += "[ -n `"`$r`" ] || command -v python3 >/dev/null || { ss -lxn | grep -qF `" `$p `" && r=OKAY; }"
            $lines += "echo P${i}:`$r"
        } else {
            $lines += "echo P${i}:`$( (exec 3<>/dev/tcp/127.0.0.1/$($f.Remote) && printf 000chost:version >&3 && timeout 3 head -c 4 <&3) 2>/dev/null )"
        }
    }
    if ($T.Forwards | Where-Object Kind -eq 'port' | Where-Object Type -ne 'adb') { $lines += 'ss -ltn' }
    $out = (Invoke-RemoteBash $T ($lines -join "`n")).Out
    $r = @{}
    for ($i = 0; $i -lt $T.Forwards.Count; $i++) {
        $f = $T.Forwards[$i]
        $r[$i] = if ($f.Type -eq 'adb') { $out -match "(?m)^P${i}:OKAY" }
            else { ($out -match "\s127\.0\.0\.1:$($f.Remote)\s") -and (Test-Listening $f.Local) }
    }
    $r
}

# Starts the local adb server when nothing listens on its port. Returns why it couldn't, or nothing.
function Start-AdbServer {
    if (Test-Listening $adbPort) { return }
    $adb = Get-Command adb -ErrorAction SilentlyContinue
    if (-not $adb) { return "Local adb server not listening on port $adbPort, and adb is not on PATH." }
    Say "Starting the local adb server: adb -P $adbPort start-server"
    # Start-Process (no redirection, no -Wait): the forked adb daemon must not inherit this
    # script's output pipe, or the caller would wait for the daemon to exit.
    $sp = Start-Process $adb.Source -ArgumentList @('-P', $adbPort, 'start-server') -WindowStyle Hidden -PassThru
    if (-not $sp.WaitForExit(20000)) { return 'adb start-server did not finish within 20 s.' }
    $deadline = (Get-Date).AddSeconds(5)
    while (-not (Test-Listening $adbPort) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 250 }
    if (-not (Test-Listening $adbPort)) { return "adb start-server exited with code $($sp.ExitCode), but nothing listens on port $adbPort." }
}

# Starts one tunnel. Returns an error message, or nothing.
function Start-Tunnel($T) {
    if ($T.Error) { return $T.Error }
    foreach ($f in $T.Forwards | Where-Object Type -ne 'adb') {
        if (-not (Test-Listening $f.Local)) { Say "[$($T.Name)] Warning: nothing listens on local port $($f.Local) ($($f.Name))." }
    }
    # ssh -R needs an absolute socket path: expand ~/ with the target's home.
    $socks = @($T.Forwards | Where-Object Kind -eq 'socket')
    if ($socks | Where-Object { $_.Remote.StartsWith('~/') }) {
        $h = Invoke-Ssh $T 'printf "%s" "$HOME"'
        if ($h.Code -ne 0 -or $h.Out -notmatch '^/\S*$') { return "ssh failed: $($h.Out)" }
        foreach ($f in $socks) { if ($f.Remote.StartsWith('~/')) { $f.Remote = $h.Out.TrimEnd('/') + $f.Remote.Substring(1) } }
        $T.Specs = @($T.Forwards | ForEach-Object { Get-Spec $_ })
    }
    # A tunnel with exactly these forwards is kept; one from older settings is replaced.
    $existing = @(Get-Procs $T)
    $current = @($existing | Where-Object { -not (Compare-Object @($_.Specs) $T.Specs) })
    if ($current.Count -eq 1 -and $existing.Count -eq 1) { Say "[$($T.Name)] already running (PID $($existing[0].Pid))."; return }
    foreach ($x in $existing) { Stop-Process -Id $x.Pid; Say "[$($T.Name)] Replacing PID $($x.Pid) (forwards changed)." }
    if ($existing) { Start-Sleep 2 }

    $used = Invoke-Ssh $T 'ss -ltn'
    if ($used.Code -ne 0) { return "ssh failed: $($used.Out)" }
    foreach ($f in $socks) {
        $e = Clear-RemoteSocket $T $f.Remote
        if ($e) { return "adb socket: $e" }
    }
    foreach ($f in $T.Forwards | Where-Object Kind -eq 'port') {
        if ($used.Out -notmatch "[:\]]$($f.Remote)\s") { continue }
        $c = Clear-RemoteAdb $T $f.Remote
        if ($c -is [int]) { Say "[$($T.Name)] Stopped the target's own adb server (PID $c) that held remote port $($f.Remote)."; continue }
        return "remote port $($f.Remote) ($($f.Name)) is already in use on $($T.Target): $($c -replace '^ERR ', '')"
    }
    $sshArgs = @('-N') + @($T.Specs | ForEach-Object { @('-R', $_) }) + @('-p', $T.SshPort)
    if ($T.Identity) { $sshArgs += @('-i', $T.Identity) }
    $sshArgs += @('-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'ExitOnForwardFailure=yes', '-o', 'BatchMode=yes', $T.Target)
    $p = Start-Process ssh -ArgumentList $sshArgs -WindowStyle Hidden -PassThru
    Start-Sleep 4
    if ($p.HasExited) { return 'ssh exited early (port in use, auth or network error)' }
    Say "[$($T.Name)] Started PID $($p.Id)."
    foreach ($f in @($socks | Where-Object Type -eq 'adb')) { Set-RemoteAdbEnv $T $f.Remote 'set' }
}

$errors = @{}
$selected =@(if ($Id) { $tunnels | Where-Object Id -eq $Id } else { $tunnels })
switch ($Action) {
    'adb-start' { $e = Start-AdbServer; if ($e) { Say $e; $errors['adb'] = $e } }
    'stop' {
        Get-SshProcs
        foreach ($T in $selected) {
            foreach ($x in Get-Procs $T) { Stop-Process -Id $x.Pid; Say "[$($T.Name)] Stopped PID $($x.Pid)." }
            if ($Forget) {
                foreach ($f in @($T.Forwards | Where-Object { $_.Type -eq 'adb' -and $_.Kind -eq 'socket' })) { Set-RemoteAdbEnv $T $f.Remote 'unset' }
            }
        }
    }
    'start' {
        $todo = @(if ($Id) { $selected } else { $tunnels | Where-Object Enabled })
        # adb server first: after `adb kill-server` the tunnel is still alive, and start brings the server back.
        # Without it the tunnel still starts (its other forwards work, and adb comes back once the server runs).
        if ($todo | Where-Object { $_.Forwards | Where-Object Type -eq 'adb' }) {
            $e = Start-AdbServer
            if ($e) { Say "Warning: $e" }
        }
        Get-SshProcs
        foreach ($T in $todo) {
            $e = Start-Tunnel $T
            if ($e) { Say "[$($T.Name)] failed: $e"; $errors[$T.Id] = $e }
        }
    }
}

# Status of every tunnel (after any action), so the page and the status bar get the whole picture.
Get-SshProcs
$adbUp = Test-Listening $adbPort
# Local services the tunnels carry: the adb server, then each local port of a tcp forward (once per port).
# Up = something listens on the port. Forwards to another machine (local_host not 127.0.0.1) are not checked.
$services = @([ordered]@{ name = 'adb server'; type = 'adb'; port = $adbPort; up = $adbUp
                          used_by = @($tunnels | Where-Object { $_.Forwards | Where-Object Type -eq 'adb' } | ForEach-Object Name) })
foreach ($g in @($tunnels | ForEach-Object { $T = $_; $T.Forwards | Where-Object { $_.Type -ne 'adb' -and $_.LocalHost -eq '127.0.0.1' } |
                 ForEach-Object { [pscustomobject]@{ Port = $_.Local; Name = $_.Name; Tunnel = $T.Name } } } | Group-Object Port)) {
    if ([int]$g.Name -eq $adbPort) { continue }
    $services += [ordered]@{ name = $g.Group[0].Name; type = 'tcp'; port = [int]$g.Name; up = (Test-Listening ([int]$g.Name))
                             used_by = @($g.Group | ForEach-Object Tunnel | Select-Object -Unique) }
}
foreach ($s in $services) { Say "Local $($s.name) (port $($s.port)): $(if ($s.up) { 'running' } else { 'not running' })" }
$state = @(foreach ($T in $tunnels) {
    $ps = @(Get-Procs $T)
    $probe = if ($ps) { Test-Probe $T } else { @{} }
    $i = 0
    $fw = @($T.Forwards | ForEach-Object { [ordered]@{ name = $_.Name; type = $_.Type; kind = $_.Kind; remote = $_.Remote; local = $_.Local; ok = [bool]$probe[$i++] } })
    $err = Val $errors[$T.Id] $T.Error
    $line = if ($ps) { "running (PID $(($ps | ForEach-Object Pid) -join ', '))" } elseif ($err) { "error: $err" } else { 'not running' }
    Say "[$($T.Name)] $($T.Target): $line"
    foreach ($f in $fw) { Say "  $($f.name): remote $($f.remote) -> 127.0.0.1:$($f.local) probe: $($f.ok)" }
    [ordered]@{ id = $T.Id; name = $T.Name; target = $T.Target; enabled = $T.Enabled; running = [bool]$ps
                pids = @($ps | ForEach-Object Pid); error = $err; forwards = $fw }
})
if (-not $tunnels) { Say "No tunnels set up yet ($cfgPath)." }
$on = @($state | Where-Object { $_.enabled -or $_.running })
$allUp = $on.Count -gt 0 -and -not ($on | Where-Object { -not $_.running -or ($_.forwards | Where-Object { -not $_.ok }) })
Say "Remote probe OKAY: $allUp"
if ($Json) {
    $j = [ordered]@{ adb = [ordered]@{ port = $adbPort; up = $adbUp; error = $errors['adb'] }; services = $services; tunnels = $state; config = $cfgPath }
    Say ('JSON: ' + ($j | ConvertTo-Json -Depth 6 -Compress))
}
if ($errors.Count) { exit 1 }

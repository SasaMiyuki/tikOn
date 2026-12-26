param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("start", "stop", "status")]
    [string]$Action,
    [switch]$EnsureRemote
)

$ConfDir     = Join-Path $PSScriptRoot "conf"
$KeyFile     = Join-Path $ConfDir "key.txt"
$AskPassFile = Join-Path $ConfDir "askpass.cmd"

if (-not (Test-Path -LiteralPath $KeyFile)) {
    Write-Host "[ERROR] Missing SSH config file: $KeyFile" -ForegroundColor Red
    Write-Host "[HINT] Copy conf\key.example.txt to conf\key.txt and fill in host/user/password." -ForegroundColor Yellow
    exit 1
}

# Parse key=value config from conf\key.txt
$cfg = @{}
foreach ($rawLine in (Get-Content -LiteralPath $KeyFile)) {
    $line = $rawLine.Trim()
    if (-not $line -or $line.StartsWith("#")) { continue }
    $eqIdx = $line.IndexOf("=")
    if ($eqIdx -gt 0) {
        $k = $line.Substring(0, $eqIdx).Trim().ToLower()
        $v = $line.Substring($eqIdx + 1).Trim()
        $cfg[$k] = $v
    }
}

$SshHost         = $cfg["host"]
$SshPort         = if ($cfg["port"]) { [int]$cfg["port"] } else { 22 }
$SshUser         = $cfg["user"]
$HasPassword     = -not [string]::IsNullOrWhiteSpace($cfg["password"])
$ComfyLocalPort  = if ($cfg["comfy_local_port"])  { [int]$cfg["comfy_local_port"] }  else { 8190 }
$ComfyRemotePort = if ($cfg["comfy_remote_port"]) { [int]$cfg["comfy_remote_port"] } else { 8190 }
$ApiLocalPort    = if ($cfg["api_local_port"])    { [int]$cfg["api_local_port"] }    else { 8191 }
$ApiRemotePort   = if ($cfg["api_remote_port"])   { [int]$cfg["api_remote_port"] }   else { 8191 }
$RemoteBinDir    = if ($cfg["remote_bin_dir"])    { $cfg["remote_bin_dir"] }         else { "/mnt/data5/wd2024/bin" }

if (-not $SshHost -or -not $SshUser) {
    Write-Host "[ERROR] conf\key.txt must define 'host' and 'user'." -ForegroundColor Red
    exit 1
}

$SshTarget    = "${SshUser}@${SshHost}"
$ComfyForward = "${ComfyLocalPort}:127.0.0.1:${ComfyRemotePort}"
$ApiForward   = "${ApiLocalPort}:127.0.0.1:${ApiRemotePort}"
$PidFile      = Join-Path $PSScriptRoot ".tunnel_${ComfyLocalPort}_${ApiLocalPort}.pid"

function Get-TunnelProcesses {
    Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" -ErrorAction SilentlyContinue |
        Where-Object {
            $_.CommandLine -and
            $_.CommandLine -like "*$SshTarget*" -and
            ($_.CommandLine -like "*$ComfyForward*" -or $_.CommandLine -like "*$ApiForward*")
        }
}

function Test-LocalPortListening {
    param([int]$Port)
    $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    return ($null -ne $conn)
}

switch ($Action) {
    "start" {
        if ($HasPassword -and (Test-Path -LiteralPath $AskPassFile)) {
            $env:SSH_ASKPASS         = $AskPassFile
            $env:SSH_ASKPASS_REQUIRE = "force"
            $env:DISPLAY             = "1"
        }

        if ($EnsureRemote) {
            Write-Host "[INFO] Ensuring remote $RemoteBinDir/server.py is running ..." -ForegroundColor Cyan
            for ($r = 1; $r -le 2; $r++) {
                $out = & ssh.exe -p $SshPort -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new $SshTarget "cd $RemoteBinDir && ./manage start" 2>&1
                if ($LASTEXITCODE -eq 0) {
                    Write-Host ($out -join "`n") -ForegroundColor Gray
                    break
                }
                if ($r -lt 2) { Start-Sleep -Seconds 1 }
            }
        }

        $needComfy = -not (Test-LocalPortListening -Port $ComfyLocalPort)
        $needApi   = -not (Test-LocalPortListening -Port $ApiLocalPort)

        if (-not $needComfy -and -not $needApi) {
            Write-Host "[OK] Both ports ($ComfyLocalPort & $ApiLocalPort) are already listening!" -ForegroundColor Green
            Write-Host "[OK] ComfyUI URL    : http://127.0.0.1:$ComfyLocalPort" -ForegroundColor Cyan
            Write-Host "[OK] Manage API URL : http://127.0.0.1:$ApiLocalPort" -ForegroundColor Cyan
            exit 0
        }

        $forwards = @()
        $portsToWait = @()
        if ($needComfy) {
            $forwards += @("-L", $ComfyForward)
            $portsToWait += $ComfyLocalPort
        } else {
            Write-Host "[INFO] Port $ComfyLocalPort is already forwarded, skipping." -ForegroundColor Yellow
        }
        if ($needApi) {
            $forwards += @("-L", $ApiForward)
            $portsToWait += $ApiLocalPort
        } else {
            Write-Host "[INFO] Port $ApiLocalPort is already forwarded, skipping." -ForegroundColor Yellow
        }

        if ($HasPassword -and (Test-Path -LiteralPath $AskPassFile)) {
            Write-Host "[INFO] Using SSH credentials from conf\key.txt ($SshTarget`:$SshPort)." -ForegroundColor Cyan
        }

        $sshArgs = @(
            "-N",
            "-p", "$SshPort"
        ) + $forwards + @(
            "-o", "ServerAliveInterval=30",
            "-o", "ServerAliveCountMax=3",
            "-o", "ExitOnForwardFailure=yes",
            "-o", "StrictHostKeyChecking=accept-new",
            $SshTarget
        )

        $ready = $false
        $proc = $null
        for ($attempt = 1; $attempt -le 3; $attempt++) {
            Write-Host "[INFO] Starting SSH tunnel (attempt $attempt/3) for port(s) $($portsToWait -join ', ') -> $SshTarget ..." -ForegroundColor Cyan
            $proc = Start-Process -FilePath "ssh.exe" -ArgumentList $sshArgs -PassThru -WindowStyle Hidden
            Set-Content -LiteralPath $PidFile -Value $proc.Id -Encoding ASCII

            for ($i = 0; $i -lt 20; $i++) {
                Start-Sleep -Milliseconds 500
                if ($proc.HasExited) { break }
                $allUp = $true
                foreach ($p in $portsToWait) {
                    if (-not (Test-LocalPortListening -Port $p)) { $allUp = $false; break }
                }
                if ($allUp) {
                    $ready = $true
                    break
                }
            }
            if ($ready) { break }
            if ($proc -and -not $proc.HasExited) {
                Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
            }
            if ($attempt -lt 3) { Start-Sleep -Seconds 1 }
        }

        if ($ready) {
            Write-Host "[OK] Tunnel is active! (PID: $($proc.Id))" -ForegroundColor Green
            Write-Host "[OK] ComfyUI URL    : http://127.0.0.1:$ComfyLocalPort" -ForegroundColor Green
            Write-Host "[OK] Manage API URL : http://127.0.0.1:$ApiLocalPort" -ForegroundColor Green
        } elseif ($proc -and $proc.HasExited) {
            Remove-Item -LiteralPath $PidFile -ErrorAction SilentlyContinue
            Write-Host "[ERROR] ssh.exe exited unexpectedly (code $($proc.ExitCode))." -ForegroundColor Red
            exit 1
        } else {
            Write-Host "[WAIT] ssh.exe is running, ports not listening yet." -ForegroundColor Yellow
        }
    }

    "stop" {
        $stopped = @()
        foreach ($p in (Get-TunnelProcesses)) {
            Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
            $stopped += $p.ProcessId
        }
        foreach ($pf in (Get-ChildItem -LiteralPath $PSScriptRoot -Filter ".tunnel_*.pid" -ErrorAction SilentlyContinue)) {
            $savedPid = (Get-Content -LiteralPath $pf.FullName -ErrorAction SilentlyContinue | Select-Object -First 1)
            if ($savedPid -match '^\d+$' -and ($stopped -notcontains [int]$savedPid)) {
                $pObj = Get-CimInstance Win32_Process -Filter "ProcessId=$savedPid" -ErrorAction SilentlyContinue
                if ($pObj -and $pObj.Name -eq "ssh.exe" -and $pObj.CommandLine -like "*$SshTarget*") {
                    Stop-Process -Id ([int]$savedPid) -Force -ErrorAction SilentlyContinue
                    $stopped += [int]$savedPid
                }
            }
            Remove-Item -LiteralPath $pf.FullName -Force -ErrorAction SilentlyContinue
        }

        if ($stopped.Count -gt 0) {
            Write-Host "[OK] Stopped SSH tunnel (PID: $($stopped -join ', '))." -ForegroundColor Green
        } else {
            Write-Host "[INFO] No running SSH tunnel found." -ForegroundColor Yellow
        }
    }

    "status" {
        $cOk = Test-LocalPortListening -Port $ComfyLocalPort
        $aOk = Test-LocalPortListening -Port $ApiLocalPort
        if ($cOk -and $aOk) {
            Write-Host "[RUNNING] ComfyUI :$ComfyLocalPort & Manage API :$ApiLocalPort are both listening." -ForegroundColor Green
        } elseif ($cOk -or $aOk) {
            Write-Host "[PARTIAL] :$ComfyLocalPort=$cOk | :$ApiLocalPort=$aOk" -ForegroundColor Yellow
        } else {
            Write-Host "[STOPPED] Tunnel is not running." -ForegroundColor Gray
        }
    }
}

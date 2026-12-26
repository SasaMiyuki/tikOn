param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("start", "stop", "status")]
    [string]$Action,
    [switch]$NoBrowser
)

$Port         = 8765
$AppPy        = Join-Path $PSScriptRoot "app.py"
$PidFile      = Join-Path $PSScriptRoot ".workbench_${Port}.pid"
$LogFile      = Join-Path $PSScriptRoot "workbench.log"
$ErrFile      = Join-Path $PSScriptRoot "workbench.err.log"
$TunnelScript = Join-Path $PSScriptRoot "tunnel.ps1"

function Get-WorkbenchProcesses {
    Get-CimInstance Win32_Process -Filter "Name='python.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine -like "*tikOn*app.py*" }
}

function Test-PortListening {
    param([int]$P)
    $conn = Get-NetTCPConnection -LocalPort $P -State Listen -ErrorAction SilentlyContinue
    return ($null -ne $conn)
}

switch ($Action) {
    "start" {
        if (Test-Path -LiteralPath $TunnelScript) {
            Write-Host "[STEP 1/2] Connecting SSH tunnel & remote backend (via conf\key.txt) ..." -ForegroundColor Cyan
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $TunnelScript -Action start -EnsureRemote
            if ($LASTEXITCODE -ne 0) {
                Write-Host "[WARN] SSH tunnel returned code $LASTEXITCODE; continuing to start local UI." -ForegroundColor Yellow
            }
        }

        Write-Host "[STEP 2/2] Starting tikOn Workbench UI ..." -ForegroundColor Cyan
        $existing = Get-WorkbenchProcesses
        if ($existing) {
            Write-Host "[INFO] tikOn Workbench is already running (PID: $(($existing.ProcessId) -join ', ')) at http://127.0.0.1:$Port/video" -ForegroundColor Yellow
            if (-not $NoBrowser) { Start-Process "http://127.0.0.1:$Port/video" }
            exit 0
        }

        if (Test-PortListening -P $Port) {
            Write-Host "[ERROR] Local port $Port is already in use." -ForegroundColor Red
            exit 1
        }

        $env:PYTHONUTF8 = "1"
        $proc = Start-Process -FilePath "python.exe" `
            -ArgumentList "-B", "`"$AppPy`"" `
            -WorkingDirectory $PSScriptRoot `
            -RedirectStandardOutput $LogFile `
            -RedirectStandardError $ErrFile `
            -WindowStyle Hidden `
            -PassThru

        Set-Content -LiteralPath $PidFile -Value $proc.Id -Encoding ASCII

        $ready = $false
        for ($i = 0; $i -lt 20; $i++) {
            Start-Sleep -Milliseconds 250
            if ($proc.HasExited) { break }
            if (Test-PortListening -P $Port) {
                $ready = $true
                break
            }
        }

        if ($ready) {
            Write-Host "[OK] tikOn Workbench started (PID: $($proc.Id)) -> http://127.0.0.1:$Port/video" -ForegroundColor Green
            if (-not $NoBrowser) { Start-Process "http://127.0.0.1:$Port/video" }
        } else {
            Write-Host "[ERROR] tikOn Workbench failed to start. Check $ErrFile" -ForegroundColor Red
            exit 1
        }
    }

    "stop" {
        $stopped = @()
        foreach ($p in (Get-WorkbenchProcesses)) {
            Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
            $stopped += $p.ProcessId
        }
        if (Test-Path -LiteralPath $PidFile) {
            Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
        }
        if ($stopped.Count -gt 0) {
            Write-Host "[OK] Stopped tikOn Workbench (PID: $($stopped -join ', '))." -ForegroundColor Green
        } else {
            Write-Host "[INFO] tikOn Workbench is not running." -ForegroundColor Yellow
        }

        if (Test-Path -LiteralPath $TunnelScript) {
            Write-Host "[INFO] Closing SSH tunnel ..." -ForegroundColor Cyan
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $TunnelScript -Action stop
        }
    }

    "status" {
        $procs = Get-WorkbenchProcesses
        if ($procs -and (Test-PortListening -P $Port)) {
            Write-Host "[RUNNING] tikOn Workbench (PID: $(($procs.ProcessId) -join ', ')) -> http://127.0.0.1:$Port/video" -ForegroundColor Green
        } else {
            Write-Host "[STOPPED] tikOn Workbench is not running." -ForegroundColor Gray
        }
    }
}

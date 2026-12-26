@echo off
powershell -NoProfile -Command "$lines = Get-Content -LiteralPath '%~dp0key.txt'; $pw = ($lines | Where-Object { $_ -match '^\s*password\s*=' } | Select-Object -First 1); if ($pw) { [Console]::WriteLine(($pw -replace '^\s*password\s*=\s*', '').Trim()) }"

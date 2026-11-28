# AcciSense stream gateway: downloads MediaMTX once (checked against its published SHA-256), starts it with
# mediamtx.yml, then runs stream_gateway.py. Run from PowerShell:  .\gateway\start_gateway.ps1
# Stop with Ctrl+C (MediaMTX stops too).
$ErrorActionPreference = "Stop"
$here = $PSScriptRoot
$version = "v1.21.4"
$zipName = "mediamtx_${version}_windows_amd64.zip"
$zipSha256 = "835645b2700ffce4d2b6cb04bfa0aadce95335da6dfc0d7c2114e6da585734f8"   # from the GitHub release page
$exe = Join-Path $here "mediamtx.exe"

if (-not (Test-Path $exe)) {
    $zip = Join-Path $here $zipName
    Write-Host "Downloading MediaMTX $version..."
    Invoke-WebRequest "https://github.com/bluenviron/mediamtx/releases/download/$version/$zipName" -OutFile $zip
    $actual = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
    if ($actual -ne $zipSha256) { Remove-Item $zip; throw "Checksum mismatch for $zipName (got $actual). Not installing." }
    $unpack = Join-Path $here "mediamtx-unpack"
    Expand-Archive $zip -DestinationPath $unpack -Force
    Move-Item (Join-Path $unpack "mediamtx.exe") $exe
    Remove-Item $zip, $unpack -Recurse -Force
}

$python = Join-Path (Split-Path $here) "venv\Scripts\python.exe"
if (-not (Test-Path $python)) { $python = "python" }
# the sync script needs the "requests" package (the detector's venv has it; a plain Python may not)
$ErrorActionPreference = "Continue"     # Windows PowerShell turns a program's stderr into a fatal error under "Stop"
& $python -c "import requests" *> $null
if ($LASTEXITCODE -ne 0) {
    Write-Host "Installing the Python package 'requests' (needed once)..."
    & $python -m pip install --quiet --disable-pip-version-check requests *> $null
    if ($LASTEXITCODE -ne 0) { throw "Could not install 'requests'. Run: $python -m pip install requests" }
}
$ErrorActionPreference = "Stop"

$mtx = Start-Process $exe -ArgumentList "`"$(Join-Path $here 'mediamtx.yml')`"" -WorkingDirectory $here -PassThru -WindowStyle Minimized
Write-Host "MediaMTX started (pid $($mtx.Id)). HLS on http://127.0.0.1:8888, API on 127.0.0.1:9997."
Write-Host "Publish HLS over HTTPS once (in another window):  tailscale funnel --bg 8888"
Write-Host "Then paste the https://....ts.net address in the dashboard: Settings > Integrations > Camera gateway."
try {
    Start-Sleep -Seconds 2
    & $python (Join-Path $here "stream_gateway.py")
} finally {
    if (-not $mtx.HasExited) { Stop-Process -Id $mtx.Id }
}

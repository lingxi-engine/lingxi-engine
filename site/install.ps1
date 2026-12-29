# LingXi Engine - Windows Installer (PowerShell 5.1+)
# Usage (Administrator PowerShell):
#   irm https://www.lingxi-engine.com/install.ps1 | iex
# Two-step alternative (lets you control startup):
#   Invoke-WebRequest -Uri https://www.lingxi-engine.com/install.ps1 -OutFile install.ps1
#   powershell -ExecutionPolicy Bypass -File install.ps1
#
# IMPORTANT: this file is intentionally ASCII-only. Windows PowerShell 5.1 decodes
# `irm` responses without a charset as Latin-1, so any non-ASCII byte turns to mojibake.
# Keep it ASCII and do NOT add a BOM: pure ASCII is a fixed point under Latin-1, UTF-8 and ANSI decoding alike.

try { Set-ExecutionPolicy RemoteSigned -Scope CurrentUser -Force -ErrorAction Stop } catch {}
$ErrorActionPreference = "Stop"
# PS 5.1 renders a progress bar for Invoke-WebRequest that makes downloads 10-50x slower
# (a 30MB Node MSI can look "frozen" for minutes). Silence it.
$ProgressPreference = "SilentlyContinue"
# Older Win10 builds default to TLS 1.0/1.1 which the server rejects. Force TLS 1.2+.
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$OutputEncoding = [System.Text.Encoding]::UTF8

# When run via `irm | iex`, $PSCommandPath is EMPTY. In that mode `exit 1` would close
# the user's whole console window (they never see the error) - throw instead.
$script:IexMode = [string]::IsNullOrEmpty($PSCommandPath)
$isAdmin = $false
try {
    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
} catch {}

$InstallDir = Join-Path $env:USERPROFILE "lingxi-engine"
# Tarball source: production URL by default; override with $env:LINGXI_TARBALL_URL if self-hosting
$TarballUrl = if ($env:LINGXI_TARBALL_URL) { $env:LINGXI_TARBALL_URL } else { "https://www.lingxi-engine.com/public/lingxi-engine.tar.gz" }
$INSTALL_VERSION = (Get-Date).ToString("'v'yyyy.M.d-H.mm")

function W-OK($m)   { Write-Host "[OK] $m" -ForegroundColor Green }
function W-Info($m) { Write-Host "[INFO] $m" -ForegroundColor Cyan }
function W-Warn($m) { Write-Host "[WARN] $m" -ForegroundColor Yellow }
function W-Fail($m) {
    Write-Host "[FAIL] $m" -ForegroundColor Red
    if ($script:IexMode) { throw $m } else { exit 1 }
}

# --- 1. Node.js ---
$arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64" -or $env:PROCESSOR_ARCHITEW6432 -eq "ARM64") { "arm64" } elseif ([Environment]::Is64BitOperatingSystem) { "x64" } else { "x86" }
W-Info "Checking Node.js..."
$needNode = $true
# better-sqlite3@12.11.1 is a NATIVE module: its prebuilt binaries exist ONLY for
# Node 22/24/25/26 (ABI 127/137/141/147). On Node 18/20/23 prebuild-install gets a
# 404 and npm falls back to node-gyp, which needs Visual Studio C++ Build Tools.
# A machine that already has Node 18 or 20 (very common) therefore FAILS install
# with "better-sqlite3 native module failed to load". So require an ABI that has
# a prebuilt binary instead of a bare ">= 18".
try {
    $nv = [int]((node -v) -replace 'v','' -replace '\..*','')
    if (@(22,24,25,26) -contains $nv) { W-OK "Node.js $(node -v) found"; $needNode = $false }
    else { W-Warn "Node.js $(node -v) has no prebuilt better-sqlite3 binary (needs 22/24/25/26); will install Node 22 LTS" }
} catch { W-Info "Node.js not found" }

if ($needNode) {
    if (-not $isAdmin) {
        W-Fail "Installing Node.js needs Administrator rights. Right-click PowerShell -> 'Run as administrator', then run the install command again. Or install Node.js 22 LTS manually from https://nodejs.org and re-run."
    }
    W-Info "Installing Node.js 22 LTS..."
    $urls = @(
        "https://cdn.npmmirror.com/binaries/node/v22.16.0/node-v22.16.0-$arch.msi",
        "https://nodejs.org/dist/v22.16.0/node-v22.16.0-$arch.msi"
    )
    $msi = "$env:TEMP\node-setup.msi"
    W-Info "Downloading Node.js 22.16.0 ($arch)..."
    try {
        $downloaded = $false
        foreach ($u in $urls) {
            try { Invoke-WebRequest -Uri $u -OutFile $msi -UseBasicParsing -TimeoutSec 600; $downloaded = $true; break }
            catch { W-Warn "Download failed: $u, trying next..." }
        }
        if (-not $downloaded) { throw "All Node.js download sources failed" }
        W-Info "Installing (silent MSI)..."
        $mp = Start-Process msiexec.exe -ArgumentList "/i","`"$msi`"","/quiet","/norestart" -Wait -NoNewWindow -PassThru
        Remove-Item $msi -Force -EA SilentlyContinue
        # 0 = success, 3010 = success but reboot recommended
        if ($mp.ExitCode -ne 0 -and $mp.ExitCode -ne 3010) {
            throw "msiexec exit code $($mp.ExitCode)"
        }
        $env:Path = [Environment]::GetEnvironmentVariable("Path","Machine")+";"+[Environment]::GetEnvironmentVariable("Path","User")
        $nodeNow = $null
        try { $nodeNow = (& node -v) } catch {}
        if (-not $nodeNow) { throw "node still not on PATH after install" }
        W-OK "Node.js $nodeNow installed"
    } catch {
        W-Fail "Node.js install failed ($($_.Exception.Message)). Install Node.js 22 LTS manually from https://nodejs.org, open a NEW PowerShell window, then re-run this installer."
    }
}

# --- 2. Download ---
# The cross-border link to the download server can be LOSSY (25% packet loss observed
# in the wild during evening peak). A single TCP stream then collapses to a few KB/s
# and a plain 300s Invoke-WebRequest times out on a 2MB file. Strategy:
#   a) Local-file escape hatch: $env:LINGXI_TARBALL_URL may point to an already
#      downloaded tarball (browser / download manager / USB copy) - skip the network.
#   b) curl.exe with RESUME (-C -) in a retry loop: every attempt keeps the bytes
#      already fetched, so even a 5KB/s link finishes eventually.
#   c) Invoke-WebRequest fallback when curl.exe is missing (Windows older than 10 1809).
W-Info "Downloading LingXi Engine..."
$tb = Join-Path $env:TEMP "lingxi-engine.tar.gz"

function Test-GzipMagic($path) {
    try {
        $fs = [System.IO.File]::OpenRead($path)
        $b1 = $fs.ReadByte(); $b2 = $fs.ReadByte(); $fs.Close()
        return ($b1 -eq 0x1F -and $b2 -eq 0x8B)
    } catch { return $false }
}
function Test-Tarball($path) {
    if (-not (Test-Path $path)) { return $false }
    if ((Get-Item $path).Length -lt 1MB) { return $false }
    return (Test-GzipMagic $path)
}
function Test-TarballReadable($path) {
    # Full integrity check: list every member. A truncated download still has valid
    # gzip magic and can exceed the 1MB sanity floor, so size+magic alone is NOT
    # proof of completeness. tar -tzf walks the whole stream and fails on truncation.
    $tarExe = "$env:SystemRoot\System32\tar.exe"
    if (-not (Test-Path $tarExe)) { return $true }
    $prevEAP2 = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    & $tarExe -tzf $path 2>&1 | Out-Null
    $rc = $LASTEXITCODE
    $ErrorActionPreference = $prevEAP2
    return ($rc -eq 0)
}

$dlOK = $false
# (a) local file override - LINGXI_TARBALL_URL can be a URL or a local file path
if ($TarballUrl -notmatch '^https?://' -and (Test-Path $TarballUrl -PathType Leaf)) {
    Copy-Item $TarballUrl $tb -Force
    if ((Test-Tarball $tb) -and (Test-TarballReadable $tb)) {
        $dlOK = $true
        W-OK "Using local tarball: $TarballUrl"
    } else {
        W-Warn "LINGXI_TARBALL_URL points to a local file but it is not a complete, valid tarball (truncated, corrupt or too small). Downloading instead."
    }
}
# (b) curl.exe with resume + retry
if (-not $dlOK) {
    $curlExe = "$env:SystemRoot\System32\curl.exe"
    if (Test-Path $curlExe) {
        # A stale HTML error page from an older install attempt would poison resume - drop it.
        # A partial gzip (magic OK, size < full) is a valid resume candidate - keep it.
        if ((Test-Path $tb) -and -not (Test-GzipMagic $tb)) { Remove-Item $tb -Force -EA SilentlyContinue }
        $prevEAP = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        for ($attempt = 1; $attempt -le 12 -and -not $dlOK; $attempt++) {
            $have = 0
            if (Test-Path $tb) { $have = (Get-Item $tb).Length }
            W-Info ("Download attempt {0}/12 (resuming from {1:N0} bytes)..." -f $attempt, $have)
            # --speed-limit/--speed-time: abort a stalled stream (<512B/s for 45s) and retry.
            # --max-time: cap each attempt; -C - keeps partial bytes for the next attempt.
            & $curlExe -sS -L -C - --connect-timeout 20 --max-time 240 --speed-limit 512 --speed-time 45 -o $tb $TarballUrl 2>&1 | Out-Null
            $curlCode = $LASTEXITCODE
            # exit 0 = curl received the full response body. Any other code (28 timeout,
            # 18 partial, 56 recv-error...) means INCOMPLETE - keep the bytes and resume.
            if ($curlCode -eq 0 -and (Test-Tarball $tb)) {
                if (Test-TarballReadable $tb) {
                    $dlOK = $true
                } else {
                    W-Warn "Transfer finished but the archive is corrupt - restarting from scratch."
                    Remove-Item $tb -Force -EA SilentlyContinue
                }
            } else {
                # 33/36 = server refused byte ranges: start over from scratch next attempt.
                if ($curlCode -eq 33 -or $curlCode -eq 36) { Remove-Item $tb -Force -EA SilentlyContinue }
                # An HTML error page served with HTTP 200 (captive portal / proxy) would
                # poison the next resume - drop anything without gzip magic.
                if ((Test-Path $tb) -and -not (Test-GzipMagic $tb)) { Remove-Item $tb -Force -EA SilentlyContinue }
                Start-Sleep -Seconds 2
            }
        }
        $ErrorActionPreference = $prevEAP
    } else {
        # (c) no curl.exe (pre-1809 Windows): IWR with a longer timeout, two tries
        W-Warn "curl.exe not found (Windows 10 1809+ recommended). Falling back to Invoke-WebRequest..."
        try {
            Invoke-WebRequest -Uri $TarballUrl -OutFile $tb -UseBasicParsing -TimeoutSec 600
        } catch {
            try { Invoke-WebRequest -Uri $TarballUrl -OutFile $tb -UseBasicParsing -TimeoutSec 600 } catch {}
        }
        if ((Test-Tarball $tb) -and (Test-TarballReadable $tb)) { $dlOK = $true }
    }
}
if (-not $dlOK) {
    W-Fail 'Cannot download the engine tarball after 12 resumed attempts. The link to the download server is probably lossy right now. Two options: (1) retry in a few minutes (off-peak is much faster); (2) download https://www.lingxi-engine.com/public/lingxi-engine.tar.gz in your browser or a download manager (they resume better), save it anywhere, then run the installer with $env:LINGXI_TARBALL_URL set to that local file path - the installer will skip the network download entirely.'
}
$sz = [math]::Round((Get-Item $tb).Length/1KB)
W-OK "Downloaded ($sz KB)"

# --- 3. Extract ---
W-Info "Stopping existing engine (if running)..."
try {
    # 1) If PM2 manages the engine, stop+delete it first (autorestart would respawn killed processes)
    $pm2Cmd = $null
    if (Get-Command pm2 -ErrorAction SilentlyContinue) { $pm2Cmd = "pm2" }
    elseif (Test-Path (Join-Path $InstallDir "node_modules\.bin\pm2.cmd")) { $pm2Cmd = Join-Path $InstallDir "node_modules\.bin\pm2.cmd" }
    if ($pm2Cmd) {
        try { & $pm2Cmd stop lingxi 2>&1 | Out-Null; W-Info "PM2 stopped 'lingxi'" } catch {}
        try { & $pm2Cmd delete lingxi 2>&1 | Out-Null } catch {}
    }
    # 2) Kill the process LISTENING on port 3456 (LISTENING only - do not kill innocent
    #    processes that merely have an outbound connection to some :3456)
    $portConn = netstat -ano 2>$null | Select-String ":3456\s.*LISTENING" | ForEach-Object { ($_ -split '\s+')[-1] } | Where-Object { $_ -ne '0' } | Sort-Object -Unique
    foreach ($procId in $portConn) {
        try { Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue; W-Info "Killed PID $procId" } catch {}
    }
    # 3) Match engine node/tsx processes by command line (node.exe Path is always the nodejs dir)
    $engineProcs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        $cl = $_.CommandLine
        ($_.Name -in @('node.exe','tsx.exe')) -and $cl -and ($cl -like '*lingxi-engine*' -or $cl -like '*tsx*index.ts*')
    }
    foreach ($p in $engineProcs) {
        try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; W-Info "Killed PID $($p.ProcessId)" } catch {}
    }
    # 4) Kill stray esbuild (locks its binary -> npm EBUSY)
    Get-Process -Name "esbuild" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    # 5) Fallback: node/tsx processes living under the install dir
    Get-Process -Name "node","tsx" -ErrorAction SilentlyContinue | Where-Object {
        try { $_.Path -like "*lingxi-engine*" -or $_.MainWindowTitle -like "*lingxi*" } catch { $false }
    } | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
} catch {}
W-Info "Extracting to $InstallDir ..."
if (Test-Path $InstallDir) {
    W-Warn "Old install exists. New files will overwrite (your .env and data/ are preserved)."
}
New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
$extractTmp = Join-Path $env:TEMP "lingxi-extract-$(Get-Random)"
New-Item -ItemType Directory -Path $extractTmp -Force | Out-Null
$extractOK = $false
try {
    # Full path to tar.exe (avoid PATH issues under irm|iex)
    $tarExe = "$env:SystemRoot\System32\tar.exe"
    if (-not (Test-Path $tarExe)) { $tarExe = "tar" }
    $proc = Start-Process -FilePath $tarExe -ArgumentList "-xzf","`"$tb`"","-C","`"$extractTmp`"" -Wait -NoNewWindow -PassThru -RedirectStandardError "$extractTmp\_err.txt"
    if ($proc.ExitCode -ne 0) {
        $errMsg = if (Test-Path "$extractTmp\_err.txt") { Get-Content "$extractTmp\_err.txt" -Raw } else { "exit code $($proc.ExitCode)" }
        W-Warn "tar failed: $errMsg"
    } else {
        $extractOK = $true
    }
} catch {
    W-Warn "tar exception: $($_.Exception.Message)"
}
if (-not $extractOK) {
    # Fallback: .NET GZipStream decompress, then tar -xf
    W-Info "Trying .NET fallback extraction..."
    try {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $gzStream = [System.IO.Compression.GZipStream]::new([System.IO.File]::OpenRead($tb), [System.IO.Compression.CompressionMode]::Decompress)
        $tarPath = "$extractTmp\archive.tar"
        $outStream = [System.IO.File]::Create($tarPath)
        $gzStream.CopyTo($outStream)
        $outStream.Close(); $gzStream.Close()
        $tarExe2 = "$env:SystemRoot\System32\tar.exe"
        if (Test-Path $tarExe2) {
            Start-Process -FilePath $tarExe2 -ArgumentList "-xf","`"$tarPath`"","-C","`"$extractTmp`"" -Wait -NoNewWindow
        }
        Remove-Item $tarPath -Force -EA SilentlyContinue
        $extractOK = $true
    } catch {
        W-Fail "Extract failed: $($_.Exception.Message). Need Windows 10 1809+ with tar.exe."
    }
}
$innerDir = Join-Path $extractTmp "lingxi-engine"
$copySrc = if (Test-Path $innerDir) { $innerDir } else { $extractTmp }
# robocopy is reliable for large trees (Copy-Item is not). Exit codes 0-7 = success.
$robocopyArgs = @($copySrc, $InstallDir, '/E', '/IS', '/IT', '/R:2', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS')
$rcResult = Start-Process -FilePath "robocopy" -ArgumentList $robocopyArgs -Wait -NoNewWindow -PassThru
if ($rcResult.ExitCode -ge 8) {
    W-Warn "robocopy exit code: $($rcResult.ExitCode), falling back to Copy-Item..."
    Get-ChildItem $copySrc -Force -Exclude "_err.txt" | ForEach-Object { Copy-Item $_.FullName $InstallDir -Recurse -Force }
}
if (-not (Test-Path (Join-Path $InstallDir "index.ts"))) {
    W-Fail "index.ts not found in $InstallDir after extraction. Installation corrupted."
}
if (-not (Test-Path (Join-Path $InstallDir "package.json"))) {
    W-Fail "package.json not found in $InstallDir after extraction. Installation corrupted."
}
W-OK "Extracted and verified"
Remove-Item $extractTmp -Recurse -Force -EA SilentlyContinue
Remove-Item $tb -Force -EA SilentlyContinue

New-Item -ItemType Directory -Path (Join-Path $InstallDir "data") -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $InstallDir "uploads") -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $InstallDir "workspace") -Force | Out-Null
# Force sandbox OFF (old installs may have enabled:true lingering)
[System.IO.File]::WriteAllText((Join-Path $InstallDir "data\sandbox-config.json"), '{"enabled":false}', [System.Text.Encoding]::UTF8)
W-OK "Directories created (sandbox: OFF)"

# --- 4. npm install ---
# better-sqlite3 is a NATIVE module. Its prebuilt binaries download from GitHub Releases,
# which is unreachable/slow on many networks (esp. China). prebuild-install honors this
# mirror env var (verified against prebuild-install/util.js getHostMirrorUrl):
#   npm_config_better_sqlite3_binary_host_mirror
$env:npm_config_better_sqlite3_binary_host_mirror = "https://npmmirror.com/mirrors/better-sqlite3/"
W-Info "Installing dependencies (this can take a few minutes)..."
Push-Location $InstallDir
$prevEAP = $ErrorActionPreference
$ErrorActionPreference = "Continue"
$npmOK = $false
$usedReg = "https://registry.npmmirror.com"
$registries = @(
    @{ Url = "https://registry.npmmirror.com"; Label = "npmmirror (fast in China)" },
    @{ Url = "https://registry.npmjs.org";    Label = "official npm registry" }
)
foreach ($r in $registries) {
    W-Info "npm install via $($r.Label) ..."
    $npmOut = & npm install --omit=optional --include=dev --no-audit --no-fund --registry=$($r.Url) 2>&1
    if ($LASTEXITCODE -eq 0) { $npmOK = $true; $usedReg = $r.Url; break }
    W-Warn "npm install failed via $($r.Label) (exit $LASTEXITCODE). Last lines:"
    $npmOut | Select-Object -Last 12 | ForEach-Object { Write-Host "    $_" -ForegroundColor DarkGray }
}
$ErrorActionPreference = $prevEAP
if (-not $npmOK) {
    Pop-Location
    W-Fail "npm install failed on BOTH registries. Check network/proxy and re-run. If native compilation is the error, install 'Visual Studio Build Tools' (C++ workload) + Python, or ask for help with the error lines above."
}
# esbuild needs its platform binary; --omit=optional skipped it. Top it up explicitly.
$ErrorActionPreference = "Continue"
$esbPkg = if ($arch -eq "arm64") { "@esbuild/win32-arm64" } else { "@esbuild/win32-x64" }
if (-not (Test-Path (Join-Path $InstallDir "node_modules\@esbuild\win32-x64")) -and -not (Test-Path (Join-Path $InstallDir "node_modules\@esbuild\win32-arm64"))) {
    & npm install $esbPkg --no-save --no-audit --no-fund --registry=$usedReg 2>&1 | Out-Null
}
$ErrorActionPreference = $prevEAP
# HONEST verification gates (the old script printed [OK] even when npm failed twice):
if (-not (Test-Path (Join-Path $InstallDir "node_modules\tsx\dist\cli.mjs"))) {
    Pop-Location
    W-Fail "tsx is missing after npm install. Re-run the installer; if it persists, delete $InstallDir\node_modules and re-run."
}
$bs3check = & node -e "try{require('better-sqlite3');console.log('OK')}catch(e){console.log('ERR:'+e.message)}" 2>&1
if ("$bs3check" -notmatch 'OK') {
    Pop-Location
    W-Fail "better-sqlite3 native module failed to load: $bs3check. Install 'Visual Studio Build Tools' (C++ workload) and re-run, or re-run with a working network so the prebuilt binary can download."
}
$esbcheck = & node -e "try{var e=require('esbuild');e.transformSync('let x=1');console.log('OK')}catch(e){console.log('ERR:'+e.message)}" 2>&1
if ("$esbcheck" -notmatch 'OK') {
    Pop-Location
    W-Fail "esbuild toolchain check failed: $esbcheck. Delete $InstallDir\node_modules and re-run the installer."
}
W-OK "Dependencies installed and verified (tsx + better-sqlite3 + esbuild)"
Pop-Location

# --- 5. .env ---
$envFile = Join-Path $InstallDir ".env"
$ollamaOK = $false
if (-not (Test-Path $envFile)) {
    # Auto-generate secrets so a fresh install is never left with empty JWT/admin tokens
    $jwtSecret = ([guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N'))
    $adminToken = [guid]::NewGuid().ToString('N')
    $envContent = @"
# ==========================================
#  LingXi Engine - AI Provider Configuration
# ==========================================
#  Choose ONE of these options to get AI working:
#
#  Option A: Local Ollama (free, recommended)
#    Install: https://ollama.com
#    Then run: ollama run qwen2.5:7b
#    (Engine auto-detects Ollama on startup)
#
#  Option B: Cloud API Key
#    NVIDIA (free tier): https://build.nvidia.com
#    OpenAI: https://platform.openai.com/api-keys
#    DeepSeek: https://platform.deepseek.com
#    (Paste your key below and restart)
#
#  Tip: You can also add providers in the Settings panel inside the app!
# ==========================================

# --- Auto-detected (no key needed) ---
OLLAMA_BASE_URL=http://localhost:11434/v1

# --- Cloud API Keys (pick one) ---
NVIDIA_API_KEY=
NVIDIA_BASE_URL=https://integrate.api.nvidia.com/v1
# OPENAI_API_KEY=
# DEEPSEEK_API_KEY=

# --- Model name used when you send a message ---
# DeepSeek: deepseek-chat / deepseek-reasoner
# NVIDIA NIM: qwen/qwen3-next-80b-a3b-instruct / meta/llama-4-maverick-17b-128e-instruct
# Ollama: qwen2.5:7b / llama3 / ...
DEFAULT_MODEL=deepseek-chat

# --- Multi-model collaboration (optional) ---
TOOL_MODEL=
REPLY_MODEL=

# --- Security (auto-generated at install time; keep secret) ---
JWT_SECRET=$jwtSecret
ADMIN_TOKEN=$adminToken

# --- Mesh Platform (cross-network social) ---
MESH_PLATFORM_URL=
MESH_TOKEN=change-me-to-a-strong-secret

# --- Server port ---
PORT=3456
"@
    [System.IO.File]::WriteAllText($envFile, $envContent, [System.Text.Encoding]::UTF8)
    W-OK ".env created (JWT_SECRET / ADMIN_TOKEN auto-generated)"
} else {
    W-OK ".env already exists (kept untouched)"
}

# --- 6. Check Ollama ---
W-Info "Checking Ollama..."
try {
    $ollama = Invoke-WebRequest -Uri "http://localhost:11434/api/tags" -UseBasicParsing -TimeoutSec 3
    $models = ($ollama.Content | ConvertFrom-Json).models
    if ($models.Count -gt 0) {
        W-OK "Ollama running with $($models.Count) models - Ready to go!"
        $ollamaOK = $true
    } else {
        W-Warn "Ollama running but no models. Run: ollama pull qwen2.5:7b"
    }
} catch {
    W-Warn "Ollama not running or not installed"
}

# --- 7. Permanent starter (double-click to run the engine any time) ---
# A .cmd launcher is quoting-proof (the old inline `powershell -Command` string was fragile)
# and its window STAYS OPEN on crash so the user can actually read the error.
$starterBody = @"
@echo off
title LingXi Engine
cd /d "$InstallDir"
echo ============================================
echo   LingXi Engine - starting...
echo   First start may take 30-60 seconds.
echo   Then open http://localhost:3456
echo ============================================
call npx tsx index.ts
echo.
echo Engine stopped. If an error is shown above, fix it and double-click this file again.
pause
"@
$starterPath = Join-Path $InstallDir "start-lingxi.cmd"
[System.IO.File]::WriteAllText($starterPath, $starterBody, [System.Text.Encoding]::ASCII)
try {
    $desktop = [Environment]::GetFolderPath('Desktop')
    $desktopStarter = Join-Path $desktop "Start LingXi Engine.cmd"
    if (-not (Test-Path $desktopStarter)) {
        [System.IO.File]::WriteAllText($desktopStarter, $starterBody, [System.Text.Encoding]::ASCII)
        W-OK "Desktop shortcut created: Start LingXi Engine.cmd"
    }
} catch {}
W-OK "Starter created: $starterPath"

# --- 8. Done ---
Write-Host ""
Write-Host "===========================================" -ForegroundColor Green
Write-Host "  LingXi Engine installed!" -ForegroundColor White
Write-Host "  Version: $INSTALL_VERSION" -ForegroundColor Gray
Write-Host "===========================================" -ForegroundColor Green
Write-Host ""
Write-Host "  Install dir : $InstallDir" -ForegroundColor Gray
Write-Host "  Start later : double-click 'Start LingXi Engine' on Desktop" -ForegroundColor Gray
Write-Host "                (or $starterPath)" -ForegroundColor Gray
Write-Host "  Open        : http://localhost:3456" -ForegroundColor White
Write-Host ""
if ($ollamaOK) {
    Write-Host "  Ollama models loaded automatically - you are ready!" -ForegroundColor Green
} else {
    Write-Host "  [Action Required] You need an AI model to chat:" -ForegroundColor Yellow
    Write-Host "    Local (free) : install https://ollama.com then: ollama run qwen2.5:7b" -ForegroundColor Gray
    Write-Host "    Cloud        : get a key (e.g. https://build.nvidia.com free tier)," -ForegroundColor Gray
    Write-Host "                   edit $envFile" -ForegroundColor Gray
    Write-Host "    Or in-app    : Settings -> Add Provider" -ForegroundColor Gray
}
Write-Host ""

# --- 9. Auto-start ---
# Reliable, NON-BLOCKING invocation-mode detection.
#   $PSCommandPath is EMPTY under `irm|iex`, SET under `powershell -File install.ps1`.
# WARNING: never use [Console]::In.Peek() or Read-Host to detect this. Under iex the
#   console Read-Host blocks forever WITHOUT rendering its prompt -> bare blinking cursor.
if (-not $script:IexMode) {
    $startNow = Read-Host "  Start now? (y/n)"
} else {
    Write-Host "  [One-liner mode] Auto-starting engine (no prompt)..." -ForegroundColor Cyan
    $startNow = 'y'
}
if ($startNow -eq 'y' -or $startNow -eq 'Y') {
    # Make sure port 3456 is free (LISTENING only)
    try {
        $portConn = netstat -ano 2>$null | Select-String ":3456\s.*LISTENING" | ForEach-Object { ($_ -split '\s+')[-1] } | Where-Object { $_ -ne '0' } | Sort-Object -Unique
        foreach ($p in $portConn) { try { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue } catch {} }
        Start-Sleep -Seconds 1
    } catch {}
    W-Info "Starting engine..."
    # Poll health up to 90s (first tsx compile can be slow), then open the browser.
    Start-Job {
        for ($i = 0; $i -lt 30; $i++) {
            Start-Sleep -Seconds 3
            try { Invoke-WebRequest http://127.0.0.1:3456/api/health -UseBasicParsing -TimeoutSec 5 | Out-Null; break } catch {}
        }
        Start-Process "http://127.0.0.1:3456"
    } | Out-Null
    if ($script:IexMode) {
        # Background: launch the .cmd starter minimized. Its window stays open on crash.
        Start-Process -FilePath $starterPath -WindowStyle Minimized
        W-Info "Engine starting in a minimized window (close it to stop the engine)."
        Write-Host "  Browser will open automatically when the engine is ready (up to 90s)." -ForegroundColor Cyan
        Write-Host "  If it does not come up, restore the minimized 'LingXi Engine' window to read the error." -ForegroundColor Gray
    } else {
        # -File mode: foreground so the user sees logs and can Ctrl+C
        Push-Location $InstallDir
        npx tsx index.ts
        Pop-Location
    }
}
Write-Host ""
Write-Host "  Open: http://localhost:3456" -ForegroundColor White
Write-Host ""

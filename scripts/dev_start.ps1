<#
.SYNOPSIS
    Starts MemForge locally on Windows without Docker:
      1. services/ontology-rsi (:8790) — Bi-Temporal Ontology & Clone Eval Gate
      2. kernel/proxy (:8787)          — Zero-Code Proxy, /v3/tools/*, and /panel Control Console
#>
param(
    [int]$OntologyPort = 8790,
    [int]$ProxyPort = 8787
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$env:UV_CACHE_DIR = "F:\cache\uv"
$env:UV_NO_EDITABLE = "1"
$env:npm_config_store_dir = "F:\cache\pnpm-store"
$env:npm_config_cache_dir = "F:\cache\pnpm-cache"
$env:npm_config_state_dir = "F:\cache\pnpm-state"
$env:MEMFORGE_REPO_ROOT = $RepoRoot
$env:MEMFORGE_ONTOLOGY_PORT = "$OntologyPort"
$env:MEMFORGE_ONTOLOGY_RSI_URL = "http://127.0.0.1:$OntologyPort"
$env:MEMFORGE_ONTOLOGY_STATE_PATH = Join-Path $RepoRoot "data\ontology-snapshot.json"
$env:MEMFORGE_PROXY_PORT = "$ProxyPort"
$env:MEMFORGE_PROXY_URL = "http://127.0.0.1:$ProxyPort"
$env:MEMFORGE_LEDGER_DIR = Join-Path $RepoRoot "data\ledger"
$env:MEMFORGE_POSTTRAIN_DIR = Join-Path $RepoRoot "data\posttrain"

Write-Host "Starting MemForge Ontology-RSI on http://127.0.0.1:$OntologyPort ..."
$ontProc = Start-Process -FilePath "uv" -ArgumentList @(
    "run", "uvicorn", "ontology_rsi.app:create_ontology_rsi_app",
    "--factory", "--host", "127.0.0.1", "--port", "$OntologyPort"
) -WorkingDirectory (Join-Path $RepoRoot "services\ontology-rsi") -PassThru -NoNewWindow

try {
    Write-Host "Starting MemForge Kernel Proxy & Control Panel on http://127.0.0.1:$ProxyPort/panel ..."
    Push-Location (Join-Path $RepoRoot "kernel")
    pnpm --filter @memforge/proxy start
} finally {
    Pop-Location -ErrorAction SilentlyContinue
    if ($ontProc -and -not $ontProc.HasExited) {
        Write-Host "Stopping Ontology-RSI (PID=$($ontProc.Id)) ..."
        Stop-Process -Id $ontProc.Id -Force -ErrorAction SilentlyContinue
    }
}

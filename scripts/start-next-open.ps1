# Requires PowerShell 7 and Docker Compose 2.30+.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$AlpacaEnvFile,
    [string]$ReviewedBasisFile,
    [switch]$RabbitMQ,
    [ValidateRange(1, 65535)][int]$Port = 3031
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$smoke = -not $ReviewedBasisFile
$project = if ($smoke) { 'nexus-next-open-smoke' } else { 'nexus-next-open' }
$composeArgs = @('-p', $project, '-f', 'docker-compose.yml', '-f', 'docker-compose.override.yml', '-f', 'docker-compose.next-open.yml')
if ($RabbitMQ) { $composeArgs += @('-f', 'docker-compose.next-open-rabbitmq.yml') }
$keys = @('COMPOSE_DISABLE_ENV_FILE', 'JWT_SECRET', 'NEXUS_ALPACA_ENV_FILE', 'NEXUS_REVIEWED_BASIS_FILE', 'NEXUS_UI_PORT')
$previous = @{}
foreach ($key in $keys) { $previous[$key] = [Environment]::GetEnvironmentVariable($key, 'Process') }

function Resolve-InputFile([string]$Path, [string]$Label) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "$Label must point to a local file." }
    return (Resolve-Path -LiteralPath $Path).Path
}

try {
    $env:NEXUS_ALPACA_ENV_FILE = Resolve-InputFile $AlpacaEnvFile 'AlpacaEnvFile'
    $basis = if ($smoke) { Join-Path $PSScriptRoot 'next-open-smoke-basis.json' } else { $ReviewedBasisFile }
    $env:NEXUS_REVIEWED_BASIS_FILE = Resolve-InputFile $basis 'ReviewedBasisFile'
    $env:COMPOSE_DISABLE_ENV_FILE = '1'
    $env:NEXUS_UI_PORT = "$Port"
    if (-not $env:JWT_SECRET) {
        $env:JWT_SECRET = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
    }

    Push-Location -LiteralPath $root
    try {
        docker compose @composeArgs config --quiet
        if ($LASTEXITCODE -ne 0) { throw 'Compose configuration failed validation.' }
        Write-Host "Nexus: http://localhost:$Port  (Compose project: $project)"
        if ($smoke) { Write-Host 'Pending-order smoke mode: no reviewed share basis, so new observations cannot trigger fills.' }
        docker compose @composeArgs up --build
        if ($LASTEXITCODE -ne 0) { throw "Compose startup failed (exit $LASTEXITCODE)." }
    } finally {
        Pop-Location
    }
} finally {
    foreach ($key in $keys) { [Environment]::SetEnvironmentVariable($key, $previous[$key], 'Process') }
}

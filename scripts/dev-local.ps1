# Inicia MySQL, la API y el cliente de desarrollo. Uso: powershell -File scripts\dev-local.ps1
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'local-runtime.ps1')
Start-WsmLocal -Mode desarrollo

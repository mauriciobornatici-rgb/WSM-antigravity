# Uso y usuarios de prueba: docs/execution/GUIA_SIMULACION.md
param([switch]$Reiniciar, [switch]$SinMovimientos, [switch]$Red)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'local-runtime.ps1')
Start-WsmLocal -Mode simulacion @PSBoundParameters

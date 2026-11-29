# Pruebas sin Pester ni servicios. Uso: powershell -File scripts\local-runtime.test.ps1
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'local-runtime.ps1')

function Assert($Condition, [string]$Message) { if (-not $Condition) { throw $Message } }
function Assert-Fails([string]$Message, [scriptblock]$Action) {
    try { & $Action | Out-Null } catch {
        if ($_.Exception.Message -like "*$Message*") { return }
        throw
    }
    throw "Se esperaba un error con '$Message'."
}
function Case([string]$Name, [scriptblock]$Body) {
    & $Body
    Write-Output "OK $Name"
}

# Cada prueba habilita únicamente los dobles que necesita.
function docker.exe { throw 'Docker real bloqueado por la prueba' }
function Start-Process { throw 'Inicio de proceso real bloqueado por la prueba' }
function Get-NetTCPConnection { throw 'Consulta de puertos real bloqueada por la prueba' }
function Get-CimInstance { throw 'Consulta CIM real bloqueada por la prueba' }
function Get-Process { throw 'Consulta de proceso real bloqueada por la prueba' }
function Invoke-WebRequest { throw 'HTTP real bloqueado por la prueba' }
function Start-Sleep { }
function Build-WsmCommon { }
function Invoke-WsmSimulationSeed { throw 'Carga de base real bloqueada por la prueba' }

Case 'Docker inexistente o inaccesible nunca se interpreta como contenedor ausente' {
    $calls = [Collections.Generic.List[string]]::new()
    function Invoke-WsmDocker($Arguments) { $calls.Add($Arguments[0]); throw 'Docker falló' }
    Assert-Fails 'Docker falló' { Get-WsmContainer -Create }
    Assert (($calls -join ',') -eq 'ps') 'Se intentó crear un contenedor después del error.'
}
Case 'El contenedor debe publicar el puerto y montar el volumen locales previstos' {
    function Invoke-WsmDocker($Arguments) {
        if ($Arguments[0] -eq 'ps') { return '111111111111' }
        if ($Arguments[0] -eq 'inspect') { return '{"3306/tcp":[{"HostIp":"0.0.0.0","HostPort":"3319"}]}|volume:wsm_local_db_data:/var/lib/mysql;|false' }
        throw 'Se intentó iniciar un contenedor ajeno.'
    }
    Assert-Fails 'debe usar' { Get-WsmContainer }
}
Case 'La espera se detiene si MySQL no autentica' {
    function Invoke-WsmSql { throw 'Acceso denegado' }
    Assert-Fails 'SELECT 1' { Wait-WsmDatabase 'contenedor' 2 }
}
Case 'Solo se acepta una respuesta 0 o 1 al consultar la base' {
    function Invoke-WsmSql { '1'; '0' }
    Assert-Fails 'determinar' { Test-WsmSimulationExists 'contenedor' }
}
Case 'La creación inicial y el reinicio tienen operaciones SQL distintas' {
    $sql = [Collections.Generic.List[string]]::new()
    function Invoke-WsmSql($Container, $Query, [switch]$AsRoot) { $sql.Add($Query) }
    Initialize-WsmSimulation 'contenedor' $false
    Assert ($sql.Count -eq 2 -and $sql[0] -like 'CREATE DATABASE wsm_simulacion*') 'La creación inicial intentó borrar una base.'
    $sql.Clear()
    Initialize-WsmSimulation 'contenedor' $true
    Assert ($sql.Count -eq 0) 'Se modificó una base existente sin pedir reinicio.'
    Initialize-WsmSimulation 'contenedor' $true -Reiniciar
    Assert ($sql.Count -eq 3 -and $sql[0] -ceq 'DROP DATABASE wsm_simulacion') 'El reinicio no quedó acotado a la simulación.'
}
Case 'La identidad exige Node, ruta de esta copia, rol y línea de comando completa' {
    $node = 'C:\Program Files\nodejs\node.exe'
    $service = @{ Name = 'api'; Port = 3001; Entry = 'C:\WSM pruebas\packages\server\index.js' }
    $process = [pscustomobject]@{ Id = 61234; Handle = 10 }
    $process | Add-Member ScriptMethod Dispose {}
    function Get-WsmPortOwners { 61234 }
    function Get-Process { $process }
    function Get-CimInstance { @{ ExecutablePath = $node; CommandLine = $line } }
    $line = "`"$node`" $(Get-WsmArguments $service simulacion)"
    Assert ((Get-WsmOwnedListener $service $node).Profile -ceq 'simulacion') 'No reconoció la instancia propia.'
    $line = $line.Replace('C:\WSM pruebas', 'C:\otra copia')
    Assert-Fails '61234' { Get-WsmOwnedListener $service $node }
    $line = "`"$node`" `"$($service.Entry)`""
    Assert-Fails '61234' { Get-WsmOwnedListener $service $node }
}
Case 'HTTP 200 de otra app o de una API sin DB no satisface la espera' {
    $process = @{ Id = 61234; HasExited = $false }
    $service = @{ Name = 'api'; Port = 3001; Probe = 'http://127.0.0.1'; Log = 'prueba' }
    function Get-WsmPortOwners { $process.Id }
    function Invoke-WebRequest { @{ StatusCode = 200; Content = $body } }
    $body = '{"status":"ok","database":"disconnected"}'
    Assert-Fails 'no está disponible' { Wait-WsmService $service $process 1 }
    $body = '{"status":"ok","database":"connected"}'
    Wait-WsmService $service $process 1
    $service.Name = 'web'
    $body = '<title>Otro servicio</title>'
    Assert-Fails 'no está disponible' { Wait-WsmService $service $process 1 }
    $body = '<html><title>WSM SportsERP</title></html>'
    Wait-WsmService $service $process 1
    function Get-WsmPortOwners { 99123 }
    Assert-Fails 'otro proceso' { Wait-WsmService $service $process 1 }
}

function Get-Command($Name, $CommandType) { @{ Source = "C:\WSM-prueba-sin-ejecutables\$Name" } }
function Test-Path($LiteralPath, $PathType) { if ($PathType -eq 'Leaf') { return $true }; [IO.File]::Exists($LiteralPath) }
function Get-WsmPortOwners { }
function Get-WsmOwnedListener { }
function Get-WsmContainer { '111111111111' }
function Wait-WsmDatabase { }
function New-FakeProcess([int]$Id) {
    $process = [pscustomobject]@{ Id = $Id; StartTime = [DateTime]::Now.AddMinutes(1); HasExited = $false }
    $process | Add-Member ScriptMethod Dispose {}
    $process | Add-Member ScriptMethod Kill { $this.HasExited = $true }
    $process | Add-Member ScriptMethod WaitForExit { $this.HasExited }
    $process
}

$tempBefore = $env:TEMP
$env:TEMP = Join-Path $tempBefore ('wsm-runtime-test-' + [Guid]::NewGuid())
$null = [IO.Directory]::CreateDirectory($env:TEMP)
$pending = Join-Path $env:TEMP 'wsm_simulacion.seed-pending'
try {
    Case 'Un puerto ajeno bloquea el arranque antes de Docker y conserva la API existente' {
        $own = New-FakeProcess 21
        function Get-WsmOwnedListener($Service) {
            if ($Service.Name -eq 'api') { return @{ Profile = 'desarrollo'; Process = $own } }
            throw 'puerto 5173 ajeno'
        }
        function Get-WsmContainer { throw 'No debía consultar Docker' }
        Assert-Fails '5173 ajeno' { Start-WsmLocal simulacion -Reiniciar }
        Assert (-not $own.HasExited) 'Se cerró la API antes de detectar el conflicto.'
    }
    Case 'Error de consulta con -Reiniciar conserva la base y los procesos' {
        $own = New-FakeProcess 21
        function Get-WsmOwnedListener { @{ Profile = 'desarrollo'; Process = $own } }
        function Invoke-WsmSql($Container, $Query) {
            Assert ($Query -like 'SELECT COUNT(*)*') 'La consulta fallida activó una escritura.'
            throw 'Consulta rechazada'
        }
        Assert-Fails 'Consulta rechazada' { Start-WsmLocal simulacion -Reiniciar }
        Assert (-not $own.HasExited -and -not [IO.File]::Exists($pending)) 'El intento de reset alteró el estado.'
    }
    Case 'Cambio de modo, destinos fijos y conservación del entorno del invocador' {
        $previousApiFixture = New-FakeProcess 21
        $previousWebFixture = New-FakeProcess 22
        function Get-WsmOwnedListener($Service) {
            $child = if ($Service.Name -eq 'api') { $previousApiFixture } else { $previousWebFixture }
            @{ Profile = 'simulacion'; Process = $child }
        }
        function Invoke-WsmSql($Container, $Query, $Database) { $Database }
        $started = [Collections.Generic.List[string]]::new()
        function Start-WsmService($Service, $Node, $Profile) {
            Assert ($env:DB_HOST -eq '127.0.0.1' -and $env:DB_PORT -eq '3319' -and $env:DB_NAME -eq 'wsm_sports_erp') 'Destino SQL incorrecto.'
            Assert ($env:SIM_API -eq 'http://127.0.0.1:3001' -and $env:WSM_LOCAL_BIND_ADDRESS -eq '127.0.0.1') 'Destino HTTP incorrecto.'
            $started.Add($Service.Name)
            New-FakeProcess 31
        }
        function Wait-WsmService { }
        function Test-WsmService { $true }
        $before = $env:DB_HOST
        $env:DB_HOST = 'externo.invalid'
        try {
            Start-WsmLocal desarrollo
            Assert ($env:DB_HOST -ceq 'externo.invalid') 'El lanzador alteró el entorno del invocador.'
        } finally { $env:DB_HOST = $before }
        Assert ($previousApiFixture.HasExited -and $previousWebFixture.HasExited -and ($started -join ',') -eq 'api,web') 'No cambió ambos componentes.'
    }
    Case 'Error de siembra exige un reinicio explícito y limpia el proceso nuevo' {
        $child = New-FakeProcess 31
        function Test-WsmSimulationExists { $false }
        function Initialize-WsmSimulation { }
        function Invoke-WsmSql($Container, $Query, $Database) { $Database }
        function Start-WsmService { $child }
        function Wait-WsmService { }
        function Invoke-WsmSimulationSeed($Node, $Root, [switch]$SinMovimientos) {
            Assert $SinMovimientos 'Se perdió -SinMovimientos.'
            throw 'Error de siembra'
        }
        Assert-Fails 'Error de siembra' { Start-WsmLocal simulacion -SinMovimientos }
        Assert ($child.HasExited -and [IO.File]::Exists($pending)) 'La carga incompleta quedó como lista.'
        function Test-WsmSimulationExists { $true }
        Assert-Fails 'incompleta' { Start-WsmLocal simulacion }
    }
} finally {
    [IO.File]::Delete($pending)
    [IO.Directory]::Delete($env:TEMP)
    $env:TEMP = $tempBefore
}

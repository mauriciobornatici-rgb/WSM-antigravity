# Compartido por dev-local.ps1 y simulacion.ps1 (Windows PowerShell 5.1+).
function Invoke-WsmDocker([string[]]$Arguments, [string]$Operation) {
    # El daemon está en esta máquina aunque el usuario tenga un contexto remoto activo.
    # PS 5.1 puede convertir stderr de un programa nativo en un error terminante.
    $ErrorActionPreference = 'Continue'
    $output = & docker.exe --host=npipe:////./pipe/docker_engine @Arguments 2>$null
    if ($LASTEXITCODE -ne 0) { throw "Falló $Operation (Docker, código $LASTEXITCODE)." }
    $output
}

function Get-WsmContainer([switch]$Create) {
    [string]$id = Invoke-WsmDocker @('ps', '-a', '--filter', 'name=^/wsm_local_db$', '--format', '{{.ID}}') 'la consulta de wsm_local_db'
    if (-not $id) {
        if (-not $Create) { throw 'Falta wsm_local_db. Ejecutá scripts\dev-local.ps1 para crearlo.' }
        $id = Invoke-WsmDocker @('run', '-d', '--name', 'wsm_local_db', '--restart', 'unless-stopped',
            '-e', 'MYSQL_ROOT_PASSWORD=wsm_root_2026', '-e', 'MYSQL_DATABASE=wsm_sports_erp',
            '-e', 'MYSQL_USER=wsm_user', '-e', 'MYSQL_PASSWORD=wsm_pass_2026',
            '-p', '127.0.0.1:3319:3306', '-v', 'wsm_local_db_data:/var/lib/mysql',
            'mysql:8.0', '--default-authentication-plugin=mysql_native_password', '--character-set-server=utf8mb4',
            '--collation-server=utf8mb4_unicode_ci', '--skip-log-bin', '--log-bin-trust-function-creators=1') 'la creación de wsm_local_db'
    }
    if ($id -notmatch '^[a-f0-9]{12,64}$') { throw 'Docker devolvió una identidad de contenedor inesperada.' }
    $template = '{{json .HostConfig.PortBindings}}|{{range .Mounts}}{{.Type}}:{{.Name}}:{{.Destination}};{{end}}|{{.State.Running}}'
    $info = (Invoke-WsmDocker @('inspect', '--format', $template, $id) 'la verificación del contenedor') -split '\|'
    $bindings = @(($info[0] | ConvertFrom-Json).'3306/tcp')
    if ($bindings.Count -ne 1 -or $bindings[0].HostIp -ne '127.0.0.1' -or $bindings[0].HostPort -ne '3319' -or
        'volume:wsm_local_db_data:/var/lib/mysql' -notin ($info[1] -split ';')) {
        throw 'wsm_local_db debe usar 127.0.0.1:3319 y el volumen wsm_local_db_data en /var/lib/mysql.'
    }
    if ($info[2] -eq 'false') {
        Invoke-WsmDocker @('start', $id) 'el inicio de wsm_local_db' | Out-Null
    } elseif ($info[2] -ne 'true') { throw 'Docker devolvió un estado desconocido para wsm_local_db.' }
    $id
}

function Invoke-WsmSql([string]$Container, [string]$Query, [string]$Database, [switch]$AsRoot) {
    $auth = if ($AsRoot) { @('MYSQL_PWD=wsm_root_2026', 'root') } else { @('MYSQL_PWD=wsm_pass_2026', 'wsm_user') }
    $arguments = @('exec', '-e', $auth[0], $Container, 'mysql', '-u', $auth[1],
        '--connect-timeout=2', '--batch', '--skip-column-names')
    if ($Database) { $arguments += "--database=$Database" }
    Invoke-WsmDocker ($arguments + @('--execute', $Query)) 'la consulta en MySQL local'
}

function Wait-WsmDatabase([string]$Container, [int]$Attempts = 40) {
    for ($i = 0; $i -lt $Attempts; $i++) {
        try { if ([string](Invoke-WsmSql $Container 'SELECT 1') -ceq '1') { return } } catch { }
        if ($i + 1 -lt $Attempts) { Start-Sleep -Seconds 2 }
    }
    throw 'MySQL local no respondió a SELECT 1 con el usuario de la aplicación.'
}

function Test-WsmSimulationExists([string]$Container) {
    [string]$count = Invoke-WsmSql $Container "SELECT COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = 'wsm_simulacion'" -AsRoot
    if ($count -ceq '1') { return $true }
    if ($count -ceq '0') { return $false }
    throw 'No se pudo determinar si existe wsm_simulacion.'
}

function Initialize-WsmSimulation([string]$Container, [bool]$Exists, [switch]$Reiniciar) {
    if ($Exists) {
        if (-not $Reiniciar) { return }
        Invoke-WsmSql $Container 'DROP DATABASE wsm_simulacion' -AsRoot | Out-Null
    }
    Invoke-WsmSql $Container 'CREATE DATABASE wsm_simulacion CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci' -AsRoot | Out-Null
    Invoke-WsmSql $Container "GRANT ALL PRIVILEGES ON wsm_simulacion.* TO 'wsm_user'@'%'" -AsRoot | Out-Null
}

function Invoke-WsmSimulationSeed([string]$Node, [string]$Root, [switch]$SinMovimientos) {
    $seedArgs = @((Join-Path $Root 'packages\server\scripts\simulation\preparar-simulacion.mjs'))
    if ($SinMovimientos) { $seedArgs += '--sin-movimientos' }
    & $Node @seedArgs
    if ($LASTEXITCODE -ne 0) { throw 'Falló la carga de wsm_simulacion. Usá -Reiniciar para volver a crearla.' }
}

function Build-WsmCommon([string]$Root) {
    & npm.cmd --prefix $Root run build:common
    if ($LASTEXITCODE -ne 0) { throw 'Falló la compilación de @wsm/common.' }
}

function Get-WsmLanAddress {
    $ip = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop |
        Where-Object { $_.AddressState -eq 'Preferred' -and $_.IPAddress -match '^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)' -and
            $_.InterfaceAlias -notmatch 'vEthernet|WSL|Docker|VirtualBox|VMware' } |
        Select-Object -First 1 -ExpandProperty IPAddress
    if (-not $ip) { throw 'No se encontró una dirección IPv4 privada en la red local.' }
    $ip
}

function Get-WsmArguments($Service, [string]$Profile) {
    # Node recibe la ruta absoluta y la marca de propiedad antes de iniciar el servidor.
    $arguments = "--title=wsm-local-$Profile-$($Service.Name) `"$($Service.Entry)`""
    if ($Service.Name -eq 'web') {
        $bind = if ($Profile.StartsWith('red-')) { '0.0.0.0' } else { '127.0.0.1' }
        $arguments += " --host $bind --port 5173 --strictPort"
    }
    $arguments
}

function Get-WsmPortOwners([int]$Port) {
    # Consultar todos permite distinguir una lista vacía de un fallo de enumeración.
    Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object LocalPort -eq $Port |
        Select-Object -ExpandProperty OwningProcess -Unique
}

function Get-WsmOwnedListener($Service, [string]$Node) {
    $owners = @(Get-WsmPortOwners $Service.Port)
    if ($owners.Count -eq 0) { return }
    $foreign = "Puerto $($Service.Port) ocupado (PID $($owners -join ', ')). Liberalo manualmente si reconocés el proceso."
    if ($owners.Count -ne 1) { throw $foreign }
    $process = Get-Process -Id $owners[0] -ErrorAction Stop
    try {
        # Mantener el handle impide que un PID reciclado identifique a otro proceso al cerrar.
        $null = $process.Handle
        $identity = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$($process.Id)" -ErrorAction Stop
        if ($identity.ExecutablePath -ne $Node -or $identity.CommandLine -notmatch '--title=wsm-local-(desarrollo|simulacion|red-[\d.]+)-') { throw $foreign }
        $profile = $Matches[1]
        $arguments = Get-WsmArguments $Service $profile
        if ($identity.CommandLine.Trim() -notin @("`"$Node`" $arguments", "$Node $arguments")) { throw $foreign }
        [pscustomobject]@{ Process = $process; Profile = $profile }
    } catch {
        $process.Dispose()
        throw
    }
}

function Stop-WsmProcess($Process) {
    if ($null -ne $Process -and -not $Process.HasExited) {
        $Process.Kill()
        if (-not $Process.WaitForExit(5000)) { throw "No se pudo cerrar el proceso propio $($Process.Id)." }
    }
}

function Start-WsmService($Service, [string]$Node, [string]$Profile) {
    Start-Process -FilePath $Node -ArgumentList (Get-WsmArguments $Service $Profile) -WorkingDirectory $Service.Directory `
        -RedirectStandardOutput "$($Service.Log).out.log" -RedirectStandardError "$($Service.Log).err.log" -WindowStyle Hidden -PassThru -ErrorAction Stop
}

function Test-WsmService($Service, $Process) {
    if ($Process.HasExited) { throw "$($Service.Name) terminó antes de estar disponible. Revisá $($Service.Log).err.log." }
    $owners = @(Get-WsmPortOwners $Service.Port)
    if (-not $owners.Count) { return $false }
    if ($owners.Count -ne 1 -or $owners[0] -ne $Process.Id) { throw "El puerto $($Service.Port) pasó a otro proceso." }
    try {
        $response = Invoke-WebRequest -Uri $Service.Probe -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 3 -ErrorAction Stop
        if ($response.StatusCode -ne 200) { return $false }
        if ($Service.Name -eq 'api') {
            $health = $response.Content | ConvertFrom-Json
            return $health.status -ceq 'ok' -and $health.database -ceq 'connected'
        }
        return $response.Content -match '<title>WSM SportsERP</title>'
    } catch { return $false }
}

function Wait-WsmService($Service, $Process, [int]$Attempts = 60) {
    for ($i = 0; $i -lt $Attempts; $i++) {
        if (Test-WsmService $Service $Process) { return }
        if ($i + 1 -lt $Attempts) { Start-Sleep -Seconds 2 }
    }
    throw "$($Service.Name) no está disponible en $($Service.Probe). Revisá $($Service.Log).err.log."
}

function Start-WsmLocal([ValidateSet('desarrollo', 'simulacion')][string]$Mode, [switch]$Reiniciar, [switch]$SinMovimientos, [switch]$Red) {
    $ErrorActionPreference = 'Stop'
    $root = Split-Path -Parent $PSScriptRoot
    $client = Join-Path $root 'packages\client'
    $apiEntry = Join-Path $root 'packages\server\index.js'
    $vite = Join-Path $client 'node_modules\vite\bin\vite.js'
    if (-not (Test-Path -LiteralPath $vite -PathType Leaf)) { $vite = Join-Path $root 'node_modules\vite\bin\vite.js' }
    foreach ($file in $apiEntry, $vite, (Join-Path $root '.env.local')) {
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Falta el archivo requerido $file." }
    }
    $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop).Source
    $null = Get-Command docker.exe -CommandType Application -ErrorAction Stop
    $sim = $Mode -eq 'simulacion'
    $database = if ($sim) { 'wsm_simulacion' } else { 'wsm_sports_erp' }
    $apiLog = if ($sim) { 'wsm_simulacion' } else { 'wsm_server' }
    $api = @{ Name = 'api'; Port = 3001; Entry = $apiEntry; Directory = $root; Log = Join-Path $env:TEMP $apiLog; Probe = 'http://127.0.0.1:3001/api/health' }
    $web = @{ Name = 'web'; Port = 5173; Entry = $vite; Directory = $client; Log = Join-Path $env:TEMP 'wsm_web'; Probe = 'http://127.0.0.1:5173/' }
    $publicHost = if ($Red) { Get-WsmLanAddress } else { 'localhost' }
    $profile = if ($Red) { "red-$publicHost" } else { $Mode }
    $webUrl = "http://${publicHost}:5173"
    $environment = @{
        ENV_FILE = '.env.local'; NODE_ENV = 'development'; PORT = '3001'; ALLOW_REMOTE_DB = 'false'
        DB_HOST = '127.0.0.1'; DB_PORT = '3319'; DB_USER = 'wsm_user'; DB_PASSWORD = 'wsm_pass_2026'; DB_NAME = $database; DB_SSL = 'false'
        SIM_API = 'http://127.0.0.1:3001'; SIM_ORIGIN = 'http://localhost:5173'; VITE_API_URL = "http://${publicHost}:3001"; APP_BASE_URL = $webUrl
        CORS_ORIGINS = (@('http://localhost:5173', $webUrl) | Select-Object -Unique) -join ','
        WSM_LOCAL_BIND_ADDRESS = if ($Red) { '0.0.0.0' } else { '127.0.0.1' }
        DOCKER_HOST = $null; DOCKER_CONTEXT = $null; DOCKER_TLS_VERIFY = $null; DOCKER_CERT_PATH = $null
    }
    if ($sim) { $environment.ADMIN_DEFAULT_PASSWORD = 'Simulacion2026!' }
    $saved = @{}
    $pending = Join-Path $env:TEMP 'wsm_simulacion.seed-pending'
    $mutex = [Threading.Mutex]::new($false, 'Local\WSM-SportsERP-3001-5173')
    $locked = $false
    $oldApi = $oldWeb = $newApi = $newWeb = $null
    try {
        try { $locked = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
        if (-not $locked) { throw 'Hay otro arranque local en curso. Esperá que termine.' }
        foreach ($key in $environment.Keys) {
            $saved[$key] = [Environment]::GetEnvironmentVariable($key)
            Set-Item -LiteralPath "Env:$key" -Value $environment[$key]
        }
        $oldApi = Get-WsmOwnedListener $api $node
        $oldWeb = Get-WsmOwnedListener $web $node
        $container = Get-WsmContainer -Create:(-not $sim)
        Wait-WsmDatabase $container
        $exists = $sim -and (Test-WsmSimulationExists $container)
        $seed = $sim -and ($Reiniciar -or -not $exists)
        if ($exists -and -not $Reiniciar -and (Test-Path -LiteralPath $pending)) {
            throw 'La carga anterior de wsm_simulacion quedó incompleta. Usá -Reiniciar para volver a crearla.'
        }
        if (-not $seed -and [string](Invoke-WsmSql $container 'SELECT DATABASE()' $database) -cne $database) {
            throw "MySQL no confirmó el acceso a $database."
        }
        $reuse = -not $seed -and $oldApi.Profile -eq $profile -and $oldWeb.Profile -eq $profile -and
            (Test-WsmService $api $oldApi.Process) -and (Test-WsmService $web $oldWeb.Process)
        if ($reuse) {
            $common = Join-Path $root 'packages\common'
            $changed = Get-ChildItem -LiteralPath (Join-Path $common 'src') -Recurse -File |
                Where-Object { $_.LastWriteTimeUtc -gt $oldApi.Process.StartTime.ToUniversalTime() } | Select-Object -First 1
            $reuse = -not $changed -and (Test-Path -LiteralPath (Join-Path $common 'dist\index.js') -PathType Leaf)
        }
        if (-not $reuse) {
            Build-WsmCommon $root
            Stop-WsmProcess $oldWeb.Process
            Stop-WsmProcess $oldApi.Process
            foreach ($service in $api, $web) {
                if (@(Get-WsmPortOwners $service.Port).Count) { throw "El puerto $($service.Port) sigue ocupado." }
            }
            if ($seed) {
                [IO.File]::WriteAllText($pending, 'Carga de wsm_simulacion pendiente.')
                Initialize-WsmSimulation $container $exists -Reiniciar:$Reiniciar
                if ([string](Invoke-WsmSql $container 'SELECT DATABASE()' $database) -cne $database) { throw "MySQL no confirmó el acceso a $database." }
            }
            $newApi = Start-WsmService $api $node $profile
            Wait-WsmService $api $newApi
            if ($seed) {
                Invoke-WsmSimulationSeed $node $root -SinMovimientos:$SinMovimientos
                [IO.File]::Delete($pending)
            }
            $newWeb = Start-WsmService $web $node $profile
            Wait-WsmService $web $newWeb
            if (-not (Test-WsmService $api $newApi)) { throw 'La API perdió disponibilidad durante el arranque del cliente.' }
        }
        Write-Host "Entorno de $Mode listo en $webUrl (base $database)."
        if ($sim) { Write-Host 'Usuarios y procesos de práctica en docs\execution\GUIA_SIMULACION.md.' }
    } catch {
        try { Stop-WsmProcess $newWeb } finally { Stop-WsmProcess $newApi }
        throw
    } finally {
        foreach ($child in $oldApi.Process, $oldWeb.Process, $newApi, $newWeb) {
            if ($null -ne $child) { $child.Dispose() }
        }
        foreach ($key in $saved.Keys) { Set-Item -LiteralPath "Env:$key" -Value $saved[$key] }
        if ($locked) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}

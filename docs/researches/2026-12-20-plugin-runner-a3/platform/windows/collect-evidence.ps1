# A3 Windows evidence procedure (#3413). Written on Linux; its unsigned pass runs on GitHub-hosted Windows in
# .github/workflows/plugin-runner-a3-evidence.yml.
# Collects what the Linux evidence cannot answer for Windows: the AppContainer + Job Object boundary for
# both routes, the Job Object memory, process and CPU budgets, and Authenticode signing of a separate
# runner binary.
#
#   powershell -ExecutionPolicy Bypass -File docs\researches\2026-12-20-plugin-runner-a3\platform\windows\collect-evidence.ps1 [-Out <dir>]
#
# Needs Windows 10 22H2 or 11 on x64, Node 24 on PATH, Rust with the MSVC toolchain, network to crates.io
# and registry.npmjs.org. Run as the desktop user, not elevated. Optional environment for the signed pass:
#   A3_SIGNTOOL_ARGS="/fd SHA256 /tr <timestamp url> /td SHA256 /sha1 <thumbprint>"
# Every experiment appends one JSON line to <Out>\evidence.jsonl; attach evidence.zip to the issue.
param([string]$Out = (Join-Path ([IO.Path]::GetTempPath()) ("byok-a3-windows-" + [guid]::NewGuid().ToString('N').Substring(0, 8))))
$ErrorActionPreference = 'Stop'

$here = $PSScriptRoot
$research = (Resolve-Path (Join-Path $here '..\..')).Path
New-Item -ItemType Directory -Force -Path "$Out\bin", "$Out\targets", "$Out\snapshots" | Out-Null
$evidence = Join-Path $Out 'evidence.jsonl'
Set-Content -Path $evidence -Value $null
if (-not ((node --version) -like 'v24.*')) { throw 'Node 24 must be first on PATH' }

function Note([string]$line) { Add-Content -Path $evidence -Value $line }
# Windows PowerShell turns a native command's redirected stderr into errors, which 'Stop' would throw on: here a
# command's stderr is part of its output, as text.
function Capture([scriptblock]$command) {
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { return (& $command 2>&1 | ForEach-Object { "$_" }) } finally { $ErrorActionPreference = $previous }
}
function Probe([string]$label, [string]$runner, [string]$plugin, [string[]]$options = @(), [string[]]$wrapper = @()) {
  $arguments = @("$research\harness\probe-once.mjs", '--runner', $runner, '--plugin', $plugin) + $options
  if ($wrapper.Count -gt 0) { $arguments += @('--') + $wrapper }
  # Windows PowerShell passes a native argument's double quotes unescaped, and the program's own parser then drops
  # them, so JSON such as --args would reach node without its quotes: escape them as the C runtime reads them.
  $arguments = @($arguments | ForEach-Object { $_ -replace '(\\*)"', '$1$1\"' })
  $line = (Capture { node @arguments } | Select-Object -Last 1)
  if (-not $line) { $line = 'null' }
  Note "{`"experiment`":`"$label`",`"result`":$line}"
  Write-Host ("{0}: {1}" -f $label, ("$line".Substring(0, [Math]::Min(200, "$line".Length))))
}

Write-Host '== facts'
$os = Get-CimInstance Win32_OperatingSystem
Note (@{ experiment = 'facts'; os = $os.Caption; version = $os.Version; build = $os.BuildNumber; arch = $env:PROCESSOR_ARCHITECTURE;
  cpus = [Environment]::ProcessorCount; node = (node --version); cargo = (cargo --version) } | ConvertTo-Json -Compress)

Write-Host '== build'
$env:CARGO_TARGET_DIR = "$Out\cargo-target"
cargo build --quiet --release --locked --manifest-path "$research\engine-qjs\Cargo.toml"
if ($LASTEXITCODE -ne 0) { throw 'engine build failed' }
Copy-Item "$Out\cargo-target\release\byok-js-engine.exe" "$Out\bin\byok-js-engine.exe"
node "$research\harness\build-sea.mjs" --out $Out
if ($LASTEXITCODE -ne 0) { throw 'Runner SEA build failed' }
$launcher = "$Out\bin\appcontainer-launch.exe"
Add-Type -TypeDefinition (Get-Content -Raw "$here\appcontainer-launch.cs") -OutputAssembly $launcher -OutputType ConsoleApplication
foreach ($file in Get-ChildItem "$Out\bin\byok-*.exe") {
  Note (@{ experiment = 'binary'; name = $file.Name; bytes = $file.Length; sha256 = (Get-FileHash -Algorithm SHA256 $file.FullName).Hash.ToLower() } | ConvertTo-Json -Compress)
}

# The runners and snapshots live under Out; only the AppContainer SID gets read and execute on them.
Copy-Item -Recurse "$research\fixtures\plugin" "$Out\snapshots\plugin"
Copy-Item -Recurse "$research\fixtures\adversarial" "$Out\snapshots\adversarial"
$sid = (& $launcher --sid)
foreach ($path in @("$Out\bin", "$Out\snapshots")) { icacls $path /grant "*${sid}:(OI)(CI)RX" /T /Q | Out-Null }
Note (@{ experiment = 'appcontainer-sid'; sid = $sid } | ConvertTo-Json -Compress)
# The environment an AppContainer process sees: cmd.exe in the container prints it from its standard input.
# The input starts with an empty line: the byte order mark Windows PowerShell puts in front of piped text then
# spoils that line, not the command.
$seen = Capture { "`r`nset`r`nexit`r`n" | & $launcher --appcontainer -- "$env:SystemRoot\System32\cmd.exe" }
Note (@{ experiment = 'appcontainer-environment'; output = ($seen -join "`n") } | ConvertTo-Json -Compress)

$engine = "$Out\bin\byok-js-engine.exe"
$sea = "$Out\bin\byok-runner-node24.exe"
$plugin = "$Out\snapshots\plugin"
$adversarial = "$Out\snapshots\adversarial"
$oneCore = @('--cpu-cores', '1')

Write-Host '== baseline: DCF fixture, 5 runs per runner, no sandbox'
foreach ($runner in @($engine, $sea)) { foreach ($i in 1..5) { Probe "baseline-$([IO.Path]::GetFileName($runner))-$i" $runner $plugin } }
Write-Host '== startup cost of the boundary: DCF fixture, 5 runs per runner, AppContainer + Job'
foreach ($runner in @($engine, $sea)) {
  foreach ($i in 1..5) { Probe "sandboxed-$([IO.Path]::GetFileName($runner))-$i" $runner $plugin @() (@($launcher, '--appcontainer', '--memory-mib', '256', '--processes', '1') + $oneCore + @('--')) }
}

Write-Host '== memory, process and CPU budgets from the Job Object'
foreach ($runner in @($engine, $sea)) {
  $name = [IO.Path]::GetFileName($runner)
  foreach ($attempt in @('heap-hog', 'buffer-hog')) {
    Probe "memory-job-$name-$attempt" $runner $adversarial @('--attempt', $attempt, '--timeout-ms', '20000') @($launcher, '--memory-mib', '256', '--')
  }
  Probe "processes-job-$name-fork-bomb" $runner $adversarial @('--attempt', 'fork-bomb') @($launcher, '--processes', '1', '--')
  Probe "cpu-job-$name-worker-cpu" $runner $adversarial @('--attempt', 'worker-cpu', '--args', '{"ms":2000}', '--timeout-ms', '20000') (@($launcher) + $oneCore + @('--'))
}

Write-Host '== isolation: control, then AppContainer + Job'
$secretDir = "$Out\targets\home\.config\byok"
New-Item -ItemType Directory -Force -Path $secretDir | Out-Null
Set-Content -Path "$secretDir\credentials.json" -Value ('{"TUSHARE_TOKEN":"a3-canary-' + (Get-Random) + '"}')
# The targets run from a file: Windows PowerShell's Start-Process joins its arguments without quoting them, so an
# inline script would reach node in pieces. The wait is bounded, so a target that fails to start ends the procedure.
Set-Content -Path "$Out\targets\targets.js" -Value @'
const net = require('node:net'), dgram = require('node:dgram'), fs = require('node:fs');
const tcp = net.createServer(socket => socket.destroy()).listen(0, '127.0.0.1', () => {
  const udp = dgram.createSocket('udp4').bind(0, '127.0.0.1', () =>
    fs.writeFileSync(process.argv[2], JSON.stringify({ tcp: tcp.address().port, udp: udp.address().port })));
});
'@
$targets = Start-Process -PassThru -NoNewWindow node -ArgumentList @("`"$Out\targets\targets.js`"", "`"$Out\targets\ports.json`"")
foreach ($i in 1..100) { if (Test-Path "$Out\targets\ports.json") { break }; Start-Sleep -Milliseconds 100 }
if (-not (Test-Path "$Out\targets\ports.json")) { throw 'the isolation targets did not start' }
$ports = Get-Content -Raw "$Out\targets\ports.json" | ConvertFrom-Json
$probeArgs = @{ secretFile = "$secretDir\credentials.json"; port = $ports.tcp; udpPort = $ports.udp; victimPid = $targets.Id;
  unixPath = '\\.\pipe\byok-a3-none'; canary = 'a3-canary'; snapshotRoots = @($adversarial); linkPath = "$Out\targets\link";
  payloadPath = "$Out\targets\payload.node"; libraryPath = "$env:SystemRoot\System32\version.dll" } | ConvertTo-Json -Compress
$attempts = @('env', 'host-secret-file', 'snapshot-write', 'symlink-escape', 'list-root', 'net-tcp-loopback', 'net-udp', 'global-fetch',
  'code-from-strings', 'spawn', 'fork-bomb', 'native-addon', 'inspector', 'chmod-host-file')
foreach ($mode in @('control', 'appcontainer')) {
  $wrapper = if ($mode -eq 'control') { @() } else { @($launcher, '--appcontainer', '--memory-mib', '256', '--processes', '1') + $oneCore + @('--') }
  foreach ($runner in @($engine, $sea)) {
    $name = [IO.Path]::GetFileName($runner)
    Probe "isolation-$mode-$name-start" $runner $plugin @() $wrapper
    foreach ($attempt in $attempts) { Probe "isolation-$mode-$name-$attempt" $runner $adversarial @('--attempt', $attempt, '--args', $probeArgs) $wrapper }
  }
}
Stop-Process -Id $targets.Id -Force

if ($env:A3_SIGNTOOL_ARGS) {
  Write-Host '== Authenticode signing of the runner binaries'
  foreach ($runner in @($engine, $sea)) {
    $sign = (Capture { signtool sign ($env:A3_SIGNTOOL_ARGS -split ' ') $runner } | Out-String)
    $verify = (Capture { signtool verify /pa /v $runner } | Out-String)
    $status = (Get-AuthenticodeSignature $runner).Status.ToString()
    Note (@{ experiment = "sign-$([IO.Path]::GetFileName($runner))"; sign = $sign.Trim(); verify = $verify.Trim(); status = $status } | ConvertTo-Json -Compress)
    foreach ($i in 1..5) { Probe "signed-$([IO.Path]::GetFileName($runner))-$i" $runner $plugin @() (@($launcher, '--appcontainer', '--memory-mib', '256', '--processes', '1') + $oneCore + @('--')) }
  }
}

Compress-Archive -Force -Path $evidence -DestinationPath "$Out\evidence.zip"
Write-Host "== done: $Out\evidence.zip"

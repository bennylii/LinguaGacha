param(
  [Parameter(Mandatory = $true)][string]$Binding,
  [Parameter(Mandatory = $true)][string]$Out,
  [Parameter(Mandatory = $true)][string]$Stop
)

$ErrorActionPreference = 'Stop'
Add-Type -Path (Join-Path $PSScriptRoot 'TreeSampler.cs')
$bindingDeadline = [DateTime]::UtcNow.AddSeconds(30)
[IO.File]::WriteAllText("$Out.ready", '')
while (-not (Test-Path -LiteralPath $Binding)) {
  if (Test-Path -LiteralPath $Stop) { return }
  if ([DateTime]::UtcNow -ge $bindingDeadline) { throw 'Timed out waiting for a sampler binding' }
  Start-Sleep -Milliseconds 10
}
$argsJson = Get-Content -Raw -LiteralPath $Binding | ConvertFrom-Json
[Q6TreeSampler]::Run([int]$argsJson.pid, [string]$argsJson.exe, [long]$argsJson.launched_ms, $Out, $Stop)

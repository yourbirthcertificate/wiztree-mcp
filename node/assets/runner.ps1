$ErrorActionPreference = 'Stop'
$base = 'C:\ProgramData\wiztree-mcp'
$exe  = '%%WIZTREE%%'
$jobs = Join-Path $base 'jobs'
$out  = Join-Path $base 'out'
# sweep exports older than 30 minutes (the unelevated server reads them in place and cannot delete them)
Get-ChildItem $out -File -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -lt (Get-Date).AddMinutes(-30) } | Remove-Item -Force -ErrorAction SilentlyContinue
while ($true) {
  $job = Get-ChildItem $jobs -Filter 'job-*.json' -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime | Select-Object -First 1
  if (-not $job) { break }
  $running = Join-Path $jobs ($job.BaseName + '.running')
  try { Move-Item -LiteralPath $job.FullName -Destination $running -Force } catch { continue }
  $id = $null
  try {
    $j  = Get-Content -LiteralPath $running -Raw | ConvertFrom-Json
    $id = [string]$j.id
    if ($id -notmatch '^[a-f0-9]{8,32}$') { throw 'bad job id' }
    $p = [string]$j.path
    if ($p -match '["<>|*?]' -or -not (Test-Path -LiteralPath $p)) { throw 'bad path' }
    $csv = Join-Path $out "$id.csv"
    $png = Join-Path $out "$id.png"
    $a = @("`"$p`"", "/export=`"$csv`"", '/exportencoding=UTF-8', '/admin=0')
    if ($j.treemap) { $a += @("/treemapimagefile=`"$png`"", '/treemapimagewidth=1600', '/treemapimageheight=900') }
    $proc = Start-Process -FilePath $exe -ArgumentList $a -PassThru -Wait
    "exit=$($proc.ExitCode)" | Set-Content -LiteralPath (Join-Path $out "$id.done")
  } catch {
    if ($id -and $id -match '^[a-f0-9]{8,32}$') { "error=$($_.Exception.Message)" | Set-Content -LiteralPath (Join-Path $out "$id.done") }
  }
  Remove-Item -LiteralPath $running -Force -ErrorAction SilentlyContinue
}

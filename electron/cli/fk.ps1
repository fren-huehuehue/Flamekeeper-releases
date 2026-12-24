# fk: handle Flamekeeper's remote access from PowerShell. Flamekeeper must be running on this PC, as this
# Windows user. Talks to it over a named pipe that only this user can open.
#   fk requests          open access requests        fk approve <nr|name>   let them in
#   fk deny <nr|name>    refuse                      fk devices             paired devices, who is connected
#   fk remove <name>     throw a device out          fk pair                show a pairing code
#   fk status
# $env:FLAMEKEEPER_PROFILE selects a Flamekeeper started with --profile <name>.
$profileName = if ($env:FLAMEKEEPER_PROFILE) { $env:FLAMEKEEPER_PROFILE } else { 'default' }
$line = ($args -join ' ').Trim()
if (-not $line) { $line = 'help' }

$pipe = New-Object System.IO.Pipes.NamedPipeClientStream('.', "flamekeeper-$profileName", [System.IO.Pipes.PipeDirection]::InOut)
try { $pipe.Connect(3000) }
catch {
    Write-Host 'Flamekeeper is not running on this PC (as this Windows user). Start it first.'
    exit 1
}
try {
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    $writer = New-Object System.IO.StreamWriter($pipe, $utf8)
    $writer.NewLine = "`n"
    $writer.AutoFlush = $true
    $writer.WriteLine($line)
    $reader = New-Object System.IO.StreamReader($pipe, $utf8)
    Write-Host $reader.ReadToEnd().TrimEnd()
}
finally { $pipe.Dispose() }

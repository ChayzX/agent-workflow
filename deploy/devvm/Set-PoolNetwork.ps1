# Isolate the development-VM pool on its own host-only network, leaving every other VirtualBox VM untouched.
#
#   - Creates ONE new VirtualBox host-only adapter for the pool (existing adapters are never modified), renames its
#     Windows connection to -Alias, gives the host -HostAddress, disables IPv6 and file/printer sharing on it, and
#     disables IP forwarding on it. VirtualBox's DHCP server for it is removed (guests get static addresses).
#   - Adds ONE inbound Block rule on that adapter for every protocol and address: a guest cannot open any connection
#     to this PC. Windows does not route between interfaces, so guests reach nothing else either (not the LAN, the
#     router, the internet, DNS or Pantry Bot). Guests get their only egress from the controller, through an SSH
#     reverse tunnel inside the controller's own management connection.
#   - Points the restricted OpenSSH entry point at the guests' static addresses (PermitOpen <guest>:22) and at the
#     new controller address only (controller.keys from=, AllowUsers, firewall rule AIDevVM-Chasebot-SSH).
#   - Records the network in host.json ("pool_net"); host.py refuses to start a VM unless all of it is in place.
#
# Run in an elevated PowerShell, from the repository's deploy\devvm folder:
#   .\Set-PoolNetwork.ps1 -ControllerAddress <controller-lan-ip>
#   .\Set-PoolNetwork.ps1 -Remove           # removes the pool adapter, rule and host.json entry (backups are kept)
# Copy host.py and main.tf to C:\ProgramData\AIDevVM first (this script restarts the worker).
[CmdletBinding()]
param(
    [ValidatePattern('^\d{1,3}(\.\d{1,3}){3}$')] [string] $ControllerAddress,
    [ValidatePattern('^\d{1,3}(\.\d{1,3}){3}$')] [string] $HostAddress = '10.231.0.1',
    [ValidatePattern('^\d{1,3}(\.\d{1,3}){3}$')] [string] $GuestBase = '10.231.0.10',
    [ValidateRange(16, 29)] [int] $Prefix = 24,
    [string] $Alias = 'AIDevVM-Pool',
    [string] $Rule = 'AIDevVM-Pool-Isolation',
    [string] $VirtualBox = 'C:\Program Files\Oracle\VirtualBox',
    [switch] $Remove
)
$ErrorActionPreference = 'Stop'
$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run this script in an elevated PowerShell.' }
$app = Join-Path $env:ProgramData 'AIDevVM'
$hostJson = Join-Path $app 'host.json'
$keys = Join-Path $app 'controller.keys'
$sshConfig = Join-Path $env:ProgramData 'ssh\sshd_config'
$sshd = Join-Path $env:WINDIR 'System32\OpenSSH\sshd.exe'
$vbm = Join-Path $VirtualBox 'VBoxManage.exe'
$ts = Get-Date -Format yyyyMMdd-HHmmss
foreach ($f in $hostJson, $keys, $sshConfig) { Copy-Item -LiteralPath $f -Destination "$f.bak-$ts" }
Write-Output "Backups: *.bak-$ts"
$config = Get-Content -LiteralPath $hostJson -Raw | ConvertFrom-Json
function Invoke-VBox { $out = & $vbm @args 2>&1; if ($LASTEXITCODE) { throw "VBoxManage $($args -join ' ') failed: $out" }; $out }
function Save-HostJson { $config | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $hostJson -Encoding ASCII }

if ($Remove) {
    Stop-ScheduledTask -TaskName AIDevVM-Worker -ErrorAction SilentlyContinue
    Get-NetFirewallRule -Name $Rule -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    if ($config.pool_net) {
        # Only the adapter this script created and recorded, never any other.
        & $vbm hostonlyif remove $config.pool_net.adapter 2>&1 | Out-Null
        $config.PSObject.Properties.Remove('pool_net'); Save-HostJson
    }
    Start-ScheduledTask -TaskName AIDevVM-Worker -ErrorAction SilentlyContinue
    Write-Output 'Pool network removed. host.py now refuses to start VMs until it is set up again.'
    return
}
if (!$ControllerAddress) { throw 'Provide -ControllerAddress (the control-plane host''s LAN address).' }
if ((Get-NetAdapter -Name $Alias -ErrorAction SilentlyContinue) -and !$config.pool_net) { throw "An adapter named $Alias exists but host.json has no pool_net; resolve it by hand." }

# Guest addresses: 16 slots after GuestBase, all inside the host's subnet, none equal to the host.
function ConvertTo-Number([string] $a) { $b = ([Net.IPAddress]::Parse($a)).GetAddressBytes(); [uint64]$b[0] * 16777216 + [uint64]$b[1] * 65536 + [uint64]$b[2] * 256 + [uint64]$b[3] }
function ConvertTo-Address([uint64] $n) { '{0}.{1}.{2}.{3}' -f ([math]::Floor($n / 16777216) % 256), ([math]::Floor($n / 65536) % 256), ([math]::Floor($n / 256) % 256), ($n % 256) }
$mask = [uint64]([math]::Pow(2, 32) - [math]::Pow(2, 32 - $Prefix))
$h = ConvertTo-Number $HostAddress; $g = ConvertTo-Number $GuestBase
$guests = 0..15 | ForEach-Object { ConvertTo-Address ($g + $_) }
foreach ($a in $guests) { $n = ConvertTo-Number $a; if (($n -band $mask) -ne ($h -band $mask) -or $n -eq $h) { throw "Guest address $a is outside $HostAddress/$Prefix or equals the host" } }
if (Get-NetIPAddress -IPAddress $HostAddress -ErrorAction SilentlyContinue | Where-Object InterfaceAlias -ne $Alias) { throw "$HostAddress is already used by another interface" }
$netmask = ConvertTo-Address $mask

# 1. The adapter: create it once; afterwards reuse the recorded one.
if ($config.pool_net) {
    $adapter = $config.pool_net.adapter
} else {
    $before = @(Get-NetAdapter -IncludeHidden | Select-Object -ExpandProperty InterfaceGuid)
    $made = Invoke-VBox hostonlyif create
    if ("$made" -notmatch "Interface '([^']+)' was successfully created") { throw "Unexpected VBoxManage output: $made" }
    $adapter = $Matches[1]
    $new = Get-NetAdapter -IncludeHidden | Where-Object { $before -notcontains $_.InterfaceGuid -and $_.InterfaceDescription -eq $adapter }
    if (@($new).Count -ne 1) { throw "Could not identify the new Windows adapter for $adapter" }
    Rename-NetAdapter -Name $new.Name -NewName $Alias
}
Invoke-VBox hostonlyif ipconfig $adapter --ip $HostAddress --netmask $netmask | Out-Null
& $vbm dhcpserver remove --interface=$adapter 2>&1 | Out-Null  # absent is fine
foreach ($binding in 'ms_tcpip6', 'ms_server', 'ms_msclient', 'ms_lltdio', 'ms_rspndr') { Disable-NetAdapterBinding -Name $Alias -ComponentID $binding -ErrorAction SilentlyContinue }
Get-NetIPInterface -InterfaceAlias $Alias | Set-NetIPInterface -Forwarding Disabled
if (!(Get-NetIPAddress -InterfaceAlias $Alias -AddressFamily IPv4 | Where-Object IPAddress -eq $HostAddress)) { throw "$Alias does not hold $HostAddress after configuration" }

# 2. The isolation rule: block everything guests open towards this PC, on this adapter only.
Get-NetFirewallRule -Name $Rule -ErrorAction SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule -Name $Rule -DisplayName 'AIDevVM pool: guests may not connect to this PC' -Group 'AIDevVM pool' `
    -Direction Inbound -Action Block -InterfaceAlias $Alias -Protocol Any -Profile Any | Out-Null

# 3. Record it for host.py.
$net = [ordered]@{ adapter = $adapter; alias = $Alias; rule = $Rule; host_ip = $HostAddress; prefix = $Prefix; guest_base = $GuestBase }
$config | Add-Member -NotePropertyName pool_net -NotePropertyValue ([pscustomobject]$net) -Force
Save-HostJson

# 4. The restricted SSH entry point: the new controller only, and forwarding only to the guests' SSH ports.
$keyLines = Get-Content -LiteralPath $keys
if (@($keyLines | Where-Object { $_ -match '^from="[^"]*",' }).Count -ne @($keyLines | Where-Object { $_.Trim() }).Count) { throw "$keys has an entry without from=; fix it by hand" }
$keyLines -replace '^from="[^"]*",', ('from="{0}",' -f $ControllerAddress) | Set-Content -LiteralPath $keys -Encoding ASCII
$permit = ($guests | ForEach-Object { "${_}:22" }) -join ' '
$lines = Get-Content -LiteralPath $sshConfig
if (@($lines | Where-Object { $_ -match '^PermitOpen ' }).Count -ne 1 -or @($lines | Where-Object { $_ -match '^AllowUsers ' }).Count -ne 1) { throw "$sshConfig needs exactly one PermitOpen and one AllowUsers line" }
$lines = $lines -replace '^PermitOpen .*', "PermitOpen $permit" -replace '^AllowUsers .*', "AllowUsers aidevvm@$ControllerAddress"
$lines | Set-Content -LiteralPath $sshConfig -Encoding ASCII
& $sshd -t -f $sshConfig; if ($LASTEXITCODE) { throw "sshd config test failed; restore $sshConfig.bak-$ts" }
Set-NetFirewallRule -Name 'AIDevVM-Chasebot-SSH' -RemoteAddress $ControllerAddress
Restart-Service sshd
Stop-ScheduledTask -TaskName AIDevVM-Worker -ErrorAction SilentlyContinue
Start-ScheduledTask -TaskName AIDevVM-Worker

# 5. Show the result.
Get-NetIPAddress -InterfaceAlias $Alias -AddressFamily IPv4 | Select-Object InterfaceAlias, IPAddress, PrefixLength | Format-Table -AutoSize
Get-NetIPInterface -InterfaceAlias $Alias | Select-Object InterfaceAlias, AddressFamily, Forwarding | Format-Table -AutoSize
Get-NetFirewallRule -Name $Rule | Select-Object Name, Enabled, Direction, Action | Format-Table -AutoSize
Select-String -Path $sshConfig -Pattern '^(AllowUsers|PermitOpen) ' | ForEach-Object { $_.Line.Substring(0, [Math]::Min(80, $_.Line.Length)) }
(Get-NetFirewallRule -Name 'AIDevVM-Chasebot-SSH' | Get-NetFirewallAddressFilter).RemoteAddress
Write-Output "Pool network ready on $Alias ($HostAddress/$Prefix). Prove it with egress_acceptance.py from the controller."

# Isolate the development-VM pool on its own host-only network, leaving every other VirtualBox VM untouched.
#
#   - Creates ONE new VirtualBox host-only adapter for the pool (existing adapters are never modified), renames its
#     Windows connection to -Alias and gives the host -HostAddress. On that adapter only: IPv6, file/printer sharing,
#     discovery and NetBIOS are off; IP forwarding and weak-host send/receive are disabled; VirtualBox's DHCP server
#     for it is removed (guests get static addresses).
#   - Firewall, on that adapter only:
#       * inbound: block every protocol from every address (a guest cannot open any connection to this PC);
#       * outbound: block UDP, ICMPv4, ICMPv6 and every TCP port except 22 (this PC sends nothing to guests but the
#         SSH management connection, so a root guest cannot answer LLMNR/mDNS/NetBIOS/SSDP/WPAD lookups).
#     Windows does not route between interfaces, so guests reach nothing else either (not the LAN, the router, the
#     internet, DNS or Pantry Bot). Guests get their only egress from the controller, through an SSH reverse tunnel
#     inside the controller's own management connection.
#   - Removes the old pool-wide rules of Set-EgressFirewall.ps1 (group "AIDevVM egress"), which also hit personal VMs.
#   - Points the restricted OpenSSH entry point at the guests' static addresses (PermitOpen <guest>:22) and at the
#     new controller address only (controller.keys from=, AllowUsers, firewall rule AIDevVM-Chasebot-SSH). All of it
#     is validated before anything is written.
#   - Records the network in host.json ("pool_net"); host.py refuses to start a VM unless all of it is in place.
#
# Run in an elevated PowerShell, from the repository's deploy\devvm folder:
#   .\Set-PoolNetwork.ps1 -ControllerAddress <controller-lan-ip>
#   .\Set-PoolNetwork.ps1 -Remove   # removes the pool adapter, then its rules and the host.json entry. It does NOT
#                                   # restore sshd_config / controller.keys: use the *.bak-<timestamp> copies.
# Copy host.py and main.tf to C:\ProgramData\AIDevVM first (this script restarts the worker). Re-run it after any
# Install-Windows.ps1 run, which writes the old loopback PermitOpen.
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
$config = Get-Content -LiteralPath $hostJson -Raw | ConvertFrom-Json
# Rule names: host.py checks exactly these (see PREFLIGHT there).
$rules = [ordered]@{
    "$Rule"           = @{ Direction = 'Inbound';  Protocol = 'Any' }
    "$Rule-Out-UDP"   = @{ Direction = 'Outbound'; Protocol = 'UDP' }
    "$Rule-Out-ICMP4" = @{ Direction = 'Outbound'; Protocol = 'ICMPv4' }
    "$Rule-Out-ICMP6" = @{ Direction = 'Outbound'; Protocol = 'ICMPv6' }
    "$Rule-Out-TCP"   = @{ Direction = 'Outbound'; Protocol = 'TCP'; RemotePort = @('1-21', '23-65535') }
}

# Native programs write progress to stderr; under 'Stop' Windows PowerShell 5.1 would turn that into an error.
function Invoke-Native {
    param([string] $Exe, [string[]] $Arguments, [switch] $AllowFailure)
    $out = & { $ErrorActionPreference = 'Continue'; & $Exe @Arguments 2>&1 } | ForEach-Object { "$_" }
    if ($LASTEXITCODE -and !$AllowFailure) { throw "$(Split-Path $Exe -Leaf) $($Arguments -join ' ') failed ($LASTEXITCODE): $($out -join ' ')" }
    $out -join "`n"
}
function Save-HostJson { $config | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $hostJson -Encoding ASCII }
function Set-BlockRule([string] $Name, [hashtable] $Spec) {
    $p = @{ Action = 'Block'; Profile = 'Any'; InterfaceAlias = $Alias; Protocol = $Spec.Protocol; Enabled = 'True' }
    if ($Spec.RemotePort) { $p.RemotePort = $Spec.RemotePort }
    if (Get-NetFirewallRule -Name $Name -ErrorAction SilentlyContinue) {
        # Updated in place: there is never a moment without the rule.
        Set-NetFirewallRule -Name $Name @p -Direction $Spec.Direction
    } else {
        New-NetFirewallRule -Name $Name -DisplayName "AIDevVM pool: $Name" -Group 'AIDevVM pool' -Direction $Spec.Direction @p | Out-Null
    }
}

if ($Remove) {
    $leases = Join-Path $config.root 'leases'
    if ((Test-Path -LiteralPath $leases) -and (Get-ChildItem -LiteralPath $leases -Directory)) { throw 'Destroy the managed leases first (devvm list / destroy); pool VMs may still be attached.' }
    foreach ($f in $hostJson) { Copy-Item -LiteralPath $f -Destination "$f.bak-$ts" }
    Stop-ScheduledTask -TaskName AIDevVM-Worker -ErrorAction SilentlyContinue
    try {
    if ($config.pool_net) {
        # Only the adapter this script created and recorded, never any other. The adapter goes first: its rules stay
        # until it is gone, so a failed removal never leaves a live, unfiltered pool adapter.
        Invoke-Native $vbm @('hostonlyif', 'remove', $config.pool_net.adapter) | Out-Null
        if (Get-NetAdapter -IncludeHidden | Where-Object InterfaceDescription -eq $config.pool_net.adapter) { throw "Adapter $($config.pool_net.adapter) is still present; rules kept" }
        $config.PSObject.Properties.Remove('pool_net'); Save-HostJson
    }
    foreach ($name in $rules.Keys) { Get-NetFirewallRule -Name $name -ErrorAction SilentlyContinue | Remove-NetFirewallRule }
    } finally { Start-ScheduledTask -TaskName AIDevVM-Worker -ErrorAction SilentlyContinue }
    Write-Output 'Pool network removed. host.py now refuses to start VMs until it is set up again.'
    return
}

# ---- Validate everything before changing anything.
if (!$ControllerAddress) { throw 'Provide -ControllerAddress (the control-plane host''s LAN address).' }
if (!([Net.IPAddress]::TryParse($ControllerAddress, [ref]$null))) { throw "Not an IPv4 address: $ControllerAddress" }
if (!(Get-NetFirewallRule -Name 'AIDevVM-Chasebot-SSH' -ErrorAction SilentlyContinue)) { throw 'Firewall rule AIDevVM-Chasebot-SSH is missing (run Install-Windows.ps1 first)' }
if ((Get-NetAdapter -Name $Alias -ErrorAction SilentlyContinue) -and !$config.pool_net) { throw "An adapter named $Alias exists but host.json has no pool_net; resolve it by hand." }
function ConvertTo-Number([string] $a) { $b = ([Net.IPAddress]::Parse($a)).GetAddressBytes(); [uint64]$b[0] * 16777216 + [uint64]$b[1] * 65536 + [uint64]$b[2] * 256 + [uint64]$b[3] }
function ConvertTo-Address([uint64] $n) { '{0}.{1}.{2}.{3}' -f ([math]::Floor($n / 16777216) % 256), ([math]::Floor($n / 65536) % 256), ([math]::Floor($n / 256) % 256), ($n % 256) }
$mask = [uint64]([math]::Pow(2, 32) - [math]::Pow(2, 32 - $Prefix))
$h = ConvertTo-Number $HostAddress; $g = ConvertTo-Number $GuestBase
$guests = 0..15 | ForEach-Object { ConvertTo-Address ($g + $_) }
foreach ($a in $guests) { $n = ConvertTo-Number $a; if (($n -band $mask) -ne ($h -band $mask) -or $n -eq $h) { throw "Guest address $a is outside $HostAddress/$Prefix or equals the host" } }
# No other interface may hold an address in, or a prefix overlapping, the pool subnet.
foreach ($other in Get-NetIPAddress -AddressFamily IPv4 | Where-Object InterfaceAlias -ne $Alias) {
    $o = ConvertTo-Number $other.IPAddress
    $m = [uint64]([math]::Pow(2, 32) - [math]::Pow(2, 32 - [math]::Max(1, [int]$other.PrefixLength)))
    $common = if ([int]$other.PrefixLength -lt $Prefix) { $m } else { $mask }
    if (($o -band $common) -eq ($h -band $common)) { throw "Interface $($other.InterfaceAlias) ($($other.IPAddress)/$($other.PrefixLength)) overlaps $HostAddress/$Prefix; choose another -HostAddress/-GuestBase" }
}
$netmask = ConvertTo-Address $mask
# The SSH entry point, prepared and tested in temporary files first.
$keyLines = @(Get-Content -LiteralPath $keys | Where-Object { $_.Trim() })
if (@($keyLines | Where-Object { $_ -notmatch '^from="[^"]*",' }).Count) { throw "$keys has an entry without from=; fix it by hand" }
$newKeys = $keyLines -replace '^from="[^"]*",', ('from="{0}",' -f $ControllerAddress)
$lines = Get-Content -LiteralPath $sshConfig
if (@($lines | Where-Object { $_ -match '^PermitOpen ' }).Count -ne 1 -or @($lines | Where-Object { $_ -match '^AllowUsers ' }).Count -ne 1) { throw "$sshConfig needs exactly one PermitOpen and one AllowUsers line" }
$permit = ($guests | ForEach-Object { "${_}:22" }) -join ' '
$newSsh = $lines -replace '^PermitOpen .*', "PermitOpen $permit" -replace '^AllowUsers .*', "AllowUsers aidevvm@$ControllerAddress"
$tempSsh = "$sshConfig.new-$ts"
$newSsh | Set-Content -LiteralPath $tempSsh -Encoding ASCII
Invoke-Native $sshd @('-t', '-f', $tempSsh) | Out-Null

# ---- Apply.
foreach ($f in $hostJson, $keys, $sshConfig) { Copy-Item -LiteralPath $f -Destination "$f.bak-$ts" }
Write-Output "Backups: *.bak-$ts"
Get-NetFirewallRule -Group 'AIDevVM egress' -ErrorAction SilentlyContinue | Remove-NetFirewallRule

# 1. The adapter: create it once; afterwards reuse the recorded one.
if ($config.pool_net) {
    $adapter = $config.pool_net.adapter
} else {
    $before = @(Get-NetAdapter -IncludeHidden | Select-Object -ExpandProperty InterfaceGuid)
    $made = Invoke-Native $vbm @('hostonlyif', 'create')
    if ($made -notmatch "Interface '([^']+)' was successfully created") { throw "Unexpected VBoxManage output: $made" }
    $adapter = $Matches[1]
    $new = Get-NetAdapter -IncludeHidden | Where-Object { $before -notcontains $_.InterfaceGuid -and $_.InterfaceDescription -eq $adapter }
    if (@($new).Count -ne 1) { throw "Could not identify the new Windows adapter for $adapter" }
    Rename-NetAdapter -Name $new.Name -NewName $Alias
    # Record it at once, so a failure below never leaves an unknown adapter behind.
    $config | Add-Member -NotePropertyName pool_net -NotePropertyValue ([pscustomobject]@{ adapter = $adapter; alias = $Alias }) -Force
    Save-HostJson
}
# 2. Firewall first, then addressing: the adapter is never addressed without its rules.
foreach ($name in $rules.Keys) { Set-BlockRule $name $rules[$name] }
Invoke-Native $vbm @('hostonlyif', 'ipconfig', $adapter, '--ip', $HostAddress, '--netmask', $netmask) | Out-Null
Invoke-Native $vbm @('dhcpserver', 'remove', "--interface=$adapter") -AllowFailure | Out-Null  # absent is fine
foreach ($binding in 'ms_tcpip6', 'ms_server', 'ms_msclient', 'ms_lltdio', 'ms_rspndr') { Disable-NetAdapterBinding -Name $Alias -ComponentID $binding -ErrorAction SilentlyContinue }
if ((Get-NetAdapterBinding -Name $Alias -ComponentID ms_tcpip6).Enabled) { throw "IPv6 is still bound to $Alias" }
Get-NetIPInterface -InterfaceAlias $Alias | Set-NetIPInterface -Forwarding Disabled -WeakHostSend Disabled -WeakHostReceive Disabled
$guid = (Get-NetAdapter -Name $Alias).InterfaceGuid
$nic = Get-CimInstance Win32_NetworkAdapterConfiguration -Filter "SettingID='$guid'"
if ($nic.TcpipNetbiosOptions -ne 2) { $r = Invoke-CimMethod -InputObject $nic -MethodName SetTcpipNetbios -Arguments @{ TcpipNetbiosOptions = [uint32]2 }; if ($r.ReturnValue -notin 0, 1) { throw "Could not disable NetBIOS on $Alias ($($r.ReturnValue))" } }
if (!(Get-NetIPAddress -InterfaceAlias $Alias -AddressFamily IPv4 | Where-Object IPAddress -eq $HostAddress)) { throw "$Alias does not hold $HostAddress after configuration" }

# 3. Record it for host.py.
$net = [ordered]@{ adapter = $adapter; alias = $Alias; rule = $Rule; host_ip = $HostAddress; prefix = $Prefix; guest_base = $GuestBase }
$config | Add-Member -NotePropertyName pool_net -NotePropertyValue ([pscustomobject]$net) -Force
Save-HostJson

# 4. The restricted SSH entry point (already tested above).
$newKeys | Set-Content -LiteralPath $keys -Encoding ASCII
Move-Item -LiteralPath $tempSsh -Destination $sshConfig -Force
Set-NetFirewallRule -Name 'AIDevVM-Chasebot-SSH' -RemoteAddress $ControllerAddress
# Restart whichever listener serves port 2224: the Windows service, or Install-Windows.ps1's startup-task fallback.
$sshTask = Get-ScheduledTask -TaskName 'AIDevVM-OpenSSH' -ErrorAction SilentlyContinue
if ((Get-Service sshd).Status -eq 'Running' -or !$sshTask -or $sshTask.State -eq 'Disabled') { Restart-Service sshd }
else { Stop-ScheduledTask -TaskName 'AIDevVM-OpenSSH'; Start-ScheduledTask -TaskName 'AIDevVM-OpenSSH' }
Stop-ScheduledTask -TaskName AIDevVM-Worker -ErrorAction SilentlyContinue
Start-ScheduledTask -TaskName AIDevVM-Worker

# 5. Show the result.
Get-NetIPAddress -InterfaceAlias $Alias -AddressFamily IPv4 | Select-Object InterfaceAlias, IPAddress, PrefixLength | Format-Table -AutoSize
Get-NetIPInterface -InterfaceAlias $Alias | Select-Object InterfaceAlias, AddressFamily, Forwarding, WeakHostSend, WeakHostReceive | Format-Table -AutoSize
Get-NetFirewallRule -Group 'AIDevVM pool' | Select-Object Name, Enabled, Direction, Action | Format-Table -AutoSize
Select-String -Path $sshConfig -Pattern '^(AllowUsers|PermitOpen) ' | ForEach-Object { $_.Line.Substring(0, [Math]::Min(80, $_.Line.Length)) }
(Get-NetFirewallRule -Name 'AIDevVM-Chasebot-SSH' | Get-NetFirewallAddressFilter).RemoteAddress
Write-Output "Pool network ready on $Alias ($HostAddress/$Prefix). Prove it with egress_acceptance.py from the controller."

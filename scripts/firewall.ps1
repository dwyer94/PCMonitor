<#
.SYNOPSIS
    Creates, removes or inspects the one Windows Firewall rule PCMonitor needs.

.DESCRIPTION
    The backend binds 0.0.0.0 so a phone on the LAN can reach /m. Windows will
    not let that through on its own, and the way most people fix that is to
    click "Allow" on the popup Windows raises - which, on the default settings,
    ticks *both* the Private and Public profiles and scopes the rule to Any
    remote address. This script exists so that does not happen.

    Two things narrow it, in order of how much they matter:

      * Private profile only. On a Public network - a hotel, an airport, a
        phone hotspot someone else owns - this machine must not be answering
        telemetry queries at all.
      * TCP, one port, inbound only.

    RemoteAddress is deliberately Any rather than LocalSubnet, which is the
    obvious tightening and is wrong here. LocalSubnet means "the subnet of the
    interface the packet arrived on", and this machine's Tailscale interface is
    a /32 - so LocalSubnet resolves to this host alone there and admits no
    Tailscale peer at all. The brief plans off-network access over Tailscale;
    scoping to LocalSubnet would make that silently not work, months later,
    with a non-obvious cause. Note also that any VPN adapter categorised
    Private is inside this rule's scope, and NordLynx on this machine is.

    None of that replaces the token, which is the control that actually decides
    who gets data. It is the layer that means a mistake with the token is not
    immediately a mistake on every network this machine ever joins. The brief's
    rule stands regardless: never port-forward this.

.PARAMETER Action
    Status (default), Add or Remove.

.PARAMETER Port
    Defaults to 8088, matching PCMON_PORT.

.EXAMPLE
    # Inspect. Needs no elevation.
    powershell -ExecutionPolicy Bypass -File scripts\firewall.ps1

.EXAMPLE
    # Create the rule. Must be run from an elevated PowerShell.
    powershell -ExecutionPolicy Bypass -File scripts\firewall.ps1 -Action Add
#>

[CmdletBinding()]
param(
    [ValidateSet('Status', 'Add', 'Remove')]
    [string]$Action = 'Status',

    [int]$Port = 8088
)

$ErrorActionPreference = 'Stop'
# Matches the rule already on this machine, so Status reports on the real one
# rather than reporting "not found" beside a rule that plainly exists.
$RuleName = 'PCMonitor'

function Test-Elevated {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    (New-Object Security.Principal.WindowsPrincipal $identity).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Show-Status {
    $rule = Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue
    if (-not $rule) {
        Write-Host "No rule named '$RuleName'. The phone cannot reach this machine." -ForegroundColor Yellow
        Write-Host "Create it with:  scripts\firewall.ps1 -Action Add   (elevated)"
        return
    }
    foreach ($r in $rule) {
        $filter  = $r | Get-NetFirewallPortFilter
        $address = $r | Get-NetFirewallAddressFilter
        Write-Host "Rule    : $($r.DisplayName)"
        Write-Host "Enabled : $($r.Enabled)   Action: $($r.Action)   Direction: $($r.Direction)"
        Write-Host "Profile : $($r.Profile)"
        Write-Host "Port    : $($filter.Protocol)/$($filter.LocalPort)"
        Write-Host "Remote  : $($address.RemoteAddress)"
    }

    # Anything else that already opens this port makes the narrow rule above
    # decorative, and a stray "Allow" click from months ago is exactly the sort
    # of thing nobody remembers doing.
    $others = Get-NetFirewallRule -Direction Inbound -Action Allow -Enabled True -ErrorAction SilentlyContinue |
        Where-Object { $_.DisplayName -ne $RuleName } |
        Where-Object {
            $p = $_ | Get-NetFirewallPortFilter -ErrorAction SilentlyContinue
            $p -and $p.Protocol -eq 'TCP' -and ($p.LocalPort -contains "$Port" -or $p.LocalPort -eq 'Any')
        } |
        Where-Object { $_.Profile -match 'Public|Any' } |
        # A rule naming a specific program admits only that program, so it
        # cannot expose this backend however wide its port and profile look.
        # Without this, Spotify's own inbound rule on 8088 is reported as a
        # finding - which teaches the reader to ignore this section.
        Where-Object {
            $a = $_ | Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue
            -not $a -or $a.Program -eq 'Any'
        }

    if ($others) {
        Write-Host ''
        Write-Host "Other enabled inbound rules also cover TCP/$Port on a Public profile:" -ForegroundColor Yellow
        $others | Select-Object -First 10 DisplayName, Profile | Format-Table -AutoSize
        Write-Host "The narrow rule above does not undo those." -ForegroundColor Yellow
    }
}

switch ($Action) {
    'Status' { Show-Status }

    'Add' {
        if (-not (Test-Elevated)) {
            throw "Adding a firewall rule needs an elevated PowerShell. Right-click > Run as administrator, then re-run this."
        }
        if (Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue) {
            Write-Host "The rule already exists; removing and recreating it so its scope is exactly what this script says."
            Remove-NetFirewallRule -DisplayName $RuleName
        }
        New-NetFirewallRule `
            -DisplayName $RuleName `
                    -Description "PCMonitor backend. Inbound, Private profile only. Token auth is enforced by the application." `
            -Direction Inbound `
            -Action Allow `
            -Protocol TCP `
            -LocalPort $Port `
            -Profile Private `
            -Enabled True | Out-Null
        Write-Host "Created '$RuleName' for TCP/$Port, inbound, Private profile." -ForegroundColor Green
        Write-Host "Any Private-categorised adapter is in scope, VPN adapters included." -ForegroundColor Yellow
        Write-Host ''
        Show-Status
    }

    'Remove' {
        if (-not (Test-Elevated)) {
            throw "Removing a firewall rule needs an elevated PowerShell."
        }
        if (-not (Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue)) {
            Write-Host "Nothing to remove - no rule named '$RuleName'."
            return
        }
        Remove-NetFirewallRule -DisplayName $RuleName
        Write-Host "Removed '$RuleName'." -ForegroundColor Green
    }
}

import { isIPv4 } from "node:net";
import { DriverError } from "./types";

/**
 * The scripts that set up a server's extra public IPv4 addresses inside it. They run as root or
 * SYSTEM through the QEMU guest agent. Each makes the guest hold exactly the wanted extra addresses,
 * may run any number of times, and only ever removes addresses INRENT itself added. The primary
 * address, the routes and the network configuration files are never touched.
 *
 * The addresses are the only values put into the scripts, and only after a strict IPv4 check.
 */
function checked(addresses: string[]): string[] {
  for (const a of addresses)
    if (!isIPv4(a) || !/^[0-9.]+$/.test(a)) throw new DriverError(`"${a}" is not an IPv4 address.`, false);
  return [...new Set(addresses)];
}

/**
 * Installed on Linux servers as /usr/local/sbin/inrent-extra-ips; runs at boot and every minute
 * (systemd-networkd drops addresses it did not add when it restarts).
 *
 * The primary address stays the default source: Linux picks the address in the gateway's subnet
 * (a /32 never is), or else the first one added, so nothing is added before the primary is there.
 * Not "scope link", which would guarantee it too: Linux lists those addresses first, so programs
 * that ask for the card's address would get an extra one.
 */
const LINUX_SYNC = String.raw`#!/bin/sh
# Installed by INRENT. Keeps this server's extra public IPv4 addresses on its network interface.
# The addresses are in /etc/inrent/extra-ips, which INRENT writes: change them in the INRENT console.
set -u
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
LC_ALL=C
export LC_ALL
LIST=/etc/inrent/extra-ips
# What this script added, as "address interface". In /run: both are gone after a restart.
RUN=/run/inrent
STATE=$RUN/extra-ips

command -v ip >/dev/null 2>&1 || exit 0
mkdir -p "$RUN" || exit 1
exec 9>"$RUN/lock" || exit 1
if command -v flock >/dev/null 2>&1; then flock -w 30 9 || exit 1; fi

want=
if [ -r "$LIST" ]; then
  while read -r ip rest || [ -n "$ip" ]; do
    case $ip in '' | *[!0-9.]*) continue ;; esac
    want="$want $ip"
  done <"$LIST"
fi

# The network card with the default route (never a VPN tunnel: those are not Ethernet, type 1).
card=
for dev in $(ip -4 route show default 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p'); do
  if [ "$(cat "/sys/class/net/$dev/type" 2>/dev/null)" = 1 ]; then
    card=$dev
    break
  fi
done

# Only behind the primary address: with none there yet, the next run adds them.
other=
if [ -n "$card" ]; then
  for ip in $(ip -4 -o addr show dev "$card" scope global | sed -n 's/.* inet \([0-9.]*\).*/\1/p'); do
    case " $want " in *" $ip "*) ;; *) other=$ip ;; esac
  done
fi

failed=0
ours=
if [ -r "$STATE" ]; then
  while read -r ip dev rest; do
    case $ip in '' | *[!0-9.]*) continue ;; esac
    [ -n "$dev" ] || continue
    line=$(ip -4 -o addr show dev "$dev" to "$ip/32" 2>/dev/null)
    # Only an address as this script adds it; one that is gone is simply forgotten.
    case $line in *" inet $ip/32 "*) ;; *) continue ;; esac
    case " $want " in
      *" $ip "*) ours="$ours $ip@$dev" ;;
      *) ip -4 addr del "$ip/32" dev "$dev" || { failed=1; ours="$ours $ip@$dev"; } ;;
    esac
  done <"$STATE"
fi

add=
if [ -n "$other" ]; then
  for ip in $want; do
    # Already there, from this script or set up by hand: leave it as it is.
    [ -z "$(ip -4 -o addr show to "$ip/32" 2>/dev/null)" ] || continue
    add="$add $ip"
    ours="$ours $ip@$card"
  done
fi

# Written before anything is added, so an address this script added is never forgotten.
for entry in $ours; do
  echo "$(echo "$entry" | sed 's/@/ /')"
done >"$STATE.new" && mv -f "$STATE.new" "$STATE" || exit 1

for ip in $add; do
  ip -4 addr add "$ip/32" dev "$card" || failed=1
done
exit $failed
`;

const LINUX_SERVICE = `[Unit]
Description=INRENT extra public IPv4 addresses
# No Wants=network-online.target: the timer would start it again every minute.
After=network.target network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/inrent-extra-ips
TimeoutStartSec=60
LogLevelMax=warning

[Install]
WantedBy=multi-user.target
`;

const LINUX_TIMER = `[Unit]
Description=Keep INRENT extra public IPv4 addresses in place

[Timer]
OnBootSec=1min
OnUnitInactiveSec=1min
AccuracySec=10s

[Install]
WantedBy=timers.target
`;

/** A script for /bin/sh (on its standard input). Exit code 0: the server holds exactly `addresses`. */
export function linuxGuestScript(addresses: string[]): string {
  const want = checked(addresses);
  // In braces: the shell reads all of it before it runs any of it.
  return `{
set -u
umask 022
cd /
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
LC_ALL=C
export LC_ALL
WANT='${want.join(" ")}'
BIN=/usr/local/sbin/inrent-extra-ips
LIST=/etc/inrent/extra-ips
UNITS=/etc/systemd/system
fail() { echo "$*" >&2; exit 1; }
# Writes its input to the file $1 with mode $2, whole or not at all.
put() { cat >"$1.inrent-new" && chmod "$2" "$1.inrent-new" && mv -f "$1.inrent-new" "$1" || fail "Could not write $1."; }

# No extra addresses, and there never were any: leave the server alone.
if [ -z "$WANT" ] && [ ! -e "$BIN" ] && [ ! -e "$LIST" ]; then exit 0; fi
command -v ip >/dev/null 2>&1 || fail "The ip command (iproute2) is not installed."
mkdir -p /etc/inrent /usr/local/sbin || fail "Could not create /etc/inrent."

put "$BIN" 755 <<'INRENT_SCRIPT'
${LINUX_SYNC}INRENT_SCRIPT
for ip in $WANT; do echo "$ip"; done | put "$LIST" 644 || exit 1
"$BIN" </dev/null || fail "Could not change the addresses of the network interface."

if [ -z "$WANT" ]; then
  if [ -d /run/systemd/system ]; then
    systemctl disable --now inrent-extra-ips.timer inrent-extra-ips.service >/dev/null 2>&1
  fi
  rm -f "$UNITS/inrent-extra-ips.timer" "$UNITS/inrent-extra-ips.service" "$BIN" "$LIST" /run/inrent/extra-ips
  rmdir /etc/inrent 2>/dev/null
  if [ -d /run/systemd/system ]; then systemctl daemon-reload >/dev/null 2>&1; fi
  exit 0
fi

for ip in $WANT; do
  [ -n "$(ip -4 -o addr show to "$ip/32" 2>/dev/null)" ] || fail "No network card with a default route was found."
done
[ -d /run/systemd/system ] || fail "The addresses work now, but systemd is not running, so they are gone after a restart."
put "$UNITS/inrent-extra-ips.service" 644 <<'INRENT_SERVICE'
${LINUX_SERVICE}INRENT_SERVICE
put "$UNITS/inrent-extra-ips.timer" 644 <<'INRENT_TIMER'
${LINUX_TIMER}INRENT_TIMER
systemctl daemon-reload >/dev/null 2>&1 &&
  systemctl enable inrent-extra-ips.service inrent-extra-ips.timer >/dev/null 2>&1 &&
  systemctl start inrent-extra-ips.timer >/dev/null 2>&1 ||
  fail "The addresses work now, but their systemd service could not be enabled, so they are gone after a restart."
exit 0
}
`;
}

/**
 * A script for Windows PowerShell 5.1 (Windows Server 2022). Addresses added with New-NetIPAddress
 * stay after a restart. Exit code 0: the server holds exactly `addresses`.
 *
 * SkipAsSource keeps the primary address the default source. The state file is only trusted as far
 * as that: an address is removed only when it looks like one INRENT added (/32, SkipAsSource).
 */
export function windowsGuestScript(addresses: string[]): string {
  const want = checked(addresses)
    .map((a) => `'${a}'`)
    .join(", ");
  return String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$want = @(@WANT@)
$dir = 'C:\ProgramData\INRENT'
$state = 'C:\ProgramData\INRENT\extra-ips.txt'

function Get-Address($ip) {
  @(Get-NetIPAddress -AddressFamily IPv4 -PolicyStore ActiveStore -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -eq $ip })
}
function Test-Added($a) { $a.PrefixLength -eq 32 -and $a.SkipAsSource }
function Save-State($list) {
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  Set-Content -LiteralPath $state -Value @($list | Select-Object -Unique) -Encoding Ascii
}

try {
  # What INRENT added before.
  $ours = @()
  if (Test-Path -LiteralPath $state) {
    $ours = @(Get-Content -LiteralPath $state | ForEach-Object { "$_".Trim() } | Where-Object { $_ -match '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' })
  }
  # No extra addresses, and there never were any: leave the server alone.
  if ($want.Count -eq 0 -and $ours.Count -eq 0) { exit 0 }

  foreach ($ip in @($ours | Where-Object { $want -notcontains $_ })) {
    foreach ($a in @(Get-Address $ip)) {
      if (Test-Added $a) { Remove-NetIPAddress -IPAddress $ip -InterfaceIndex $a.InterfaceIndex -Confirm:$false }
    }
  }
  $ours = @($ours | Where-Object { $want -contains $_ })

  # An address Windows refused as a duplicate (its last server had only just let go of it) is added again.
  foreach ($ip in $ours) {
    foreach ($a in @(Get-Address $ip)) {
      if ((Test-Added $a) -and "$($a.AddressState)" -eq 'Duplicate') {
        Remove-NetIPAddress -IPAddress $ip -InterfaceIndex $a.InterfaceIndex -Confirm:$false
      }
    }
  }

  $add = @($want | Where-Object { @(Get-Address $_).Count -eq 0 })
  if ($add.Count -gt 0) {
    # The network card with the default route (never a VPN tunnel: those are not Ethernet).
    $card = $null
    $routes = @(Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' -PolicyStore ActiveStore -ErrorAction SilentlyContinue |
      Sort-Object { [int64]$_.RouteMetric + [int64]$_.InterfaceMetric })
    foreach ($r in $routes) {
      $adapter = Get-NetAdapter -InterfaceIndex $r.InterfaceIndex -ErrorAction SilentlyContinue
      if ($adapter -and $adapter.MediaType -eq '802.3') { $card = $r; break }
    }
    if (-not $card) { throw 'No network card with a default route was found.' }
    $index = $card.InterfaceIndex
    # A fixed address on a card that uses DHCP would switch DHCP off, and the primary address with it.
    if ("$((Get-NetIPInterface -InterfaceIndex $index -AddressFamily IPv4 -PolicyStore ActiveStore).Dhcp)" -eq 'Enabled') {
      throw 'The network card uses DHCP, so adding an address would cut the server off.'
    }
    $before = @(Get-NetIPAddress -InterfaceIndex $index -AddressFamily IPv4 -PolicyStore ActiveStore | ForEach-Object { $_.IPAddress })

    # Saved before anything is added, so an address INRENT added is never forgotten.
    Save-State ($ours + $add)
    foreach ($ip in $add) {
      New-NetIPAddress -InterfaceIndex $index -IPAddress $ip -PrefixLength 32 -SkipAsSource $true | Out-Null
    }

    # The card's other addresses and its gateway must still be there.
    $after = @(Get-NetIPAddress -InterfaceIndex $index -AddressFamily IPv4 -PolicyStore ActiveStore | ForEach-Object { $_.IPAddress })
    $lost = @($before | Where-Object { $after -notcontains $_ })
    $gateway = @(Get-NetRoute -InterfaceIndex $index -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' -PolicyStore ActiveStore -ErrorAction SilentlyContinue)
    if ($gateway.Count -eq 0) {
      New-NetRoute -InterfaceIndex $index -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' -NextHop $card.NextHop | Out-Null
    }
    if ($lost.Count -gt 0) { throw "The network card lost $($lost -join ', ')." }
  } else {
    Save-State $ours
  }

  # Windows checks a new address for duplicates first, which takes a few seconds.
  $deadline = (Get-Date).AddSeconds(20)
  while ($true) {
    $bad = @($want | Where-Object { @(Get-Address $_ | Where-Object { "$($_.AddressState)" -eq 'Preferred' }).Count -eq 0 })
    if ($bad.Count -eq 0) { break }
    if ((Get-Date) -gt $deadline) { throw "Windows did not accept $($bad -join ', ')." }
    Start-Sleep -Milliseconds 500
  }
  exit 0
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`.replace("@WANT@", () => want);
}

/** The command that runs a script in the guest, and what it gets on its standard input. */
export function guestCommand(os: "linux" | "windows", addresses: string[]): { command: string[]; input?: string } {
  if (os === "linux") return { command: ["/bin/sh", "-s"], input: linuxGuestScript(addresses) };
  return { command: powershell(windowsGuestScript(addresses)) };
}

function powershell(script: string): string[] {
  return [
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-EncodedCommand",
    // Base64 of UTF-16: nothing in the script meets a command-line parser.
    Buffer.from(script, "utf16le").toString("base64"),
  ];
}

/**
 * Leaves Cloudbase-Init only the job it has at every boot (growing C: into the disk), and sets
 * Windows Update to download and ask instead of restarting the server by itself. Any change to
 * Proxmox's cloud-init settings, removing the password included, gives the server a new instance
 * id, and the next start would run the first-boot plugins again: a random Administrator password
 * nobody knows, and a network card without its extra addresses.
 */
export function windowsSetupDoneCommand(): string[] {
  return powershell(String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  $conf = 'C:\Program Files\Cloudbase Solutions\Cloudbase-Init\conf\cloudbase-init.conf'
  # Removed by the customer: nothing can run again.
  if (-not (Test-Path -LiteralPath $conf)) { exit 0 }
  $only = 'plugins=cloudbaseinit.plugins.windows.extendvolumes.ExtendVolumesPlugin'
  $text = [IO.File]::ReadAllText($conf)
  $new = [regex]::Replace($text, '(?m)^plugins[ \t]*=[^\r\n]*', $only)
  if (-not $new.Contains($only)) { throw 'Cloudbase-Init has no plugins setting.' }
  if ($new -cne $text) { [IO.File]::WriteAllText($conf, $new) }
  if ([IO.File]::ReadAllText($conf) -cne $new) { throw 'The Cloudbase-Init settings were not saved.' }
  # Windows Update downloads and asks, and never restarts the server on its own: a restart in the
  # night stops what the customer runs (trading programs, for one). The customer installs updates
  # when it suits them, and can change this.
  $au = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU'
  if (-not (Test-Path -LiteralPath $au)) { New-Item -Path $au -Force | Out-Null }
  Set-ItemProperty -Path $au -Name AUOptions -Type DWord -Value 3
  Set-ItemProperty -Path $au -Name NoAutoRebootWithLoggedOnUsers -Type DWord -Value 1
  exit 0
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`);
}

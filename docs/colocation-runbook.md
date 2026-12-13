# Colocation runbook: moving the Proxmox host into a data centre

This is the step-by-step plan for moving INRENT's only server, a Lenovo SR650 running Proxmox VE
(node `pve`), from the office LAN into a data centre (DC) with its own public IP block. inrent.ai
itself runs in VM 110 (`inrent-app`) on that server, so **the website is down while the server is
off**. Customer servers get public addresses only after the move.

Work through it in order. Each step says where to run it:

- **laptop**: Git Bash on the owner's laptop, in a checkout of this repository;
- **pve**: a root shell on the Proxmox host (`ssh root@192.168.1.16` over Tailscale, or the local
  console at the DC);
- **VM 110**: a root shell on the app VM (`ssh -i ~/.ssh/inrent_deploy root@192.168.1.220`);
- **Admin**: `https://admin.inrent.ai` (needs 2FA), section **Cloud VPS** unless stated otherwise.

On VM 110, all Docker Compose commands below use this shortcut (paste it once per shell):

```sh
cd /opt/inrent/app
dc() { docker compose -p inrent-prod --env-file ../.env.production -f docker-compose.yml -f docker-compose.prod.yml --profile tunnel "$@"; }
```

## Network at Atfenix (since 7 Dec 2026)

This is how the live host is set up. The network parts of the table and sections 1.5, 3.2, 3.3 and
3.5 below describe the old office site and the original plan; do not apply them to the live host.

- **Uplink:** `nic0` = `203.174.23.96/24`, gateway `203.174.23.1`. A plain NIC, not a bridge.
- **Website:** `vmbr0` (`192.168.1.16` and `192.168.1.1`) holds VM 110. Internal only, NAT out `nic0`.
- **Host firewall:** `inrent-edge.service` runs `/usr/local/sbin/inrent-edge.sh`. From the internet
  only ping and Tailscale (UDP 41641) reach the host; SSH and 8006 answer only over Tailscale.
- **Customer servers:** `vmbr1`, a bridge without a physical port. Public addresses are routed to it
  and the host answers ARP for exactly those addresses on `nic0`, so the Atfenix switch port sees one
  MAC address. A server uses a normal configuration (its address, `/24`, gateway `203.174.23.1`).
  Node `pve-01` uses bridge `vmbr1`.
- **Isolation** (nftables tables `inrent_cust`): customer servers cannot reach the host (except ping
  to `.96`), VM 110, private ranges or Tailscale, cannot send from an address that is not on the
  list, and reach each other only through the host, under each server's own firewall. VM 110 cannot
  open connections to customer addresses either.

**Add addresses you bought:** ask Atfenix to deliver them on the same port, then on pve add them to
`/etc/inrent/customer-ips` (one address or block per line), run `inrent-customer-net apply`, and add
the same range in **Admin → Cloud VPS → Regions & IPs** with the gateway and prefix Atfenix gives.

The script is [`infrastructure/proxmox/inrent-customer-net`](../infrastructure/proxmox/inrent-customer-net).
`inrent-edge.service` loads its firewall before the network starts; `vmbr1` and a 30-second timer keep
routes and ARP answers in place. Proxmox's network tool switches forwarding off on a bridge without an
address, and the script switches it back on. To undo everything:
`/root/inrent-net-backup-20261207/rollback.sh` (customer servers lose their network).

## Abuse monitoring collector

`inrent-netflow` runs on pve as a systemd service. It records connection metadata only: time,
protocol, addresses and ports. It never records contents.

- **Connection log:** one line for every new connection to or from a customer address, in
  `/var/log/inrent/conn/conn-YYYYMMDD.log` (UTC days). Older days are gzipped. Files are kept
  180 days, as the CERT-In directions of 28 April 2022 require, and deleted after 181 days. If the
  disk is over 90% full, writing stops until it is under 85%; the website shows this.
- **Counts:** every minute it sends per-address and per-server counts to the website, signed with
  the key in `/etc/inrent/netflow.env`. Batches that cannot be sent wait in
  `/var/lib/inrent/netflow/spool/` (one day at most) and go out when the website answers again.
- **Customer addresses** come from `/etc/inrent/customer-ips`; the service rereads it when it changes.

**Install or update** (pve, from a checkout of this repository):
`bash infrastructure/proxmox/netflow/install.sh`. The first run creates `/etc/inrent/netflow.env`
with placeholders. Put the website's URL and key in it, then run the script again; it starts the
service only when the key is set. Running it again is safe and never overwrites that file.

**Search** (police or CERT-In requests): `inrent-connlog 203.174.23.92 --from 2026-12-01 --to 2026-12-02`.
It also takes a block such as `203.174.23.92/30`. Times are UTC unless you add a zone such as
`+05:30`; `--from` is included, `--to` is not. It reads plain and gzipped files and prints in time order.

**Check it runs:** `systemctl status inrent-netflow` and `journalctl -u inrent-netflow`. It writes a
line per hour and when something changes. The website shows when the host last reported.

The files are in [`infrastructure/proxmox/netflow/`](../infrastructure/proxmox/netflow/).

## How things are set up today

Read from the host on 2 Dec 2026. Re-check them the week before the move (the commands are in
[1.4](#14-record-the-current-configuration)).

| Item                           | Today                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hardware                       | Lenovo SR650, 2× Xeon Gold 6138 (40 cores / 80 threads), 96 GB RAM since 3 Dec 2026 (CPU 1: 3 × 16 GB; CPU 2: 1 × 32 GB 2Rx4 + 1 × 16 GB; DDR4-2666 RDIMM, 48 GB per CPU), Broadcom SAS3516 RAID controller (ThinkSystem RAID 930-16i, StorCLI 007.2705 in `/opt/MegaRAID/storcli`). Slot 0: Intel S3520 480 GB SATA SSD as RAID 0 virtual drive `sda` (boot). Slot 1: Samsung PM1633a 1.92 TB SAS SSD (`MZILS1T9HEJH0D4`, serial S3E1NX0KB05911, used: ~29,000 h, 0 % endurance used at install) as JBOD `sdb`. **No disk redundancy.** |
| BMC                            | Lenovo XClarity Controller (XCC) at `https://192.168.1.36`                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Proxmox                        | VE 9.2.2, node `pve`, hostname `pve.local` (`/etc/hosts`: `192.168.1.16 pve.local pve`)                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Network                        | `vmbr0` = `192.168.1.16/24`, gateway `192.168.1.1`, on `nic1` (port 2 of the first Intel 82571 PCIe card, MAC `e4:1f:13:fa:f1:e0`, 1 Gbit/s). `nic0`, `nic2`, `nic3` unused. IP forwarding on (Tailscale's `/etc/sysctl.d/99-tailscale.conf`).                                                                                                                                                                                                                                                                                           |
| DNS on the host                | `/etc/resolv.conf` is written by Tailscale (MagicDNS `100.100.100.100`), which forwards everything else to **`192.168.1.1`, the office router**. That address does not exist at the DC, so this must change (step [1.6](#16-make-the-host-independent-of-the-office-network-pve)).                                                                                                                                                                                                                                                       |
| Tailscale                      | Advertises `192.168.1.16/32` (host), `192.168.1.36/32` (BMC), `192.168.1.192/27` (VM 110 and the test VPS addresses). Node key expires **2027-05-25**.                                                                                                                                                                                                                                                                                                                                                                                   |
| `inrent-ts-bridge-nat.service` | Enabled. Stops a second SNAT when laptop → Tailscale → VPS traffic crosses a VM firewall bridge. Only matters for Tailscale routes to VMs that have the firewall on.                                                                                                                                                                                                                                                                                                                                                                     |
| Proxmox firewall               | Datacenter firewall **on**, input and output policy ACCEPT, no rules, no host rules. Detected local network `192.168.1.0/24`.                                                                                                                                                                                                                                                                                                                                                                                                            |
| Host SSH                       | Root login with a password is allowed. `root@pam` has no second factor.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Storage                        | `sda`: `local` (directory `/var/lib/vz`: ISOs; ~94 GB), `local-lvm` (thin pool ~318 GB: VM 110, templates, and thin LV `backup480`), `backup-480` (ext4 on `pve/backup480`, 180 GB, mounted at `/mnt/backup-480` with `discard`, content VZDump backup, keep-all: customer backups). `sdb`: VG `ssd`, thin pool `ssd/data` 1700 GB (56 GB VFree kept as emergency room) = storage `ssd-data` (customer VM disks). Customer disks and their backups are on different SSDs.                                                                |
| VMs                            | 110 `inrent-app`: 4 vCPU, 8 GB, 80 GB on `local-lvm`, `net0` virtio `BC:24:11:F0:8A:F9` on `vmbr0`, cloud-init `ip=192.168.1.220/24,gw=192.168.1.1`, nameservers `1.1.1.1 8.8.8.8`, starts at boot (order 1), `cpuunits 4096` (set 3 Dec 2026: customer VMs get 1024, so the website keeps CPU when customers load the host). Templates 9002–9005 and 9010 (9006 AlmaLinux and 9007 Rocky were retired on 3 Dec 2026).                                                                                                                   |
| API certificate                | `/etc/pve/local/pve-ssl.pem`, SHA-256 `CB:AD:DB:24:2D:E2:16:B2:CE:C7:85:72:6E:54:27:28:73:64:D1:81:9B:F1:BC:49:2D:12:23:C5:2E:39:96:49`, valid until **2028-11-24**                                                                                                                                                                                                                                                                                                                                                                      |
| INRENT (production)            | Node `pve-01`: API URL `https://192.168.1.16:8006` + the fingerprint above, VM storage `ssd-data`, backup storage `backup-480` (both since 3 Dec 2026), bridge `vmbr0`. Capacity: 2.5 shared vCPUs per core (100 vCPU), Reserved RAM 20 GB, Reserved disk 250 GB. Region `in-test-1`, **disabled** (only staff test servers can use it). IP pool `192.168.1.210`–`192.168.1.219`, gateway `192.168.1.1`, prefix 24.                                                                                                                      |
| Website                        | Docker Compose project `inrent-prod` in VM 110, reached only through a Cloudflare Tunnel (outbound from VM 110), so a new IP address does not affect it. Every public hostname is a proxied tunnel CNAME.                                                                                                                                                                                                                                                                                                                                |

## The plan in one picture

```
                 DC switch port (public VLAN)
                          │
   nic1 ─── vmbr0 ── host 203.0.113.2/27 (firewall: nothing open to the internet)
                 └── customer VPSes 203.0.113.5 … .30, gateway 203.0.113.1 (the DC's router)

   (no cable) vmbr1 ── host 192.168.1.16/24  ── NAT ──► out through vmbr0
                    └── VM 110 192.168.1.220, gateway 192.168.1.16

   tailscale0 ── advertises 192.168.1.16/32 and 192.168.1.220/32 to the owner's laptop and CI
   XCC (BMC) ── dedicated port ── DC out-of-band network / VPN only
```

(`203.0.113.0/27` is a documentation example: use the block the DC gives you.)

The key decision: **the office addresses `192.168.1.16` and `192.168.1.220` move with the server**,
onto a new internal bridge `vmbr1` that has no physical port. That means:

- INRENT's node record (`https://192.168.1.16:8006` and the pinned fingerprint) does not change.
  There is **no admin page for changing a node's API URL or fingerprint** (see
  [Gaps in the code](#gaps-in-the-code)), so keeping them is much simpler than editing them.
- `DEPLOY_HOST=root@192.168.1.220`, the SSH host key in `known_hosts`, the deploy key's
  `from="192.168.0.0/16,100.64.0.0/10"` limit, VM 110's `ufw` rules and the GitHub Actions secrets
  all stay valid.
- The Proxmox API (port 8006) and SSH are never reachable from the public internet: only from VM
  110 on `vmbr1` and from Tailscale.

Customer servers sit on `vmbr0` with public addresses, exactly the layout INRENT expects (node
bridge `vmbr0`, the pool's gateway is the DC router).

## 0. Go / no-go checklist

Do not book the move until every line is ticked or consciously accepted.

**Hardware** (do these at the office, where the BMC and the server are reachable):

- [ ] **Second disk, RAID 1.** Add an SSD identical to the current one and convert the existing
      single-drive virtual drive to RAID 1 with the RAID controller's online RAID-level migration
      (XCC → Server Configuration → RAID Setup, or F1 at boot → System Settings → Storage → the RAID
      930-16i). Take the backups in [section 1](#1-before-the-move) first. Wait until the virtual drive
      shows **Optimal** (the rebuild can take hours). Check the current level in XCC first; if Lenovo's
      tool does not offer the migration, ask Lenovo support before doing anything else.
- [ ] **More disk.** The 446 GB volume holds Proxmox, VM 110 (80 GB), the templates (~22 GB) and
      every customer disk: only about 10 small servers fit. More SSDs (a second RAID 1 volume for VM
      disks) before selling at scale.
- [ ] **PSU warnings cleared.** XCC → Events and Health Summary: both power supplies **Normal**. The
      two warnings seen so far usually mean one PSU has no power cord; at the DC both go to separate
      power feeds (A and B).
- [ ] **RAM.** 62.5 GB, of which VM 110 uses 8 GB and Proxmox about 4 GB. Memory runs out before
      CPU. Decide whether to add DIMMs (matching the installed ones) now or later.
- [ ] **UPS.** Not needed at the DC (it provides conditioned A + B power). Until the move, the office
      power cuts take inrent.ai down.

**Backups:**

- [ ] **Off-site database backups work.** The nightly backup is installed
      (`scripts/install-db-backup.sh`) with its encrypted off-site copy to R2 configured
      ([deployment.md, Database backups](deployment.md#database-backups)), and on VM 110
      `/opt/inrent/bin/backup-db.sh --status` exits 0 and shows `offsite=` with a copy from the last day.
- [ ] **A restore was tested** from that off-site copy ([1.2](#12-test-a-restore)).
- [ ] **Customer server backups go off the host.** INRENT's node `pve-01` writes VPS backups to
      `local`, on the same disk as the servers. Before customers rely on backups, add a backup target
      on other hardware (a Proxmox Backup Server elsewhere, or NFS/PBS in the DC) and set it in
      **Admin → Nodes → pve-01 → Backup storage** ([4.7](#47-backup-storage-off-the-host)).

**Data centre contract** (get these in writing before the move day):

- [ ] **Public IPv4 block:** size (`/28` minimum, `/27` better), network, prefix, **gateway
      address**, and any addresses the DC keeps for itself (some use two extra for router redundancy).
- [ ] **On-link, not routed.** The block must be usable directly on the switch port (VMs talk to
      the DC gateway themselves), and the port must accept **many MAC addresses** (each customer
      server has its own). If the DC can only route the block to one host address, stop: that needs a
      different bridge design, tested in advance.
- [ ] **IPv6** (optional): prefix and gateway. INRENT assigns IPv4 only today.
- [ ] **Port:** 1 Gbit/s copper (the server's ports are 1 Gbit/s), bandwidth commitment, how traffic
      is billed.
- [ ] **Rack and power:** 2U with rails (bring the SR650 rail kit), A + B power feeds, the power
      budget (from the PSU rating in XCC).
- [ ] **Remote hands:** hours, cost, how to request (for "press the power button", "plug in a
      monitor").
- [ ] **Out-of-band access to the BMC:** a separate management network with VPN, or a KVM service.
      The BMC must **never** get a public address.
- [ ] **Reverse DNS (PTR)** for the block (delegation or on request) and the **abuse contact** the
      DC will forward complaints to (use a mailbox you read, e.g. `abuse@inrent.ai`).
- [ ] **Access:** who may enter, ID needed, booking for the move day.

**Business:**

- [ ] **2FA** enrolled on the owner's account (Admin refuses access without it) and the backup codes
      stored offline.
- [ ] **Razorpay live keys** in `/opt/inrent/.env.production`. Without payments nobody can add
      credits, and a server order takes the whole first month from the wallet, so without
      them you add every customer's credits by hand (UPI).
- [ ] **GST and invoices:** decision with the CA before the first paid order (`invoices.enabled` and
      `gst.enabled` are off).
- [ ] **Plan prices and bandwidth** confirmed in **Admin → Plans**.

## 1. Before the move

### 1.1 Prepare the external disk (pve)

A USB disk of at least 200 GB, used only for this move. It will hold VM 110's disk (with the whole
database and `.env.production`) and the host's keys: **keep it locked away and wipe it afterwards**.

```sh
lsblk -o NAME,SIZE,MODEL,TRAN          # find the USB disk (TRAN usb). Make sure it is not sda!
mkfs.ext4 -L inrent-move /dev/sdX1      # replace sdX1 with the USB partition; erases it
mkdir -p /mnt/inrent-move
mount /dev/sdX1 /mnt/inrent-move
pvesm add dir inrent-move --path /mnt/inrent-move --content backup --is_mountpoint 1
```

### 1.2 Test a restore

A backup you have not restored is a hope, not a backup. Do both of these a few days before the move:

**Database dump** (VM 110). The restore drill restores the newest dump into the throwaway database
`inrent_restore_test`, prints row counts next to the live database, and drops it again
([deployment.md, Restore drill](deployment.md#restore-drill)):

```sh
/opt/inrent/bin/restore-db-test.sh
```

Do the same once with the **off-site** copy: download the newest `inrent-*.dump.gpg` from R2, decrypt
it on the laptop (the private key never goes on the server), copy the `.dump` to VM 110 and run
`/opt/inrent/bin/restore-db-test.sh --file <dump>`, then delete that copy.

**Whole VM** (pve). Back up VM 110 while it runs, then restore it as VM 9110 **with its network
removed** before it starts. A copy of VM 110 with a network would start a second Cloudflare Tunnel
connector, and Cloudflare would split live traffic between the two.

```sh
vzdump 110 --storage inrent-move --mode snapshot --compress zstd --notes-template 'restore drill {{guestname}}'
f=$(ls -t /mnt/inrent-move/dump/vzdump-qemu-110-*.vma.zst | head -1)
qmrestore "$f" 9110 --storage local-lvm --unique 1
qm set 9110 --delete net0 --onboot 0
qm start 9110
```

Open VM 9110's console in the Proxmox web UI, log in as root, and check
`docker ps --format '{{.Names}} {{.Status}}'` shows the containers (they cannot reach anything,
which is fine). Then remove it:

```sh
qm stop 9110 && qm destroy 9110 --purge
```

### 1.3 Lower DNS TTLs (only if needed)

Every inrent.ai hostname (`inrent.ai`, `www`, `app`, `admin`, `docs`, `auth`, `api`, `console`) is a
proxied CNAME to the Cloudflare Tunnel, so nothing changes in DNS. In the Cloudflare dashboard →
inrent.ai → DNS, check there is **no A or AAAA record pointing at the office's public IP**. If there
is one, lower its TTL to 5 minutes a day before the move and update it afterwards. Email records
(GoDaddy MX, SPF, DKIM, DMARC, Resend's `send.inrent.ai`) do not depend on the server. Never create a
public DNS name for the Proxmox host or the BMC.

### 1.4 Record the current configuration

Save the output somewhere off the server (a text file on the laptop):

```sh
# pve
cat /etc/network/interfaces /etc/hosts /etc/resolv.conf
ip -br link; ip -br addr; ip route
qm config 110
qm list; pvesm status
cat /etc/pve/firewall/cluster.fw
tailscale status; tailscale debug prefs | grep -A4 AdvertiseRoutes
openssl x509 -in /etc/pve/local/pve-ssl.pem -noout -fingerprint -sha256
systemctl is-enabled inrent-ts-bridge-nat.service
# VM 110
cat /opt/inrent/app/REVISION          # the commit running in production
ufw status numbered
```

Also: photograph the back of the server with the cables in place. The uplink is the cable in the
PCIe network card port whose MAC is `e4:1f:13:fa:f1:e0` (`nic1`); label it "uplink", and label the
XCC port and both power cords.

### 1.5 Prepare the DC network file (pve)

Write the DC configuration now, with the values from the DC contract, but **do not activate it**.
It becomes active only at the DC (step [3.2](#32-network-on-the-host)). Example with the
documentation block `203.0.113.0/27`, DC gateway `203.0.113.1` and the host on `203.0.113.2`:

```sh
cp /etc/network/interfaces /etc/network/interfaces.office
cat > /etc/network/interfaces.dc <<'EOF'
auto lo
iface lo inet loopback

iface nic1 inet manual

# Public uplink: the host's own address and the customer servers (INRENT node bridge "vmbr0").
auto vmbr0
iface vmbr0 inet static
	address 203.0.113.2/27
	gateway 203.0.113.1
	bridge-ports nic1
	bridge-stp off
	bridge-fd 0

# Internal network, no physical port: Proxmox API for INRENT and VM 110 (inrent-app).
auto vmbr1
iface vmbr1 inet static
	address 192.168.1.16/24
	bridge-ports none
	bridge-stp off
	bridge-fd 0
	# VM 110 reaches the internet through the host's public address.
	post-up   iptables -t nat -A POSTROUTING -s 192.168.1.0/24 -o vmbr0 -j MASQUERADE
	post-down iptables -t nat -D POSTROUTING -s 192.168.1.0/24 -o vmbr0 -j MASQUERADE
	# Nothing from the public side may open connections into the internal network.
	post-up   iptables -I FORWARD -i vmbr0 -o vmbr1 -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP
	post-down iptables -D FORWARD -i vmbr0 -o vmbr1 -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP

iface nic0 inet manual

iface nic2 inet manual

iface nic3 inet manual

source /etc/network/interfaces.d/*
EOF
```

Notes:

- `192.168.1.16` keeps matching `/etc/hosts` (`pve.local`), which Proxmox needs: its cluster file
  system refuses to start when the hostname resolves to an address the host does not have.
- VM 110's network card has no firewall flag (`net0` without `firewall=1`). Keep it that way: NAT for
  a VM behind the Proxmox firewall needs extra conntrack-zone rules.
- If the DC gives a separate management address for the host (another subnet or VLAN), put that on
  `vmbr0` (or on a VLAN interface) instead of `203.0.113.2`, and every address of the customer block
  can go to customers.

### 1.6 Make the host independent of the office network (pve)

The host's DNS ends at the office router (`192.168.1.1`) through Tailscale. Switch it to public
resolvers now; this works at the office too, so a mistake shows up before the move:

```sh
tailscale set --accept-dns=false
printf 'search local\nnameserver 1.1.1.1\nnameserver 8.8.8.8\n' > /etc/resolv.conf
getent hosts deb.debian.org download.proxmox.com     # must print addresses
```

(Or use the DC's resolvers in that file, if the DC provides them.)

Also in the Tailscale admin console → Machines → `pve` → **Disable key expiry**, so the host cannot
drop off the tailnet in May 2027 while nobody is next to it.

### 1.7 Delete servers that use office addresses

Customer servers on `pve-01` have addresses from `192.168.1.210`–`.219`. INRENT has **no way to give
an existing server a new address** (see [Gaps in the code](#gaps-in-the-code)), so after the move
they would have no working network. Today the region is disabled, so only staff test servers can
exist. Check:

- **Admin → Servers**: delete every server (staff test servers) on `pve-01`.
- On pve, `qm list` must show only 110 and the templates 9002–9005, 9010.

If a real customer server exists at this point, do not move yet: agree with the customer to
recreate it in the new region after the move (they back up their data first; INRENT can add credit
for the overlap, **Admin → Organizations → ⋯ → Adjust credits**).

### 1.8 Announce the maintenance

The status page (`https://inrent.ai/status`) runs on the same server, so it is **down during the
move** too. Announce in advance:

1. A few days before: **Admin → System health** (top-level admin menu) **→ Incidents → Declare
   incident**. Title "Planned maintenance: moving to a data centre on <date>, <time> IST", impact
   **None (informational)**, all components, details: what is down (website, dashboard, API,
   console) and for how long.
2. Email paying customers, if any, with the same text.
3. On the day, before shutting down: post an update on that incident, status **Identified**, "The
   move starts now; the site will be unreachable until about <time> IST."

Pick a time outside the nightly database backup (02:30 IST) and, once customers have servers,
outside the backup window (**Admin → Jobs → Automatic backups**, default 01:00–05:00 IST).

## 2. Shutdown order (move day, at the office)

Someone must be physically at the server: once the host is off, Tailscale is gone.

1. **Pause INRENT's node.** Admin → Nodes → `pve-01`: switch **Accepting** off and **Maintenance**
   on. Maintenance stops the metrics checks from marking the node offline and keeps it out of
   placement until you switch it off at the DC.
2. **Wait for jobs.** Admin → Jobs: nothing running or queued. On pve, the Proxmox task list shows
   no running backup or clone.
3. **Stop public traffic (VM 110).** The tunnel goes first so nobody writes data after the final dump:

   ```sh
   dc stop cloudflared       # inrent.ai now shows a Cloudflare error page
   ```

   `stop` marks the container as stopped on purpose, so it does **not** start again when VM 110
   boots at the DC: the site stays offline until you have checked the network (step
   [3.6](#36-bring-the-website-back)).

4. **Final database dump (VM 110), then copy it off.**

   ```sh
   /usr/local/bin/inrent-backup && ls -lt /opt/inrent/backups | head -3
   ```

   On the laptop (newest file name from the listing):

   ```sh
   scp -i ~/.ssh/inrent_deploy root@192.168.1.220:/opt/inrent/backups/<newest>.dump /d/AI_DATA/backups/inrent/
   ```

   Keep a copy of `/opt/inrent/.env.production` in your password manager too (not on the USB disk
   only): without it a restored database is useless (encrypted secrets).

5. **Keep VM 110 from starting by itself at the DC, then shut it down (pve).** It must not start
   before its network is moved to `vmbr1`:

   ```sh
   qm set 110 --onboot 0
   qm shutdown 110 --timeout 300 && qm status 110      # status: stopped
   ```

6. **Full backups to the USB disk (pve).** VMs are already stopped, so `stop` mode copies them as
   they are:

   ```sh
   vzdump 110 9002 9003 9004 9005 9010 --storage inrent-move --mode stop --compress zstd --notes-template 'pre-colocation {{guestname}}'
   tar czf /mnt/inrent-move/pve-host-config-$(date +%F).tgz /etc/pve /etc/network /etc/hosts /etc/hostname \
     /etc/systemd/system/inrent-ts-bridge-nat.service /etc/sysctl.d /etc/vzdump.conf /root/inrent
   ls -lh /mnt/inrent-move/dump /mnt/inrent-move/*.tgz
   ```

   ISOs (`/var/lib/vz/template/iso`, 23 GB) can be downloaded again; copy them too if the disk has
   room (`cp -a /var/lib/vz/template/iso /mnt/inrent-move/`).

7. **Detach the USB disk (pve).**

   ```sh
   pvesm set inrent-move --disable 1
   umount /mnt/inrent-move
   ```

   Carry it **separately** from the server.

8. **Power off the host (pve).** `shutdown -h now`. Check in XCC (or the front LED) that it is off,
   then unplug power and network.

## 3. At the data centre

### 3.1 Rack and cable

1. Rack the server, both PSUs to **different** power feeds (A and B).
2. The DC's public port goes into the port labelled "uplink" (`nic1`). Same port, same name, so the
   prepared network file applies unchanged.
3. The XCC dedicated management port goes to the DC's out-of-band network, or stays unplugged until
   that exists. In XCC → BMC Configuration → Network, the interface must be the **dedicated** port,
   not shared with a server NIC, or the BMC appears on the public network.
4. Power on. Log in on the local console (DC crash cart, or the XCC remote console over the DC's
   out-of-band VPN) as root.
5. If the BMC gets a DC out-of-band address: F1 at boot → BMC Settings → Network, or XCC → BMC
   Configuration → Network. Change the XCC password if it is still a default. Write the new address
   down.

### 3.2 Network on the host

At the local console (the network changes under you, so not over SSH):

```sh
ip -br link                              # nic1 must be UP (cable in the right port)
cp /etc/network/interfaces.dc /etc/network/interfaces
ifreload -a
ip -br addr                              # vmbr0 203.0.113.2/27, vmbr1 192.168.1.16/24
ip route                                 # default via 203.0.113.1 dev vmbr0
ping -c3 203.0.113.1                     # the DC gateway
ping -c3 1.1.1.1
getent hosts deb.debian.org              # DNS works
iptables -t nat -S POSTROUTING | grep 192.168.1.0/24   # the MASQUERADE rule is there
```

If the gateway does not answer: wrong port, wrong VLAN on the DC side, or wrong address/prefix. Ask
the DC to check the port before changing anything else.

### 3.3 Proxmox host firewall

Nothing on the host may be reachable from the internet. Proxmox's automatic rules open the web UI
and SSH to the host's "local network", so define that network explicitly, then close everything
else. In the Proxmox web UI (reach it over Tailscale after [3.4](#34-tailscale), or do it from the
console by editing the file):

1. Datacenter → Firewall → **IPSet** → Create `management`, add `192.168.1.0/24` (VM 110) and
   `100.64.0.0/10` (Tailscale). With this set, the automatic rules use it instead of the detected
   local network.
2. Datacenter → Firewall → Add these rules (direction in, action ACCEPT).
3. Datacenter → Firewall → **Options**: Firewall **Yes** (it already is), Input Policy **DROP**,
   Output Policy ACCEPT.

The resulting `/etc/pve/firewall/cluster.fw` (you can also write it directly; it is applied within
about 10 seconds):

```
[OPTIONS]

enable: 1
policy_in: DROP
policy_out: ACCEPT

[IPSET management]

192.168.1.0/24 # internal: VM 110 (INRENT worker and console)
100.64.0.0/10 # Tailscale

[RULES]

IN ACCEPT -source 192.168.1.0/24,100.64.0.0/10 -p tcp -dport 22,8006 -log nolog # SSH and Proxmox API, internal and Tailscale only
IN ACCEPT -p udp -dport 41641 -log nolog # Tailscale direct connections
IN ACCEPT -p icmp -log nolog # ping, for the DC's diagnostics
```

Check from **outside** (a phone hotspot, not Tailscale): `nc -vz -w 5 203.0.113.2 8006` and port 22
must time out. Over Tailscale both must connect. If you lock yourself out, at the local console run
`pve-firewall stop`, fix the file, then `pve-firewall start`.

The datacenter firewall must stay **on**: INRENT refuses to let the node accept orders without it,
because customer firewall rules and IP anti-spoofing depend on it.

Also, now that the host has a public address, turn off SSH password logins (keys only). First add
your laptop's public key (`cat ~/.ssh/id_ed25519.pub` on the laptop) to `/root/.ssh/authorized_keys`
on pve and check that `ssh root@192.168.1.16` over Tailscale logs in without asking for a password.
Then:

```sh
echo 'PasswordAuthentication no' > /etc/ssh/sshd_config.d/10-no-passwords.conf
sshd -t && systemctl reload ssh
```

### 3.4 Tailscale

Tailscale reconnects by itself after an address change; it needs a new login only if the node key
has expired or the machine was removed from the tailnet (`tailscale up` then prints a login URL).

```sh
tailscale status                         # pve is online
tailscale netcheck | head -5
tailscale set --advertise-routes=192.168.1.16/32,192.168.1.220/32
```

Then in the Tailscale admin console → Machines → `pve` → Edit route settings: approve the two
routes and remove the old ones (`192.168.1.36/32`, `192.168.1.192/27`). The BMC is no longer on this
network, and customer servers now have public addresses.

`inrent-ts-bridge-nat.service` only matters when a Tailscale route leads to a VM whose network card
has the firewall on. With these two routes it has nothing to do; leave it enabled (it is harmless)
or `systemctl disable --now inrent-ts-bridge-nat.service`. Enable it again if you ever advertise a
route to customer servers.

From the laptop: `ssh root@192.168.1.16 hostname` prints `pve`.

### 3.5 Start VM 110 on the internal network (pve)

Move its network card to `vmbr1` (same MAC address) and point its gateway at the host. Check the
`net0` line first and keep its MAC:

```sh
qm config 110 | grep -E '^(net0|ipconfig0)'
qm set 110 --net0 virtio=BC:24:11:F0:8A:F9,bridge=vmbr1 --ipconfig0 ip=192.168.1.220/24,gw=192.168.1.16
qm start 110
sleep 60; ping -c3 192.168.1.220
```

Changing the cloud-init settings makes cloud-init treat the next boot as a new instance. VM 110 has
`/etc/cloud/cloud.cfg.d/99-keep-ssh-host-keys.cfg` so its SSH host keys stay the same. If SSH ever
warns that the host key changed, do not accept it: compare it with the key read through the guest
agent (`qm guest exec 110 -- cat /etc/ssh/ssh_host_ed25519_key.pub`) first.

On VM 110:

```sh
ip route                                             # default via 192.168.1.16
curl -s https://www.cloudflare.com/cdn-cgi/trace | grep '^ip='   # shows the host's public address
curl -sk -o /dev/null -w '%{http_code}\n' https://192.168.1.16:8006/api2/json/version   # 401 = reachable
dc ps                                                # everything except cloudflared up and healthy
```

When it all works, let it start at boot again (pve): `qm set 110 --onboot 1`.

### 3.6 Bring the website back

On VM 110:

```sh
dc up -d cloudflared
dc logs --tail 20 cloudflared        # "Registered tunnel connection" (several times)
```

The site is back as soon as the tunnel has connected. VM 110 keeps its private address; the tunnel
is outbound, so nothing in Cloudflare changes. The deploy script works as before:

```sh
# laptop
DEPLOY_HOST=root@192.168.1.220 DEPLOY_KEY=~/.ssh/inrent_deploy sh scripts/deploy-compose.sh --preflight
```

## 4. INRENT changes

Customers still cannot order anything: region `in-test-1` is disabled and the node is in
maintenance. Follow these in order.

Some steps need SQL because the admin pages cannot do them yet (see
[Gaps in the code](#gaps-in-the-code)). Open `psql` on VM 110 with
`dc exec postgres psql -U inrent -d inrent`. Find your own user id for the audit rows with
`SELECT id FROM "user" WHERE email = '<your email>';`.

### 4.1 Node connection

The API URL `https://192.168.1.16:8006` is unchanged. Check the certificate is too (pve):

```sh
openssl x509 -in /etc/pve/local/pve-ssl.pem -noout -fingerprint -sha256
```

It must print the fingerprint in the table at the top. Then **Admin → Nodes → `pve-01` → Test**
should answer without an error (warnings about backups are expected until [4.7](#47-backup-storage-off-the-host)).

Only if the URL or the fingerprint did change (a new management address, or a regenerated
certificate), update the node with SQL. INRENT builds its Proxmox connection from this row on every
call, so the change applies at once:

```sql
BEGIN;
UPDATE "VpsNode"
SET "apiUrl" = 'https://192.168.1.16:8006',
    "driverConfig" = jsonb_set("driverConfig"::jsonb, '{tlsFingerprint}', to_jsonb('<NEW:FINGER:PRINT>'::text)),
    "updatedAt" = now()
WHERE name = 'pve-01';
INSERT INTO "AuditLog" (id, "actorType", "actorId", action, "targetType", "targetId", metadata, "createdAt")
SELECT gen_random_uuid(), 'ADMIN', '<your user id>', 'vps.node_updated', 'vps_node', id::text,
       '{"note":"API URL / TLS fingerprint changed by SQL (colocation)"}', now()
FROM "VpsNode" WHERE name = 'pve-01';
COMMIT;
```

Then **Test** again. Do not put a Let's Encrypt certificate on port 8006: INRENT pins the
fingerprint, and those certificates renew every two months.

### 4.2 New region

**Admin → Regions & IPs → Add region**: slug `in-<city>-1` (for example `in-bom-1` for Mumbai), name
"India · <City>", city, country code `IN`.

A new region starts **enabled**. Switch **Enabled** off in its row right away; it is switched on at
the very end ([4.10](#410-open-the-region)). Staff test servers can use a disabled region; customers
cannot see it.

### 4.3 Move the node into the new region

A node's region cannot be changed in the admin pages. With SQL (no servers may exist on the node,
see [1.7](#17-delete-servers-that-use-office-addresses)):

```sql
SELECT count(*) FROM "VpsInstance" WHERE "nodeId" = (SELECT id FROM "VpsNode" WHERE name = 'pve-01') AND "deletedAt" IS NULL;  -- must be 0
BEGIN;
UPDATE "VpsNode" SET "regionId" = (SELECT id FROM "VpsRegion" WHERE slug = 'in-<city>-1'), "updatedAt" = now()
WHERE name = 'pve-01';
INSERT INTO "AuditLog" (id, "actorType", "actorId", action, "targetType", "targetId", metadata, "createdAt")
SELECT gen_random_uuid(), 'ADMIN', '<your user id>', 'vps.node_updated', 'vps_node', id::text,
       '{"note":"moved from region in-test-1 to in-<city>-1 by SQL (colocation)"}', now()
FROM "VpsNode" WHERE name = 'pve-01';
COMMIT;
```

Admin → Nodes now shows the new region under `pve-01`.

### 4.4 Public IP pool

**Admin → Regions & IPs → (new region) → Manage IPs**:

- **Range or CIDR:** the addresses customers may get. A CIDR (`203.0.113.0/27`) skips only the
  network, broadcast and gateway addresses, so when the host or the DC uses addresses inside the
  block, enter a **range** that leaves them out, for example `203.0.113.5-203.0.113.30` (host on
  `.2`, DC routers on `.3` and `.4`).
- **Gateway:** the DC's gateway, e.g. `203.0.113.1`.
- **Prefix length:** the block's prefix, e.g. `27`.
- **Add addresses.** The toast says how many were added; the region row shows them as Free.

Every customer server gets one of these with the gateway and prefix, and the node's resolvers
(`1.1.1.1 8.8.8.8`) through cloud-init.

### 4.5 Retire the office addresses

**Regions & IPs → `in-test-1` → Manage IPs**: range `192.168.1.210-192.168.1.219` → **Remove free
addresses in range**. Leave `in-test-1` disabled; it has no node any more.

### 4.6 Capacity reserve

INRENT sells the node's RAM minus `reservedRamMb` (default 6 GB) and the VM disk storage minus
`reservedDiskGb` (default 50 GB). It does not know that VM 110 (8 GB, 80 GB) and the templates
(5 templates, ~22 GB actually used) live on the same host, so it would oversell. Set it on **Cloud
VPS → Nodes → Capacity** on `pve-01` (adjust after adding RAM or disks): Reserved RAM 16 GB, Reserved
disk 150 GB (set on 3 Dec 2026; it was 170 GB with 7 templates). The dialog is audited and refuses values that leave less to sell than is already sold; see
[Capacity](cloud-vps.md#capacity-how-much-of-a-node-is-sold).

16 GB = VM 110 (8) + Proxmox (~3) + QEMU overhead of up to ~23 customer VMs (~4-5) + headroom;
150 GB = VM 110 (80, counted at its full size) + templates (~22) + one template refresh (~8) + ~40 GB
for snapshots and restores, so the thin pool never fills up. Customer snapshots are not counted as
sold disk: keep **Snapshots per server** low (default 1). INRENT measures the pool every 30 seconds,
emails admins at 75% and stops new servers, disk growth and snapshots on the node at 85%
([Storage levels and alerts](cloud-vps.md#storage-levels-and-alerts)). The meters on the node card
show the result. After the new SSD is added ([8](#8-adding-disks-ssd-for-customer-disks-hdd-for-backups)),
the reserve is for the new pool only.

### 4.7 Backup storage off the host

When the off-host backup target exists, add it in Proxmox (pve), for example a Proxmox Backup Server:

```sh
pvesm add pbs pbs-offsite --server <pbs address> --datastore <datastore> --username <user>@pbs --password '<password>' --fingerprint '<pbs fingerprint>'
pvesm status | grep pbs-offsite
```

INRENT's token already has its datastore rights on `/` and they reach a new storage (only
`/storage/local` and `/nodes/pve` have their own entries). Then **Admin → Nodes → `pve-01` → Backup
storage**: `pbs-offsite` → **Save**, and **Test**: the "backups are on this host's own disks"
warning disappears.

### 4.8 Test server

1. **Admin → Nodes → `pve-01`**: switch **Maintenance** off; within about 30 seconds the node shows
   **online**. Switch **Accepting** on. INRENT refuses if the datacenter firewall is off or backups
   would land on the VM storage, and says why.
2. **Admin → Servers → Create test server**: region = the new region, image Ubuntu 24.04, smallest
   size. Save the password shown once.
3. Run the checks in [section 5](#5-verification-checklist).

### 4.9 Images and plans

**Admin → Images**: the images you sell are **Offered** and each has a template on `pve-01` (the
mappings 9002–9005 and 9010 are unchanged by the move). **Admin → Plans**: prices set, the plans you
sell on sale. **Images → ISO library**: the ISOs show **Ready** (the files stayed on `local`).

### 4.10 Open the region

When section 5 has passed: **Admin → Regions & IPs → (new region) → Enabled** on. Customers now see
it on the order page and in the API (`/v1/compute/regions`). Update the incident to **Resolved**
with a short note.

## 5. Verification checklist

**Website and app** (laptop):

- [ ] `curl -s https://api.inrent.ai/ready` returns `"status":"ready"` (database, Redis and a fresh
      worker heartbeat).
- [ ] `curl -s -o /dev/null -w '%{http_code}\n' https://inrent.ai/api/health` prints `200`.
- [ ] On VM 110: `curl -s http://127.0.0.1:8380/health` (console gateway) answers.
- [ ] **Admin → System health** (top-level admin menu): no unknown or failing signals.
- [ ] `sh scripts/deploy-compose.sh --preflight` passes (SSH path, host key, disk, backup command).

**Customer server** (the test server from [4.8](#48-test-server)):

- [ ] It reaches **Ready**; the "is ready" email arrives.
- [ ] Inside it: `ip -br addr` shows the public address, `ip route` the DC gateway,
      `resolvectl status` (or `/etc/resolv.conf`) `1.1.1.1 8.8.8.8`; `ping -c3 1.1.1.1` works.
- [ ] From outside (a phone hotspot): `ssh root@<address>` works with the password; ports 22, 80,
      443 and ping reach it, another port does not.
- [ ] Port 25 is blocked: `nc -vz -w 5 gmail-smtp-in.l.google.com 25` times out, and
      `nc -vz -w 5 smtp.gmail.com 587` connects.
- [ ] Anti-spoofing: add another pool address with `ip addr add <B>/32 dev eth0`, then
      `ping -I <B> -c3 1.1.1.1` gets no answer.
- [ ] Both consoles: **Console → Text** shows a login prompt, **Screen** shows the display.
- [ ] **Reset root password** works.
- [ ] Backup and restore: server page → **Backups → Back up now**, wait for it to finish, then
      **Restore** that backup; the server comes back and still logs in.
- [ ] Delete the server: the VM disappears from Proxmox and its address is **Free** again
      (Regions & IPs).
- [ ] Optional: one Windows test server (staff only) gets RDP; a server from an ISO boots.

**Email and payments:**

- [ ] Sign out and in again: the sign-in alert email arrives (Resend).
- [ ] A small real top-up through Razorpay credits the wallet (the webhook
      `https://inrent.ai/api/webhooks/razorpay` is unchanged), then refund it in the Razorpay
      dashboard. Skip only if the Razorpay keys are not in yet (then do not open the region).

**Host:**

- [ ] From outside, `203.0.113.2` ports 22 and 8006 time out; over Tailscale they answer.
- [ ] `getent hosts deb.debian.org` works on the host; `apt update` works.
- [ ] XCC reachable only through the DC's out-of-band access; both PSUs **Normal**; the RAID
      virtual drive **Optimal**.
- [ ] A reboot test, in a quiet moment: `reboot` on pve. VM 110 starts by itself (onboot, order 1),
      the network rules come back (`iptables -t nat -S POSTROUTING`), the site returns without
      anyone touching it.

## 6. Rollback plan

Decide a deadline before the day (for example: if the site is not back 3 hours after power-on at the
DC, roll back). Choose the smallest step back that fixes the problem.

**INRENT settings only** (a region or pool problem): switch the new region's **Enabled** off and the
node's **Accepting** off. The website is unaffected. To undo the region move:

```sql
UPDATE "VpsNode" SET "regionId" = (SELECT id FROM "VpsRegion" WHERE slug = 'in-test-1'), "updatedAt" = now() WHERE name = 'pve-01';
```

**DC network does not work** (gateway unreachable, port or VLAN wrong): the website does not need
customer IPs, only outbound internet. If the DC can give any working address on the port, use it on
`vmbr0` for now (edit `/etc/network/interfaces`, `ifreload -a`) and leave the INRENT region closed.

**Bring the server back to the office:** at the console run
`cp /etc/network/interfaces.office /etc/network/interfaces && ifreload -a`, then:

```sh
qm set 110 --net0 virtio=BC:24:11:F0:8A:F9,bridge=vmbr0 --ipconfig0 ip=192.168.1.220/24,gw=192.168.1.1 --onboot 1
qm start 110
tailscale set --advertise-routes=192.168.1.16/32,192.168.1.36/32,192.168.1.192/27
```

Approve the routes again in the Tailscale console, then on VM 110 `dc up -d cloudflared`. Nothing in
INRENT needs to change: the node URL and fingerprint never changed.

**VM 110 does not boot or its data is damaged:** restore it from the USB disk (pve). This replaces
VM 110 with the copy taken at shutdown, so nothing written since is lost (the site was offline):

```sh
pvesm set inrent-move --disable 0; mount /dev/sdX1 /mnt/inrent-move
qmrestore /mnt/inrent-move/dump/vzdump-qemu-110-<date>.vma.zst 110 --storage local-lvm --force 1
```

Then continue at [3.5](#35-start-vm-110-on-the-internal-network-pve) (the restored VM still has the
office network settings).

**The server itself is broken (hardware, transport damage):** run the website somewhere else from
the final database dump. This is an emergency measure: customer servers cannot be managed without the
node.

1. Make sure VM 110's tunnel cannot come back while the replacement runs. **Only one tunnel
   connector at a time**, or Cloudflare splits traffic between two databases.
2. On a Docker host (the laptop, whose old setup is described in
   `scripts/start-tunnel.ps1`; its scheduled task "Inrent Cloudflare Tunnel" is disabled): check out
   the commit from `/opt/inrent/app/REVISION` (recorded in [1.4](#14-record-the-current-configuration)),
   use the same `.env.production`, start `postgres` and `redis`, restore the dump with
   `pg_restore -U inrent -d inrent --clean --if-exists`, start the app, then the tunnel.
3. When the server is back: stop the replacement's tunnel, dump its database, restore that dump into
   VM 110 (`pg_restore … --clean --if-exists` into `inrent-prod-postgres-1`), and only then start
   VM 110's tunnel. Otherwise everything written in between is lost.

## 7. After the move

- [ ] **Uptime monitoring** off the server: UptimeRobot (or similar), every 5 minutes, alerting the
      owner by email and the phone app:
  - `https://api.inrent.ai/ready`, keyword `ready` (a stopped worker silently stops VPS jobs,
    billing, backups and email, and makes this fail);
  - `https://inrent.ai/api/health`, HTTP 200.
- [ ] **Cloudflare Access for the admin site:** Cloudflare Zero Trust → Access → Applications → Add
      → Self-hosted, domain `admin.inrent.ai`, policy Allow with the owner's email (and staff),
      login by one-time PIN or Google. Test in a private window: the Access login comes before the
      INRENT one.
- [ ] **Retire the root password on the laptop.** The laptop keeps the Proxmox root password in the
      Windows user variables `PVE_HOST`, `PVE_USER`, `PVE_PASSWORD`. Change the root password on pve
      (`passwd`, stored in your password manager only), add a second factor for `root@pam`
      (Datacenter → Permissions → Two Factor → Add → TOTP), then remove the variables in PowerShell
      (below). For day-to-day work use SSH keys over Tailscale.

  ```powershell
  foreach ($n in 'PVE_PASSWORD','PVE_USER','PVE_HOST','PVE_INRENT_TOKEN') { [Environment]::SetEnvironmentVariable($n, $null, 'User') }
  ```

  `PVE_INRENT_TOKEN` is a copy of the API token INRENT uses for the node; production keeps its own
  encrypted copy, so removing the laptop's changes nothing. Replacing the token itself waits until
  the admin pages can change a node's token ([Gaps in the code](#gaps-in-the-code), item 1): then
  create a new one with `pveum user token add inrent@pve control2 --privsep 0`, enter it on the
  node, **Test**, and delete the old one with `pveum user token remove inrent@pve control`.

- [ ] **USB disk:** keep it until a week of normal operation, then wipe it
      (`wipefs -a /dev/sdX` and reformat, or destroy it).
- [ ] **Certificate renewal, November 2028.** The Proxmox API certificate expires 2028-11-24 and
      Proxmox renews it by itself shortly before; the fingerprint INRENT pins then changes and the
      node turns **ERROR**. Put a reminder in the calendar for early November 2028 and update the
      fingerprint ([4.1](#41-node-connection)).
- [ ] **Template rebuilds at the DC:** the Linux builder needs no address. The Windows builder needs
      internet: run it on the internal network, e.g.
      `bash build-windows-template.sh 9010 --replace --bridge vmbr1 --ip 192.168.1.209/24 --gw 192.168.1.16`.
- [ ] Update [docs/deployment.md](deployment.md) and [docs/cloud-vps.md](cloud-vps.md) if anything
      ended up different from this plan.

## 8. Adding disks: SSD for customer disks, HDD for backups

The plan for `pve`: a 960 GB enterprise SSD (power-loss protection, TLC) as a separate LVM-thin pool
`ssd-data` for customer disks, and a 1.2 TB HDD as a Directory storage `backup-hdd` for VZDump
backups. VM 110 and the templates stay on `local-lvm`. Do this at your own site before the move
if you can; if the node already takes orders, do it in a quiet hour: the node takes no orders from
step 8.3.1 to 8.3.8, and its storage can only change while it has **no servers** (staff test
servers included).

### 8.1 Proxmox: the SSD as an LVM-thin pool

1. Fit the disks (with their 2.5-inch trays) and boot. On pve, find the new disks by size, model
   and serial; do **not** touch the disk that holds Proxmox:

   ```sh
   lsblk -o NAME,SIZE,MODEL,SERIAL,MOUNTPOINT
   ```

2. GUI: **pve → Disks → LVM-Thin → Create: Thinpool**: Disk = the 960 GB SSD, Name `ssd-data`,
   **Add Storage** ticked. Proxmox creates the volume group and the thin pool and adds the storage
   `ssd-data` (content Disk image, Container). If the disk was used before, first **Disks → (disk)
   → Wipe Disk**. The same from the shell (replace `/dev/sdX` with the SSD):

   ```sh
   pvcreate /dev/sdX
   vgcreate ssd-data /dev/sdX
   lvcreate -l 95%FREE --thinpool ssd-data ssd-data   # 5% left for thin-pool metadata growth
   pvesm add lvmthin ssd-data --vgname ssd-data --thinpool ssd-data --content images,rootdir --nodes pve
   ```

3. Check: `pvesm status | grep ssd-data` shows it **active** with about 860-890 GB total.
   INRENT's token has its datastore rights on `/`, so they reach the new storage without changes.

### 8.2 Proxmox: the HDD as a backup directory

1. GUI: **pve → Disks → Directory → Create**: Disk = the 1.2 TB HDD, Filesystem `ext4`, Name
   `backup-hdd`, **Add Storage** ticked. Proxmox formats it, mounts it at `/mnt/pve/backup-hdd` and
   adds the storage.
2. **Datacenter → Storage → backup-hdd → Edit**: Content = **VZDump backup file** only; **Backup
   Retention** tab: **Keep all backups** (INRENT keeps 7 automatic backups per server and deletes
   the rest itself; Proxmox must not prune archives INRENT still lists). From the shell:

   ```sh
   pvesm set backup-hdd --content backup --prune-backups keep-all=1
   pvesm status | grep backup-hdd
   ```

### 8.3 INRENT

**Admin → Cloud VPS → Nodes → `pve-01`**:

1. Switch **Accepting** off.
2. Delete every server on the node (**Servers** tab; staff test servers too). INRENT refuses to
   change the storage while any exists, because their disks stay on `local-lvm`.
3. **VM disks** → `ssd-data` → **Change**. INRENT reads the storage through the node first and
   refuses if Proxmox does not know it, it is inactive or holds no disk images; on success the
   node's disk becomes the pool's size (about 860 GB). Audited as `vps.node_updated` with the old
   and new storage and disk size.
4. **Test**: the hardware line shows the new disk size.
5. **Capacity**: the reserves are now for the new pool only (VM 110 and the templates are on
   `local-lvm`). Reserved disk about 10% of the pool (e.g. 90 GB) for snapshots and restores;
   Reserved RAM stays 16 GB. Check the disk meter.
6. **Backup storage** → `backup-hdd` → **Save**, then **Test**. The "Backups on this host" warning
   stays (the HDD is in the same server); an off-site copy is still needed
   ([4.7](#47-backup-storage-off-the-host)).
7. Switch **Accepting** on, then a staff test server for every template you sell (**Servers →
   Create test server**). On pve, `qm config <vmid> | grep scsi0` shows `ssd-data:`. On one of
   them: take a snapshot, **Back up now**, restore the backup; `ls /mnt/pve/backup-hdd/dump/` shows
   the archive. Then delete the test servers.
8. Check the two storage meters on the node card (VM storage `ssd-data`, backup storage
   `backup-hdd`) show real figures within a minute.
9. **Servers → Snapshots**: snapshots per server (default 1). Snapshot space is not counted as sold
   disk; keep it low.

### 8.4 Storage levels and alerts

INRENT now watches `ssd-data` and `backup-hdd` (not `local-lvm` any more: check it in Proxmox,
**pve → local-lvm → Summary**, after template rebuilds). At 75% the admins (SUPER_ADMIN and ADMIN,
verified email) get an email; at 85% INRENT stops placing new servers on the node, growing disks
and taking snapshots (VM storage), or stops backups (backup storage, recorded as failed for the
day); nothing is deleted. Another email comes when the level goes back. Details:
[Storage levels and alerts](cloud-vps.md#storage-levels-and-alerts).

**Risk to keep in mind:** one SSD has no copy. If it fails, every customer server is down until it
is restored from `backup-hdd`, and only servers with backups on can be restored. Add a second
identical SSD and mirror it when customers grow.

## Gaps in the code

What the admin pages cannot do today, found while writing this runbook (`packages/services/src/vps/admin.ts`,
`apps/web/app/admin/vps/vps-admin.tsx`). The runbook works around each with SQL or by avoiding the
change.

1. **Editing a node's connection.** `updateVpsNode` accepts only Accepting, Maintenance, the capacity
   settings (overcommit and reserved RAM/disk, the node's **Capacity** dialog), notes, the backup
   storage and a new token, and the admin page shows no token field. The API URL, TLS fingerprint,
   Proxmox node name, bridge, resolvers, ISO storage and the region are set only when a node is
   created. Needed: those fields in `updateVpsNode`, validated
   like `createVpsNode` (URL form, fingerprint required for https), a connection test with the new
   values before saving, an audit entry with old and new values (never the token), a recent
   re-authentication, and an **Edit connection** dialog on the node card. This also covers the
   certificate renewal in 2028 and rotating the token.
2. **Moving a node to another region, or renaming a region.** No service function. Needed: a
   region field in (1) that refuses while the node has servers in the old region (their addresses
   belong to that region's pool), and editing a region's name and city.
3. **Giving an existing server a new address (renumbering).** None exists. A server's address is
   chosen once at order time and written into Proxmox (cloud-init `ipconfig0`) and the anti-spoofing
   IP set `ipfilter-net0`. Until this exists, servers in a region whose addresses change must be
   recreated. Needed:
   - a staff action and service (`renumberVpsInstance`) that, in one transaction, reserves a free
     address in the target region, moves the server to that region, and puts the old address into
     quarantine;
   - a job (`instance.renumber`) that adds the new address to `ipfilter-net0` before removing the old
     one, updates `ipconfig0` and `nameserver`, and gets the guest to use it. That last part is the
     hard one: changing Proxmox's cloud-init settings gives the guest a new cloud-init instance id,
     so at the next boot cloud-init treats it as a new server (new SSH host keys, the root password
     set back to the one from creation, user data run again). Writing the new network configuration
     through the guest agent (netplan / ifcfg / Windows), with the customer's agreement and a
     reboot window, avoids that;
   - email to the organization, a webhook event, an audit entry, the API and customer docs, and
     tests (simulator and the Proxmox protocol tests).

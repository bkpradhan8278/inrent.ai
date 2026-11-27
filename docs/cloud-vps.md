# Cloud VPS: from a physical server to servers customers can buy

INRENT sells KVM virtual servers on its own hardware, in the same account and from the same wallet as the AI API. This guide covers what is built, how it works, and how to connect a real Proxmox server. Read it before taking the first paying customer.

## What is real and what is simulated

| Part | State |
|---|---|
| Ordering, placement, IP assignment, job queue, hourly billing from the wallet, suspension on an empty wallet, console pages, admin pages | **Working.** Exercised end to end in the browser against the simulator. |
| Proxmox VE driver (`packages/services/src/vps/virt/proxmox.ts`) | **Working on real hardware** (Lenovo SR650, Proxmox VE 9.2.2, 27 Nov 2026): node registration through a limited API token, provisioning from a cloud-init template, reinstall, console. Also covered by protocol-level tests (`vpsProxmox.test.ts`) and a real-TLS pinning test (`vpsProxmoxTls.test.ts`). Snapshots, backups and firewall enforcement still need the acceptance checklist below. |
| Simulator driver | **Not real.** It creates no machines and returns synthetic metrics, so the platform can be developed without hardware. Everything on it is labelled *Simulated*, and it refuses to run in production unless `ALLOW_VPS_SIMULATOR=true` (staging only). |
| Browser console | **Working.** Serial console in the browser (xterm.js) through the console gateway (`apps/console`); tested end to end on a real VM, including a root login. |
| Snapshots, backups, firewall editing, resize in the console | Driver supports them; customer pages come next. |

## How it fits together

```
Console (app.inrent.ai/vps)  ──►  server actions  ──►  @inrent/services/vps
                                                         instances.ts  validate, check wallet, place, reserve IP,
                                                                       write VpsInstance + VpsJob in ONE transaction
                                                         billing.ts    hourly charge to the CreditBalance ledger
Worker (apps/worker)  ── claims VpsJob (FOR UPDATE SKIP LOCKED) ──►  jobs.ts  ──►  VirtDriver (Proxmox | Simulator)
                      ── every 30 s  vps-metrics   (node + server usage)
                      ── every 10 min vps-billing  (charge hours, suspend/resume on balance)
                      ── hourly      vps-janitor   (old metrics, IP quarantine, stuck jobs)
```

The web app never talks to a hypervisor. It records intent; the worker carries it out and retries with backoff. Handlers are safe to run twice: the VM id is saved before any later step, so a worker that dies mid-way never creates a second VM.

### Billing (one wallet)

- A server costs its monthly price ÷ 730 per hour, never more than the monthly price in a calendar month (UTC).
- Billing starts when the server first **runs** (a failed provision costs nothing) and covers running, off and reinstalling servers. Suspended and deleted servers are not billed.
- The worker charges whole elapsed hours every 6 hours (`VPS_BILLING_INTERVAL_HOURS`); deleting a server charges the remaining started hour. Each charge is one `USAGE` ledger entry with `metadata.product = "vps"`, idempotent on the server's billing cursor.
- Ordering needs one day of the server's price in the wallet.
- If the wallet goes more than about one day of server cost into debt, its servers are powered off (`SUSPENDED`, disks kept) and the organization is notified. Adding credits brings them back automatically within ten minutes.
- Plan prices are set in **Admin → Cloud VPS → Plans**. A plan without a price cannot be ordered, so a fresh production database sells nothing until you decide prices. Existing servers keep the price they were ordered at.

## Hardware before customers

- Enough RAM: memory runs out long before CPU. 256–512 GB ECC for a node you sell from.
- Two NVMe/SSD drives in a **ZFS mirror** (never a single disk).
- Out-of-band management (IPMI/iDRAC/iLO) reachable only from your admin network.
- A **routed public IPv4 block** from your data centre or upstream (a /27 or larger) plus its gateway. A Cloudflare Tunnel is fine for the website but cannot give customer servers public addresses.

## 1. Install Proxmox VE

1. Install Proxmox VE 9 from the ISO with **ZFS (RAID1)** across the two drives.
2. Give the host a management IP on a private or firewalled network. The API (port 8006) must be reachable from the INRENT worker and **nowhere else** (Tailscale between the INRENT host and the node works well).
3. Create the public bridge `vmbr0` on the uplink that carries your customer IP block.
4. `apt update && apt full-upgrade`.

## 2. Build cloud-init templates

One template per image you sell. Ubuntu 24.04 as template 9000:

```bash
cd /var/lib/vz/template/iso
wget https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img
qm create 9000 --name tpl-ubuntu-2404 --memory 1024 --cores 1 --net0 virtio,bridge=vmbr0 \
  --scsihw virtio-scsi-pci --agent enabled=1 --serial0 socket --vga serial0
qm importdisk 9000 noble-server-cloudimg-amd64.img local-zfs
qm set 9000 --scsi0 local-zfs:vm-9000-disk-0 --ide2 local-zfs:cloudinit --boot order=scsi0
qm template 9000
```

Repeat for Ubuntu 22.04, Debian 12/13 (`genericcloud`), AlmaLinux 9 and Rocky 9 (`GenericCloud` qcow2) as 9001, 9002… Install `qemu-guest-agent` in each template so disk usage is reported.

## 3. Create an API token for INRENT

Never give INRENT `root@pam`:

```bash
pveum user add inrent@pve --comment "INRENT control plane"
pveum role add INRENTControl --privs "VM.Allocate VM.Clone VM.Config.CDROM VM.Config.CPU VM.Config.Cloudinit VM.Config.Disk VM.Config.HWType VM.Config.Memory VM.Config.Network VM.Config.Options VM.Monitor VM.Audit VM.PowerMgmt VM.Snapshot VM.Snapshot.Rollback VM.Backup VM.Console Datastore.AllocateSpace Datastore.Audit Sys.Audit SDN.Use"
pveum acl modify / --users inrent@pve --roles INRENTControl
pveum user token add inrent@pve control --privsep 0
```

The token is printed once; the credential is `inrent@pve!control=<secret>`. Pin the self-signed certificate:

```bash
openssl x509 -in /etc/pve/local/pve-ssl.pem -noout -fingerprint -sha256
```

## 4. Register the node in INRENT

**Admin → Cloud VPS**:

1. **Regions & IPs → Add region**, e.g. `in-bbi-1`, "India · Bhubaneswar".
2. **Nodes → Add node**: driver Proxmox, API URL `https://<management-ip>:8006`, the token (stored encrypted with `INRENT_ENCRYPTION_KEYS`, never shown again), Proxmox node name, VM storage (`local-zfs`), bridge (`vmbr0`), TLS fingerprint. INRENT connects **before** saving and reads the real CPU, RAM and disk. A new node starts with **Accepting** off.
3. **Templates** on the node: the VMID for each image (9000, 9001…).
4. **Manage IPs** on the region: the customer block, its gateway and prefix length.
5. **Plans**: set prices.
6. Create a test server yourself (below), then switch the node to **Accepting**.
7. Disable the `in-lab-1` region (development only; it does not exist in production unless seeded).
8. **Turn on the Proxmox firewall at datacenter level** (Datacenter → Firewall → Options → Firewall: Yes). Until then the per-server rules INRENT writes (SSH, HTTP, HTTPS, ping) are stored but **not enforced**. Before switching it on, add datacenter rules that allow 8006 and 22 from your admin network and Tailscale (100.64.0.0/10), or you can lock yourself out of the host.

## 5. Acceptance checklist on the first real node

- [ ] Hardware figures in admin match the machine.
- [ ] A Nano server for each image reaches **Running**; the "is running" notification arrives.
- [ ] SSH works with the selected key; the root password works.
- [ ] Correct public IP, gateway and DNS inside the server.
- [ ] Ports 22/80/443 and ping reach the server; another port does not.
- [ ] Shut down, power on, restart and force off all work and the status follows.
- [ ] Reinstall wipes the disk; the new password and keys work.
- [ ] Delete removes the VM in Proxmox; the IP goes to quarantine; the wallet shows the charge for the hours used.
- [ ] Usage charts show real numbers (disk once the guest agent runs).
- [ ] Stop the Proxmox API: the node turns **offline** in admin and new orders for that region are refused; restore it and it returns.
- [ ] Empty the test wallet below −1 day of cost: the server is suspended; top up: it comes back.

Failures show with their error in **Admin → Cloud VPS → Jobs**.

## 6. Browser console

```
browser (xterm.js)  ──wss console.inrent.ai/v1/serial?t=<ticket>──►  apps/console  ──wss (API token, pinned TLS)──►  Proxmox termproxy  ──►  VM serial0
```

- The server page's **Console** button opens `app.inrent.ai/vps/<id>/console`. The page asks the web app for a **ticket** (server action, needs `compute:write` because a console is root access). A ticket is HMAC-signed, names the user, organization and server, lives **60 seconds** and works **once** (nonce stored in Redis).
- The gateway accepts websockets only from INRENT origins, verifies and consumes the ticket, re-checks the permission and that the server is running, then opens Proxmox's `termproxy` on `serial0` with INRENT's own API token and relays bytes. The browser never sees the token or the hypervisor.
- Only keystrokes, resize and keep-alive messages are passed on. Sessions close after 30 minutes without typing or 4 hours in total. Every session is in the audit log (`vps.console_ticket`, `vps.console_opened`, `vps.console_closed`).
- Servers on simulator nodes get a pretend terminal so the flow can be tried without hardware.
- It is a serial console: templates need `serial0: socket` (the template recipe above has it). Customers log in as root with the password shown at creation or after a reinstall.

**Running it.** Development: `pnpm --filter @inrent/console dev` (port 8380; `pnpm dev` at the root starts it too). Production: run `apps/console` (`pnpm --filter @inrent/console build && node apps/console/dist/index.js`) next to the web app, route `console.inrent.ai` to it (already in `infrastructure/cloudflared/config.yml`; add the DNS route with `cloudflared tunnel route dns inrent-laptop console.inrent.ai`). It needs the same `.env` (database, Redis, `INTERNAL_SERVICE_SECRET`, `INRENT_ENCRYPTION_KEYS`, `NEXT_PUBLIC_ROOT_DOMAIN`).

A graphical (VNC) console for images without a serial getty is a later addition; the driver already has `console()` for Proxmox `vncproxy`.

## 7. More nodes

Register each node with its own API URL (clustered or not). Placement picks the node with the most free memory that has the image and room for the size. Switch **Accepting** off to drain a node before maintenance.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `VPS_BILLING_INTERVAL_HOURS` | 6 | How often whole hours are charged to the wallet. |
| `VPS_MAX_PER_ORG` | 10 | Servers an organization can run. |
| `VPS_WORKER_CONCURRENCY` | 4 | Hypervisor jobs one worker runs at a time. |
| `ALLOW_VPS_SIMULATOR` | unset | `true` allows simulator nodes in production (staging only). |
| `SIMULATOR_SPEED` | 1 | Development: higher makes simulated operations faster. |

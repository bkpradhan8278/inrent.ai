# Cloud VPS: from a physical server to servers customers can buy

INRENT sells KVM virtual servers on its own hardware, in the same account and from the same wallet as the AI API. This guide covers what is built, how it works, and how to connect a real Proxmox server. Read it before taking the first paying customer.

## What is real and what is simulated

| Part | State |
|---|---|
| Ordering, placement, IP assignment, job queue, monthly prepaid billing from the wallet, suspension and deletion after an unpaid renewal, console pages, admin pages | **Working.** Exercised end to end in the browser against the simulator. |
| Proxmox VE driver (`packages/services/src/vps/virt/proxmox.ts`) | **Working on real hardware** (Lenovo SR650, Proxmox VE 9.2.2, 27 Nov 2026): node registration through a limited API token, provisioning from a cloud-init template, reinstall, console. Also covered by protocol-level tests (`vpsProxmox.test.ts`) and a real-TLS pinning test (`vpsProxmoxTls.test.ts`). Snapshots, backups and firewall enforcement still need the acceptance checklist below. |
| Simulator driver | **Not real.** It creates no machines and returns synthetic metrics, so the platform can be developed without hardware. Everything on it is labelled *Simulated*, and it refuses to run in production unless `ALLOW_VPS_SIMULATOR=true` (staging only). |
| Browser console | **Working.** Text (serial, xterm.js) and Screen (graphical, noVNC) consoles through the console gateway (`apps/console`); both tested end to end on real VMs, including a root login. |
| Reset root password | **Working** on images that run the QEMU guest agent: tested on a real VM (reset, then root login with the new password through the Screen console). On an image without the agent it fails with a clear message and changes nothing, after retrying for about 45 seconds in case the server is still booting (also tested on a real VM). |
| Firewall editing, snapshots, daily backups, resize, rename | **Built** in the console (server page tabs) and the public API (`/v1/compute`). Proxmox firewall rules are enforced only once the datacenter firewall is on (step 4.8); snapshot, backup and resize still need the acceptance checklist below on the first production node. |

## How it fits together

```
Console (app.inrent.ai/vps)  ──►  server actions  ──►  @inrent/services/vps
                                                         instances.ts  validate, place, reserve IPs, charge the first month,
                                                                       write VpsInstance + VpsJob in ONE transaction
                                                         billing.ts    monthly charges to the CreditBalance ledger
Worker (apps/worker)  ── claims VpsJob (FOR UPDATE SKIP LOCKED) ──►  jobs.ts  ──►  VirtDriver (Proxmox | Simulator)
                      ── every 30 s  vps-metrics   (node + server usage)
                      ── every 10 min vps-billing  (renew, suspend, remind, resume, delete unpaid servers)
                      ── hourly      vps-janitor   (old metrics, leftover IPs and network changes, old backups and ISOs)
                      ── every 15 min vps-discounts (end due discounts of servers that do not renew)
```

The web app never talks to a hypervisor. It records intent; the worker carries it out and retries with backoff. Handlers are safe to run twice: the VM id is saved before any later step, so a worker that dies mid-way never creates a second VM.

### Billing (one wallet, a month in advance)

Code: `packages/services/src/vps/billing.ts` (charges, renewals, suspension, resume), `lifecycle.ts` (notices and deletion), `extraIps.ts`, `ipPool.ts`, and the pure rules in `packages/core/src/vpsBilling.ts` and `vpsLifecycle.ts`. The hourly price column `priceHourlyCents` is no longer used.

- **Price.** A server costs its plan's (or custom size's) monthly price plus the price of one public IPv4 (`vps.ipv4_monthly_cents`, below). Customers see one price with the address included. Plan prices are set in **Admin → Cloud VPS → Plans**, without the address. A plan without a price cannot be ordered. Existing servers keep the price they were ordered at.
- **Order.** The order transaction charges the whole first month: the discounted server price plus extra IPs. A short wallet is refused with `402 insufficient_credits`. With any discount the wallet must also hold at least one day of the list price (list price / 30); only the real charge is taken.
- **Period.** `billedThrough` is the end of the paid period. Period n ends at `addMonthsUtc(billingAnchorAt, n)`, so a server ordered on the 31st comes back to the 31st after a short month. `periodPriceCents` is what the current period was paid at, without backups.
- **Renewal.** The `vps-billing` job (every 10 minutes) renews running, off and reinstalling servers whose period is over: server price, backups and extra IPs together, all or nothing, one period from the old end. A failed (`ERROR`) server is not renewed; reinstalling it after its paid month ended charges a new month first. A renewal waits for a resize that is still pending.
- **Ledger.** Every charge is a `USAGE` entry and every refund a `REFUND` entry with `metadata.product = "vps"`, each with its own idempotency key. A charge holds the server's row lock, then the wallet's, always in that order, so a period is never charged twice and VPS charges never overdraw the wallet.
- **Reminders.** From 7 days before a renewal the wallet does not cover, one notice and billing email a day (`vps.renewal_reminder`), per organization and renewal date, with the amount, what to add, when the servers go off and when they are deleted.
- **Unpaid.** There is no grace period. If the wallet does not cover the whole renewal when the period ends, the next run of the job powers the server off (`SUSPENDED`, reason `billing`). The customer gets `vps.suspended` with the amount and the exact deletion time (IST). INRENT admins are emailed too: for a customer who paid by UPI, add the credits by hand.
- **Deletion.** `vps.suspended_delete_days` (PlatformSetting, default 1 = 24 hours, 1–90, 0 = never) after the suspension, the same job deletes the server with its disk, snapshots and backups. It is never deleted less than 24 hours after its latest notice was created, nor while a job is queued or running on it, and the wallet is tried once more first. Servers held by staff or with their organization, and staff test servers, are never deleted this way. **Hold** on a server suspended for billing stops its deletion.
- **Resume.** Once the wallet covers a new month, the server is charged and started within ten minutes, oldest suspension first. A new run of months starts then. A server released from a staff or organization hold inside its paid period starts without a charge.
- **Refunds.** A server that was never built (the build failed for good, or it was deleted before it finished) gets back everything charged for it, once, and its coupon use is given back; it can then only be deleted. A resize that fails is refunded, and so is the current month of a suspended server that cannot be started. Nothing else is refunded: a deleted server's part month is kept.
- **Backups** (+20% of the server price, without extra IPs). Turning them on charges the part of the paid period that is left, unless it was already paid. Turning them off refunds nothing.
- **Resize.** Going up charges the difference for the rest of the period when it is requested. Going down refunds nothing; the lower price applies from the next renewal.
- **Discounts.** A coupon or offer lowers the plan (or custom size) part of the price and the included IPv4, never extra IPs or a separate Windows licence charge. When the licence is included in the plan price, discounts apply to that base price as usual. While a discount runs, `priceMonthlyCents` holds the discounted price and `listPriceMonthlyCents` the price before it.
- AI usage spends the same wallet, so it can use up credits a renewal needs.

> **Before the first deploy with monthly billing:** set the IPv4 price, and check whether production already stores `vps.suspended_delete_days` (an old value such as 14 overrides the new default of 1).

### Public IPv4 addresses

- **Price setting** `vps.ipv4_monthly_cents` (PlatformSetting, paise, 0–1,000,000). It is added to every new server price for the included address, and is the price of each extra one. Unset: the included address adds nothing and extra addresses are not on sale. A change affects new orders, resizes and newly bought addresses; an address keeps the price it was bought at.
- **Extra addresses.** Up to 10 per server in all (`VPS_MAX_IPS_PER_SERVER`), bought with the order or later (`addExtraIps`, server running or off). Each is paid a full month when bought, then renews with the server; the first renewal charges only the part not paid yet. Removing one (`removeExtraIp`) refunds nothing. Free on staff test servers. Audit `vps.ips_added`, `vps.ip_removed`.
- **Setup.** The `network.apply` job writes the server's addresses to its `ipfilter-net0` set, then has the guest hold exactly the wanted extra ones through the QEMU guest agent (`setGuestAddresses`, scripts in `virt/guestNetwork.ts`). No restart, and no cloud-init change (that would run first boot again). Linux gets `/usr/local/sbin/inrent-extra-ips` with a boot service and a one-minute timer; Windows uses `New-NetIPAddress -PrefixLength 32 -SkipAsSource`. It runs after a purchase or removal, after first boot, after a restore, and at the next start of a server that was off.
- **When the guest cannot be reached** (no agent, own ISO, unsupported system), the address still belongs to the server: `configNote` says why and the customer adds it by hand. The hourly janitor keeps trying for 24 hours, and every start tries again.
- **Release.** A deleted server's addresses are free again as soon as its VM is gone, a removed one once it has left the allow-list. There is no quarantine any more, except for 24 hours when a delete gave up without being able to check that no VM is left. Orders take never-used addresses first, then the one released longest ago.

### Custom sizes, coupons and offers

**Custom sizes.** Customers can pick vCPU, memory and SSD instead of a plan (shared CPU only). The monthly price is the owner's formula, rounded up to a whole rupee (`packages/core/src/vpsCustomPricing.ts`):

`P = [ (L + I/A + I·(m + r)) / N ] × [ (C/2 + R/4 + S/50) / 3 ]` with C = vCPU, R = memory in GB, S = SSD in GB.

The second bracket is 1 for 2 vCPU / 4 GB / 50 GB, so the first bracket is that size's price. The parameters are the owner's settings, kept in the platform setting `vps.custom_pricing` (JSON: `enabled`, `L`, `I`, `r`, `A`, `m`, `N` and `limits`):

| Parameter | Meaning | Allowed |
|---|---|---|
| `L` | Fixed running cost of the machine per month, in ₹ | ≥ 0; no default, must be entered |
| `I` | Investment (hardware cost), in ₹ | ≥ 0; no default, must be entered |
| `r` | Target monthly return on `I`, as a fraction (0.05 = 5%) | 0–1 |
| `A` | Months the investment is written off over | ≥ 1 |
| `m` | Monthly maintenance as a share of `I`, as a fraction | 0–1 |
| `N` | Benchmark-size servers one machine is sold as | > 0 |

`r`, `A`, `m` and `N` start at the owner's defaults (`VPS_CUSTOM_PRICING_DEFAULTS` in `vpsCustomPricing.ts`); this guide does not repeat the numbers, which are business decisions: read them in the admin card. `limits` are the sizes customers may choose (default 1–8 vCPU, 1–32 GB memory, 25–400 GB SSD in 5 GB steps). Custom sizes stay off, and cannot be turned on, until L and I are entered (or while they would make every price ₹0). Customers and the API never see the parameters, only prices. A custom server has no plan (`planId` null): it takes its transfer and disk/network limits from its *profile plan* (`limitsPlanId`), the dearest active priced shared plan not dearer than the custom price (else the cheapest). Image minimums apply; Windows custom sizes start at 2 vCPU / 2 GB (`WINDOWS_CUSTOM_MIN`) and 40 GB of disk, and need the same licensed template and switch as plans. If plans carry a Windows licence add-on, a custom size pays the add-on of the smallest such plan with at least as many vCPUs (else the biggest); otherwise the licence is included in the custom price. Staff test servers may use custom sizes, with any image, even while they are off. Servers resize to plans or custom sizes with the same rules as plan resizes. Changing the setting only affects new orders and resizes; existing servers keep their price. Audit action `admin.vps_custom_pricing_updated` (with from/to).

**Coupons and offers** (`VpsCoupon`). A coupon has a code the customer types; an offer (`autoApply`) has no code and applies by itself to orders it fits, the largest monthly saving winning. A typed code replaces any offer; one discount per server; never on staff test servers. Each has a percentage (the discounted price rounded down to the paisa) or a fixed amount off per month (never below 0), a duration in paid months from the order (empty = the life of the server), optional start and end dates, a total use limit, a per-organization limit (default 1, which also holds per person across every organization they order for: `VpsCouponRedemption.userId`), "new customers only" (neither the organization, nor the person ordering, nor any other organization they belong to ever had a non-staff server, deleted ones included; builds that failed or were cancelled before they ran do not count), plans it is valid for (empty = all) and whether custom sizes get it. Each server ordered with one is a `VpsCouponRedemption`; the coupon row is locked while the order is written, so the limits hold under concurrent orders. A server whose build fails, or that is deleted before it was built, gives its redemption back and is refunded. The wallet must hold at least one day of the list price, so a discount (even 100%) never lets a server be ordered from an empty wallet. A typed code counts against a guessing limit: 10 different failing codes per 10 minutes per organization and per person (Redis; the same code again does not count), then `coupon_rate_limited`. Once a coupon has been used, its discount terms and code are fixed (create a new one instead); name, description, dates, limits, plans and active can still change. Every change is audited (`vps.coupon_created`, `vps.coupon_updated` with from/to, `vps.coupon_deactivated`).

**Setting it up (admin).**

1. **Admin → Cloud VPS → Plans → Custom sizes**: enter L and I (and change r, A, m, N or the size limits if needed). The card shows the formula's price for a few example sizes, including the 2 vCPU / 4 GB / 50 GB benchmark: check it against the fixed plans before going further. Save.
2. Make sure at least one **shared** plan is on sale: custom servers take their transfer and disk/network limits from one, and custom orders are refused while none is.
3. Switch **Offer custom sizes** on. The order page, the marketing VPS page and `GET /v1/compute/custom-sizes` show custom sizes from then on (while a shared plan is on sale).
4. **Admin → Cloud VPS → Coupons & offers → New coupon** (a code customers type) or **New offer** (no code, applies by itself): name (shown to customers), percentage or fixed ₹ amount off per month, duration in months (empty = the life of the server), optional start and end dates, total and per-organization use limits, new customers only, plans (none ticked = all) and whether custom sizes get it. Codes are 3–32 characters, A–Z, 0–9, `-` and `_`, stored in capitals. **Redemptions** lists which organization used it on which server. Switch **Active** off to stop new uses; servers that already have the discount keep it until it ends.

Customers see the discount in the order summary and on the server's **Cost** card (list price, discount, when it ends). The public API takes `custom` and `coupon` on `POST /v1/compute/servers`, `custom` on resize, and has `GET /v1/compute/custom-sizes`, `/offers`, `/quote` and `/servers/{id}/resize/quote`; server objects carry `price.list_monthly_inr` and `price.discount` ([API](api.md#cloud-vps)).

**When a discount ends.** A 1-month discount covers exactly the first paid month, an n-month one exactly n. The renewal that starts after its end puts the server back to its list price before charging, notifies the organization (`vps.discount_ended`, emailed to billing roles) and is audited. If a server lapses and starts again later, the discount never covers more months than were left. The worker's `vps-discounts` job (queue `vps-maintenance`, every 15 minutes) only tidies up servers that do not renew (suspended, failed or deleted). A resize keeps a running discount: a percentage applies to the new price, a fixed amount up to it. If the coupon is not valid for the new size (not one of its plans, or a custom size it does not allow), the discount ends with the resize (audited `vps.discount_ended`, reason `resize_not_eligible`); the resize quote shows the price without it.

## Hardware before customers

- Enough RAM: memory runs out long before CPU. 256–512 GB ECC for a node you sell from.
- Two NVMe/SSD drives in a **ZFS mirror** (never a single disk).
- Out-of-band management (IPMI/iDRAC/iLO) reachable only from your admin network.
- A **public IPv4 block** from your data centre or upstream (a /27 or larger) plus its gateway, usable directly on the node's uplink (on-link: each server talks to the DC's gateway itself, so the switch port must accept many MAC addresses). A block routed only to one host address needs a different bridge design. A Cloudflare Tunnel is fine for the website but cannot give customer servers public addresses.
- Moving the existing node (and the inrent.ai VM on it) into a data centre: [colocation-runbook.md](colocation-runbook.md).

## 1. Install Proxmox VE

1. Install Proxmox VE 9 from the ISO with **ZFS (RAID1)** across the two drives.
2. Give the host a management IP on a private or firewalled network. The API (port 8006) must be reachable from the INRENT worker and **nowhere else** (Tailscale between the INRENT host and the node works well).
3. Create the public bridge `vmbr0` on the uplink that carries your customer IP block.
4. `apt update && apt full-upgrade`.

## 2. Build cloud-init templates

One template per image you sell, built with `infrastructure/proxmox/build-template.sh` on the node itself (as root). From a checkout:

```bash
ssh root@<node> apt install -y libguestfs-tools
ssh root@<node> mkdir -p /root/inrent
scp infrastructure/proxmox/*.sh root@<node>:/root/inrent/
ssh root@<node> bash /root/inrent/build-template.sh ubuntu-24.04 9003
```

It downloads the vendor's cloud image, applies all updates, installs the QEMU guest agent and unattended security upgrades, and converts the result to a template. A build takes about 2–10 minutes, most of it downloading the image and the updates; run it in the background with a log, e.g. `mkdir -p /var/log/inrent-templates && setsid nohup bash /root/inrent/build-template.sh debian-12 9004 > /var/log/inrent-templates/debian-12.log 2>&1 &`. Do not copy new scripts over ones a build is running (bash reads a running script from its file): copy them under another name and `mv` them into place. [Images and templates](#images-and-templates) has the image list, the VMIDs and the refresh.

INRENT turns off cloud-init's package upgrade at first boot, so a template must already carry its updates and automatic security updates. Templates made before `build-template.sh` (the old manual builds that only added the guest agent, such as 9001) get neither: rebuild them with the script.

## Images and templates

| Image | Template VMID | Name on the node |
|---|---|---|
| `ubuntu-24.04` | 9003 | `tpl-ubuntu-24.04` |
| `ubuntu-22.04` | 9002 | `tpl-ubuntu-22.04` |
| `debian-13` | 9005 | `tpl-debian-13` |
| `debian-12` | 9004 | `tpl-debian-12` |
| `windows-server-2022` | 9010 | evaluation, staff-only: see [Windows Server](#windows-server) |

`almalinux-9` (9006) and `rocky-9` (9007) were retired on 3 Dec 2026: the owner chose not to offer them, so both images are switched off in INRENT (no template mapped) and the templates were destroyed on pve. Customers who need either can still install it from the ISO library (AlmaLinux 9.9 and Rocky Linux 9.9 minimal stay listed). To offer them again: `bash refresh-templates.sh almalinux-9 rocky-9` on pve (they are no longer in its default list), map the VMIDs on the node's **Templates** screen, then switch the images on.

- The scripts never use 9000 or 9001. 9001 (`tpl-ubuntu-2404-agent`) is the old template built by hand; keep it as a fallback until 9003 is mapped everywhere. The builder refuses to overwrite a VM that is not an INRENT template.
- **After a build**, map each VMID to its image on every node: **Admin → Cloud VPS → Nodes → Templates** on the node (see [Registering the templates in production](#registering-the-templates-in-production)).
- **Refresh.** `refresh-templates.sh [image ...]` rebuilds the templates from the vendors' current images under the same VMIDs, so nothing changes in Admin. Nothing schedules it: run it by hand as root on the node, off-peak, e.g. monthly (`ssh root@<node> bash /root/inrent/refresh-templates.sh`). To schedule it, add a cron line such as `0 3 1 * * root bash /root/inrent/refresh-templates.sh` in `/etc/cron.d/inrent-templates`. Logs go to `/var/log/inrent-templates/<date>.log`. After a refresh, create one test server per image (as below).
- While replacing, the new template is built at a staging VMID (VMID + 1000, e.g. 10003). The builder waits for running clones of the old template (customer creates) before destroying it. A failure before the swap, or a template that stays locked, keeps the old template and removes the staging VM, so running it again works. If the copy fails after the old template was destroyed, the staging VMID holds the new template and the script says so (refresh prints an `ALERT`): map the staging VMID in Admin, or free space and `qm clone <staging> <vmid> --full 1`, then `qm template <vmid>`.
- One `build-template.sh` runs at a time on a node (a lock in `/run/lock`): a second one, such as a manual build during a scheduled refresh, stops at once with "another build-template.sh is running on this node". A failed build removes only a VM it created itself, never another build's template or staging VM.
- **What the builder handles per image** (each found on the first real builds): images smaller than 4 GB are grown first, or Ubuntu 22.04's full upgrade runs out of space; `needrestart` is suspended, or Ubuntu 22.04's upgrade hangs without a terminal; on AlmaLinux and Rocky the image's own kernel command line is pinned while `dnf` installs a new kernel (Rocky's image has no `/etc/kernel/cmdline`, so the new kernel's boot entry got the build appliance's `root=` and the server stopped in the dracut shell), boot entries of removed kernels are deleted, and SELinux labels are set with the image's own `setfiles` (virt-customize's relabel needs tools Debian's libguestfs lacks and otherwise leaves `/.autorelabel`, which costs every new server a full relabel and a reboot on first boot). Every package step has a time limit (45 minutes for the upgrade, 20 minutes for the rest), so a hang fails the build instead of blocking a refresh.
- Tests: `bash infrastructure/proxmox/test/build-template.test.sh` runs the builder and the refresh against fake Proxmox tools (CI runs it with ShellCheck).

### Built and tested (30 Nov 2026)

Built on node `pve` (Proxmox VE 9.2.2) with `build-template.sh`, each vendor checksum read from the vendor's checksum file over HTTPS, verified by Proxmox's download and again by the script:

| VMID | Image | OS in the template | Vendor checksum |
|---|---|---|---|
| 9002 | `ubuntu-22.04` | Ubuntu 22.04.5 LTS, kernel 5.15.0-204 | SHA256 `77d19e53656f87c95f1f6c6be59c789083b3f77fa08f9d88011ee04085c61f87` (`jammy-server-cloudimg-amd64.img`) |
| 9003 | `ubuntu-24.04` | Ubuntu 24.04.5 LTS, kernel 6.8.0-151 | SHA256 `04e8f2461a16a44e78a370284471f29616cdd9baf1893df25807b71f985b6c94` (`noble-server-cloudimg-amd64.img`) |
| 9004 | `debian-12` | Debian 12 (bookworm), kernel 6.1.0-57 | SHA512 `946b917a37882f16e5b3b0b2cbe5744637d0cd36190b5b53cbb21d14a54557d5b45e9e523021b8f52c1707dbe470489f3515458e0680ded76ee2574b4a8daf1b` (`debian-12-genericcloud-amd64.qcow2`) |
| 9005 | `debian-13` | Debian 13 (trixie), kernel 6.12.118 | SHA512 `76488ba3bea2349cc595fedad7748b8ba98d6b36da398eaf2bbbae3db896ba1017d4ff41cd277926784cef2c1c11145a0d600f9b4afde9b8f174d698db0cda03` (`debian-13-genericcloud-amd64.qcow2`) |
| 9006 | `almalinux-9` | AlmaLinux 9.9, kernel 5.14.0-741.27.1 | SHA256 `50e428e36083531995df84302268b95f0bf30db1d5e6b931f73dc40642dd77bb` (`AlmaLinux-9-GenericCloud-latest.x86_64.qcow2`) |
| 9007 | `rocky-9` | Rocky Linux 9.9, kernel 5.14.0-741.28.1 | SHA256 `4f88f4209de50813d8054ab97309e7169a580206a0c4ea04f375d36c4846d50e` (`Rocky-9-GenericCloud-Base.latest.x86_64.qcow2`) |

Each was then registered for the dev node and checked with one staff test server (Nano, 25 GB, static address on the LAN) created through INRENT and deleted through INRENT afterwards. Every server: root logged in over SSH with the password INRENT showed once; `cloud-init status` done with no errors; no package upgrade at first boot (cloud-init's upgrade module did nothing; the updates were applied when the template was built); the guest agent answered (`qm guest cmd <vmid> ping`); new SSH host keys and machine-id; automatic updates on (`unattended-upgrades` and `apt-daily-upgrade.timer`, or `dnf-automatic.timer` with `upgrade_type = security`); SELinux enforcing on AlmaLinux and Rocky. **Reset root password** (through the guest agent) was checked on Ubuntu 22.04, Debian 12, AlmaLinux 9 and Rocky Linux 9, each logging in with the new password.

Time from **Create** to root password login over SSH, and to `cloud-init status` done. Cloning, configuring and starting took about 20–25 seconds of it when servers were created one or two at a time; the second figure in brackets is from three creates at once.

| Template | Login | cloud-init done |
|---|---|---|
| 9002 `ubuntu-22.04` | 53–56 s | 58–62 s |
| 9003 `ubuntu-24.04` | 48 s (67 s) | 50 s (69 s) |
| 9004 `debian-12` | 43–48 s | 44–49 s |
| 9005 `debian-13` | 36–38 s | 38–40 s |
| 9006 `almalinux-9` | 38 s (53 s) | 40 s (55 s) |
| 9007 `rocky-9` | 38 s (53 s) | 40 s (56 s) |

**Before** (9001, the hand-built Ubuntu 24.04 template, with the first-boot upgrade INRENT used to ask for, measured by re-running cloud-init's first boot on a server cloned from 9001): cloud-init finished **272 seconds** after start, having upgraded 79 packages and installed 6 (a new kernel among them). With the upgrade off (as now), a 9001 server finishes cloud-init within seconds of booting but carries those 79 pending updates. 9001 also does not accept root password logins over SSH (only keys and the console), because its image keeps Ubuntu's `PasswordAuthentication no`.

### Registering the templates in production

Production uses the same node, so the same VMIDs apply. On **admin.inrent.ai** (2FA required):

1. **Cloud VPS → Nodes**, the node's **Templates** button. For each image enter its VMID from the table above and **Save** that row: `ubuntu-24.04` 9003 (replaces 9001), `ubuntu-22.04` 9002, `debian-13` 9005, `debian-12` 9004 (`almalinux-9` 9006 and `rocky-9` 9007 until they were retired on 3 Dec 2026). Leave `windows-server-2022` as it is (9010, Evaluation).
2. **Cloud VPS → Images**: the **Templates** column now shows the node and VMID for each image. Switch **Offered** on for the images you want customers to see (and off for any without a template).
3. **Cloud VPS → Create test server**: one server per image. Log in as root with the password shown once (SSH, or the Text console), check `cloud-init status` says `done`, then delete the server.
4. Keep 9001 on the node for a while as a fallback; servers are full clones, so nothing depends on it once 9003 is mapped. Remove it later with `qm destroy 9001` on the node.

## Windows Server

**Licensing (owner decision).** Windows Server is offered to customers only once INRENT holds a Microsoft **SPLA** licence. Until then it is **staff-only**: staff test servers (Admin → Cloud VPS → Create test server) and staff tooling. The template INRENT builds comes from Microsoft's **Windows Server 2022 Evaluation** ISO, which Microsoft licenses for internal evaluation and testing only, for **180 days** from installation (each server's clock starts at its own first boot; the evaluation shuts down hourly once it expires). Such a template is an **evaluation** template and the services make it impossible to use for a customer: no setting, API call or admin switch changes that. Do not invent or publish Windows prices.

### How the gate works

- Every template mapping (Admin → Cloud VPS → Images, per node) has a licence: Linux templates `NONE`; a Windows template is **Evaluation** (the default, and what a Windows mapping without a licence counts as) or **Licensed (SPLA)**.
- Customers see a Windows image only through a **Licensed** template and while the platform setting `vps.windows.customer_enabled` is `true` (default `false`, switch on the Images tab, needs a fresh re-authentication). A plan may have a separate Windows licence charge (`VpsPlan.windowsLicenseMonthlyCents`, paise per month); when null, the licence is included in the plan's base price. Admin refuses to switch the setting on while every Windows template is an evaluation build.
- This is enforced in the services (`packages/services/src/vps/windows.ts`, `orderCatalog`, `createInstance`, `reinstallInstance`), so the customer console, the API (`/v1/compute/images`, `/v1/compute/servers`) and the order page all follow it. To a customer, an evaluation image looks like an unknown image. API image objects expose `family`, `os` (`linux`/`windows`), the minimums and the login user; never the licence or the template.
- **Billing.** When configured, the plan's `windowsLicenseMonthlyCents` is added to the server's monthly price at order time and kept on resize. If unset, Windows is billed at the plan's base price. Staff test servers stay free. A customer's server cannot be reinstalled between Linux and Windows (the price differs); staff test servers can.

### What a Windows server is

- Image `windows-server-2022` (family `windows`, minimum **40 GB disk and 2 GB memory**: Nano's 25 GB is filtered out with the reason shown), login **Administrator**. The password is generated to Windows' complexity rule (20 characters with upper case, lower case, digits and symbols `!@#-_=+`) and shown once, like root on Linux. SSH keys do not apply (the API refuses them for Windows; the order page hides them).
- Proxmox configuration (`ProxmoxDriver.configForm`): `ciuser Administrator`, `cipassword`, `ipconfig0`, `nameserver`, `citype configdrive2`, `ostype win11`; the same NIC (MAC kept), firewall, anti-spoofing and plan limits as Linux. No serial port. Proxmox keeps a Windows cloud-init password in plain text (Cloudbase-Init cannot use a hash), so INRENT deletes `cipassword` from the VM configuration as soon as the guest reports setup finished. That change gives the VM a new cloud-init instance id, so INRENT first limits Cloudbase-Init inside the guest to `ExtendVolumesPlugin`; otherwise the next stop and start would set a random Administrator password and drop the extra IP addresses. The same step sets Windows Update to download and notify (`AUOptions` 3, `NoAutoRebootWithLoggedOnUsers` 1 under `HKLM\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU`), so a server never restarts on its own in the night; the customer installs updates when it suits them.
- **First boot** takes about 5–10 minutes (sysprep specialize, then Cloudbase-Init: static network, disk extended, Administrator password, computer name, one restart). The server is `RUNNING` but its progress bar stays at **First-boot setup** until the first-boot watch (`checkGuestSetup`, see Build progress) reads Cloudbase-Init's marker `C:\ProgramData\INRENT\setup-complete.txt` through the guest agent. Then it sends the ready notice. After 25 minutes without the marker it shows the server as ready anyway, with a note. Password resets are refused until setup is done (Cloudbase-Init would overwrite them).
- **Computer name**: the hostname, cut to 15 characters (a Windows limit).
- **Firewall defaults**: inbound TCP 3389 (RDP), 80, 443 and ping; outbound TCP 25 stays blocked like on Linux. A staff reinstall from Linux to Windows adds the 3389 rule (and 22 the other way).
- **Console**: Windows has no text console (the template has no serial port); the console page opens the **Screen** console, with **Ctrl+Alt+Del** and **Paste text** for the password. The Text tab is greyed out with the reason, and the console gateway refuses a text-console ticket for Windows.
- **Connect panel**: RDP address, user, a **Download .rdp file** button (no password inside), short steps for Windows (`mstsc`), macOS / iPhone / iPad / Android (Microsoft's Windows App or Remote Desktop app), and a note when the address is private (LAN-only).
- **Reset password** works through the guest agent (`agent/set-user-password` for Administrator, i.e. `guest-set-user-password`).
- **Resize**: the disk grows on the hypervisor; Cloudbase-Init's ExtendVolumes extends C: at the next boot (a resize happens with the server off, so at the next power-on). Staff test servers cannot be resized (like Linux ones): the server page's **Resize** tab says so instead of listing plans, and the API's `GET /v1/compute/servers/{id}/resize` lists none (`resizeUnavailableReason` in `manage.ts`).
- **Simulator**: the dev lab maps `windows-server-2022` to the simulator node as an Evaluation template, so the same gating applies; its first boot "takes" one simulated minute and it has no screen.

### Building the template

`infrastructure/proxmox/build-windows-template.sh` (with the files in `infrastructure/proxmox/windows/`) builds it unattended, as root on the node:

```bash
ssh root@<node> mkdir -p /root/inrent
scp -r infrastructure/proxmox/build-windows-template.sh infrastructure/proxmox/windows root@<node>:/root/inrent/
ssh root@<node> bash /root/inrent/build-windows-template.sh 9010 --ip <free address>/24 --gw <gateway>
```

1. Downloads (once; reused later) Microsoft's evaluation ISO through the Evaluation Center link (resolved to its final URL) and the stable virtio-win ISO into storage `local` with the Proxmox `download-url` API, and checks the Windows ISO's SHA-256 (`--win-sha256`; Microsoft publishes none, so the default is the hash INRENT computed, below). Downloads the official Cloudbase-Init MSI; inside the guest, `setup.ps1` refuses it unless its Authenticode signature is valid and from Cloudbase Solutions, and the virtio-win MSIs (which Red Hat does not Authenticode-sign; the drivers inside are WHQL-signed) are only refused if their signature is tampered with: their signer and SHA-256 go into the build log. All three SHA-256 hashes go into the template's description.
2. Builds a small ISO with `autounattend.xml` (Standard, Desktop Experience, en-US, India Standard Time, one NTFS partition so C: can always be extended) and the build files. A random build-only Administrator password goes into it; it is never stored, and the guest replaces it with another random one before sysprep. No product key.
3. Creates the VM: q35, SeaBIOS, host CPU, VirtIO SCSI single, VirtIO network, balloon, standard VGA (for the Screen console), guest agent, no serial port. During the build it runs with 2 vCPUs and disk I/O capped at 80 MB/s (`--build-cores`, `--build-mbps`) so it stays gentle on a node with production VMs; the template keeps no cap.
4. Inside (`windows/setup.ps1`, a reboot-safe state machine run as SYSTEM): VirtIO drivers and the QEMU guest agent, Remote Desktop with Network Level Authentication and its firewall rules, ping allowed, High performance power plan, Server Manager off at logon, Cloudbase-Init (ConfigDrive; plugins: hostname, static network, extend volumes, SetUserPassword, local scripts), Windows Update through the built-in update API within `--update-minutes` (default 150; a summary stays in `C:\ProgramData\INRENT\template-updates.txt`), DISM component clean-up, then `sysprep /generalize /oobe /shutdown` with INRENT's `Unattend.xml`.
5. Detaches the install media, adds the cloud-init drive (`citype configdrive2`, user Administrator) and converts the VM to a template.

Progress is printed from the guest's status file (read through the guest agent); the log is `/var/log/inrent-templates/windows-<vmid>.log` when started as below. A failure inside Windows stops the build and leaves the VM running for inspection (`C:\inrent-build\build.log`); other failures remove it. If the node reboots or loses power during a build, start the script again with the same options plus `--resume`: it starts the stopped build VM, whose guest carries on from the stage it reached, and finishes the template (never use `--resume` after the log says "Sysprep finished").

**Refresh.** Windows evaluation templates should be rebuilt at least every few months (updates; Microsoft's evaluation period is 180 days and INRENT does not track or reset it, so treat evaluation test servers as short-lived and delete them when done): `bash build-windows-template.sh 9010 --replace --ip … --gw …`. It builds at the staging VMID 10010 and swaps it in like the Linux builder. Running it in the background: `mkdir -p /var/log/inrent-templates && setsid nohup bash /root/inrent/build-windows-template.sh 9010 --replace --ip … --gw … > /var/log/inrent-templates/windows-9010.log 2>&1 &`.

**Licensed (SPLA) template, later.** Build it from the SPLA media Microsoft provides (not by converting the evaluation build), with the SPLA product key or KMS setup as Microsoft's SPLA terms require, at its own VMID; map it as **Licensed (SPLA)**; optionally set `windowsLicenseMonthlyCents` on plans to charge a separate add-on (otherwise the licence is included in the plan price); then switch on **Offer to customers**.

### Registering the template in production (staff-only)

The production app uses the same Proxmox node and the same VMID:

1. Deploy the release with migration `20261130090000_vps_windows` (it adds the image `windows-server-2022`; it is not orderable anywhere until mapped).
2. **Admin → Cloud VPS → Nodes → pve-01 → Templates**: Windows Server 2022 → `9010`, licence **Evaluation** → Save.
3. **Admin → Cloud VPS → Images**: the image shows "Evaluation · staff only"; leave **Offer to customers** off (admin refuses to turn it on anyway).
4. Check with a staff test server (Create test server → Windows Server 2022, a plan with at least 50 GB), wait for setup, log in on the Screen console and over RDP, then delete it.

### Built and tested

Template `9010` (`tpl-windows-2022-eval`) was built on node `pve` on 2026-11-30 and exercised end to end from the dev stack (node `pve-01`, region `in-test-1`, plan Starter, address from 192.168.1.200-209).

| Item | Value |
|---|---|
| Windows ISO | `SERVER_EVAL_x64FRE_en-us_2022.iso` (Microsoft Evaluation Center, Windows Server 2022 build 20348.169), SHA-256 `3e4fa6d8507b554856fc9ca6079cc402df11a8b79344871669f0251535255325` (Microsoft publishes none; this is the computed hash) |
| virtio-win ISO | `virtio-win-0.1.302.iso` (fedorapeople stable), SHA-256 `303f7ae40dad495d6ae474fdc571df58958a4dbc5c37a522d80f9a203867949d` |
| Cloudbase-Init | `CloudbaseInitSetup_1_1_8_x64.msi`, SHA-256 `0e7fa42e0cbc0ce7657f85730b0c6cc7afc4087a3639df0ff51a721a0be19bd5`, Authenticode valid, signer Cloudbase Solutions Srl |
| Windows Update | 2026-09 and 2026-11 cumulative updates and the .NET and Defender updates installed (three rounds, about 80 minutes, within the 100-minute budget); the OS was up to date on the build date |
| Build time | Windows Setup about 14 minutes; drivers and Cloudbase-Init about 2 minutes; updates about 80 minutes; component cleanup, sysprep and template conversion about 25 minutes (disk limited to 80 MB/s during the build) |

Results on a server created through the staff "Create test server" dialog (Windows Server 2022, Starter, 50 GB): the page showed "Windows is finishing setup" for about 2 minutes, then Ready; TCP 3389 and ping answered from the laptop over the Tailscale subnet route; the guest agent reported host name `WIN-E2E`, the static address, gateway and DNS from the cloud-init drive, time zone India Standard Time, and C: of 50 GB (extended from the template's 40 GB); the generated Administrator password logged in (checked with Windows' LogonUser and on the Screen console after Ctrl+Alt+Del); Reset password through INRENT applied in about 1.4 seconds through the guest agent and replaced the old password; a Windows to Windows reinstall came back Ready with a working new password; deleting the server through INRENT removed the VM and put its address into quarantine. Proxmox kept no `cipassword` in the VM configuration after first boot.

Known cosmetic items of this template: the first logon shows Windows' "Networks" discoverability prompt and the Shutdown Event Tracker box (both switched off in `setup.ps1` for the next build). Cloudbase-Init's ExtendVolumes plugin logs a COM error on the first service pass and succeeds on the next boot pass; the disk is extended either way.

## 3. Create an API token for INRENT

Never give INRENT `root@pam`:

```bash
pveum user add inrent@pve --comment "INRENT control plane"
pveum role add INRENTControl --privs "VM.Allocate VM.Clone VM.Config.CDROM VM.Config.CPU VM.Config.Cloudinit VM.Config.Disk VM.Config.HWType VM.Config.Memory VM.Config.Network VM.Config.Options VM.Monitor VM.Audit VM.PowerMgmt VM.Snapshot VM.Snapshot.Rollback VM.Backup VM.Console VM.GuestAgent.Unrestricted Datastore.AllocateSpace Datastore.Audit Sys.Audit SDN.Use"
pveum acl modify / --users inrent@pve --roles INRENTControl
pveum user token add inrent@pve control --privsep 0
```

`VM.GuestAgent.Unrestricted` lets INRENT set a password through the guest agent (Proxmox VE 9 has separate guest-agent privileges; on an existing role add it with `pveum role modify INRENTControl --append 1 --privs VM.GuestAgent.Unrestricted`). The token is printed once; the credential is `inrent@pve!control=<secret>`. Pin the self-signed certificate:

ISOs (see [ISOs, blank servers and rescue mode](#isos-blank-servers-and-rescue-mode)) need two more privileges: `Datastore.AllocateTemplate` (download an ISO to the ISO storage and delete it) and `Sys.AccessNetwork` (Proxmox VE 8.1 and later: lets `download-url` and `query-url-metadata` reach the internet; the older alternative, `Sys.Modify` on `/`, is far broader and not needed). Proxmox checks the first on `/storage/<iso storage>` and the second on `/nodes/<node>`, so grant them there in a role of their own rather than on `/`. **Grant `INRENTControl` on the same paths in the same command:** a role set on a deeper path replaces, for that user, everything inherited from `/` (it does not add to it). With `INRENTIso` alone on `/nodes/pve` the token loses `Sys.Audit` there, the node turns ERROR in INRENT and new servers are refused.

```bash
pveum role add INRENTIso --privs "Datastore.AllocateTemplate Sys.AccessNetwork"
pveum acl modify /storage/local --users inrent@pve --roles INRENTControl,INRENTIso   # the node's ISO storage
pveum acl modify /nodes/pve --users inrent@pve --roles INRENTControl,INRENTIso       # each node's name
pveum user permissions inrent@pve --path /nodes/pve   # must list Sys.Audit and Sys.AccessNetwork
```

Undo with `pveum acl delete <path> --users inrent@pve --roles INRENTIso` on both paths (leaving `INRENTControl` there is harmless: it is what `/` already grants).

Without them every ISO download fails with a 403 on the node (the job's error says so) and nothing else is affected.

```bash
openssl x509 -in /etc/pve/local/pve-ssl.pem -noout -fingerprint -sha256
```

## 4. Register the node in INRENT

**Admin → Cloud VPS**:

1. **Regions & IPs → Add region**, e.g. `in-bbi-1`, "India · Bhubaneswar".
2. **Nodes → Add node**: driver Proxmox, API URL `https://<management-ip>:8006`, the token (stored encrypted with `INRENT_ENCRYPTION_KEYS`, never shown again), Proxmox node name, VM storage (`local-zfs`), **backup storage** (required, and never the VM storage: a Proxmox Backup Server on other hardware, or at least another pool), bridge (`vmbr0`), TLS fingerprint. INRENT connects **before** saving and reads the real CPU, RAM and disk. A new node starts with **Accepting** off.
3. **Templates** on the node: the VMID for each image (see [Images and templates](#images-and-templates)).
4. **Manage IPs** on the region: the customer block, its gateway and prefix length.
5. **Plans**: set prices (without the IPv4 address), and the price of one public IPv4 a month.
6. Create a test server yourself (below), then switch the node to **Accepting**. INRENT refuses while the datacenter firewall (step 8) is off or the backups would land on the VM storage; **Test** on the node lists what is missing.
7. Disable the `in-lab-1` region (development only; it does not exist in production unless seeded).
8. **Turn on the Proxmox firewall at datacenter level** (Datacenter → Firewall → Options → Firewall: Yes). Until then the per-server rules INRENT writes (SSH, HTTP, HTTPS, ping) are stored but **not enforced**, and neither is IP anti-spoofing: every VM's firewall has `ipfilter` and `macfilter` on, with only the server's own addresses in its `ipfilter-net0` IP set, so it cannot send from another customer's IP. Every VM firewall also starts with an INRENT rule that drops outbound TCP port 25 (comment `INRENT: outbound SMTP (TCP 25) blocked…`), above the customer's rules. A customer who turns their firewall off gets an accept-all inbound policy; the VM firewall itself (anti-spoofing and the port 25 block) stays on. Before switching it on, add datacenter rules that allow 8006 and 22 from your admin network and Tailscale (100.64.0.0/10), or you can lock yourself out of the host.

### Capacity: how much of a node is sold

The **Capacity** button on a node card (Admin → Cloud VPS → Nodes) sets how much of the node INRENT sells. The dialog shows what the new values leave to sell and what is sold now, with the same maths that places orders. INRENT refuses a change that would leave less to sell than is already sold, and audits every change (`vps.node_updated`, with each field's old and new value). The node's cores, RAM and disk come from **Test**.

- **Shared vCPUs per physical core** (1–8): sellable vCPU = physical cores (not threads) × this. On 40 cores, 2 sells 80 vCPU and 2.5 sells 100. A dedicated vCPU counts as this many shared ones.
- **RAM overcommit** (1–2): keep it at 1. Above 1 INRENT sells more memory than the host has, and when customers use it Proxmox kills VMs to free memory.
- **Reserved RAM**: kept out of sale for the Proxmox host, the INRENT app VM (VM 110) and each VM's own overhead. Sellable RAM = (installed − reserved) × RAM overcommit.
- **Reserved disk**: kept out of sale on the VM storage for the app VM's disk, the templates and free space in the thin pool (a full thin pool stops every VM on it). Sellable disk = VM storage − reserved.

### VM disk storage: moving customer disks to a new disk

A node keeps every customer disk (and its snapshots) on one Proxmox storage, its **VM disk storage**, shown as **VM disks →** on the node card. Templates can stay where they are: a server is a full clone from its template onto the VM disk storage, so templates and the INRENT app VM may sit on another storage. Staff change it on the node card (**VM disks → Change**, `compute:write`); INRENT refuses:

- while the node is **Accepting** (turn it off first; also refused together with turning it on);
- while the node has any server, staff test servers included: their disks stay on the old storage, so delete them first, or register the new disk as part of a new node;
- a storage equal to the backup storage, or an ID that is not a Proxmox storage ID;
- when the node cannot read the storage (it does not exist on that node, is disabled or inactive), when it does not hold disk images, or when its size leaves the current **Reserved disk** impossible (lower the reserve in **Capacity** first).

INRENT reads the node through the new storage **before** saving (the same discovery as **Test**) and saves the storage together with what it read: the node's disk size becomes the new storage's size. Nothing changes when any check fails. Audit `vps.node_updated` with `storage: {from, to}` and `diskGb: {from, to}`. Only the VM disk storage is measured afterwards (storage levels below): watch the old pool, which still holds the app VM and templates, in Proxmox.

**Adding the 960 GB SSD and the 1.2 TB HDD to `pve`:** see [colocation runbook, 8. Adding disks](colocation-runbook.md#8-adding-disks-ssd-for-customer-disks-hdd-for-backups) for the Proxmox steps (LVM-Thin pool `ssd-data`, Directory storage `backup-hdd` for VZDump backups) and the order of the INRENT steps: stop accepting, set the VM disk storage, **Test**, set **Capacity** reserves, set the backup storage, a staff test server per template, accept again.

### Storage levels and alerts

Every 30 seconds the metrics pass records, per node, the VM disk storage's used and total GB and the backup storage's used and total GB (`VpsNodeMetric.diskUsedGb`, `diskTotalGb`, `backupUsedGb`, `backupTotalGb`; Proxmox `GET /nodes/{node}/storage/{id}/status`). From the latest reading, if it is at most 10 minutes old, each storage has a level (`packages/core/src/vpsStorage.ts`, shared by the server and the console):

| Level | Used | What INRENT does |
|---|---|---|
| OK | below 75% | nothing |
| WARNING | 75% or more | emails admins; nothing is refused |
| CRITICAL | 85% or more | **VM storage:** no new server is placed on the node (orders, ISO/blank servers and staff test servers; the region shows those sizes as unavailable), no resize that grows the disk (CPU/memory-only resizes still work), no new snapshot (a snapshot queued before fails). **Backup storage:** manual backups are refused, scheduled backups on that node are recorded as failed for the day (a failed copy for the customer, `backup.failed`, a failed `snapshot.create` job with the reason in **Jobs**) and a backup queued before fails without writing. Nothing is ever deleted to make room. |

Customers only see "This location is temporarily out of capacity", "The disk of this server cannot grow right now", "Snapshots are unavailable right now" or "Backups are unavailable right now"; never the node or the storage. A node without a recent reading (offline, maintenance, worker down) has no level and nothing is refused because of it.

Staff see the levels as meters on each node card (VM storage and backup storage, coloured by level) and as **Cloud VPS storage** on the admin dashboard. The worker's `vps-storage-alerts` job (queue `vps-maintenance`, every 3 minutes) emails every SUPER_ADMIN and ADMIN with a verified, real address (not deleted) when a storage's level **changes**, recovery to OK included; the last level is kept in Redis (`inrent:vps:storage-level:<node>:vm|backup`, 30 days), so a level is reported once, not every run. A storage already WARNING or CRITICAL on its first reading is reported once. If no email could be sent, the change is retried on the next run. Each change is also logged by the worker.

What to do at WARNING or CRITICAL: on the VM storage, free space in the pool (old customer snapshots, unused templates), move servers to another node or add disk, and turn off **Accepting** if it keeps growing (a full thin pool stops every VM on it). On the backup storage, add space or point the node at a larger backup storage; backups resume by themselves below 85%.

## 5. Acceptance checklist on the first real node

- [ ] Hardware figures in admin match the machine.
- [ ] A Nano server for each image reaches **Running**; the "is running" notification arrives.
- [ ] SSH works with the selected key; the root password works.
- [ ] Correct public IP, gateway and DNS inside the server.
- [ ] Ports 22/80/443 and ping reach the server; another port does not.
- [ ] Port 25 block: from a server, `nc -vz -w 5 gmail-smtp-in.l.google.com 25` times out, and `nc -vz -w 5 smtp.gmail.com 587` connects. After **Organizations → Cloud VPS limits → Allow outbound SMTP** for its organization (and the firewall job has run), port 25 connects; switching it back off blocks it again.
- [ ] Anti-spoofing: inside server A, add server B's address (`ip addr add <B>/32 dev eth0`) and ping out from it (`ping -I <B> 1.1.1.1`): nothing gets through. Turning A's firewall off in the console does not change that.
- [ ] Shut down, power on, restart and force off all work and the status follows.
- [ ] Reinstall wipes the disk; the new password and keys work.
- [ ] Reset root password: the new password works for root (Screen or Text console, or SSH if password login is on); on an image without the guest agent the reset fails with a clear message.
- [ ] Console: Text shows a login prompt; Screen shows the display and takes keyboard and mouse input.
- [ ] The order takes the whole first month from the wallet. Delete removes the VM in Proxmox, frees its IPs at once and refunds nothing.
- [ ] Buy an extra IP on a running server: it answers ping within a minute or two without a restart, and outgoing traffic still comes from the primary address. Restart the server: the extra IP is still there. Remove it: it stops answering and is free again.
- [ ] Usage charts show real numbers (disk once the guest agent runs).
- [ ] Stop the Proxmox API: the node turns **offline** in admin and new orders for that region are refused; restore it and it returns.
- [ ] A server whose paid month ends with a short wallet (use a throwaway server) is powered off within ten minutes; the customer and staff get the notice with the deletion time. Top up: it is charged a month and comes back.

Failures show with their error in **Admin → Cloud VPS → Jobs**.

## 6. Browser console

```
browser (xterm.js)  ──wss console.inrent.ai/v1/serial?t=<ticket>──►  apps/console  ──wss (API token, pinned TLS)──►  Proxmox termproxy  ──►  VM serial0
browser (noVNC)     ──wss console.inrent.ai/v1/vnc?t=<ticket>─────►  apps/console  ──wss (API token, pinned TLS)──►  Proxmox vncproxy   ──►  VM display
```

The console page has a **Text | Screen** switch (`/vps/<id>/console` and `/vps/<id>/console?view=screen`). Text is the serial console: fast, copy and paste work. Screen is the server's display, keyboard and mouse, for boot problems and images without a serial login.

- The server page's **Console** button opens `app.inrent.ai/vps/<id>/console`. The page asks the web app for a **ticket** (server action, needs `compute:write` because a console is root access). A ticket is HMAC-signed, names the user, organization, server and console mode (`serial` or `vnc`), lives **60 seconds** and works **once** (nonce stored in Redis). A ticket for one mode is refused by the other route.
- The gateway accepts websockets only from INRENT origins, verifies and consumes the ticket, re-checks the permission and that the server is running, then opens Proxmox with INRENT's own API token (TLS pinned to the node's fingerprint, no session resumption) and relays. The browser never sees the token or the hypervisor.
- Text: only keystrokes, resize and keep-alive messages are passed on. Proxmox's termproxy keeps its websocket open when the VM's QEMU process ends (a restart, shutdown or force-off from Proxmox), which would leave a frozen terminal, so every 5 seconds the gateway checks that the VM still runs the same QEMU process (`status/current`, its `pid`) and otherwise ends the session ("The server restarted or stopped"). A failed check leaves the session alone.
- Screen: Proxmox protects each display session with a one-time VNC password (`vncproxy generate-password`). **The gateway answers that password challenge itself** and then offers the browser a session without a password (RFB security type "None": the single-use ticket already authenticated it). After both handshakes it relays the binary VNC stream unchanged, with size limits (128 KiB per browser message, 16 MiB per display message) and back-pressure. The VNC password is therefore never in a page, a server-action response, a URL or a websocket frame the browser receives. (The alternative, handing the password to the page so noVNC can answer, would put a reusable display credential in the browser for the life of the session; it gains nothing, because the gateway must hold the API token anyway.)
- Both pages: **Power** (Restart, Shut down, Force off, each confirmed; the same actions as the server page), **Reconnect**, **Full screen** (the whole console including its toolbar; in Chrome and Edge the keyboard is locked so Esc and Alt+Tab reach the server, hold Esc to leave), a **Keyboard shortcuts** popover, and clear states while connecting, disconnected or after a power change. After Restart from the console, it reconnects by itself for up to 3 minutes. The gateway closes with code 4003 when it refuses a session for good (bad, used or expired ticket, no permission, server not running) and 4004 when the hypervisor could not open the console right now (for example a VM still starting); during that watch the page retries everything except 4003, and it counts the server as back only once a session stays open for 3 seconds. On phones and touch tablets a key bar adds Esc, Tab, Ctrl, Alt (these two latch for the next key), the arrows and Enter.
- Text page: copy on select, **Copy** (the selection, or the whole screen when nothing is selected) and Ctrl+Shift+C (when the browser blocks copying, a box shows the text to copy by hand); **Paste** and Ctrl+Shift+V (bracketed paste when the program asks for it, up to 32 KiB, sent in 1 KiB frames; where the browser does not let the page read the clipboard, a paste box with a character count, refusing longer text); text size − / + remembered in the browser; "Press Enter if the screen is blank". The help popover shows the window's size in characters with the `stty cols … rows …` command to match it (a serial line does not tell the server its size).
- Screen page: **Paste text** (types up to 4,096 characters as key presses on a US keyboard layout, with a warning about other layouts and a count of characters it cannot type), **Ctrl+Alt+Del**, **Send keys** (Alt+Tab, Windows key, Print Screen, Ctrl+C, Ctrl+D, Esc, Tab, Ctrl+Alt+F1 to F6), **Fit / 1:1** screen size (remembered in the browser), and **Copy server text** when the server's VNC server shares its clipboard. Key helpers are in `apps/web/components/vps/console-keys.ts` (unit tests in `apps/web/test/console-keys.test.ts`).
- Sessions close after 30 minutes without input or 4 hours in total. Input means keystrokes on Text; on Screen it means key presses, mouse movement and clicks, and paste. The viewer's own messages (screen-update requests, encodings, pixel format) do not count, so an abandoned Screen tab closes on time. Every session is in the audit log (`vps.console_ticket`, `vps.console_opened`, `vps.console_closed`, each with the mode).
- Servers on simulator nodes get a pretend terminal in Text; Screen says it is not available for simulated servers.
- Text needs `serial0: socket` in the template; Screen needs a display (the default VGA). Customers log in as root with the password shown at creation, after a reinstall or after a password reset.

**Running it.** Development: `pnpm --filter @inrent/console dev` (port 8380; `pnpm dev` at the root starts it too). Production: run `apps/console` (`pnpm --filter @inrent/console build && node apps/console/dist/index.js`) next to the web app, route `console.inrent.ai` to it (already in `infrastructure/cloudflared/config.yml`; add the DNS route with `cloudflared tunnel route dns inrent-laptop console.inrent.ai`). It needs the same `.env` (database, Redis, `INTERNAL_SERVICE_SECRET`, `INRENT_ENCRYPTION_KEYS`, `NEXT_PUBLIC_ROOT_DOMAIN`).

### Reset root password

**Danger zone → Reset root password** on the server page (server running, nothing else in progress, `compute:write`). INRENT generates a new password like the one at creation, queues an `instance.password` job carrying it encrypted for that server (`aad.vpsRootPassword`), and the worker sets it inside the VM through the QEMU guest agent (`POST /nodes/<node>/qemu/<vmid>/agent/set-user-password`). The password is wiped from the job as soon as it has been used or the job has failed. The page waits for the job and shows the password once, after it works; if the job fails, it says so and the old password keeps working. Audit: `vps.password_reset`.

If the guest agent does not answer (`QEMU guest agent is not running`, or a timeout), the job is retried after 15 and 30 seconds: right after a start or restart the agent only answers once the system has booted. If it still does not answer, the job fails with a message saying so: wait a minute and try again if the server has just started; otherwise the image may not include the agent, and the password can be changed with `passwd` after logging in. A VM with no agent device in its configuration (`No QEMU guest agent configured`) fails at once, without retries. Either way nothing changes on the server, and the old password keeps working. Servers created before the agent was added to a template get it on reinstall.

If the customer closes the dialog while the password is being set, the page does not throw the password away: it shows it straight away with a note that it applies as soon as the server answers.

### Build progress

A new server or a reinstall goes through `VpsInstance.provisionStage`: `QUEUED` (the order or reinstall request, with an estimate) → `PREPARING_DISK` (clone; a reinstall deletes the old VM first) → `CONFIGURING` (size, network, cloud-init, firewall) → `STARTING` → `FIRST_BOOT` (status `RUNNING`) → `READY`. `provisionStartedAt` is when the build was asked for; `provision` (JSON, `ProvisionTrack` in `packages/core/src/vpsProvision.ts`) holds when each step started, the step estimate taken when the build started (the median of the last builds of the same OS on the node once there are 3, else INRENT's defaults), `failedAt` when the job used its attempts (the step it stopped at stays the stage) and `setupOutcome`. Migration `20261130150000_vps_provision_stages`; servers built before it have no progress and show none.

First boot is watched by `checkGuestSetup` (`packages/services/src/vps/provision.ts`), run by the worker every 10 seconds on the `vps-metrics` queue (job `vps-setup`). Each server is asked at most every 10 to 30 seconds (a sixth of its setup time so far), one guest-agent call per server, so a slow first boot never holds a job slot:

- **Linux**: `GET /nodes/<node>/qemu/<vmid>/agent/file-read?file=/run/cloud-init/result.json`. cloud-init writes that file when its last stage is done (in `/run`, so only this boot counts): `complete`, or `errors` when it lists errors (the page then says to check `/var/log/cloud-init.log`). "No such file" means still running. An agent that does not answer is waited for 5 minutes; once it has answered during this boot (`agentSeenAt` in the track, so a restarted worker knows too), a missed answer is asked again until the time limit instead. A VM without an agent device, or an agent that refuses file reads (RHEL's default allow-list), is `unobservable`: shown Ready as soon as the agent answers, with a note that INRENT could not check. After 15 minutes the server is shown Ready anyway, with a note. When the setup was not confirmed (`unobservable`, `no_agent`, `timeout`), the panel says "Your server is running" instead of "ready" and the notice does not say the setup finished.
- **Windows**: Cloudbase-Init's marker `C:\ProgramData\INRENT\setup-complete.txt`, as before, with a 25-minute limit; the Administrator password is removed from the VM config before the server leaves the watch (a failed removal is retried on every tick for up to 10 minutes, `WINDOWS_FORGET_MAX_MS`).

The `server.ready` webhook and the "is ready" notice (email to admins) are sent when the server leaves the watch, once per build (the row is moved out only where its `guestSetupStartedAt` still matches). The build job writes `FIRST_BOOT` and `guestSetupStartedAt` in the same update as the `RUNNING` status, so the watch never sees a server before its step is recorded. A server switched off during first boot leaves it as `interrupted` after the time limit, without a ready event. A password reset is refused while first boot runs (cloud-init or Cloudbase-Init would overwrite it).

The API returns the progress as `provisioning` on every server object (stage, step times, `estimated_seconds_remaining`, `failed`, `setup_result`). The console shows it as a step bar on the server page and a small bar in the server lists (customer and **Admin → Cloud VPS → Servers**, which now refreshes itself while a server builds). The simulator pretends cloud-init takes 20 seconds and Windows a minute, scaled by `SIMULATOR_SPEED`.

**Tested on the dev node (30 Nov 2026, with the Windows template build running on the same host):** a staff test server (Nano) created through Admin → Create test server, then reinstalled twice through the server page. Ubuntu 24.04: queued 0.4 s, disk 53 s (the host was busy), configuring 4.7 s, starting 4.1 s, first boot 101 s; cloud-init's result file was written 17:33:44.8 inside the guest and INRENT showed Ready at 17:33:52, 2:44 after the order. Debian 12 (reinstall): Ready 46 s after the request; cloud-init finished 10 s before INRENT showed it. AlmaLinux 9 (reinstall): its agent refuses `guest-file-open`, so it was `unobservable` and shown Ready 28 s after it started, with the note. One `server.ready` notice per build. The server was then deleted through INRENT.

**RHEL images (AlmaLinux, Rocky).** `build-template.sh` now also allows `guest-file-open`, `guest-file-read` and `guest-file-close` in `/etc/sysconfig/qemu-ga` (`qemu-ga-rpcs.sh`, written by the builder; only active lines count, since the package ships a commented block-list example naming the same commands; tested against the file from AlmaLinux 9 and Rocky Linux 9's `qemu-guest-agent-10.1.0-24` packages, which match CentOS Stream 9's), so templates built from now on report their first boot like Debian and Ubuntu. Templates 9006 and 9007 were built before this; they keep working, shown Ready with the note, until they are refreshed (`refresh-templates.sh almalinux-9 rocky-9`).

## 7. More nodes

Register each node with its own API URL (clustered or not). Placement picks the node with the most free memory that has the image and room for the size, and skips a node whose VM disk storage is CRITICAL (see [Storage levels and alerts](#storage-levels-and-alerts)). Switch **Accepting** off to drain a node before maintenance.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `VPS_MAX_PER_ORG` | 10 | Servers an organization can run once it has paid. |
| `VPS_WORKER_CONCURRENCY` | 4 | Hypervisor jobs one worker runs at a time. With more than one, the first slot only takes customer actions (see Job lanes). |
| `ALLOW_VPS_SIMULATOR` | unset | `true` allows simulator nodes in production (staging only). |
| `SIMULATOR_SPEED` | 1 | Development: higher makes simulated operations faster. |

## Job lanes, backups and plan limits

- **Lanes.** Every `VpsJob` has a `priority`; due jobs are claimed highest first, then by `runAt` (`claimVpsJob`). Customer actions (provision, power, reinstall, resize, password, firewall, suspend/resume, delete) are 100, snapshots and backups a customer asked for 50, background work (automatic backups, policy pushes, lifecycle clean-up) 10. Priority orders servers, never the jobs of one server: those run in the order they were asked for, except that a customer action may overtake the server's own background job (not a lifecycle delete). One worker slot only takes customer actions.
- **Backups per node.** Jobs that write or read a backup archive (`VpsJob.backup`) run at most `vps.backup_concurrency_per_node` at a time on one node (PlatformSetting, default 1, 1–8); the rest wait in the queue.
- **Backup window.** Automatic daily backups start inside `vps.backup_window` (PlatformSetting, `HH:MM-HH:MM` India time, default `01:00-05:00`, may cross midnight). Each server gets its own minute in the window from a hash of its id; the scheduler runs every 5 minutes and queues a backup once the server's minute has passed and it has no backup since about 12 hours before that minute (a manual evening backup counts). A server with backups just turned on, or one that missed its minute, is backed up at the next run. Both settings are in **Admin → Cloud VPS → Jobs → Automatic backups**; audit action `admin.vps_backup_policy_updated`.
- **Maintenance queues.** VPS billing, janitor, stale-job recovery and the backup scheduler run on the BullMQ queue `vps-maintenance`, metrics on `vps-metrics`, apart from the AI platform's `maintenance` queue. The worker removes the old VPS schedulers from `maintenance` at start. Metrics read each node with one `GET /nodes/{node}/qemu?full=1` listing per pass (CPU, memory and network counters of every VM, and what each guest's balloon driver reports; see Memory usage below) plus at most 10 guest-agent disk reads, cached for 10 minutes per VM; a VM's first pass after a worker start has no network rate yet, so it is recorded from the second pass (30 s later).
- **Transfer.** Every size includes 1 TB a month, inbound and outbound together, at 200 Mbit/s (plan columns `bandwidthGb` and `netRateMbps`). The worker reads each node's network counters every minute (`packages/services/src/vps/traffic.ts`). At 80% the customer and INRENT staff are emailed. Past the allowance the server runs at 10 Mbit/s until the next calendar month (UTC); it is never stopped and nothing extra is charged.
- **Plan limits.** A plan may set disk read/write IOPS, disk read/write MB/s and a network rate in Mbit/s (**Admin → Cloud VPS → Plans → Limits**; empty = unlimited, which is what every existing plan has). Proxmox gets `iops_rd`, `iops_wr`, `mbps_rd`, `mbps_wr` on `scsi0` and `rate=` (MB/s) on `net0`, keeping the NIC's MAC address; with no plan rate the node's `rateMbps` applies. Limits are applied when a server is built, reinstalled or resized; servers running at the time keep their old limits until then.
- **Snapshots per server.** `vps.max_snapshots` (PlatformSetting, default 1, 0–5; 0 turns snapshots off) in **Admin → Cloud VPS → Servers → Snapshots**, read through a one-minute cache (`getVpsMaxSnapshots`). Snapshots live in the node's thin pool and use space that is not counted as sold disk, so keep it low. Lowering it keeps the snapshots servers already have; only new ones are refused ("A server can keep 1 snapshot. Delete 3 first."). The customer console shows the current number; the marketing page, the API reference and the customer docs name no fixed number. Audit action `admin.vps_max_snapshots_updated`.
- **Job controls.** In **Admin → Cloud VPS → Jobs** staff can retry a failed job (only kinds that are safe to repeat: firewall push, power, suspend/resume, delete, snapshot delete; and only a server's newest job) and cancel a queued one (not a delete, not a running job). A cancelled job ends failed with "Cancelled by INRENT staff." and the server is tidied up as if the job had used all its attempts. Audit actions `admin.vps_job_retried`, `admin.vps_job_cancelled`.

## ISOs, blank servers and rescue mode

Code: `packages/services/src/vps/iso.ts` (library, customer ISOs, boot media), `isoAccess.ts` (the paid rule), `instances.ts` (`createInstance` with `iso`: blank servers), `jobs.ts` (`iso.download`, `iso.delete`, `instance.boot_media`), the driver's `downloadIso`, `deleteIso`, `isoUrlSize`, `createBlankVm`, `setBootMedia` (Proxmox and simulator). Customer docs: `apps/web/content/docs/cloud-vps-iso.md`.

- **Who.** Paid organizations only (at least one successful payment: `hasSuccessfulPayment`, the same rule as the new-account server cap). Staff acting on a staff test server are exempt. Unpaid organizations see the options switched off with a link to add credits. Booting from an ISO and rescue mode need a recent re-authentication ("Confirm it's you"); ejecting and exiting do not.
- **Library.** **Admin → Cloud VPS → Images → ISO library → Add ISO**: name, OS family, official https URL and the published SHA-256 or SHA-512 (required; a line from `SHA256SUMS` works). The URL must resolve to public addresses only (`assertPublicUrl`): the node downloads it from inside INRENT's network. Each node that is not in maintenance gets an `iso.download` job (lane 50) that runs `POST /nodes/{node}/storage/{isoStorage}/download-url` with `checksum`, `checksum-algorithm` and `verify-certificates=1`; Proxmox keeps the file only if the checksum matches. Files are named `inrent-lib-<id8>-<name>.iso` (customer ISOs `inrent-org-<org8>-<id8>-<name>.iso`) on the node's `isoStorage` (driver config, default `local`). A retried job keeps a file that is already there and waits for a download an earlier attempt started. A failed download shows its error per node; **Retry** downloads it again where it failed and to nodes added since. Library ISOs are capped at 16 GB.
- **Visible / rescue / drivers.** "Visible to customers" offers an ISO to paid organizations (create page and the server's **ISO & rescue** tab). One library ISO is the rescue image (**Make rescue image**). Windows ISOs can be added for staff test servers but never offered to customers or used as the rescue image (Windows licensing). One library ISO is the **VirtIO drivers ISO** (**Make drivers ISO**; `VpsIso.drivers`, at most one, never also the rescue image, never a Windows ISO; moving the mark to another ISO is refused while any server has a Windows ISO attached or a Windows provision or boot is pending, since that server's `ide1` holds the current one): add the stable virtio-win ISO (`https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/stable-virtio/virtio-win.iso` with its published SHA-256, family "Other") and mark it. See **Windows ISOs** below. Nothing is seeded: add ISOs per environment.
- **Remove.** Refused while any server has the ISO in its drive, or while a boot or download of it is pending. The drivers ISO is also refused while any server has a Windows ISO attached (it sits in that server's `ide1`, which `isoId` does not record), or while a provision or boot of a Windows ISO is pending; removing it clears the drivers flag at once. Each node's copy is deleted by an `iso.delete` job, and the row goes with the last copy.
- **Boot from ISO / rescue.** An `instance.boot_media` job (lane 100) stops the server (`shutdown`, forced after 90 s), sets `ide0` to `<volid>,media=cdrom`, then `boot: order=ide0;scsi0` in a second write (Proxmox appends a cdrom drive it adds to the boot order as it was, overriding a `boot` sent in the same request), and starts it; "back to disk" deletes `ide0` and sets `order=scsi0`. INRENT templates keep cloud-init on `ide2`, so `ide0` is free; the driver refuses to touch an `ide0` that is not a cdrom, and any VM not tagged for the server. A Windows ISO also puts the drivers ISO in `ide1` (see **Windows ISOs**); any other ISO, and "back to disk", empty `ide1` when it is a cdrom (an `ide1` that is not a cdrom INRENT may change is left alone, or refused when the drivers must go there). Only the drives whose volume changes are written. The mode (`VpsInstance.bootMode` DISK / ISO / RESCUE, `isoId`) is recorded once the server runs with it. Rescue mode emails the organization's admins on entry and exit (also when staff use **Rescue** in **Admin → Cloud VPS → Servers**). Restoring a backup or a snapshot ejects the ISO (a snapshot rollback brings back the configuration from when it was taken: `snapshot.restore` rolls back without `start`, puts back the server's current size, ejects, records DISK, then starts). Both restores also write the size the server row holds back onto the VM before it starts (`resizeVm`: CPU, memory and balloon, the plan's network and disk limits, a disk grown back to its size), since a copy taken before a resize carries the old size. Password resets are refused while a server is not on its own disk, and boot from ISO and rescue mode are refused while the first boot is still watched (`guestSetupStartedAt`): the restart would interrupt cloud-init or Windows setup. The first-boot watch only asks the guest agent of a server booting its disk. Audit actions: `vps.iso_boot`, `vps.iso_ejected`, `vps.rescue_entered`, `vps.rescue_exited`, `vps.admin_rescue_entered`, `vps.admin_rescue_exited`, `admin.vps_iso_added`, `admin.vps_iso_updated`, `admin.vps_iso_deleted`, `admin.vps_iso_download_retried`.
- **Blank servers.** **Create server → Image → Install from ISO** (paid organizations; staff: **Create test server → Image → Install from ISO**). `createBlankVm` makes the VM with `POST /nodes/{node}/qemu`: the plan's CPU, memory and limits, an empty `scsi0` of the plan's disk size, `net0` with the firewall flag, `serial0`, the guest agent device, the ISO in `ide0` and `boot: order=scsi0;ide0` (the empty disk falls through to the installer; an installed system boots from disk). A Windows ISO also gets the drivers ISO in `ide1`, outside the boot order. No template, no cloud-init drive, no password, no SSH keys: `VpsInstance.imageId` is null and the API and webhooks show the image as `custom`. The firewall (anti-spoofing, SMTP block, default rules with SSH, or RDP for a Windows ISO, which only staff can use) is pushed as for any server. There is no first-boot watch: the build goes from **Starting** to **Ready** once the VM runs, then `server.ready` and an "is booting <ISO>" notice with the network settings go out. A reinstall with an image turns it into an ordinary server. Customers enter the static network settings (address, prefix, gateway, the node's `nameservers`) in the installer: there is no DHCP.
- **Windows ISOs (staff only).** A blank server's disk is virtio-scsi and its network card virtio, which Windows' installer has no drivers for: without help it finds no disk to install on. So a Windows-family ISO always goes in with the VirtIO drivers ISO (virtio-win) in a second cdrom drive, `ide1` (the drive INRENT's Windows template builder uses for it; free on blank VMs and every INRENT template), on create (`blankForm`) and on boot from ISO (`instance.boot_media`). In the installer: **Load driver → Browse** → the virtio-win drive → `vioscsi\<Windows version>\amd64` for the disk, and `NetKVM\<Windows version>\amd64` for the network (or run `virtio-win-gt-x64.msi` from that drive once Windows is installed). Without a ready drivers ISO INRENT refuses: creating a Windows blank server or booting a Windows ISO says to add virtio-win in **Admin → Cloud VPS → Images** and mark it as the drivers ISO (`WINDOWS_DRIVERS_MISSING` in `isoAccess.ts`); a Windows blank server is placed only on a node holding ready copies of both ISOs (`blankInstallNodes`); and the driver refuses a Windows `blank` spec without `driversVolid` rather than create an unusable VM (Proxmox and simulator). The Images tab warns while Windows ISOs exist and no drivers ISO is set. Eject, rescue, a Linux ISO, backup restore and snapshot rollback all empty `ide1`; a reinstall deletes the VM.
- **Customer ISO links.** Off unless `vps.customer_iso_urls` is `true` (PlatformSetting; switch in **Admin → Cloud VPS → Images → Customer ISO links**; audit `admin.vps_customer_iso_urls_updated`). Then paid organizations can add up to 3 ISOs from their own https URL (public addresses only, SHA-256 or SHA-512 checksum required), each up to 8 GB. INRENT follows the URL's redirects itself (`isoUrl.ts`: up to 5 hops, every hop https, an .iso path and public) when it is added and again in each `iso.download` job, and hands Proxmox the final URL. The file size must be known (the server's `Content-Range`/`Content-Length`, else `query-url-metadata`), and it is checked again before the download (the size the address reports in the `iso.download` job, or `query-url-metadata`: over the cap, the job fails without downloading; the free-space check reserves the cap, not the reported size) and after it (an oversized file is deleted). All customer ISOs together may take up to 40 GB on each node (`CUSTOMER_ISO_TOTAL_MAX_BYTES`; a copy still downloading counts as 8 GB); the per-organization count is checked under a lock on the organization row.
  - **Remaining risk (blind SSRF).** Proxmox downloads with wget, which follows redirects without INRENT seeing them, so a link can still make the hypervisor send a GET to an address on its own network. The required checksum means such a response is never kept or readable from a server. Closing it fully needs either an outbound rule on the hypervisor blocking new connections to private ranges, or the worker downloading the ISO itself (pinned addresses, manual redirects) and uploading it with `POST /nodes/{node}/storage/{storage}/upload`. Keep the setting off until one of those is in place.
  - **Remaining risk (ISO size).** A server that reports a small size and then streams more is only stopped after the download: Proxmox's `download-url` has no size limit, so the file can grow past the cap on the ISO storage (by default `local`, the hypervisor's root filesystem) until the task ends and INRENT deletes it. Bound it on the hypervisor side, for example with a separate small ISO storage (or a quota) for customer ISOs instead of `local`.
  - Visible to that organization only, never offered to others. The hourly janitor removes them 7 days after they were added (audit `vps.iso_expired`), waiting while a server still has one in its drive. Audit `vps.iso_added`, `vps.iso_deleted`.
- **ISO storage space.** Before every download the driver reads `GET /nodes/{node}/storage/{isoStorage}/status` and refuses (not retried) a download that would leave less than max(20 GB, 15 % of the storage) free (`isoStorageProblem`); the expected size is the reported size, else the ISO cap. On Proxmox `local` is the hypervisor's root filesystem.
- **Proxmox privileges.** `Datastore.AllocateTemplate` and `Sys.AccessNetwork` (see step 3).

## Memory usage (balloon device)

The RAM chart shows memory in use as the guest sees it. Every VM gets the VirtIO balloon device **without ballooning**: `balloon` (the minimum) equals `memory`, so Proxmox never takes memory away from a guest; the device is there because its driver reports the guest's own total and free memory. Proxmox passes those on as `ballooninfo.total_mem` / `ballooninfo.free_mem` (and `freemem`) in `status/current`, and in the node listing only with `full=1`; INRENT shows `(total_mem − free_mem) / total_mem` (`guestMemPct` in `packages/services/src/vps/virt/proxmox.ts`). Without the device (`balloon: 0`), or before the guest's driver has reported, Proxmox's `mem` is the QEMU process's memory on the host, which counts every page the guest ever touched plus QEMU's own overhead; INRENT then falls back to that, capped at 100%. Windows touches all of its RAM at boot, so without the device a Windows server showed ~100% while Task Manager showed far less. On Linux the balloon figure counts the page cache as used (the driver reports MemFree, not MemAvailable), the same as Proxmox's own graphs.

INRENT sets `balloon` = `memory` when it builds or reinstalls a server (`configForm`), on every plan change (`resizeVm`), and after a backup restore or snapshot rollback: both bring back the archive's or snapshot's whole configuration, which is `balloon: 0` when it was taken before this change. The restore jobs call `resizeVm` with the server's current size while the VM is off (`keepBalloon` in the driver remains as a fallback), so the server gets the device at the job's start. A failure to write it is logged and never fails the restore. Any new code that writes `memory` must write `balloon` with the same value; `test/unit/vpsBalloonForms.test.ts` in `packages/services` checks the driver's source for it. The Windows template has the VirtIO balloon driver and its BalloonService; the Linux cloud images have `virtio_balloon`.

**Measured on the dev node (Proxmox VE 9.2.2, 1 Dec 2026, 2048 MB VMs):**

| Guest | Balloon | Guest's own figure | `status/current` `mem` | listing `mem` (no `full`) | listing `?full=1` |
|---|---|---|---|---|---|
| Ubuntu 24.04 | 2048 | `free -b`: total 2063544320, free 1669902336, used 352305152 (17%) | 393641984 = total_mem − free_mem (19%); `memhost` 533385216 | 533368832 (`memhost`, 25%) | `mem` 393641984 + `ballooninfo` |
| Ubuntu 24.04 | 0 | used 339415040 (16%) | 522993664 = `memhost` (25%), no `ballooninfo` | same | same, no `ballooninfo` |
| Windows Server 2022 | 2048 | `Win32_OperatingSystem`: 2096576 KB total, ~1110000 KB free (47%) | total_mem 2146893824 (= the guest's total), free_mem 1.13–1.19 GB (44–47%); `memhost` 2190336000 | 2190565376 (`memhost`, 102%) | `mem` 954503168 + `ballooninfo` |
| Windows Server 2022 | 0 | 42% in use | 2187038720 = `memhost` (102%), no `ballooninfo` | same | same, no `ballooninfo` |

**Existing servers.** A server built before this keeps `balloon: 0` until its configuration changes and it is powered off and on: Proxmox cannot add the device to a running VM, so the change waits as a pending change. INRENT never restarts a server for this. A plan change sets `balloon` (the server is already off for it); a **Restart** from the INRENT console (Proxmox `status/reboot`, which stops and starts the VM) also applies a pending change; a reboot from inside the guest does not. To move other servers over, in a quiet window agreed with the customer, on the node as root:

```bash
qm config <vmid> | grep -E '^(memory|balloon)'   # balloon: 0 → needs it
qm set <vmid> --balloon <memory in MB>            # same number as memory; pending while it runs
qm shutdown <vmid> --timeout 120 && qm start <vmid>   # or Restart in INRENT
pvesh get /nodes/$(hostname)/qemu/<vmid>/status/current --output-format json | grep -o '"ballooninfo":{[^}]*}'
# total_mem and free_mem appear once the guest's driver reports (seconds on Linux, about a minute on Windows)
```

Never set `balloon` below `memory` (that would let Proxmox shrink the guest under host memory pressure), and do not touch `shares` (only relevant when ballooning).

**Rolling back to a version without this.** Versions before the balloon change send only `cores` and `memory` on a plan change. Proxmox VE refuses a memory write below the VM's `balloon` (or its pending `balloon`) with "balloon value too large (must be smaller than assigned memory)", so under such a version every plan change that lowers RAM fails for a server built, reinstalled, resized or restored since. Prefer rolling forward. If you must deploy an older version, first run on the node, for each such server (`qm config <vmid> | grep balloon` shows a non-zero value):

```bash
qm set <vmid> --balloon 0   # on a stopped server it applies at once; on a running one it is pending
```

A pending `balloon 0` does not satisfy the check yet (Proxmox reads `pending || current`, and 0 falls through to the current value), but Proxmox applies it when the server is shut down or stopped, and INRENT only resizes a server that is off, so the next plan change works (checked on the dev node, PVE 9.2.2, 1 Dec 2026). The device then goes away and the RAM chart shows the host's view again (~100% on Windows). Reinstalls are not affected: the old version sends `balloon: 0` with `memory`.

## Abuse controls

- **Outbound SMTP.** Outbound TCP port 25 is dropped on every server by an INRENT rule at the top of the VM firewall, also when the customer turns their rules off. Staff open it per organization in **Admin → Organizations → ⋯ → Cloud VPS limits** after a support request (the customer server page and docs tell them to open a ticket). Saving a change queues a `firewall.apply` job (reason `smtp-policy`) for each of that organization's servers; the hourly janitor (`reconcileNetworkPolicy`) queues it again until one push made after the change has worked. Failures of these background pushes never reach the customer. Servers built before the `20261129150000_vps_abuse_controls` migration got the rule from a backfill push (reason `network-policy`) the same way.
- **Ordering limits.** An organization with no successful payment can run up to `vps.new_org_server_cap` servers (PlatformSetting, default 2; a refunded payment no longer counts), then `VPS_MAX_PER_ORG`. Every organization can create up to `vps.daily_create_cap` servers (default 10) in any rolling 24 hours, deleted ones included. Both are set in **Admin → Cloud VPS → Servers → Ordering limits**. **Cloud VPS limits** on an organization overrides the server limit and the daily limit for that organization (raise or lower; empty = the defaults). Staff test servers skip the new-account and daily caps. Refused orders get API error `403 server_limit_reached` with a message saying which limit applies. The customer docs (`apps/web/content/docs/cloud-vps.md`) state 2, 10 and 10: update them if you change the defaults.
- Audit actions: `admin.vps_org_policy_updated`, `admin.vps_create_caps_updated`.

## Abuse monitoring: data and intake

The collector on the Proxmox host (`infrastructure/proxmox/netflow`, runbook section "Abuse monitoring collector") counts connection metadata of customer servers and posts it once a minute. Nothing inside a server and no traffic contents are read.

- **Intake.** `POST https://inrent.ai/api/internal/vps-netflow` (`packages/services/src/vps/abuse/ingest.ts`). No session; headers `X-Inrent-Timestamp` (unix seconds, at most 10 minutes off) and `X-Inrent-Signature` = hex HMAC-SHA256 of `"<timestamp>.<raw body>"`. The key is `vpsNetflowIngestKey()`: HMAC-SHA256 of the label `vps-netflow-ingest/v1` keyed with `INTERNAL_SERVICE_SECRET`, as hex, so there is no separate secret; the host keeps a copy in `/etc/inrent/netflow.env`. Bodies over 2 MB are refused. The collector resends batches it could not deliver, so samples are upserted on (ip, minute) and (node, vmid, minute).
- **Samples.** `VpsNetflowSample` (per customer IP per minute: new connections out and in, distinct destinations and sources, the watched ports 22/23/25/445/1433/3306/3389/5900, top ports) and `VpsTapSample` (per VM per minute: packets and bytes sent and received, firewall drops of outbound mail and of the quarantine rule). An IP sample belongs to the server that held the address at that minute; a VM sample to the live server on that VMID (VM 110, the website, has none). Kept 30 days (`purgeAbuseData`, hourly in the janitor).
- **Who had an IP when.** `VpsIpHolding` gets a row when a server takes an address (order, extra IP purchase) and it is closed when the server lets go of it: on delete once the VM is gone, and for a removed extra IP once it has left the server's allow-list, because until then its traffic is still that customer's. The hourly janitor repairs drift (`repairIpHoldings`). Rows are kept 5 years after they end: it is the record INRENT gives when CERT-In or the police ask who used an address at a given time. The connection log itself stays on the host for 180 days.
- **Collector watch.** `VpsAbuseCollector` holds the last report. The worker job `vps-abuse` (every minute) emails staff once when nothing has arrived for 15 minutes and once when reports start again; nothing is sent before the collector has reported for the first time. A paused connection log (host disk over 90%) and missed events are written to the abuse log (`VpsAbuseEvent`, kept 2 years).

## Abuse monitoring: risk, quarantine and complaints

`packages/services/src/vps/abuse/risk.ts`, run every minute by the worker job `vps-abuse` (`evaluateAbuseRisk`). Every live server gets a score and a level in `VpsAbuseState` from the last 10 minutes of collector samples, its IPs' blocklist results and its open complaints. High CPU on its own is usage and is never a reason.

| Reason | Rule | Level |
|---|---|---|
| SCAN | distinct destinations on ports 22, 23, 445, 1433, 3306, 3389, 5900 in one minute | ≥ 50 YELLOW, ≥ 200 RED |
| FANOUT | distinct destinations on any port in one minute | ≥ 800 YELLOW, ≥ 3 000 RED |
| FLOOD | packets sent in one minute with an average under 300 bytes | ≥ 10 000/s YELLOW, ≥ 50 000/s RED |
| SMTP | blocked port 25 attempts in 10 minutes (the SMTP rule is logged for this) | ≥ 10 YELLOW, ≥ 100 RED |
| OUT_SPIKE | last hour's outbound ≥ 5 GB and ≥ 10 times the usual hour of the past 7 days (no usual before a day of history) | YELLOW |
| BLOCKLIST | an IP listed on Spamhaus, SpamCop, Barracuda (or AbuseIPDB ≥ 75) / on another list | RED / YELLOW |
| COMPLAINT | open complaints in 30 days | 1 YELLOW, ≥ 2 RED |
| WATCH | account under 7 days old; no online payment yet; 3 or more servers | 10 points each, never a level |

Score: 60 per RED reason, 25 per YELLOW one, plus the watch points. A level that rises, or a new reason, writes an `ALERT` to the abuse log once per episode. A RED server emails staff (`[INRENT ABUSE RED] …`), again after 6 hours or at once when a new reason appears.

- **Quarantine.** A RED SCAN, FANOUT or FLOOD quarantines the server automatically (PlatformSetting `vps.abuse_auto_quarantine`, on unless `off`; staff switch it on the abuse monitor). The server's firewall gets an INRENT rule at the very top that drops every new outbound connection (`ProxmoxDriver.QUARANTINE_COMMENT`, logged); established connections and inbound still work, so the customer can log in and clean it up. The push is a `firewall.apply` job with reason `quarantine` (its failure never shows to the customer); `VpsAbuseState.policyChangedAt` makes the hourly `reconcileNetworkPolicy` queue it again until a push after the change worked. Staff and the customer's admins are told. Staff can quarantine by hand and release on the abuse monitor; both are audited.
- **Suspend for abuse** is the existing staff suspension (server off, disk kept, never deleted automatically) plus a `SUSPEND` entry with the reason.
- **Complaints** (`VpsAbuseComplaint`) are tied to whoever held the IP when it happened (`VpsIpHolding`), else when it was received. Open ones count towards the server's risk until staff mark them actioned or dismissed.
- **The SMTP rule is now logged** (`log: info`) so its drops reach the collector. Servers built before migration `20261213120000_vps_abuse_monitor` get it through the usual policy rollout push.

## Abuse monitoring: blocklist check

- **What.** Every public address in the pool (any status) plus the extra addresses in the setting `vps.blocklist_extra_ips` (comma-separated, at most 20; production: 203.174.23.96, the host and the website's egress). `packages/services/src/vps/abuse/blocklist.ts`.
- **Lists.** Spamhaus ZEN, SpamCop and Barracuda (major), UCEPROTECT level 1, PSBL, Mailspike and DroneBL (minor), and AbuseIPDB when `ABUSEIPDB_API_KEY` is set (score 75 or more is a major listing, 25 or more a minor one). The admin dashboard links each list's own lookup page and MXToolbox for all at once.
- **How.** A reversed-octet DNS lookup asked at each zone's authoritative name servers (found with the system resolver, walking up to the parent when the zone has no NS records), because Spamhaus refuses public resolvers. When no authoritative server answers, the system resolver is asked. At most 4 lookups at a time, 5 s each. Optional `SPAMHAUS_DQS_KEY` switches Spamhaus to its DQS zone through the system resolver.
- **Could not check.** An answer in 127.255.255.0/24 (Spamhaus "refused") is REFUSED, a timeout or odd answer is ERROR; both show as "could not check", never as listed or clean. Each run first looks up the test entry 127.0.0.2 on every list; a list that does not answer it is ERROR for every address in that run. A failed check never delists: a listed address stays LISTED with "last check failed: …".
- **How often.** Worker job `vps-blocklist` every 2 hours, and on demand from the admin page (`checkBlocklists({ trigger: "manual" })`). A Redis lock keeps two runs from overlapping. The last and next run times are in the setting `vps.blocklist_last_run`.
- **Alerts.** A new listing writes `BLOCKLIST_LISTED` to the abuse log (RED on a major list, YELLOW on a minor one) and emails staff `[INRENT BLOCKLIST] <ip> is listed on <list>` naming the server and customer holding the address (or "free in the pool" / "INRENT host"). A delisting writes `BLOCKLIST_CLEARED` (GREEN) without email.

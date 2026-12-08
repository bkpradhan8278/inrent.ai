---
title: Cloud VPS
description: Create and run KVM Linux servers with root access, paid by the hour from your INRENT wallet.
---

Cloud VPS servers are KVM virtual machines on hardware operated by INRENT. They live in the same workspace and are paid from the same prepaid wallet as the AI API. Everything on this page is done in the console under **Cloud VPS**, and the same operations are available through the [API](/docs/api#cloud-vps).

> [!NOTE]
> Ordering opens in each location as capacity is added. If no region has room, the order page says so and nothing is charged.

## Create a server

**Cloud VPS → Create server.** Choose:

- **Region.** Where the server runs. A region that is full is shown but cannot be picked.
- **Image.** The operating system to install. Workspaces that have made a payment can also choose **Install from ISO** to install their own operating system on an empty disk: see [Boot from ISO and rescue mode](/docs/cloud-vps-iso).
- **Size.** vCPUs, memory and disk, with the hourly and monthly price. When custom sizes are on sale, **Custom size** lets you choose the vCPUs, memory and SSD yourself (shared CPU; Windows, where offered, starts at 2 vCPU and 2 GB); the price updates as you choose.
- **Authentication.** SSH keys from your workspace (recommended). A root password is always generated as well.
- **Hostname.** Letters a–z, digits and hyphens.

Your wallet needs at least one day of the server's list price to order it, even when a discount applies.

### Windows Server

Windows is available only where INRENT offers a SPLA-licensed image. Any separate Windows licence charge configured for a plan is added to its price; if no add-on is configured, Windows is billed at the plan's base price.

### Coupons and offers

- **Offers** apply by themselves. The order page lists the ones open now, and the summary shows the one that applies to your order.
- **Coupon codes**: choose **Have a coupon code?** in the summary and apply the code. A code replaces any offer. If a code cannot be used (unknown, expired, used up, already used by your workspace or by you, for new customers only, or not valid for that size), the summary says why. After many different codes that do not work, coupon codes are refused for a few minutes.
- One discount per server. It takes money off the server price, never off a separate Windows licence charge. If the licence is included in the plan price, discounts apply to that price as usual.
- The summary shows the list price, the discount, the price you pay and when the discount ends. A discount lasts the number of months shown, or for the life of the server. After it ends, the server is billed at its list price. The server page's **Cost** panel shows the discount and its end date. A resize keeps the discount, unless it is not valid for the new size; the resize panel then says so.

The server page shows the build step by step, with the time so far and an estimate: **Queued**, **Preparing disk** (the image is copied onto the server's disk), **Configuring** (size, network, login and firewall), **Starting**, **First-boot setup** (cloud-init sets the network, hostname, root password and SSH keys inside the server) and **Ready**. Billing starts when the server starts running, at first-boot setup. Log in once it shows Ready: a password reset is refused until then, because the first-boot setup would overwrite it. If a build fails, the page shows the step it stopped at. A reinstall shows the same steps.

### Server limits

To keep new accounts from being used for abuse, a workspace can run up to 2 servers until its first payment has gone through, and up to 10 after that. A workspace can also create up to 10 servers in any 24 hours; servers you deleted in that time count too. If you reach a limit, the order is refused with a message saying which limit applies (API error code `server_limit_reached`). [Open a support ticket](/dashboard/support) to ask for a higher limit.

> [!WARNING]
> The root password is shown once, when the server is created. INRENT does not keep a readable copy. Save it before you close the dialog.

## SSH keys

**Cloud VPS → SSH keys** holds public keys shared by everyone in the workspace. Pick them when you create or reinstall a server and INRENT installs them for `root`:

```bash
ssh root@<server-ip>
```

Adding a key later does not change existing servers; add it to `~/.ssh/authorized_keys` on the server, or reinstall.

## Power, reinstall and delete

From the server page you can **start**, **shut down**, **restart** and **force off** a server.

- **Reinstall** wipes the disk and installs a fresh image, with a new root password and the SSH keys you pick. The IP address stays the same.
- **Delete** removes the server with its disk, snapshots and backups. This cannot be undone. Its IP address is not reused for another customer straight away.
- **Rename** changes the name shown in the console.

## Browser console

**Console** on the server page opens a terminal in the browser, with no SSH client needed. It works even when the network or SSH on the server is broken.

- **Text** is the server's serial console. Log in as `root` with the root password.
- **Screen** shows the server's display and takes keyboard and mouse input. Use it for installers, live systems and [rescue mode](/docs/cloud-vps-iso#rescue-mode).

Console sessions are short-lived and tied to your signed-in account.

### Reset the root password

**Reset root password** on the server page sets a new random password for `root` and shows it once. The server must be running and its image must include the QEMU guest agent; if it does not, the reset fails with a message and nothing is changed. Whether SSH accepts passwords depends on the image; the browser console always does.

## Firewall

The **Networking** tab lists the server's inbound rules. Inbound traffic is dropped unless a rule allows it. Outbound traffic is allowed, except port 25 (below). New servers allow SSH (22), HTTP (80), HTTPS (443) and ping.

### Outbound email (port 25)

Outbound TCP port 25 (SMTP) is blocked on every server by default, so a compromised server cannot send spam from INRENT addresses. The block is not one of your rules: it stays in place when you change the rules or turn the firewall off. Sending mail through a mail provider on its submission ports (587 or 465) is not affected.

To send mail directly from a server on port 25, [open a support ticket](/dashboard/support?subject=Open%20outbound%20port%2025%20%28SMTP%29) and tell us which servers need it and what they send. Once INRENT opens it for your workspace, the **Networking** tab says so and the API's firewall response shows `"outbound_smtp": "allowed"`.

## Snapshots and backups

The **Backups & snapshots** tab has two kinds of copies:

| | Snapshots | Backups |
| --- | --- | --- |
| Taken | When you click **Take snapshot** | Daily, once turned on; you can also take one now |
| Kept | Up to the number shown on the tab (set by INRENT) | The newest 7 |
| Stored | On the same machine as the server | On separate backup storage |
| Price | Free | A surcharge on the server price, shown before you turn them on |
| After you turn backups off | — | Automatic backups are deleted 7 days later, unless you turn backups back on. Manual backups are kept until you delete them |

Restoring a snapshot rolls the disk back and restarts the server. Restoring a backup powers the server off and replaces its disk. In both cases everything written since the copy is lost.

> [!TIP]
> Snapshots are for rolling back a risky change. They are not a replacement for backups, and neither replaces your own copies of data you cannot lose.

## Resize

The **Resize** tab moves a server to another size of the same CPU type, or to a custom size when they are on sale (shared CPU). Shut the server down first. A running discount carries over to the new price until it ends. CPU and memory change; the disk grows and can never shrink. The new price applies once the resize has finished, usually within a minute. If the resize fails, the server keeps its previous size and price and the server page says why.

## Billing

- A server is billed by the hour from your wallet at its plan's hourly price (shown with each size). In a calendar month (UTC) it is never charged more than its monthly price.
- Billing starts when the server first runs. A server that fails to provision costs nothing.
- Running, shut-down and reinstalling servers are billed, because their resources stay reserved. Delete a server to stop paying for it; the last started hour is charged.
- Backups add their surcharge to the server price.
- Cloud VPS charges appear next to AI usage on the **Billing** page.

If your balance falls below zero by more than about one day of server charges, your servers are suspended: they are powered off and their disks are kept. Add credits and they start again automatically, usually within ten minutes. See [Billing & credits](/docs/billing).

A server that stays suspended for an empty wallet is deleted after 14 days, with its disk, snapshots and backups, and its IP address is released. Before that, the workspace's owners, admins and billing members get email reminders 1, 3 and 7 days into the suspension and the day before deletion, and the server page shows the date. A server is never deleted less than a day after the last reminder. Add credits at any time before then to keep it. Servers suspended for any other reason are not deleted this way.

## Your responsibilities

You have full root access. You are responsible for what runs on your servers, the data on them and their security: keep software updated, protect passwords and keys, and keep firewall rules tight. Use is subject to the [Acceptable Use Policy](/acceptable-use).

---
title: Boot from ISO and rescue mode
description: Install your own operating system from an ISO, boot a server from an installer or live system, and repair a server in rescue mode.
---

Most servers start from one of INRENT's images. When you need something else, a Cloud VPS server can also start from an **ISO**: an installer or a live system in the server's virtual CD drive, with the server's disk attached. You use it through the browser **Screen** console.

Three things use ISOs:

- **Install from ISO** creates a new server with an empty disk that starts an installer, for an operating system INRENT has no image for.
- **Boot from ISO** starts an existing server from an ISO, ahead of its disk.
- **Rescue mode** starts an existing server from INRENT's rescue system, to repair it or copy data off it.

> [!NOTE]
> ISOs are available once your workspace has made its first payment. Until then the options INRENT offers are shown, switched off, with a link to add credits. The options appear only where INRENT offers ISOs or a rescue system.

## Which ISOs you can use

INRENT keeps a library of ISOs, downloaded from each distribution's official link and checked against its published checksum. The ones offered to customers are listed in the create page and on each server's **ISO & rescue** tab. Windows ISOs are not offered.

When INRENT has turned it on, you can also add an ISO from your own `https://` link on the **ISO & rescue** tab, with its SHA-256 or SHA-512 checksum as published with the ISO (required: a download that does not match is refused). The link's server must report the file size, and any redirects must also go to `https://` addresses. Your own ISOs are visible only to your workspace; the tab shows how many you can keep, how large they can be and when each is removed. An ISO a server still has in its drive is removed only after you eject it.

## Install from ISO

**Cloud VPS → Create server**, then under **Image** choose **Install from ISO** and pick the ISO. Choose the region, size and hostname as usual.

- The server gets an **empty disk** of the size you chose and starts the ISO's installer.
- INRENT sets **no password** and adds **no SSH keys**: you create your login in the installer. There is nothing to reset later from the console.
- INRENT networks have **no DHCP**. The dialog after you create the server, and the server page, show the address (with its prefix length), the gateway and the name servers to enter in the installer.
- The server runs and is billed like any other server from the moment it starts.

Open **Screen console** from the dialog or the server page and run the installer. The server starts its disk first and only falls back to the ISO while the disk has nothing to boot, so once the installation is finished it starts your new system. When you are done, choose **Eject ISO and boot from disk** on the server page to take the ISO out of the drive.

**Reinstall** on the server page replaces your installation with one of INRENT's images at any time (the disk is wiped).

## Boot from ISO

On the server page, open **ISO & rescue**, pick an ISO and choose **Boot from ISO**. You confirm it is you, then the server shuts down (it is switched off if it has not stopped after 90 seconds) and starts from the ISO, with its disk attached and unchanged.

The ISO starts **before** the disk, so the server keeps starting it, including after an installer restarts it, until you choose **Eject ISO and boot from disk**. While it boots an ISO, the server page shows a banner with the network settings, and **Reset root password** is not available (it works inside your own system, not the ISO's).

## Rescue mode

Use rescue mode when a server no longer boots, or when you are locked out and need to reach its files.

On **ISO & rescue**, choose **Boot into rescue** and confirm it is you. The server shuts down and starts INRENT's rescue system (a live Linux system) with its disk attached but not mounted, usually as `/dev/sda`. Work in it from the **Screen** console; the server's address and gateway are shown on the page in case the rescue system does not set up the network by itself.

While the server is in rescue mode, the server page shows a banner. Choose **Exit rescue mode** to eject the rescue system and start the server from its own disk again.

Your workspace's owners and admins get an email when rescue mode starts and when it ends, including when INRENT support uses it on your server. If nobody on your team started it, exit rescue mode, change the server's passwords and review who has access to the workspace.

## Good to know

- Booting from an ISO, rescue mode and leaving them are recorded in the workspace's audit log and in the server's activity list.
- A suspended server cannot be booted from an ISO or into rescue mode.
- Restoring a backup or a snapshot starts the server from its restored disk, without an ISO, even if one was attached when the copy was taken.
- The **Text** console uses the server's serial port, which most installers and live systems do not use: the console opens the **Screen** view for a server that boots an ISO, is in rescue mode or was installed from an ISO. You can still switch to **Text**.

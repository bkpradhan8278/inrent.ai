"use client";

import { Download, Info, Monitor } from "lucide-react";
import * as React from "react";
import { isPrivateIpv4, rdpFile } from "@inrent/core";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";

/**
 * How to reach a Windows server: Remote Desktop to its address as Administrator, a ready .rdp
 * file, and short steps per client. Honest about addresses the internet cannot reach.
 */
export function WindowsConnect({
  name,
  address,
  username,
  settingUp,
}: {
  name: string;
  address: string | null;
  username: string;
  settingUp: boolean;
}) {
  const download = React.useCallback(() => {
    if (!address) return;
    const blob = new Blob([rdpFile({ address, username })], { type: "application/x-rdp" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${name}.rdp`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, [address, name, username]);

  if (!address) return <p className="text-sm text-fg-muted">The address appears once the server is created.</p>;
  const lan = isPrivateIpv4(address);
  return (
    <div className="grid gap-4">
      <dl className="grid gap-3 text-[13px] sm:grid-cols-2">
        <div>
          <dt className="text-fg-subtle">Remote Desktop address</dt>
          <dd className="mt-0.5 inline-flex items-center gap-1 font-mono text-fg">
            {address} <CopyButton value={address} label="Copy address" />
          </dd>
        </div>
        <div>
          <dt className="text-fg-subtle">Username</dt>
          <dd className="mt-0.5 inline-flex items-center gap-1 font-mono text-fg">
            {username} <CopyButton value={username} label="Copy username" />
          </dd>
        </div>
      </dl>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="secondary" onClick={download}>
          <Download /> Download .rdp file
        </Button>
        <span className="text-[12px] text-fg-subtle">Port 3389. The file holds no password: you type it when you connect.</span>
      </div>
      {settingUp ? (
        <p className="flex items-start gap-1.5 text-[12.5px] text-amber">
          <Info className="mt-0.5 size-3.5 shrink-0" />
          Remote Desktop answers once Windows has finished its first-boot setup.
        </p>
      ) : null}
      <ul className="grid gap-1.5 text-[12.5px] text-fg-muted">
        <li>
          <strong className="font-medium text-fg">Windows:</strong> open the .rdp file, or run <code className="font-mono">mstsc</code>, enter the address, then
          log in as <code className="font-mono">{username}</code> with your password.
        </li>
        <li>
          <strong className="font-medium text-fg">macOS and iPhone/iPad:</strong> install Microsoft&apos;s <em>Windows App</em> (App Store), add a PC with the
          address (or open the .rdp file on a Mac), user <code className="font-mono">{username}</code>.
        </li>
        <li>
          <strong className="font-medium text-fg">Android:</strong> install Microsoft&apos;s <em>Windows App</em> or <em>Remote Desktop</em> app from Google
          Play and add a PC with the address.
        </li>
      </ul>
      <p className="flex items-start gap-1.5 text-[12.5px] text-fg-subtle">
        <Info className="mt-0.5 size-3.5 shrink-0" />
        The first time you connect, Windows may warn that the certificate is not trusted or that the identity of the remote computer cannot be verified.
        That is expected for a new server: choose Connect or Yes (tick &quot;Don&apos;t ask again&quot; if you like).
      </p>
      {lan ? (
        <p className="flex items-start gap-1.5 rounded-md border border-amber/30 bg-amber-soft px-3 py-2 text-[12.5px] text-amber">
          <Info className="mt-0.5 size-3.5 shrink-0" />
          {address} is a private address: Remote Desktop works only from the same network (or a VPN into it), not from the internet. The browser Screen
          console works from anywhere.
        </p>
      ) : null}
      <p className="flex items-start gap-1.5 text-[12.5px] text-fg-subtle">
        <Monitor className="mt-0.5 size-3.5 shrink-0" />
        No Remote Desktop? The browser Screen console shows the server&apos;s display, with a Ctrl+Alt+Del button to log in. The default firewall allows RDP
        (3389), HTTP (80), HTTPS (443) and ping.
      </p>
    </div>
  );
}

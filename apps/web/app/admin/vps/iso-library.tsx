"use client";

import { AlertTriangle, Disc3, HardDriveDownload, LifeBuoy, Plus, RefreshCw, Trash2 } from "lucide-react";
import * as React from "react";
import {
  CUSTOMER_ISO_MAX_BYTES,
  CUSTOMER_ISO_TTL_DAYS,
  CUSTOMER_ISOS_PER_ORG,
  formatIsoSize,
  formatLifecycleDate,
  ISO_FAMILIES,
  ISO_FAMILY_LABEL,
  parseIsoChecksum,
} from "@inrent/core";
import type { VpsAdminOverview } from "@inrent/services/vps";
import { ConfirmDialog, useAction } from "@/components/dashboard/client-kit";
import { EmptyState } from "@/components/dashboard/ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FieldHint, Input, Label, NativeSelect, Textarea } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { addIsoAction, deleteIsoAction, retryIsoAction, setCustomerIsoUrlsAction, updateIsoAction } from "./actions";

type Iso = VpsAdminOverview["isos"][number];

const STATUS_VARIANT = { READY: "success", DOWNLOADING: "amber", FAILED: "danger", DELETING: "neutral" } as const;
const STATUS_TEXT = { READY: "ready", DOWNLOADING: "downloading", FAILED: "failed", DELETING: "removing" } as const;

/**
 * Images tab: the ISO library (installers and live systems servers can boot), the rescue image,
 * the VirtIO drivers ISO for Windows installers, customer ISOs, and the switch that lets customers
 * add their own ISO URLs.
 */
export function IsoLibrary({ isos, customerIsoUrls, canWrite }: { isos: Iso[]; customerIsoUrls: boolean; canWrite: boolean }) {
  const { pending, run } = useAction();
  const [addOpen, setAddOpen] = React.useState(false);
  const [remove, setRemove] = React.useState<Iso | null>(null);
  const library = isos.filter((i) => !i.organization);
  const customer = isos.filter((i) => i.organization);
  const rescue = library.find((i) => i.rescue);
  const drivers = library.find((i) => i.drivers);
  const windowsIsos = library.some((i) => i.family === "windows");

  return (
    <div className="mt-6 grid gap-4" data-testid="iso-library">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-3xl">
          <h3 className="flex items-center gap-2 text-[15px] font-semibold text-fg">
            <Disc3 className="size-4 text-fg-subtle" /> ISO library
          </h3>
          <p className="mt-1 text-[12.5px] text-fg-muted">
            Installers and live systems servers can boot from. Each ISO is downloaded to every node&apos;s ISO storage and checked against its
            checksum. Paid organizations can boot an ISO that is visible to customers, or create a blank server from it; staff test servers can
            use any. One ISO is the rescue image. Windows ISOs are never offered to customers; they need the VirtIO drivers ISO
            (virtio-win), which is attached beside them as a second cdrom so the installer can see the server&apos;s disk.
          </p>
        </div>
        {canWrite ? (
          <Button size="sm" variant="secondary" onClick={() => setAddOpen(true)}>
            <Plus /> Add ISO
          </Button>
        ) : null}
      </div>
      {!rescue ? (
        <p role="note" className="flex items-start gap-2 rounded-md border border-amber/30 bg-amber-soft px-3 py-2 text-[12.5px] text-amber">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          No rescue image is set: customers cannot use rescue mode. Add a live system (for example SystemRescue) and mark it as the rescue image.
        </p>
      ) : null}
      {windowsIsos && !drivers ? (
        <p role="note" className="flex items-start gap-2 rounded-md border border-amber/30 bg-amber-soft px-3 py-2 text-[12.5px] text-amber">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          No VirtIO drivers ISO is set: Windows ISOs cannot be installed or booted (the installer would not see the disk). Add the stable
          virtio-win ISO from the Fedora virtio-win project and mark it as the drivers ISO.
        </p>
      ) : null}
      {library.length === 0 ? (
        <EmptyState icon={Disc3} title="No ISOs yet" />
      ) : (
        <div className="panel overflow-x-auto rounded-xl">
          <Table>
            <THead>
              <TR>
                <TH>ISO</TH>
                <TH>Nodes</TH>
                <TH>Visible to customers</TH>
                <TH>Rescue image</TH>
                <TH>Drivers ISO</TH>
                {canWrite ? <TH /> : null}
              </TR>
            </THead>
            <TBody>
              {library.map((i) => (
                <IsoRow key={i.id} iso={i} canWrite={canWrite} pending={pending} run={run} onRemove={() => setRemove(i)} />
              ))}
            </TBody>
          </Table>
        </div>
      )}

      <div className="panel grid gap-3 rounded-xl p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="max-w-3xl">
            <h3 className="text-[14px] font-semibold text-fg">Customer ISO links</h3>
            <p className="mt-1 text-[12.5px] text-fg-muted">
              When on, paid organizations can add an ISO from their own https link (up to {CUSTOMER_ISOS_PER_ORG} at a time,{" "}
              {formatIsoSize(CUSTOMER_ISO_MAX_BYTES)} each), visible to them only and removed {CUSTOMER_ISO_TTL_DAYS} days after it was added.
              Links must resolve to public addresses, every redirect is checked the same way, and a checksum is required. Off by default.
            </p>
            <p className="mt-1 text-[12.5px] text-amber">
              Remaining risk: the hypervisor downloads the link itself and follows redirects INRENT cannot see, so a link
              can still make it send a request to an address on its own network (the reply is discarded when it does not
              match the checksum). To close this, block new outbound connections from the hypervisor to private
              addresses, or have the worker download ISOs and upload them to the node.
            </p>
          </div>
          <label className="flex items-center gap-2 text-[13px] text-fg">
            <Switch
              checked={customerIsoUrls}
              disabled={!canWrite || pending}
              onCheckedChange={(v) => run(() => setCustomerIsoUrlsAction(v), { success: v ? "Customers can add ISO links" : "Customer ISO links turned off" })}
              aria-label="Let customers add ISOs from their own links"
            />
            Allow
          </label>
        </div>
        {customer.length ? (
          <div className="overflow-x-auto">
            <Table>
              <THead>
                <TR>
                  <TH>Customer ISO</TH>
                  <TH>Organization</TH>
                  <TH>Nodes</TH>
                  <TH>Removed</TH>
                  {canWrite ? <TH /> : null}
                </TR>
              </THead>
              <TBody>
                {customer.map((i) => (
                  <TR key={i.id}>
                    <TD>
                      <div className="font-medium text-fg">{i.name}</div>
                      <div className="max-w-80 truncate font-mono text-[11.5px] text-fg-subtle" title={i.url}>
                        {i.url}
                      </div>
                    </TD>
                    <TD className="text-fg-muted">{i.organization?.name}</TD>
                    <TD>
                      <NodeCopies iso={i} />
                    </TD>
                    <TD className="text-[12.5px] text-fg-muted">{i.expiresAt ? formatLifecycleDate(i.expiresAt) : "—"}</TD>
                    {canWrite ? (
                      <TD className="text-right">
                        <Button size="sm" variant="ghost" className="text-danger" disabled={i.status === "DELETING"} onClick={() => setRemove(i)}>
                          <Trash2 /> Remove
                        </Button>
                      </TD>
                    ) : null}
                  </TR>
                ))}
              </TBody>
            </Table>
          </div>
        ) : null}
      </div>

      <AddIsoDialog open={addOpen} onOpenChange={setAddOpen} />
      <ConfirmDialog
        open={Boolean(remove)}
        onOpenChange={(o) => !o && setRemove(null)}
        title={`Remove ${remove?.name ?? "the ISO"}?`}
        description="It is deleted from every node's ISO storage. A server that has it attached keeps it until it is ejected; removing is refused until then."
        confirmLabel="Remove ISO"
        pending={pending}
        onConfirm={async () => {
          if (!remove) return;
          const r = await run(() => deleteIsoAction(remove.id), { success: "Removing the ISO" });
          if (r) setRemove(null);
        }}
      />
    </div>
  );
}

function NodeCopies({ iso }: { iso: Iso }) {
  return (
    <div className="grid gap-1">
      {iso.nodes.map((n) => (
        <div key={n.nodeId} className="flex flex-wrap items-center gap-1.5 text-[12.5px]">
          <span className="text-fg-muted">{n.node}</span>
          <Badge variant={STATUS_VARIANT[n.status]}>{STATUS_TEXT[n.status]}</Badge>
          {n.status === "READY" ? <span className="text-fg-subtle">{n.size}</span> : null}
          {n.error ? (
            <span className="w-full max-w-80 truncate text-[11.5px] text-danger" title={n.error}>
              {n.error}
            </span>
          ) : null}
        </div>
      ))}
      {iso.nodes.length === 0 ? <span className="text-[12.5px] text-fg-subtle">None</span> : null}
    </div>
  );
}

function IsoRow({
  iso: i,
  canWrite,
  pending,
  run,
  onRemove,
}: {
  iso: Iso;
  canWrite: boolean;
  pending: boolean;
  run: ReturnType<typeof useAction>["run"];
  onRemove: () => void;
}) {
  const windows = i.family === "windows";
  const removing = i.status === "DELETING";
  const retryable = i.nodes.some((n) => n.status === "FAILED");
  return (
    <TR>
      <TD>
        <div className="flex flex-wrap items-center gap-1.5 font-medium text-fg">
          {i.name}
          <Badge variant="outline">{ISO_FAMILY_LABEL[i.family as keyof typeof ISO_FAMILY_LABEL] ?? i.family}</Badge>
          {i.attached ? <Badge variant="amber">attached to {i.attached}</Badge> : null}
        </div>
        <div className="mt-0.5 max-w-96 truncate font-mono text-[11.5px] text-fg-subtle" title={`${i.url}\n${i.checksumAlgorithm}: ${i.checksum}`}>
          {i.url}
        </div>
        <div className="font-mono text-[11px] text-fg-subtle">
          {i.checksumAlgorithm.toUpperCase()} {i.checksum.slice(0, 16)}…
        </div>
      </TD>
      <TD>
        <NodeCopies iso={i} />
      </TD>
      <TD>
        <Switch
          checked={i.visible}
          disabled={!canWrite || pending || windows || removing}
          title={windows ? "Windows ISOs are never offered to customers" : undefined}
          onCheckedChange={(v) => run(() => updateIsoAction(i.id, { visible: v }), { success: v ? `${i.name} offered to customers` : `${i.name} hidden from customers` })}
          aria-label={`Offer ${i.name} to customers`}
        />
      </TD>
      <TD>
        {i.rescue ? (
          <Badge variant="success">
            <LifeBuoy /> Rescue image
          </Badge>
        ) : canWrite && !windows && !removing && !i.drivers ? (
          <Button size="sm" variant="ghost" disabled={pending} onClick={() => run(() => updateIsoAction(i.id, { rescue: true }), { success: `${i.name} is the rescue image` })}>
            Make rescue image
          </Button>
        ) : (
          <span className="text-[12.5px] text-fg-subtle">—</span>
        )}
      </TD>
      <TD>
        {i.drivers ? (
          <Badge variant="success" title="Attached beside every Windows ISO as a second cdrom">
            <HardDriveDownload /> Drivers ISO
          </Badge>
        ) : canWrite && !windows && !removing && !i.rescue ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={pending}
            title="The VirtIO drivers ISO (virtio-win), attached beside Windows ISOs"
            onClick={() => run(() => updateIsoAction(i.id, { drivers: true }), { success: `${i.name} is the drivers ISO` })}
          >
            Make drivers ISO
          </Button>
        ) : (
          <span className="text-[12.5px] text-fg-subtle">—</span>
        )}
      </TD>
      {canWrite ? (
        <TD className="whitespace-nowrap text-right">
          {retryable ? (
            <Button size="sm" variant="ghost" disabled={pending} onClick={() => run(() => retryIsoAction(i.id), { success: "Downloading again" })}>
              <RefreshCw /> Retry
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" className="text-danger" disabled={pending || removing} onClick={onRemove}>
            <Trash2 /> Remove
          </Button>
        </TD>
      ) : null}
    </TR>
  );
}

function AddIsoDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const { pending, run } = useAction();
  const empty = { name: "", url: "", checksum: "", family: "linux", visible: false };
  const [f, setF] = React.useState(empty);
  const sum = f.checksum.trim() ? parseIsoChecksum(f.checksum) : null;
  const ok = f.name.trim().length >= 2 && f.url.trim().startsWith("https://") && Boolean(sum);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add an ISO</DialogTitle>
          <DialogDescription>
            Use the distribution&apos;s official https download link and the SHA-256 or SHA-512 checksum it publishes. Every node downloads the
            file and keeps it only if the checksum matches.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_160px]">
            <div className="grid gap-1.5">
              <Label htmlFor="iso-name">Name</Label>
              <Input id="iso-name" value={f.name} maxLength={80} placeholder="Ubuntu 24.04 live server" onChange={(e) => setF((x) => ({ ...x, name: e.target.value }))} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="iso-family">Operating system</Label>
              <NativeSelect id="iso-family" value={f.family} onChange={(e) => setF((x) => ({ ...x, family: e.target.value, visible: e.target.value === "windows" ? false : x.visible }))}>
                {ISO_FAMILIES.map((k) => (
                  <option key={k} value={k}>
                    {ISO_FAMILY_LABEL[k]}
                  </option>
                ))}
              </NativeSelect>
            </div>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="iso-url">Download link (https)</Label>
            <Input id="iso-url" value={f.url} inputMode="url" spellCheck={false} className="font-mono" onChange={(e) => setF((x) => ({ ...x, url: e.target.value }))} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="iso-sum">Checksum</Label>
            <Textarea
              id="iso-sum"
              rows={2}
              value={f.checksum}
              spellCheck={false}
              className="font-mono text-[12px]"
              placeholder="SHA-256 or SHA-512, as published (a line from SHA256SUMS works too)"
              onChange={(e) => setF((x) => ({ ...x, checksum: e.target.value }))}
            />
            <FieldHint className={f.checksum.trim() && !sum ? "text-danger" : undefined}>
              {sum ? `${sum.algorithm.toUpperCase()} recognised.` : f.checksum.trim() ? "Not a SHA-256 or SHA-512 digest." : "Required."}
            </FieldHint>
          </div>
          <label className="flex items-center gap-2 text-[13px] text-fg">
            <Switch
              checked={f.visible}
              disabled={f.family === "windows"}
              onCheckedChange={(v) => setF((x) => ({ ...x, visible: v }))}
              aria-label="Visible to customers"
            />
            Visible to customers (paid organizations)
          </label>
          {f.family === "windows" ? (
            <FieldHint>Windows ISOs stay staff-only: Windows is not offered to customers until INRENT holds a Microsoft SPLA licence.</FieldHint>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            disabled={pending || !ok}
            onClick={async () => {
              const r = await run(() => addIsoAction(f), { success: "Downloading the ISO to every node" });
              if (r) {
                setF(empty);
                onOpenChange(false);
              }
            }}
          >
            <Plus /> Add ISO
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

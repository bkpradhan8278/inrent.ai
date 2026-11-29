"use client";

import { KeyRound, Plus, Trash2 } from "lucide-react";
import * as React from "react";
import { ConfirmDialog, PlainCode, useAction } from "@/components/dashboard/client-kit";
import { EmptyState } from "@/components/dashboard/ui";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FieldHint, Input, Label, Textarea } from "@/components/ui/input";
import { TimeAgo } from "@/components/ui/time-ago";
import { addSshKeyAction, deleteSshKeyAction } from "../actions";

interface Key {
  id: string;
  name: string;
  fingerprint: string;
  type: string;
  servers: number;
  createdAt: string;
}

export function SshKeysManager({ keys, canWrite }: { keys: Key[]; canWrite: boolean }) {
  const { pending, run } = useAction();
  const [adding, setAdding] = React.useState(false);
  const [form, setForm] = React.useState({ name: "", publicKey: "" });
  const [deleting, setDeleting] = React.useState<Key | null>(null);

  return (
    <>
      {canWrite ? (
        <div className="mb-4 flex justify-end">
          <Button size="sm" onClick={() => setAdding(true)}>
            <Plus /> Add SSH key
          </Button>
        </div>
      ) : null}

      {keys.length === 0 ? (
        <EmptyState icon={KeyRound} title="No SSH keys" description="Add your public key once and choose it whenever you create a server. It is safer than a password." />
      ) : (
        <ul className="grid gap-3">
          {keys.map((k) => (
            <li key={k.id} className="panel flex flex-wrap items-center gap-3 rounded-xl p-4">
              <div className="flex size-9 items-center justify-center rounded-lg border border-border bg-surface-2">
                <KeyRound className="size-4 text-fg-muted" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-[14px] font-medium text-fg">{k.name}</div>
                <div className="truncate font-mono text-[12px] text-fg-subtle">
                  {k.type} · {k.fingerprint}
                </div>
              </div>
              <div className="text-[12px] text-fg-subtle">
                {k.servers} server{k.servers === 1 ? "" : "s"} · added <TimeAgo date={k.createdAt} />
              </div>
              {canWrite ? (
                <Button variant="ghost" size="icon-sm" aria-label={`Delete ${k.name}`} onClick={() => setDeleting(k)}>
                  <Trash2 />
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <section className="mt-8">
        <h2 className="mb-2 text-[14px] font-semibold text-fg">Don&apos;t have a key?</h2>
        <p className="mb-3 text-[13px] text-fg-muted">Create one on your computer, then paste the contents of the .pub file:</p>
        <PlainCode code={'ssh-keygen -t ed25519 -C "you@laptop"\ncat ~/.ssh/id_ed25519.pub'} />
      </section>

      <Dialog open={adding} onOpenChange={setAdding}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add SSH key</DialogTitle>
            <DialogDescription>Paste a public key (the .pub file). Never paste a private key.</DialogDescription>
          </DialogHeader>
          <div className="grid gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="key-name">Name</Label>
              <Input id="key-name" value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="Work laptop" maxLength={64} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="key-body">Public key</Label>
              <Textarea id="key-body" value={form.publicKey} onChange={(e) => setForm((f) => ({ ...f, publicKey: e.target.value }))} rows={4} className="font-mono text-[12px]" placeholder="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA… you@laptop" spellCheck={false} />
              <FieldHint>ed25519, ECDSA or RSA (2048 bits or more).</FieldHint>
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setAdding(false)}>
              Cancel
            </Button>
            <Button
              disabled={pending || !form.publicKey.trim()}
              onClick={async () => {
                const r = await run(() => addSshKeyAction(form), { success: "SSH key added" });
                if (r) {
                  setAdding(false);
                  setForm({ name: "", publicKey: "" });
                }
              }}
            >
              Add key
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(o) => !o && setDeleting(null)}
        title={`Delete ${deleting?.name ?? "key"}?`}
        description="New servers can no longer use it. Servers that already have it installed keep it until you remove it on the server."
        confirmLabel="Delete key"
        pending={pending}
        onConfirm={async () => {
          if (!deleting) return;
          const ok = await run(() => deleteSshKeyAction(deleting.id), { success: "SSH key deleted" });
          if (ok !== undefined) setDeleting(null);
        }}
      />
    </>
  );
}

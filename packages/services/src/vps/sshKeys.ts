import { createHash } from "node:crypto";
import { prisma, Prisma } from "@inrent/db";
import { recordAudit } from "../audit";
import { requireOrgPermission } from "../authz";
import { NotFoundError, ValidationError } from "../errors";
import { ConflictError, type ActorMeta } from "./instances";

const KEY_TYPES = [
  "ssh-ed25519",
  "ssh-rsa",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "sk-ssh-ed25519@openssh.com",
  "sk-ecdsa-sha2-nistp256@openssh.com",
];

/** Parses an OpenSSH public key line and returns its normalised form and SHA256 fingerprint (as `ssh-keygen -l` prints it). */
export function parsePublicKey(line: string): {
  publicKey: string;
  fingerprint: string;
  type: string;
  comment: string;
} {
  const parts = line.trim().split(/\s+/);
  const [type, b64, ...rest] = parts;
  if (!type || !b64 || !KEY_TYPES.includes(type))
    throw new ValidationError(
      "Paste an OpenSSH public key, e.g. the contents of ~/.ssh/id_ed25519.pub (starts with ssh-ed25519 or ssh-rsa).",
    );
  if (!/^[A-Za-z0-9+/]+={0,3}$/.test(b64))
    throw new ValidationError("That public key is not valid base64.");
  const blob = Buffer.from(b64, "base64");
  // The blob starts with the key type as a length-prefixed string; it must match the declared type.
  const len = blob.length >= 4 ? blob.readUInt32BE(0) : 0;
  if (len <= 0 || len + 4 > blob.length || blob.subarray(4, 4 + len).toString("ascii") !== type)
    throw new ValidationError("That public key is damaged: its contents do not match its type.");
  if (type === "ssh-rsa" && blob.length < 270)
    throw new ValidationError(
      "RSA keys must be at least 2048 bits. Consider an ed25519 key instead.",
    );
  const fingerprint = `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
  const comment = rest.join(" ").slice(0, 100);
  return { publicKey: `${type} ${b64}${comment ? ` ${comment}` : ""}`, fingerprint, type, comment };
}

export async function listSshKeys(organizationId: string) {
  const keys = await prisma.vpsSshKey.findMany({
    where: { organizationId },
    orderBy: { createdAt: "asc" },
    include: { _count: { select: { instances: true } } },
  });
  return keys.map((k) => ({
    id: k.id,
    name: k.name,
    fingerprint: k.fingerprint,
    type: k.publicKey.split(" ")[0] ?? "",
    servers: k._count.instances,
    createdAt: k.createdAt.toISOString(),
  }));
}

export async function addSshKey(
  userId: string,
  organizationId: string,
  input: { name: string; publicKey: string },
  meta: ActorMeta = {},
) {
  await requireOrgPermission(userId, organizationId, "compute:write");
  const parsed = parsePublicKey(input.publicKey);
  const name = (input.name.trim() || parsed.comment || parsed.type).slice(0, 64);
  try {
    const key = await prisma.vpsSshKey.create({
      data: {
        organizationId,
        name,
        publicKey: parsed.publicKey,
        fingerprint: parsed.fingerprint,
        createdById: userId,
      },
    });
    await recordAudit({
      organizationId,
      actorType: "USER",
      actorId: userId,
      action: "vps.ssh_key_added",
      targetType: "vps_ssh_key",
      targetId: key.id,
      metadata: { name, fingerprint: parsed.fingerprint },
      ...meta,
    });
    return { id: key.id, name: key.name, fingerprint: key.fingerprint };
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")
      throw new ConflictError("This key is already added to the organization.");
    throw e;
  }
}

/** Removing a key does not change servers that already have it installed. */
export async function deleteSshKey(
  userId: string,
  organizationId: string,
  id: string,
  meta: ActorMeta = {},
) {
  await requireOrgPermission(userId, organizationId, "compute:write");
  const key = await prisma.vpsSshKey.findFirst({ where: { id, organizationId } });
  if (!key) throw new NotFoundError("SSH key");
  await prisma.vpsSshKey.delete({ where: { id } });
  await recordAudit({
    organizationId,
    actorType: "USER",
    actorId: userId,
    action: "vps.ssh_key_deleted",
    targetType: "vps_ssh_key",
    targetId: id,
    metadata: { name: key.name },
    ...meta,
  });
}

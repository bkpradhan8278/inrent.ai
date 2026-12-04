import { couponTermsProblem, normalizeCouponCode, type VpsDiscountKind } from "@inrent/core";
import { prisma, Prisma, type VpsCoupon } from "@inrent/db";
import { recordAudit } from "../audit";
import { requireAdminPermission } from "../authz";
import { NotFoundError, ValidationError } from "../errors";
import { ConflictError } from "./instances";

/**
 * Staff management of Cloud VPS coupons (a code customers type) and offers (automatic, no code).
 * How a discount is chosen and priced at order time is in orderPrice.ts; the rules shared with the
 * console are in packages/core/src/vpsDiscounts.ts. Every change is audited. Once a coupon has been
 * used, its discount terms (kind, amount, duration) and its code/automatic mode are fixed: what
 * servers were sold with stays explainable. Create a new coupon instead.
 */

export interface VpsCouponInput {
  /** Null/empty for an automatic offer. Stored upper case. */
  code?: string | null;
  name: string;
  description?: string;
  kind: VpsDiscountKind;
  percentOff?: number | null;
  amountOffCents?: number | null;
  /** Calendar months from the order; null = the life of the server. */
  durationMonths?: number | null;
  /** An offer: applies by itself (no code). */
  autoApply?: boolean;
  startsAt?: Date | string | null;
  endsAt?: Date | string | null;
  maxRedemptions?: number | null;
  perOrgLimit?: number;
  newCustomersOnly?: boolean;
  /** Plan slugs it is valid for (empty = every plan). */
  planSlugs?: string[];
  allowCustom?: boolean;
  active?: boolean;
}

export type VpsCouponUpdate = Partial<VpsCouponInput>;

/** Fields fixed once a coupon has been used. */
const LOCKED_FIELDS = [
  "code",
  "autoApply",
  "kind",
  "percentOff",
  "amountOffCents",
  "durationMonths",
] as const;

export type VpsCouponStatus = "active" | "scheduled" | "expired" | "used_up" | "inactive";

export interface AdminVpsCoupon {
  id: string;
  code: string | null;
  name: string;
  description: string;
  kind: VpsDiscountKind;
  percentOff: number | null;
  amountOffCents: number | null;
  durationMonths: number | null;
  autoApply: boolean;
  startsAt: string | null;
  endsAt: string | null;
  maxRedemptions: number | null;
  perOrgLimit: number;
  newCustomersOnly: boolean;
  planSlugs: string[];
  allowCustom: boolean;
  active: boolean;
  /** Servers ordered with it (failed builds excluded). */
  redemptions: number;
  status: VpsCouponStatus;
  /** Discount terms can no longer change (it has been used). */
  termsLocked: boolean;
  createdAt: string;
  updatedAt: string;
}

function statusOf(c: VpsCoupon, redemptions: number, now = new Date()): VpsCouponStatus {
  if (!c.active) return "inactive";
  if (c.endsAt && c.endsAt <= now) return "expired";
  if (c.maxRedemptions !== null && redemptions >= c.maxRedemptions) return "used_up";
  if (c.startsAt && c.startsAt > now) return "scheduled";
  return "active";
}

function serializeCoupon(c: VpsCoupon, redemptions: number): AdminVpsCoupon {
  return {
    id: c.id,
    code: c.code,
    name: c.name,
    description: c.description,
    kind: c.kind,
    percentOff: c.percentOff,
    amountOffCents: c.amountOffCents,
    durationMonths: c.durationMonths,
    autoApply: c.autoApply,
    startsAt: c.startsAt?.toISOString() ?? null,
    endsAt: c.endsAt?.toISOString() ?? null,
    maxRedemptions: c.maxRedemptions,
    perOrgLimit: c.perOrgLimit,
    newCustomersOnly: c.newCustomersOnly,
    planSlugs: [...c.planSlugs],
    allowCustom: c.allowCustom,
    active: c.active,
    redemptions,
    status: statusOf(c, redemptions),
    termsLocked: redemptions > 0,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  };
}

function toDate(v: Date | string | null | undefined, label: string): Date | null {
  if (v === null || v === undefined || v === "") return null;
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime()))
    throw new ValidationError(`${label}: enter a valid date and time.`);
  return d;
}

type CouponData = Omit<VpsCoupon, "id" | "createdById" | "createdAt" | "updatedAt">;

/** Staff input merged onto the current coupon (or the defaults) → validated data to store. */
async function couponData(input: VpsCouponUpdate, base: CouponData): Promise<CouponData> {
  const autoApply = input.autoApply ?? base.autoApply;
  const rawCode = input.code !== undefined ? input.code : base.code;
  const code = rawCode ? normalizeCouponCode(rawCode) : null;
  const kind = input.kind ?? base.kind;
  const data: CouponData = {
    code,
    name: (input.name ?? base.name).trim(),
    description: (input.description ?? base.description).trim(),
    kind,
    // Switching kind clears the other kind's amount unless both are given.
    percentOff:
      input.percentOff !== undefined
        ? input.percentOff
        : kind === "PERCENT"
          ? base.percentOff
          : null,
    amountOffCents:
      input.amountOffCents !== undefined
        ? input.amountOffCents
        : kind === "FIXED"
          ? base.amountOffCents
          : null,
    durationMonths: input.durationMonths !== undefined ? input.durationMonths : base.durationMonths,
    autoApply,
    startsAt: input.startsAt !== undefined ? toDate(input.startsAt, "Starts") : base.startsAt,
    endsAt: input.endsAt !== undefined ? toDate(input.endsAt, "Ends") : base.endsAt,
    maxRedemptions: input.maxRedemptions !== undefined ? input.maxRedemptions : base.maxRedemptions,
    perOrgLimit: input.perOrgLimit ?? base.perOrgLimit,
    newCustomersOnly: input.newCustomersOnly ?? base.newCustomersOnly,
    planSlugs: [
      ...new Set(
        (input.planSlugs ?? base.planSlugs).map((s) => s.trim().toLowerCase()).filter(Boolean),
      ),
    ],
    allowCustom: input.allowCustom ?? base.allowCustom,
    active: input.active ?? base.active,
  };
  const problem = couponTermsProblem(data);
  if (problem) throw new ValidationError(problem);
  if (data.planSlugs.length) {
    const known = await prisma.vpsPlan.findMany({
      where: { slug: { in: data.planSlugs } },
      select: { slug: true },
    });
    const unknown = data.planSlugs.filter((s) => !known.some((k) => k.slug === s));
    if (unknown.length) throw new ValidationError(`Unknown plan "${unknown[0]}".`);
  }
  return data;
}

const DEFAULTS: CouponData = {
  code: null,
  name: "",
  description: "",
  kind: "PERCENT",
  percentOff: null,
  amountOffCents: null,
  durationMonths: null,
  autoApply: false,
  startsAt: null,
  endsAt: null,
  maxRedemptions: null,
  perOrgLimit: 1,
  newCustomersOnly: false,
  planSlugs: [],
  allowCustom: true,
  active: true,
};

const jsonOf = (c: Partial<CouponData>) =>
  JSON.parse(
    JSON.stringify(c, (_k, v: unknown) => (v instanceof Date ? v.toISOString() : v)),
  ) as Prisma.InputJsonValue;

/** Staff: every coupon and offer, newest first, with how many servers used each. */
export async function listVpsCoupons(adminId: string): Promise<AdminVpsCoupon[]> {
  await requireAdminPermission(adminId, "compute:read");
  const rows = await prisma.vpsCoupon.findMany({
    include: { _count: { select: { redemptions: true } } },
    orderBy: { createdAt: "desc" },
  });
  return rows.map((r) => serializeCoupon(r, r._count.redemptions));
}

export async function createVpsCoupon(
  adminId: string,
  input: VpsCouponInput,
): Promise<AdminVpsCoupon> {
  await requireAdminPermission(adminId, "compute:write");
  const data = await couponData(input, DEFAULTS);
  try {
    const created = await prisma.$transaction(async (tx) => {
      const c = await tx.vpsCoupon.create({ data: { ...data, createdById: adminId } });
      await recordAudit(
        {
          actorType: "ADMIN",
          actorId: adminId,
          action: "vps.coupon_created",
          targetType: "vps_coupon",
          targetId: c.id,
          metadata: jsonOf(data),
        },
        tx,
      );
      return c;
    });
    return serializeCoupon(created, 0);
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")
      throw new ConflictError(`A coupon with the code "${data.code}" already exists.`);
    throw e;
  }
}

/**
 * Staff: change a coupon or offer. Name, description, dates, use limits, plans, custom sizes,
 * new-customer rule and active can always change; the discount terms and the code only until the
 * coupon is first used. The coupon row is locked while checking, so a redemption cannot slip in.
 */
export async function updateVpsCoupon(
  adminId: string,
  id: string,
  patch: VpsCouponUpdate,
): Promise<AdminVpsCoupon> {
  await requireAdminPermission(adminId, "compute:write");
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new NotFoundError("Coupon");
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "VpsCoupon" WHERE id = ${id}::uuid FOR UPDATE`;
      const current = await tx.vpsCoupon.findUnique({ where: { id } });
      if (!current) throw new NotFoundError("Coupon");
      const used = await tx.vpsCouponRedemption.count({ where: { couponId: id } });
      const next = await couponData(patch, current);
      const changed = (Object.keys(next) as Array<keyof CouponData>).filter(
        (k) => JSON.stringify(next[k]) !== JSON.stringify(current[k]),
      );
      if (used > 0) {
        const locked = changed.filter((k) => (LOCKED_FIELDS as readonly string[]).includes(k));
        if (locked.length)
          throw new ValidationError(
            `This coupon has been used on ${used} server${used === 1 ? "" : "s"}, so its discount terms and code are fixed. Create a new coupon instead.`,
          );
      }
      if (!changed.length) return serializeCoupon(current, used);
      const updated = await tx.vpsCoupon.update({ where: { id }, data: next });
      await recordAudit(
        {
          actorType: "ADMIN",
          actorId: adminId,
          action: "vps.coupon_updated",
          targetType: "vps_coupon",
          targetId: id,
          metadata: {
            from: jsonOf(Object.fromEntries(changed.map((k) => [k, current[k]]))),
            to: jsonOf(Object.fromEntries(changed.map((k) => [k, next[k]]))),
          },
        },
        tx,
      );
      return serializeCoupon(updated, used);
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")
      throw new ConflictError("Another coupon already has that code.");
    throw e;
  }
}

/** Staff: stop a coupon or offer applying to new orders. Servers that have it keep their discount. */
export async function deactivateVpsCoupon(adminId: string, id: string): Promise<AdminVpsCoupon> {
  await requireAdminPermission(adminId, "compute:write");
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new NotFoundError("Coupon");
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "VpsCoupon" WHERE id = ${id}::uuid FOR UPDATE`;
    const current = await tx.vpsCoupon.findUnique({ where: { id } });
    if (!current) throw new NotFoundError("Coupon");
    const used = await tx.vpsCouponRedemption.count({ where: { couponId: id } });
    if (!current.active) return serializeCoupon(current, used);
    const updated = await tx.vpsCoupon.update({ where: { id }, data: { active: false } });
    await recordAudit(
      {
        actorType: "ADMIN",
        actorId: adminId,
        action: "vps.coupon_deactivated",
        targetType: "vps_coupon",
        targetId: id,
        metadata: { code: current.code, name: current.name, redemptions: used },
      },
      tx,
    );
    return serializeCoupon(updated, used);
  });
}

export interface AdminVpsCouponRedemption {
  id: string;
  organization: { id: string; name: string };
  server: { id: string; name: string; status: string; deleted: boolean };
  kind: VpsDiscountKind;
  percentOff: number | null;
  amountOffCents: number | null;
  durationMonths: number | null;
  /** The server's list price and monthly saving when it was ordered. */
  listMonthlyCents: number;
  discountCents: number;
  /** When the server's discount ends now (null = ended, or the life of the server). */
  discountEndsAt: string | null;
  /** The discount is still running on the server. */
  discountActive: boolean;
  createdAt: string;
}

/** Staff: the servers ordered with a coupon or offer, newest first. */
export async function listVpsCouponRedemptions(
  adminId: string,
  couponId: string,
): Promise<AdminVpsCouponRedemption[]> {
  await requireAdminPermission(adminId, "compute:read");
  if (!/^[0-9a-f-]{36}$/i.test(couponId)) throw new NotFoundError("Coupon");
  const rows = await prisma.vpsCouponRedemption.findMany({
    where: { couponId },
    include: {
      organization: { select: { id: true, name: true } },
      instance: {
        select: {
          id: true,
          name: true,
          status: true,
          deletedAt: true,
          discountCents: true,
          discountEndsAt: true,
        },
      },
    },
    orderBy: { createdAt: "desc" },
    take: 500,
  });
  return rows.map((r) => ({
    id: r.id,
    organization: r.organization,
    server: {
      id: r.instance.id,
      name: r.instance.name,
      status: r.instance.status,
      deleted: r.instance.deletedAt !== null,
    },
    kind: r.kind,
    percentOff: r.percentOff,
    amountOffCents: r.amountOffCents,
    durationMonths: r.durationMonths,
    listMonthlyCents: r.listMonthlyCents,
    discountCents: r.discountCents,
    discountEndsAt: r.instance.discountEndsAt?.toISOString() ?? null,
    discountActive: r.instance.discountCents !== null,
    createdAt: r.createdAt.toISOString(),
  }));
}

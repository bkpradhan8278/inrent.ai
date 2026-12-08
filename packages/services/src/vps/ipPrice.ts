import { parseIpv4MonthlyCents, VPS_IPV4_MONTHLY_MAX_CENTS, VPS_IPV4_MONTHLY_SETTING } from "@inrent/core";
import { prisma } from "@inrent/db";
import { recordAudit } from "../audit";
import { requireAdminPermission } from "../authz";
import { ValidationError } from "../errors";

/**
 * The monthly price of one public IPv4, in paise (platform setting "vps.ipv4_monthly_cents"). Null
 * while staff have not set it: the included address then adds nothing to a server's price and extra
 * addresses are not for sale. Read from the database every time: a price change must reach the
 * order page, the API and the order itself at once.
 */
export async function getIpv4MonthlyCents(): Promise<number | null> {
  const row = await prisma.platformSetting.findUnique({ where: { key: VPS_IPV4_MONTHLY_SETTING } });
  return parseIpv4MonthlyCents(row?.value);
}

/**
 * Staff: change the price of a public IPv4 (null = not set). It applies to new orders, resizes and
 * new extra addresses; servers and addresses already bought keep their price.
 */
export async function setIpv4MonthlyCents(adminUserId: string, cents: number | null): Promise<number | null> {
  await requireAdminPermission(adminUserId, "compute:write");
  if (cents !== null && (!Number.isInteger(cents) || cents < 0 || cents > VPS_IPV4_MONTHLY_MAX_CENTS))
    throw new ValidationError(
      "Enter a price from ₹0 to ₹10,000 a month, or leave it empty to stop selling extra addresses.",
    );
  const key = VPS_IPV4_MONTHLY_SETTING;
  await prisma.$transaction(async (tx) => {
    const before = await tx.platformSetting.findUnique({ where: { key } });
    if (cents === null) await tx.platformSetting.deleteMany({ where: { key } });
    else
      await tx.platformSetting.upsert({
        where: { key },
        create: { key, value: String(cents), updatedById: adminUserId },
        update: { value: String(cents), updatedById: adminUserId },
      });
    await recordAudit(
      {
        actorType: "ADMIN",
        actorId: adminUserId,
        action: "admin.vps_ipv4_price_updated",
        targetType: "platform_setting",
        targetId: key,
        metadata: { from: parseIpv4MonthlyCents(before?.value), to: cents },
      },
      tx,
    );
  });
  return cents;
}

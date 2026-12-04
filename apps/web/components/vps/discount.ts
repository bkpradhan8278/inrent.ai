/**
 * How Cloud VPS coupons and offers read in the console and on the marketing site. Shared by
 * server and client components; the maths lives in packages/core/src/vpsDiscounts.ts.
 */
import {
  formatLifecycleDate,
  formatVpsDiscount,
  formatVpsDiscountDuration,
  type VpsDiscountKind,
} from "@inrent/core";

interface Terms {
  kind: VpsDiscountKind;
  percentOff: number | null;
  amountOffCents: number | null;
  durationMonths: number | null;
}

/** "20% off for 3 months" / "₹200 off a month for the life of the server". */
export function discountTerms(t: Terms): string {
  return `${formatVpsDiscount(t)} ${formatVpsDiscountDuration(t.durationMonths)}`;
}

/** "until 4 Mar 2027" / "for the life of the server". */
export function discountUntil(endsAt: string | null): string {
  return endsAt ? `until ${formatLifecycleDate(endsAt)}` : "for the life of the server";
}

/**
 * Who an automatic offer is for, in short phrases: "new customers only", "Small and Medium plans",
 * "custom sizes too", "order by 31 Dec 2026". `planNames` turns slugs into plan names.
 */
export function offerConditions(
  o: {
    planSlugs: string[];
    allowCustom: boolean;
    newCustomersOnly: boolean;
    endsAt: string | null;
  },
  planNames: Map<string, string> = new Map(),
): string[] {
  const out: string[] = [];
  if (o.newCustomersOnly) out.push("new customers only");
  if (o.planSlugs.length) {
    const names = o.planSlugs.map((s) => planNames.get(s) ?? s);
    const list =
      names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
    out.push(
      `${list} plan${names.length === 1 ? "" : "s"}${o.allowCustom ? " and custom sizes" : ""}`,
    );
  } else if (!o.allowCustom) out.push("plans only, not custom sizes");
  if (o.endsAt) out.push(`order by ${formatLifecycleDate(o.endsAt)}`);
  return out;
}

import "server-only";
import { VPS_DEFAULT_SUSPENDED_DELETE_DAYS } from "@inrent/core";
import { getSuspendedDeleteDays, listPublicVpsOffers, orderCatalog, type PublicVpsOffer } from "@inrent/services/vps";

type OrderCatalog = Awaited<ReturnType<typeof orderCatalog>>;

export type PublicVpsCatalog = {
  /** Active plans that have a price. Unpriced plans cannot be ordered, so public pages never list them. */
  plans: OrderCatalog["plans"];
  images: OrderCatalog["images"];
  /**
   * True when a customer could order a server right now: some real (non-simulated) region has a
   * free public IPv4, an image on an online node and a priced plan that fits. The console's order
   * page uses the same rules (`canOrder` in create-server.tsx, `createInstance`).
   */
  orderable: boolean;
  /** Custom sizes (choose vCPU, memory, SSD) when they are on sale: the limits and the lowest price. Null when off. */
  custom: OrderCatalog["custom"] | null;
  /** Price of an extra public IPv4 a month (null = not on sale) and the most addresses one server can have. Plan prices include one. */
  ipv4: OrderCatalog["ipv4"];
};

/**
 * Cloud VPS sizes and images for public pages, read from the same catalog the order page uses.
 * Only public facts leave here (no regions, nodes or capacity numbers). A database failure
 * degrades to `null` so the page still renders; ISR fills it in at runtime.
 */
export async function safeVpsCatalog(): Promise<PublicVpsCatalog | null> {
  try {
    return toPublicVpsCatalog(await orderCatalog());
  } catch (e) {
    console.error("[vps-catalog] unable to load plans:", e instanceof Error ? e.message : e);
    return null;
  }
}

/** Reduces the order catalog to the public facts above. Pure, so it can be checked without a database. */
export function toPublicVpsCatalog({
  plans,
  images,
  regions,
  custom,
  ipv4,
}: Pick<OrderCatalog, "plans" | "images" | "regions" | "ipv4"> & { custom?: OrderCatalog["custom"] }): PublicVpsCatalog {
  const priced = plans.filter((p) => p.priceMonthlyCents !== null);
  const pricedSlugs = new Set(priced.map((p) => p.slug));
  // The same rule as the console's order page and the API: a region is open when a priced plan or
  // a custom size fits there now.
  const orderable = regions.some(
    (r) =>
      !r.simulated &&
      r.images.length > 0 &&
      (r.availablePlans.some((slug) => pricedSlugs.has(slug)) || Boolean(r.customAvailable)),
  );
  return { plans: priced, images, orderable, custom: custom?.enabled && custom.fromMonthlyCents !== null ? custom : null, ipv4 };
}

/**
 * Automatic Cloud VPS offers open now (never coupon codes), for public pages. A database failure
 * degrades to no offers.
 */
export async function safeVpsOffers(): Promise<PublicVpsOffer[]> {
  try {
    return await listPublicVpsOffers();
  } catch (e) {
    console.error("[vps-catalog] unable to load offers:", e instanceof Error ? e.message : e);
    return [];
  }
}

/** Days until a server switched off for an unpaid renewal is deleted (0 = never). A database failure gives the default. */
export async function safeSuspendedDeleteDays(): Promise<number> {
  try {
    return await getSuspendedDeleteDays();
  } catch (e) {
    console.error("[vps-catalog] unable to load the deletion setting:", e instanceof Error ? e.message : e);
    return VPS_DEFAULT_SUSPENDED_DELETE_DAYS;
  }
}

/** The cheapest priced plan, or null when no plan has a price yet. */
export function cheapestPricedPlan(catalog: PublicVpsCatalog | null) {
  const priced = (catalog?.plans ?? []).filter((p) => p.priceMonthlyCents !== null);
  if (!priced.length) return null;
  return priced.reduce((a, b) => (b.priceMonthlyCents! < a.priceMonthlyCents! ? b : a));
}

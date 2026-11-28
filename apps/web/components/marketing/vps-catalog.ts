import "server-only";
import { orderCatalog } from "@inrent/services/vps";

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
export function toPublicVpsCatalog({ plans, images, regions }: Pick<OrderCatalog, "plans" | "images" | "regions">): PublicVpsCatalog {
  const priced = plans.filter((p) => p.priceMonthlyCents !== null);
  const pricedSlugs = new Set(priced.map((p) => p.slug));
  const orderable = regions.some(
    (r) => !r.simulated && r.images.length > 0 && r.availablePlans.some((slug) => pricedSlugs.has(slug)),
  );
  return { plans: priced, images, orderable };
}

/** The cheapest priced plan, or null when no plan has a price yet. */
export function cheapestPricedPlan(catalog: PublicVpsCatalog | null) {
  const priced = (catalog?.plans ?? []).filter((p) => p.priceMonthlyCents !== null);
  if (!priced.length) return null;
  return priced.reduce((a, b) => (b.priceMonthlyCents! < a.priceMonthlyCents! ? b : a));
}

/**
 * What a customer was buying when a redirect checkout (Stripe) took them away, kept in this tab's
 * sessionStorage. Never a password or key. It is taken out once, on the way back from the checkout,
 * so a reload or a link to the page can never buy anything.
 */
const MAX_AGE_MS = 2 * 3600_000;

export function savePendingPurchase<T>(key: string, value: T): void {
  try {
    sessionStorage.setItem(`inrent:buy:${key}`, JSON.stringify({ at: Date.now(), value }));
  } catch {
    // Storage blocked: the customer chooses again; the credit is in the wallet either way.
  }
}

/** Another checkout starts in this tab: one that was left with the Back button is off. */
export function dropPendingPurchases(): void {
  try {
    for (const key of Object.keys(sessionStorage)) if (key.startsWith("inrent:buy:")) sessionStorage.removeItem(key);
  } catch {
    // Storage blocked: nothing was saved either.
  }
}

export function takePendingPurchase<T>(key: string): T | null {
  try {
    const raw = sessionStorage.getItem(`inrent:buy:${key}`);
    sessionStorage.removeItem(`inrent:buy:${key}`);
    if (!raw) return null;
    const p = JSON.parse(raw) as { at: number; value: T };
    return Date.now() - p.at < MAX_AGE_MS ? p.value : null;
  } catch {
    return null;
  }
}

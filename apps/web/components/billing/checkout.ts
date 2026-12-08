/**
 * Online top-ups, shared by the Billing page and the Cloud VPS pages ("Pay ₹X and create").
 * The wallet is credited only by the provider's webhook, never by what the browser reports.
 */
import { computeGst } from "@inrent/core";
import { startCheckoutAction } from "@/app/dashboard/actions";

export type Provider = "STRIPE" | "RAZORPAY";

/** GST for the checkout screen; mirrors services/gst.ts creditTaxContext. */
export type TaxContext = { enabled: false } | { enabled: true; rateBp: number; sellerStateCode: string; buyerStateCode: string | null };

/** What a page needs to offer a top-up. */
export interface PaymentOptions {
  providers: Provider[];
  tax: TaxContext;
  /** The member may add credits (billing:manage). */
  canPay: boolean;
}

/** The smallest and largest top-up (services/payments MIN/MAX_PURCHASE_PAISE). */
export const MIN_TOP_UP_PAISE = 10_000;
export const MAX_TOP_UP_PAISE = 50_000_000;

/** The credits to buy for a shortfall: whole paise, never below the gateway minimum. */
export const topUpPaise = (shortfallCents: number) => Math.max(MIN_TOP_UP_PAISE, Math.ceil(shortfallCents));

export function gstFor(creditsPaise: number, tax: TaxContext) {
  return tax.enabled ? computeGst({ taxablePaise: creditsPaise, rateBp: tax.rateBp, sellerStateCode: tax.sellerStateCode, buyerStateCode: tax.buyerStateCode }) : null;
}

/** What is really charged: the credits plus GST, when GST is on. */
export const totalToPay = (creditsPaise: number, tax: TaxContext) => gstFor(creditsPaise, tax)?.totalPaise ?? creditsPaise;

export const defaultProvider = (providers: Provider[]): Provider => (providers.includes("RAZORPAY") ? "RAZORPAY" : (providers[0] ?? "RAZORPAY"));

declare global {
  interface Window {
    Razorpay?: new (opts: Record<string, unknown>) => { open: () => void };
  }
}

function loadRazorpay(): Promise<void> {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://checkout.razorpay.com/v1/checkout.js";
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("Could not load Razorpay checkout."));
    document.head.appendChild(s);
  });
}

/**
 * Opens the provider's checkout for `creditsPaise` of credits. Returns an error text, or null once
 * the checkout is open (Razorpay's window) or the browser is leaving for it (Stripe).
 */
export async function openCheckout(o: {
  creditsPaise: number;
  provider: Provider;
  tax: TaxContext;
  /** The console page a redirect checkout comes back to (default: Billing). */
  returnTo?: string;
  /** Just before the browser leaves for a redirect checkout. */
  beforeRedirect?: () => void;
  /** The customer paid in Razorpay's window; the credit follows with the webhook. */
  onPaid: () => void;
  onDismiss: () => void;
}): Promise<string | null> {
  const r = await startCheckoutAction(o.creditsPaise / 100, o.provider, totalToPay(o.creditsPaise, o.tax), o.returnTo);
  if (!r.ok) return r.error;
  if (r.data.kind === "redirect") {
    o.beforeRedirect?.();
    window.location.assign(r.data.url);
    return null;
  }
  await loadRazorpay();
  new window.Razorpay!({
    ...r.data.clientParams,
    theme: { color: "#5cebc0" },
    handler: o.onPaid,
    modal: { ondismiss: o.onDismiss },
  }).open();
  return null;
}

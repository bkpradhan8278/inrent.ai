import "server-only";
import { creditTaxContext } from "@inrent/services";
import { configuredPaymentProviders } from "@inrent/services/payments";
import type { PaymentOptions } from "@/components/billing/checkout";

/** How this member can top up the wallet from a page that sells something. */
export async function paymentOptions(ws: { org: { id: string }; can: (p: "billing:manage") => boolean }): Promise<PaymentOptions> {
  return { providers: configuredPaymentProviders(), tax: await creditTaxContext(ws.org.id), canPay: ws.can("billing:manage") };
}

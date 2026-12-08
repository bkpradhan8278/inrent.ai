"use client";

import { AlertTriangle, CreditCard, Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import * as React from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import Link from "@/components/ui/link";
import { formatCents } from "@/components/vps/format";
import { dropPendingPurchases } from "@/lib/pending-purchase";
import { defaultProvider, MAX_TOP_UP_PAISE, openCheckout, topUpPaise, totalToPay, type PaymentOptions } from "./checkout";

/** What a check of the wallet found: paise still missing, a reason not to go on, or null (try again). */
export type FundsCheck = { shortfallCents: number } | { stop: string } | null;

interface Continue {
  /** Reads the price and the wallet again. */
  check: () => Promise<FundsCheck>;
  /** The wallet covers it now: do what the customer paid for. */
  onFunded: () => void | Promise<void>;
}

const POLL_MS = 2000;
const POLLS = 60;

/**
 * Pays what the wallet is short of, waits for the credit and then carries on with what the customer
 * was doing. Keep the hook in a component that stays mounted: the wait must outlive the button.
 * Not for use inside a modal dialog: it would block clicks in Razorpay's window.
 */
export function useTopUp(payment: PaymentOptions) {
  const router = useRouter();
  // idle -> opening -> paying (the checkout is open) -> waiting (paid, credit on its way) -> idle | late
  const [status, setStatus] = React.useState<"idle" | "opening" | "paying" | "waiting" | "late">("idle");
  const next = React.useRef<Continue | null>(null);
  // One wait at a time; unmounting ends it, so nothing is bought after the customer left the page.
  const wait = React.useRef(0);
  React.useEffect(
    () => () => {
      wait.current += 1;
    },
    [],
  );

  const waitForCredit = React.useCallback(
    async (c: Continue) => {
      next.current = c;
      const mine = ++wait.current;
      setStatus("waiting");
      for (let i = 0; i < POLLS; i++) {
        const r = await c.check().catch(() => null);
        if (wait.current !== mine) return;
        if (r && "stop" in r) {
          setStatus("idle");
          toast.error(r.stop);
          router.refresh();
          return;
        }
        if (r && r.shortfallCents === 0) {
          setStatus("idle");
          await c.onFunded();
          return;
        }
        await new Promise((done) => setTimeout(done, POLL_MS));
        if (wait.current !== mine) return;
      }
      setStatus("late");
    },
    [router],
  );

  const pay = async (shortfallCents: number, c: Continue, opts: { returnTo?: string; beforeRedirect?: () => void } = {}) => {
    setStatus("opening");
    dropPendingPurchases();
    try {
      const error = await openCheckout({
        creditsPaise: topUpPaise(shortfallCents),
        provider: defaultProvider(payment.providers),
        tax: payment.tax,
        ...opts,
        onPaid: () => void waitForCredit(c),
        onDismiss: () => {
          setStatus((s) => (s === "paying" ? "idle" : s));
          toast("Checkout closed. Nothing was ordered.");
        },
      });
      if (error) {
        toast.error(error);
        setStatus("idle");
        // The tax settings may have changed: show the current total.
        router.refresh();
      } else setStatus((s) => (s === "opening" ? "paying" : s));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Checkout failed.");
      setStatus("idle");
    }
  };

  return {
    status,
    busy: status === "opening" || status === "paying" || status === "waiting",
    pay,
    waitForCredit,
    checkAgain: () => {
      if (next.current) void waitForCredit(next.current);
    },
    reset: () => setStatus("idle"),
  };
}

export type TopUp = ReturnType<typeof useTopUp>;

/**
 * The button for a wallet that is short: "Pay ₹X and create". Without online payments (or the
 * right to pay) it says how much to add and where.
 */
export function PayShortfall({
  topUp,
  payment,
  shortfallCents,
  verb,
  disabled,
  onPay,
  size,
}: {
  topUp: TopUp;
  payment: PaymentOptions;
  shortfallCents: number;
  /** What happens after paying: "create", "add", "resize". */
  verb: string;
  disabled?: boolean;
  onPay: () => void;
  size?: "sm" | "lg";
}) {
  const credits = topUpPaise(shortfallCents);
  const total = totalToPay(credits, payment.tax);
  if (topUp.status === "late")
    return (
      <div role="status" className="grid gap-2 rounded-lg border border-amber/30 bg-amber-soft px-3 py-2.5 text-[12.5px] text-amber">
        <p>Your payment has not reached the wallet yet. This can take a few minutes; do not pay again. Nothing was ordered so far.</p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" onClick={topUp.checkAgain}>
            Check again and {verb}
          </Button>
          <Button size="sm" variant="ghost" onClick={topUp.reset}>
            Cancel
          </Button>
        </div>
      </div>
    );
  if (topUp.status === "waiting")
    return (
      <p role="status" className="flex items-start gap-2 rounded-lg border border-border bg-surface-2 px-3 py-2.5 text-[12.5px] text-fg-muted">
        <Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin" /> Waiting for your payment to reach the wallet. Keep this page open.
      </p>
    );
  if (payment.canPay && payment.providers.length && credits <= MAX_TOP_UP_PAISE)
    return (
      <div className="grid gap-1.5">
        <Button className="h-auto min-h-10 w-full whitespace-normal py-2" size={size} disabled={disabled || topUp.busy} onClick={onPay}>
          {topUp.busy ? <Loader2 className="animate-spin" /> : <CreditCard />} Pay {formatCents(total)} and {verb}
        </Button>
        <p className="text-[12px] text-fg-subtle">
          Your wallet is {formatCents(shortfallCents)} short.
          {credits > shortfallCents ? ` The smallest payment is ${formatCents(credits)}; the rest stays in your wallet.` : ""}
          {total > credits ? ` ${formatCents(total)} is ${formatCents(credits)} of credits plus ${formatCents(total - credits)} GST.` : ""}
        </p>
      </div>
    );
  return (
    <div className="flex items-start gap-2 rounded-lg border border-amber/30 bg-amber-soft px-3 py-2.5 text-[12.5px] text-amber" data-testid="add-to-wallet">
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
      <span>
        <strong className="font-semibold">Add {formatCents(shortfallCents)} to your wallet</strong> to {verb}.{" "}
        {payment.canPay ? null : "Ask an owner, admin or billing member of your workspace. "}
        <Link href="/dashboard/billing" className="underline underline-offset-2">
          Billing
        </Link>{" "}
        ·{" "}
        <Link href="/dashboard/support" className="underline underline-offset-2">
          Contact support
        </Link>
      </span>
    </div>
  );
}

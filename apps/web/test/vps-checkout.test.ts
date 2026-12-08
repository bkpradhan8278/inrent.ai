import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const start = vi.hoisted(() => vi.fn());
vi.mock("@/app/dashboard/actions", () => ({ startCheckoutAction: start }));

import { openCheckout, topUpPaise, totalToPay } from "../components/billing/checkout";
import { manualIpCommand } from "../components/vps/format";
import { savePendingPurchase, takePendingPurchase } from "../lib/pending-purchase";

const GST = { enabled: true, rateBp: 1800, sellerStateCode: "09", buyerStateCode: "29" } as const;

describe("paying what the wallet is short of", () => {
  it("asks for exactly the shortfall, never below the gateway minimum", () => {
    expect(topUpPaise(72_900)).toBe(72_900);
    expect(topUpPaise(1)).toBe(10_000);
  });

  it("shows the real amount, GST included", () => {
    expect(totalToPay(10_000, { enabled: false })).toBe(10_000);
    expect(totalToPay(10_000, GST)).toBe(11_800);
  });

  it("starts the checkout for the total shown and saves the purchase before leaving", async () => {
    const steps: string[] = [];
    vi.stubGlobal("window", { location: { assign: (u: string) => steps.push(u) } });
    start.mockResolvedValue({ ok: true, data: { kind: "redirect", url: "https://pay.example" } });
    const error = await openCheckout({ creditsPaise: 72_950, provider: "STRIPE", tax: GST, returnTo: "/dashboard/vps/new", beforeRedirect: () => steps.push("saved"), onPaid: () => {}, onDismiss: () => {} });
    expect(error).toBeNull();
    expect(start).toHaveBeenCalledWith(729.5, "STRIPE", 86_081, "/dashboard/vps/new");
    expect(steps).toEqual(["saved", "https://pay.example"]);
    vi.unstubAllGlobals();
  });
});

describe("a purchase that waits for a redirect checkout", () => {
  beforeEach(() => {
    const m = new Map<string, string>();
    vi.stubGlobal("sessionStorage", { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => m.set(k, v), removeItem: (k: string) => m.delete(k) });
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("can be taken only once, so a reload never buys again", () => {
    savePendingPurchase("server", { name: "web-1" });
    expect(takePendingPurchase("server")).toEqual({ name: "web-1" });
    expect(takePendingPurchase("server")).toBeNull();
  });

  it("is forgotten after two hours", () => {
    savePendingPurchase("server", { name: "web-1" });
    vi.advanceTimersByTime(2 * 3600_000);
    expect(takePendingPurchase("server")).toBeNull();
  });
});

it("gives a command to add an address by hand", () => {
  expect(manualIpCommand("203.0.113.11", "linux")).toBe(String.raw`ip addr add 203.0.113.11/32 dev "$(ip -4 route show default | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -n1)"`);
  expect(manualIpCommand("203.0.113.11", "windows")).toContain("-IPAddress 203.0.113.11 -PrefixLength 32 -SkipAsSource $true");
});

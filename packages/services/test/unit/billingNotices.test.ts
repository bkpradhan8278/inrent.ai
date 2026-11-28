import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Wallet rules and notices in billing.ts: auto-recharge limits, the credit-adjustment notice and the
 * shared low-balance alert. The database, notifications, queue and webhooks are mocked.
 */

const h = vi.hoisted(() => {
  const tx = {
    $queryRaw: vi.fn(),
    creditBalance: { create: vi.fn() },
    creditTransaction: { create: vi.fn() },
  };
  return {
    tx,
    db: {
      organization: { update: vi.fn(), findUnique: vi.fn() },
      $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    },
    notify: vi.fn(),
    enqueue: vi.fn(),
    emitWebhookEvent: vi.fn(),
  };
});

vi.mock("@inrent/db", async () => {
  const actual: { Prisma: unknown } = await vi.importActual("@inrent/db");
  return { prisma: h.db, Prisma: actual.Prisma };
});
vi.mock("../../src/audit", () => ({ recordAudit: vi.fn() }));
vi.mock("../../src/authz", () => ({ requireOrgPermission: vi.fn(), requireAdminPermission: vi.fn() }));
vi.mock("../../src/notifications", () => ({ notify: h.notify }));
vi.mock("../../src/queue", () => ({ enqueue: h.enqueue, QUEUES: { billing: "billing" } }));
vi.mock("../../src/webhooks", () => ({ emitWebhookEvent: h.emitWebhookEvent }));

import { adjustCredits, notifyLowBalance, updateSpendControls } from "../../src/billing";
import { ValidationError } from "../../src/errors";

const RUPEE = 1_000_000_000n;
const ORG = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  h.db.organization.update.mockReset().mockResolvedValue({});
  h.db.organization.findUnique.mockReset().mockResolvedValue({ lowBalanceThresholdNano: null, autoRechargeEnabled: false });
  h.tx.$queryRaw.mockReset().mockResolvedValue([{ balanceNano: 500n * RUPEE }]);
  h.tx.creditTransaction.create.mockReset().mockResolvedValue({ id: "t1" });
  h.notify.mockReset().mockResolvedValue(true);
  h.enqueue.mockReset().mockResolvedValue(undefined);
  h.emitWebhookEvent.mockReset().mockResolvedValue(1);
});

describe("auto-recharge limits (₹100 to ₹5,00,000, whole paise)", () => {
  const save = (amountNano: bigint) =>
    updateSpendControls("u1", ORG, { autoRechargeEnabled: true, autoRechargeThresholdNano: 500n * RUPEE, autoRechargeAmountNano: amountNano });

  it("accepts the form's ₹2,000 default and amounts migrated from dollars", async () => {
    await expect(save(2000n * RUPEE)).resolves.toBeDefined();
    await expect(save(1800n * RUPEE)).resolves.toBeDefined(); // $20 × 90
    await expect(save(100n * RUPEE)).resolves.toBeDefined();
    await expect(save(500_000n * RUPEE)).resolves.toBeDefined();
  });

  it("rejects amounts outside the purchase limits or with a fraction of a paisa", async () => {
    for (const bad of [99n * RUPEE, 5n * RUPEE, 500_001n * RUPEE, 1500n * RUPEE + 5_000_000n]) {
      await expect(save(bad)).rejects.toThrow(ValidationError);
    }
    await expect(save(5n * RUPEE)).rejects.toThrow("₹100.00 and ₹5,00,000.00");
    expect(h.db.organization.update).not.toHaveBeenCalled();
  });
});

describe("credit adjustment notice", () => {
  const adjust = (amountNano: bigint, reason: string) => adjustCredits("admin", { organizationId: ORG, amountNano, reason, idempotencyKey: "k1" });

  it("says a deduction was taken from the wallet, not that it can be spent", async () => {
    await adjust(-500n * RUPEE, "Chargeback correction.");
    const n = h.notify.mock.calls[0]![0];
    expect(n.title).toBe("₹500.00 was deducted from your wallet");
    expect(n.body).toBe("Reason: Chargeback correction. This amount has been taken from your wallet balance.");
  });

  it("says added credit can be used", async () => {
    await adjust(250n * RUPEE, "Goodwill credit");
    expect(h.notify.mock.calls[0]![0].body).toBe("Reason: Goodwill credit. It is already in your balance and can be used for AI API requests and Cloud VPS servers.");
  });
});

describe("low-balance alert shared by AI requests and Cloud VPS", () => {
  it("alerts once when the balance crosses the default ₹100 threshold", async () => {
    await expect(notifyLowBalance(ORG, 120n * RUPEE, 80n * RUPEE)).resolves.toBe(true);
    const n = h.notify.mock.calls[0]![0];
    expect(n.type).toBe("credit.low");
    expect(n.dedupeKey).toMatch(new RegExp(`^credit\\.low:${ORG}:\\d{4}-\\d{2}-\\d{2}$`));
    expect(n.email).toMatchObject({ audience: "billing", actionLabel: "Add credits" });
    expect(h.emitWebhookEvent).toHaveBeenCalledWith(ORG, "credit.low", { balance_inr: "80.000000", threshold_inr: "100.000000" });
  });

  it("does nothing when the balance stays on one side of the threshold", async () => {
    await expect(notifyLowBalance(ORG, 90n * RUPEE, 80n * RUPEE)).resolves.toBe(false);
    await expect(notifyLowBalance(ORG, 500n * RUPEE, 200n * RUPEE)).resolves.toBe(false);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("uses the organization's own threshold and skips the lookup when it is passed in", async () => {
    h.db.organization.findUnique.mockResolvedValue({ lowBalanceThresholdNano: 1000n * RUPEE, autoRechargeEnabled: false });
    await expect(notifyLowBalance(ORG, 1200n * RUPEE, 900n * RUPEE)).resolves.toBe(true);
    h.db.organization.findUnique.mockClear();
    await expect(notifyLowBalance(ORG, 120n * RUPEE, 80n * RUPEE, { thresholdNano: null, isSubscribed: async () => false })).resolves.toBe(true);
    expect(h.db.organization.findUnique).not.toHaveBeenCalled();
    expect(h.emitWebhookEvent).toHaveBeenCalledTimes(1); // the second org-less call is not subscribed
  });

  it("queues auto-recharge after a charge when it is on", async () => {
    h.db.organization.findUnique.mockResolvedValue({ lowBalanceThresholdNano: null, autoRechargeEnabled: true });
    await notifyLowBalance(ORG, 600n * RUPEE, 590n * RUPEE, { autoRecharge: true });
    expect(h.enqueue).toHaveBeenCalledWith("billing", "auto_recharge", { kind: "auto_recharge", organizationId: ORG });
  });
});

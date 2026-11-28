import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ enqueue: vi.fn() }));

vi.mock("@inrent/db", () => ({ prisma: {} }));
vi.mock("../../src/queue", () => ({ enqueueEmail: h.enqueue }));

import { resetServerEnvCache } from "../../src/env";
import { sendTwoFactorChangedEmail } from "../../src/securityEmails";

const user = { email: "asha@example.com", name: "Asha Rao" };
const intro = () => (h.enqueue.mock.calls[0]![2] as { intro: string }).intro;

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_ROOT_DOMAIN", "inrent.ai");
  vi.stubEnv("APP_URL", "https://inrent.ai");
  resetServerEnvCache();
  h.enqueue.mockReset().mockResolvedValue(undefined);
});

describe("sendTwoFactorChangedEmail", () => {
  it("does not mention the admin console to a customer who turns 2FA off", async () => {
    await sendTwoFactorChangedEmail(user, "disabled");
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(intro()).toContain("no longer asks for a code");
    expect(intro()).not.toMatch(/admin console/i);
  });

  it("tells a platform user the admin console is paused", async () => {
    await sendTwoFactorChangedEmail(user, "disabled", { platformUser: true });
    expect(intro()).toContain("Admin console access needs it, so it is paused until you turn it back on.");
  });

  it("never throws when the queue is down", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.enqueue.mockRejectedValueOnce(new Error("redis down"));
    await expect(sendTwoFactorChangedEmail(user, "backup_codes")).resolves.toBeUndefined();
  });
});

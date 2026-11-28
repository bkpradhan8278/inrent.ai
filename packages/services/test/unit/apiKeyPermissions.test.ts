import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  db: {
    organization: { findUniqueOrThrow: vi.fn() },
    apiKey: { findFirst: vi.fn(), update: vi.fn(), findUnique: vi.fn() },
  },
  del: vi.fn(),
}));

vi.mock("@inrent/db", () => ({ prisma: h.db }));
vi.mock("../../src/audit", () => ({ recordAudit: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../src/authz", () => ({ requireOrgPermission: vi.fn().mockResolvedValue(undefined), requireProjectInOrg: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../src/redis", () => ({ CACHE_KEYS: { apiKey: (h: string) => `k:${h}` }, getRedis: () => ({ del: h.del }) }));

import { updateApiKeyLimits } from "../../src/apiKeys";

const ORG = "11111111-1111-4111-8111-111111111111";
const KEY = "33333333-3333-4333-8333-333333333333";

function key(over: Partial<{ createdById: string | null; permissions: string[] }> = {}) {
  return { id: KEY, organizationId: ORG, projectId: "p", environment: "PRODUCTION", name: "ci", keyHash: "hash", createdById: "creator", permissions: ["inference"], ...over };
}

beforeEach(() => {
  h.db.organization.findUniqueOrThrow.mockReset().mockResolvedValue({ id: ORG, plan: null });
  h.db.apiKey.findFirst.mockReset().mockResolvedValue(key());
  h.db.apiKey.findUnique.mockReset().mockResolvedValue({ keyHash: "hash" });
  h.db.apiKey.update.mockReset().mockImplementation(async ({ data }: { data: unknown }) => data);
  h.del.mockReset().mockResolvedValue(1);
});

describe("editing API key permissions", () => {
  it("lets the creator add Cloud VPS access and drops the cached key", async () => {
    await updateApiKeyLimits({ type: "USER", id: "creator" }, ORG, KEY, { permissions: ["inference", "compute:write", "compute:write"] });
    expect(h.db.apiKey.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ permissions: ["inference", "compute:write"] }) }));
    expect(h.del).toHaveBeenCalledWith("k:hash");
  });

  it("refuses Cloud VPS access added by someone other than the creator", async () => {
    await expect(updateApiKeyLimits({ type: "USER", id: "someone-else" }, ORG, KEY, { permissions: ["compute:read"] })).rejects.toThrow(/Only the person who created this key/);
    expect(h.db.apiKey.update).not.toHaveBeenCalled();
  });

  it("refuses Cloud VPS access on a key created through the API", async () => {
    h.db.apiKey.findFirst.mockResolvedValue(key({ createdById: null }));
    await expect(updateApiKeyLimits({ type: "USER", id: "creator" }, ORG, KEY, { permissions: ["compute:read"] })).rejects.toThrow(/created through the API/);
  });

  it("lets anyone with keys:write remove permissions, including Cloud VPS", async () => {
    h.db.apiKey.findFirst.mockResolvedValue(key({ permissions: ["inference", "compute:write"] }));
    await updateApiKeyLimits({ type: "USER", id: "someone-else" }, ORG, KEY, { permissions: ["inference"] });
    expect(h.db.apiKey.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ permissions: ["inference"] }) }));
  });

  it("rejects unknown and empty permission lists", async () => {
    await expect(updateApiKeyLimits({ type: "USER", id: "creator" }, ORG, KEY, { permissions: [] })).rejects.toThrow(/at least one permission/);
    await expect(updateApiKeyLimits({ type: "USER", id: "creator" }, ORG, KEY, { permissions: ["root" as never] })).rejects.toThrow(/Unknown permission/);
  });

  it("leaves permissions alone when they are not part of the update", async () => {
    await updateApiKeyLimits({ type: "USER", id: "someone-else" }, ORG, KEY, { name: "renamed" });
    expect(h.db.apiKey.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ permissions: undefined, name: "renamed" }) }));
  });
});

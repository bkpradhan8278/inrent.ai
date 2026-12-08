import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRateLimitStore } from "@inrent/core";
import { OPENAPI_SPEC } from "@inrent/core/openapi";

/**
 * /v1/compute/* routes with the VPS services, the database and key authentication mocked:
 * permissions, acting-as-creator checks, error envelopes, secret handling and rate limits.
 */

const db = vi.hoisted(() => ({
  apiKey: { findUnique: vi.fn() },
  membership: { findUnique: vi.fn() },
}));
vi.mock("@inrent/db", async (orig) => ({ ...(await orig<object>()), prisma: db }));

const vps = vi.hoisted(() => ({
  addSshKey: vi.fn(),
  addExtraIps: vi.fn(),
  backupNow: vi.fn(),
  createInstance: vi.fn(),
  createSnapshot: vi.fn(),
  customResizeOptions: vi.fn(),
  customServerOffer: vi.fn(),
  deleteInstance: vi.fn(),
  deleteSnapshot: vi.fn(),
  deleteSshKey: vi.fn(),
  getFirewall: vi.fn(),
  getInstanceJob: vi.fn(),
  instanceActivity: vi.fn(),
  instanceMetrics: vi.fn(),
  listInstances: vi.fn(),
  listPublicVpsOffers: vi.fn(),
  listSnapshots: vi.fn(),
  listSshKeys: vi.fn(),
  loadInstance: vi.fn(),
  orderCatalog: vi.fn(),
  powerAction: vi.fn(),
  previewVpsOrderPrice: vi.fn(),
  previewVpsResizePrice: vi.fn(),
  reinstallInstance: vi.fn(),
  removeExtraIp: vi.fn(),
  renameInstance: vi.fn(),
  resizeInstance: vi.fn(),
  resizeOptions: vi.fn(),
  restoreSnapshot: vi.fn(),
  serializeInstance: vi.fn((row: unknown) => row),
  setBackups: vi.fn(),
  setFirewall: vi.fn(),
}));
vi.mock("@inrent/services/vps", () => vps);

const authMock = vi.hoisted(() => ({ authenticate: vi.fn() }));
vi.mock("../../src/auth", async (orig) => ({ ...(await orig<object>()), authenticate: authMock.authenticate }));

const { ServiceError } = await import("@inrent/services");
const { createApp } = await import("../../src/app");

const ORG = "11111111-1111-4111-8111-111111111111";
const SERVER = "22222222-2222-4222-8222-222222222222";
const SSH = "33333333-3333-4333-8333-333333333333";
const CREATOR = "user-creator";

const server = {
  id: SERVER,
  name: "web-1",
  hostname: "web-1",
  status: "RUNNING",
  pendingJob: null,
  category: "SHARED",
  vcpu: 1,
  ramMb: 1024,
  diskGb: 20,
  bandwidthGb: 1000,
  ipv4: "203.0.113.10",
  ips: [
    { id: "99999999-9999-4999-8999-999999999991", address: "203.0.113.10", primary: true, priceMonthlyCents: null, paidThrough: null, configured: true, note: null },
    { id: "99999999-9999-4999-8999-999999999992", address: "203.0.113.11", primary: false, priceMonthlyCents: 20000, paidThrough: "2026-12-01T00:00:00.000Z", configured: false, note: null },
  ],
  region: { slug: "in-lab-1", name: "Lab", city: "Simulator" },
  image: { slug: "ubuntu-24.04", name: "Ubuntu 24.04 LTS", family: "ubuntu", os: "linux" as const, defaultUser: "root" },
  setup: null,
  setupNote: null,
  provision: {
    stage: "READY" as const,
    kind: "create" as const,
    startedAt: "2026-11-01T00:00:00.000Z",
    failed: false,
    track: {
      at: {
        QUEUED: "2026-11-01T00:00:00.000Z",
        PREPARING_DISK: "2026-11-01T00:00:02.000Z",
        CONFIGURING: "2026-11-01T00:00:14.000Z",
        STARTING: "2026-11-01T00:00:22.000Z",
        FIRST_BOOT: "2026-11-01T00:00:26.000Z",
        READY: "2026-11-01T00:01:10.000Z",
      },
      typicalMs: { QUEUED: 3000, PREPARING_DISK: 12000, CONFIGURING: 8000, STARTING: 4000, FIRST_BOOT: 45000 },
      samples: 0,
      kind: "create" as const,
      setupOutcome: "complete" as const,
    },
  },
  staffTest: false,
  plan: { slug: "nano", name: "Nano" },
  custom: false,
  firewallEnabled: true,
  priceMonthlyCents: 400,
  listPriceMonthlyCents: 400,
  discount: null as null | { name: string; percentOff: number | null; savingMonthlyCents: number; endsAt: string | null },
  backupsEnabled: false,
  effectiveMonthlyCents: 400,
  extraIpsMonthlyCents: 20000,
  totalMonthlyCents: 20400,
  renewal: { at: "2026-12-01T00:00:00.000Z", amountCents: 20400 } as null | { at: string; amountCents: number },
  suspendedReason: null,
  lastError: null,
  simulated: true,
  createdAt: "2026-11-01T00:00:00.000Z",
  billedThrough: "2026-12-01T00:00:00.000Z",
};

const CUSTOM_LIMITS = { vcpuMin: 1, vcpuMax: 8, ramGbMin: 1, ramGbMax: 32, diskGbMin: 25, diskGbMax: 400, diskGbStep: 5 };

const OFFER = {
  id: "77777777-7777-4777-8777-777777777777",
  name: "Launch offer",
  description: "20% off your first 3 months",
  kind: "PERCENT" as const,
  percentOff: 20,
  amountOffCents: null,
  durationMonths: 3,
  endsAt: null,
  planSlugs: [],
  allowCustom: true,
  newCustomersOnly: true,
};

const QUOTE = {
  custom: false,
  name: "Nano",
  vcpu: 1,
  ramMb: 1024,
  diskGb: 20,
  bandwidthGb: 1000,
  listMonthlyCents: 40000,
  licenseMonthlyCents: 0,
  monthlyCents: 32000,
  extraIps: 0,
  extraIpUnitCents: 20000,
  extraIpsCents: 0,
  totalMonthlyCents: 32000,
  dueNowCents: 32000,
  renewalMonthlyCents: 32000,
  renewsAt: "2026-12-01T00:00:00.000Z",
  shortfallCents: 0,
  discount: {
    source: "code" as const,
    couponId: "88888888-8888-4888-8888-888888888888",
    code: "SAVE20",
    name: "Save 20%",
    description: "",
    kind: "PERCENT" as const,
    percentOff: 20,
    amountOffCents: null,
    durationMonths: null,
    savingMonthlyCents: 8000,
    endsAt: null,
  },
  couponError: null,
  couponErrorCode: null,
  fitsRegion: true,
};

function auth(permissions: string[], extra: Record<string, unknown> = {}) {
  return { kind: "api_key", keyId: "key-1", organizationId: ORG, projectId: "p", userId: null, permissions, keyRpm: null, planRpm: 20, planTpm: 1000, ...extra };
}

const reporter = { captureException: vi.fn() };

function gateway() {
  const deps = {
    env: { IP_HASH_SALT: "test-salt-123", runtime: "test" },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    reporter,
    metrics: { rateLimited: { inc: vi.fn() }, authFailures: { inc: vi.fn() } },
    rateLimitStore: new MemoryRateLimitStore(),
    now: Date.now,
    trustProxy: false,
  } as never;
  return createApp(deps).app;
}

const H = { authorization: "Bearer test", "content-type": "application/json" };

beforeEach(() => {
  vi.clearAllMocks();
  vps.serializeInstance.mockImplementation((row: unknown) => row);
  db.apiKey.findUnique.mockResolvedValue({ createdById: CREATOR, displayPrefix: "sk-inrent-dev-abcd" });
  db.membership.findUnique.mockResolvedValue({ role: "DEVELOPER", user: { deletedAt: null } });
  vps.listInstances.mockResolvedValue([server]);
  vps.loadInstance.mockResolvedValue(server);
});

describe("key permissions", () => {
  it("refuses keys without a compute permission", async () => {
    authMock.authenticate.mockResolvedValue(auth(["inference"]));
    const res = await gateway().request("/v1/compute/servers", { headers: H });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatchObject({ type: "permission_error", code: "insufficient_key_permissions" });
    expect(vps.listInstances).not.toHaveBeenCalled();
  });

  it("lets compute:read list but not change servers", async () => {
    authMock.authenticate.mockResolvedValue(auth(["compute:read"]));
    const app = gateway();
    expect((await app.request("/v1/compute/servers", { headers: H })).status).toBe(200);
    const del = await app.request(`/v1/compute/servers/${SERVER}`, { method: "DELETE", headers: H });
    expect(del.status).toBe(403);
    expect(vps.deleteInstance).not.toHaveBeenCalled();
  });

  it("treats compute:write as including compute:read", async () => {
    authMock.authenticate.mockResolvedValue(auth(["compute:write"]));
    const res = await gateway().request("/v1/compute/servers", { headers: H });
    expect(res.status).toBe(200);
  });

  it("rejects the dashboard playground assertion", async () => {
    authMock.authenticate.mockResolvedValue(auth(["inference"], { kind: "internal", keyId: null, userId: "u" }));
    const res = await gateway().request("/v1/compute/servers", { headers: H });
    expect(res.status).toBe(403);
  });
});

describe("acting as the key's creator", () => {
  beforeEach(() => authMock.authenticate.mockResolvedValue(auth(["compute:read", "compute:write"])));

  it("passes the creator's user id to the services", async () => {
    vps.renameInstance.mockResolvedValue(undefined);
    const res = await gateway().request(`/v1/compute/servers/${SERVER}`, { method: "PATCH", headers: { ...H, "user-agent": "ci/1" }, body: JSON.stringify({ name: "web-2" }) });
    expect(res.status).toBe(200);
    expect(vps.renameInstance).toHaveBeenCalledWith(CREATOR, ORG, SERVER, "web-2", expect.objectContaining({ userAgent: expect.stringContaining("sk-inrent-dev-abcd") }));
  });

  it("refuses keys minted by another key (no user to act as)", async () => {
    db.apiKey.findUnique.mockResolvedValue({ createdById: null, displayPrefix: "x" });
    const res = await gateway().request("/v1/compute/servers", { headers: H });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("key_has_no_user");
  });

  it("refuses when the creator left the organization or was deleted", async () => {
    db.membership.findUnique.mockResolvedValue(null);
    const app = gateway();
    const res = await app.request("/v1/compute/servers", { headers: H });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("key_creator_not_member");

    db.membership.findUnique.mockResolvedValue({ role: "OWNER", user: { deletedAt: new Date() } });
    expect((await (await app.request("/v1/compute/servers", { headers: H })).json()).error.code).toBe("key_creator_not_member");
  });

  it("refuses writes when the creator's role lost compute:write, but still allows reads", async () => {
    db.membership.findUnique.mockResolvedValue({ role: "VIEWER", user: { deletedAt: null } });
    const app = gateway();
    expect((await app.request("/v1/compute/servers", { headers: H })).status).toBe(200);
    const res = await app.request(`/v1/compute/servers/${SERVER}/actions`, { method: "POST", headers: H, body: JSON.stringify({ type: "reboot" }) });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("key_creator_forbidden");
    expect(vps.powerAction).not.toHaveBeenCalled();
  });
});

describe("servers", () => {
  beforeEach(() => authMock.authenticate.mockResolvedValue(auth(["compute:read", "compute:write"])));

  it("serializes servers in snake_case without internal fields", async () => {
    vps.listInstances.mockResolvedValue([{ ...server, driverRef: "pve/100", node: "pve-01" }]);
    const body = await (await gateway().request("/v1/compute/servers", { headers: H })).json();
    expect(body.object).toBe("list");
    expect(body.data[0]).toMatchObject({ id: SERVER, status: "running", memory_mb: 1024, price: { monthly_inr: "4.00" }, simulated: true });
    expect(body.data[0]).not.toHaveProperty("driverRef");
    expect(body.data[0]).not.toHaveProperty("node");
    expect(body.data[0]).not.toHaveProperty("driver_ref");
  });

  it("creates a server, resolving SSH keys by fingerprint, and returns the root password once", async () => {
    vps.listSshKeys.mockResolvedValue([{ id: SSH, name: "laptop", fingerprint: "SHA256:abc", type: "ssh-ed25519", servers: 0, createdAt: "" }]);
    vps.createInstance.mockResolvedValue({ instance: { ...server, status: "PROVISIONING" }, rootPassword: "pw-123" });
    const res = await gateway().request("/v1/compute/servers", { method: "POST", headers: H, body: JSON.stringify({ name: "web-1", region: "in-lab-1", image: "ubuntu-24.04", plan: "nano", ssh_keys: ["SHA256:abc"] }) });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body.data).toMatchObject({ status: "provisioning", root_password: "pw-123" });
    expect(vps.createInstance).toHaveBeenCalledWith(CREATOR, ORG, { name: "web-1", region: "in-lab-1", image: "ubuntu-24.04", plan: "nano", sshKeyIds: [SSH] }, expect.any(Object));
  });

  it("rejects unknown SSH keys and malformed bodies before calling the services", async () => {
    vps.listSshKeys.mockResolvedValue([]);
    const app = gateway();
    const unknown = await app.request("/v1/compute/servers", { method: "POST", headers: H, body: JSON.stringify({ name: "a", region: "r", image: "i", plan: "p", ssh_keys: ["nope"] }) });
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).error.param).toBe("ssh_keys");
    const missing = await app.request("/v1/compute/servers", { method: "POST", headers: H, body: JSON.stringify({ name: "a" }) });
    expect(missing.status).toBe(400);
    const bad = await app.request("/v1/compute/servers", { method: "POST", headers: H, body: "{nope" });
    expect((await bad.json()).error.code).toBe("invalid_json");
    expect(vps.createInstance).not.toHaveBeenCalled();
  });

  it("maps service errors to the gateway's error envelope", async () => {
    const app = gateway();
    const create = () => app.request("/v1/compute/servers", { method: "POST", headers: H, body: JSON.stringify({ name: "a", region: "r", image: "i", plan: "p" }) });
    const cases: Array<[InstanceType<typeof ServiceError>, number, string, string]> = [
      [new ServiceError("insufficient_credits", "Add credits first", 402), 402, "insufficient_credits_error", "insufficient_credits"],
      [new ServiceError("conflict", "Already exists", 409), 409, "conflict_error", "conflict"],
      [new ServiceError("unavailable", "No capacity", 503), 503, "api_error", "capacity_unavailable"],
      [new ServiceError("forbidden", "Nope", 403), 403, "permission_error", "permission_denied"],
      [new ServiceError("server_limit_reached", "Up to 2 servers", 403), 403, "permission_error", "server_limit_reached"],
      [new ServiceError("validation_error", "Bad name", 400), 400, "invalid_request_error", "validation_error"],
      [new ServiceError("not_found", "Server not found.", 404), 404, "not_found_error", "not_found"],
    ];
    for (const [err, status, type, code] of cases) {
      vps.createInstance.mockRejectedValueOnce(err);
      const res = await create();
      expect(res.status).toBe(status);
      expect((await res.json()).error).toMatchObject({ type, code, message: err.message });
    }
    // Running out of capacity is an expected answer, not a fault: it is not reported.
    expect(reporter.captureException).not.toHaveBeenCalled();
  });

  it("answers 404 for malformed ids without touching the database", async () => {
    const res = await gateway().request("/v1/compute/servers/not-a-uuid", { headers: H });
    expect(res.status).toBe(404);
    expect((await res.json()).error.type).toBe("not_found_error");
    expect(vps.loadInstance).not.toHaveBeenCalled();
  });

  it("queues power actions and returns the reinstall password once", async () => {
    vps.powerAction.mockResolvedValue(undefined);
    vps.reinstallInstance.mockResolvedValue({ rootPassword: "new-pw" });
    const app = gateway();
    const power = await app.request(`/v1/compute/servers/${SERVER}/actions`, { method: "POST", headers: H, body: JSON.stringify({ type: "force_stop" }) });
    expect(power.status).toBe(202);
    expect(vps.powerAction).toHaveBeenCalledWith(CREATOR, ORG, SERVER, "force_stop", expect.any(Object));
    expect(JSON.stringify(await power.json())).not.toContain("root_password");

    const re = await app.request(`/v1/compute/servers/${SERVER}/actions`, { method: "POST", headers: H, body: JSON.stringify({ type: "reinstall", image: "debian-12" }) });
    expect(re.status).toBe(202);
    expect(re.headers.get("cache-control")).toBe("no-store");
    expect((await re.json()).data.root_password).toBe("new-pw");

    const noImage = await app.request(`/v1/compute/servers/${SERVER}/actions`, { method: "POST", headers: H, body: JSON.stringify({ type: "reinstall" }) });
    expect(noImage.status).toBe(400);
  });

  it("validates the metrics range and checks the server belongs to the organization", async () => {
    vps.instanceMetrics.mockResolvedValue({ range: "6h", simulated: false, points: [{ t: "x", cpu: 1, ram: 2, disk: 3, netIn: 4, netOut: 5 }] });
    const app = gateway();
    expect((await app.request(`/v1/compute/servers/${SERVER}/metrics?range=2d`, { headers: H })).status).toBe(400);
    const ok = await app.request(`/v1/compute/servers/${SERVER}/metrics?range=6h`, { headers: H });
    expect((await ok.json()).data.points[0]).toEqual({ t: "x", cpu: 1, memory: 2, disk: 3, network_in: 4, network_out: 5 });
    expect(vps.loadInstance).toHaveBeenCalledWith(SERVER, { organizationId: ORG });

    vps.loadInstance.mockRejectedValueOnce(new ServiceError("not_found", "Server not found.", 404));
    expect((await app.request(`/v1/compute/servers/${SERVER}/metrics`, { headers: H })).status).toBe(404);
  });

  it("maps firewall rules between snake_case and the service", async () => {
    vps.setFirewall.mockResolvedValue(undefined);
    vps.getFirewall.mockResolvedValue({ enabled: true, outboundSmtpAllowed: false, rules: [{ id: "r1", protocol: "tcp", portRange: "22", sourceCidr: "203.0.113.0/24", note: "" }] });
    const res = await gateway().request(`/v1/compute/servers/${SERVER}/firewall`, {
      method: "PUT",
      headers: H,
      body: JSON.stringify({ enabled: true, rules: [{ protocol: "tcp", port_range: "22", source_cidr: "203.0.113.0/24" }] }),
    });
    expect(res.status).toBe(200);
    expect(vps.setFirewall).toHaveBeenCalledWith(CREATOR, ORG, SERVER, { enabled: true, rules: [{ protocol: "tcp", portRange: "22", sourceCidr: "203.0.113.0/24", note: undefined }] }, expect.any(Object));
    const data = (await res.json()).data;
    expect(data.rules[0]).toEqual({ id: "r1", protocol: "tcp", port_range: "22", source_cidr: "203.0.113.0/24", note: null });
    expect(data.outbound_smtp).toBe("blocked");
  });
});

describe("actions, snapshots and keys", () => {
  beforeEach(() => authMock.authenticate.mockResolvedValue(auth(["compute:read", "compute:write", "keys:write"])));

  it("reports one action's status without its payload", async () => {
    const JOB = "44444444-4444-4444-8444-444444444444";
    vps.getInstanceJob.mockResolvedValue({ id: JOB, kind: "instance.power", status: "RUNNING", error: null, attempts: 1, maxAttempts: 3 });
    const res = await gateway().request(`/v1/compute/servers/${SERVER}/actions/${JOB}`, { headers: H });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ id: JOB, kind: "instance.power", status: "running", attempts: 1, max_attempts: 3, error: null });
    expect(vps.getInstanceJob).toHaveBeenCalledWith(ORG, SERVER, JOB);
  });

  it("creates, restores and deletes snapshots as the key's creator", async () => {
    const SNAP = "55555555-5555-4555-8555-555555555555";
    vps.createSnapshot.mockResolvedValue({ id: SNAP });
    vps.restoreSnapshot.mockResolvedValue(undefined);
    vps.deleteSnapshot.mockResolvedValue(undefined);
    const app = gateway();
    const made = await app.request(`/v1/compute/servers/${SERVER}/snapshots`, { method: "POST", headers: H, body: JSON.stringify({ name: "before-upgrade" }) });
    expect(made.status).toBe(202);
    expect((await made.json()).data).toEqual({ id: SNAP, kind: "snapshot", status: "creating" });
    expect(vps.createSnapshot).toHaveBeenCalledWith(CREATOR, ORG, SERVER, "before-upgrade", expect.any(Object));
    expect((await app.request(`/v1/compute/servers/${SERVER}/snapshots/${SNAP}/restore`, { method: "POST", headers: H })).status).toBe(202);
    expect(vps.restoreSnapshot).toHaveBeenCalledWith(CREATOR, ORG, SERVER, SNAP, expect.any(Object));
    expect((await app.request(`/v1/compute/servers/${SERVER}/snapshots/${SNAP}`, { method: "DELETE", headers: H })).status).toBe(202);
    expect(vps.deleteSnapshot).toHaveBeenCalledWith(CREATOR, ORG, SERVER, SNAP, expect.any(Object));
  });

  it("toggles backups and resizes", async () => {
    vps.setBackups.mockResolvedValue({ effectiveMonthlyCents: 480, chargedCents: 40 });
    vps.resizeInstance.mockResolvedValue(undefined);
    const app = gateway();
    const on = await app.request(`/v1/compute/servers/${SERVER}/backups`, { method: "PUT", headers: H, body: JSON.stringify({ enabled: true }) });
    expect((await on.json()).data).toEqual({ enabled: true, price: { currency: "INR", charged_inr: "0.40", monthly_inr: "4.80" } });
    expect((await app.request(`/v1/compute/servers/${SERVER}/backups`, { method: "PUT", headers: H, body: JSON.stringify({ enabled: "yes" }) })).status).toBe(400);
    const resized = await app.request(`/v1/compute/servers/${SERVER}/resize`, { method: "POST", headers: H, body: JSON.stringify({ plan: "micro" }) });
    expect(resized.status).toBe(202);
    expect(vps.resizeInstance).toHaveBeenCalledWith(CREATOR, ORG, SERVER, "micro", expect.any(Object));
  });

  it("manages SSH keys and never returns the public key material it does not need", async () => {
    vps.listSshKeys.mockResolvedValue([{ id: SSH, name: "laptop", fingerprint: "SHA256:abc", type: "ssh-ed25519", servers: 2, createdAt: "2026-11-01T00:00:00.000Z" }]);
    vps.addSshKey.mockResolvedValue({ id: SSH, name: "laptop", fingerprint: "SHA256:abc" });
    vps.deleteSshKey.mockResolvedValue(undefined);
    const app = gateway();
    const list = await (await app.request("/v1/compute/ssh-keys", { headers: H })).json();
    expect(list.data[0]).toEqual({ id: SSH, name: "laptop", fingerprint: "SHA256:abc", type: "ssh-ed25519", servers: 2, created_at: "2026-11-01T00:00:00.000Z" });
    const add = await app.request("/v1/compute/ssh-keys", { method: "POST", headers: H, body: JSON.stringify({ name: "laptop", public_key: "ssh-ed25519 AAAA laptop" }) });
    expect(add.status).toBe(201);
    expect(vps.addSshKey).toHaveBeenCalledWith(CREATOR, ORG, { name: "laptop", publicKey: "ssh-ed25519 AAAA laptop" }, expect.any(Object));
    expect((await app.request(`/v1/compute/ssh-keys/${SSH}`, { method: "DELETE", headers: H })).status).toBe(200);
  });

  it("refuses to mint compute keys through POST /v1/keys (no person to act as)", async () => {
    const res = await gateway().request("/v1/keys", { method: "POST", headers: H, body: JSON.stringify({ name: "ci", permissions: ["compute:read"] }) });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatchObject({ code: "compute_permission_needs_user", param: "permissions" });
  });
});

describe("custom sizes, coupons and quotes", () => {
  beforeEach(() => authMock.authenticate.mockResolvedValue(auth(["compute:read", "compute:write"])));

  it("orders a custom size with a coupon, passing the size in the services' units", async () => {
    vps.createInstance.mockResolvedValue({ instance: { ...server, plan: null, custom: true }, rootPassword: "pw" });
    const res = await gateway().request("/v1/compute/servers", {
      method: "POST",
      headers: H,
      body: JSON.stringify({ name: "web-1", region: "in-lab-1", image: "ubuntu-24.04", custom: { vcpu: 2, ram_gb: 4, disk_gb: 50 }, coupon: " save20 " }),
    });
    expect(res.status).toBe(201);
    expect((await res.json()).data).toMatchObject({ plan: null, custom: true });
    expect(vps.createInstance).toHaveBeenCalledWith(
      CREATOR,
      ORG,
      { name: "web-1", region: "in-lab-1", image: "ubuntu-24.04", custom: { vcpu: 2, ramGb: 4, diskGb: 50 }, coupon: "save20", sshKeyIds: undefined },
      expect.any(Object),
    );
  });

  it("needs exactly one of plan and custom, with whole-number sizes", async () => {
    const app = gateway();
    const order = (extra: Record<string, unknown>) =>
      app.request("/v1/compute/servers", { method: "POST", headers: H, body: JSON.stringify({ name: "a", region: "r", image: "i", ...extra }) });
    for (const extra of [{}, { plan: "nano", custom: { vcpu: 2, ram_gb: 4, disk_gb: 50 } }]) {
      const res = await order(extra);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatchObject({ type: "invalid_request_error", param: "plan" });
    }
    const half = await order({ custom: { vcpu: 2.5, ram_gb: 4, disk_gb: 50 } });
    expect((await half.json()).error.param).toBe("custom.vcpu");
    const missing = await order({ custom: { vcpu: 2, ram_gb: 4 } });
    expect((await missing.json()).error.param).toBe("custom.disk_gb");
    expect(vps.createInstance).not.toHaveBeenCalled();
  });

  it("returns coupon errors with their code and points at the coupon field", async () => {
    // The services' CouponError: a 400 ServiceError with a coupon_* code.
    vps.createInstance.mockRejectedValueOnce(new ServiceError("coupon_used_up", "Coupon SAVE20 has been used up.", 400));
    const res = await gateway().request("/v1/compute/servers", { method: "POST", headers: H, body: JSON.stringify({ name: "a", region: "r", image: "i", plan: "nano", coupon: "SAVE20" }) });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toEqual(expect.objectContaining({ type: "invalid_request_error", code: "coupon_used_up", param: "coupon", message: "Coupon SAVE20 has been used up." }));
  });

  it("lists every address, what is paid and what the renewal costs", async () => {
    vps.loadInstance.mockResolvedValue(server);
    const { data } = await (await gateway().request(`/v1/compute/servers/${SERVER}`, { headers: H })).json();
    expect(data.ips).toEqual([
      { id: server.ips[0]!.id, address: "203.0.113.10", primary: true, monthly_inr: null, paid_through: null, configured: true, note: null },
      { id: server.ips[1]!.id, address: "203.0.113.11", primary: false, monthly_inr: "200.00", paid_through: "2026-12-01T00:00:00.000Z", configured: false, note: null },
    ]);
    expect(data).toMatchObject({ paid_through: "2026-12-01T00:00:00.000Z", renewal_inr: "204.00" });
    expect(JSON.stringify(data)).not.toMatch(/hour|billed_through/);
  });

  it("orders with extra IP addresses, 0 to 9", async () => {
    vps.createInstance.mockResolvedValue({ instance: server, rootPassword: "pw" });
    const app = gateway();
    const order = (extra_ips: unknown) =>
      app.request("/v1/compute/servers", { method: "POST", headers: H, body: JSON.stringify({ name: "web-1", region: "in-lab-1", image: "ubuntu-24.04", plan: "nano", extra_ips }) });
    expect((await order(3)).status).toBe(201);
    expect(vps.createInstance.mock.calls[0]![2]).toMatchObject({ extraIps: 3 });
    for (const bad of [10, -1, 1.5, "2"]) expect((await order(bad)).status).toBe(400);
    expect(vps.createInstance).toHaveBeenCalledTimes(1);
  });

  it("buys IP addresses once per Idempotency-Key and refuses a malformed key", async () => {
    vps.addExtraIps.mockResolvedValue({ addresses: ["203.0.113.11"], chargedCents: 20000, paidThrough: "2026-12-01T00:00:00.000Z" });
    vps.loadInstance.mockResolvedValue(server);
    const app = gateway();
    const add = (headers: Record<string, string>, body: unknown = { count: 1 }) =>
      app.request(`/v1/compute/servers/${SERVER}/ips`, { method: "POST", headers: { ...H, ...headers }, body: JSON.stringify(body) });
    const res = await add({ "idempotency-key": "order-0001" });
    expect(res.status).toBe(201);
    expect((await res.json()).data).toMatchObject({ addresses: ["203.0.113.11"], charged_inr: "200.00", server: { id: SERVER } });
    expect(vps.addExtraIps).toHaveBeenLastCalledWith(CREATOR, ORG, SERVER, { count: 1, requestId: "order-0001" }, expect.anything());
    expect((await add({ "idempotency-key": "short" })).status).toBe(400);
    expect((await add({}, { count: 10 })).status).toBe(400);
    expect(vps.addExtraIps).toHaveBeenCalledTimes(1);
    // Without a key every request is its own purchase.
    await add({}, {});
    await add({}, {});
    const ids = vps.addExtraIps.mock.calls.slice(1).map((c) => c[3] as { count: number; requestId: string });
    expect(ids[0]!.requestId).not.toBe(ids[1]!.requestId);
    expect(ids[0]!.count).toBe(1);
  });

  it("refuses to buy IP addresses with a spend-limited key, but removes them", async () => {
    authMock.authenticate.mockResolvedValue(auth(["compute:write"], { keySpendLimitNano: 1n }));
    vps.removeExtraIp.mockResolvedValue({ address: "203.0.113.11" });
    const app = gateway();
    const add = await app.request(`/v1/compute/servers/${SERVER}/ips`, { method: "POST", headers: H, body: "{}" });
    expect(add.status).toBe(403);
    expect((await add.json()).error.code).toBe("key_spend_limit_not_supported");
    expect(vps.addExtraIps).not.toHaveBeenCalled();
    const ip = server.ips[1]!.id;
    const del = await app.request(`/v1/compute/servers/${SERVER}/ips/${ip}`, { method: "DELETE", headers: H });
    expect(del.status).toBe(202);
    expect((await del.json()).data).toEqual({ id: ip, address: "203.0.113.11", status: "removing" });
  });

  it("shows a server's list price and running discount", async () => {
    vps.loadInstance.mockResolvedValue({
      ...server,
      priceMonthlyCents: 320,
      listPriceMonthlyCents: 400,
      effectiveMonthlyCents: 320,
      discount: { name: "Launch offer", percentOff: 20, savingMonthlyCents: 80, endsAt: "2027-02-01T00:00:00.000Z" },
    });
    const body = await (await gateway().request(`/v1/compute/servers/${SERVER}`, { headers: H })).json();
    expect(body.data.price).toEqual({
      currency: "INR",
      monthly_inr: "3.20",
      plan_monthly_inr: "3.20",
      list_monthly_inr: "4.00",
      extra_ips_monthly_inr: "200.00",
      total_monthly_inr: "204.00",
      discount: { name: "Launch offer", percent_off: 20, saving_monthly_inr: "0.80", ends_at: "2027-02-01T00:00:00.000Z" },
    });
  });

  it("quotes a plan or a custom size, and reports an unusable coupon without failing", async () => {
    vps.previewVpsOrderPrice.mockResolvedValue({ ...QUOTE, discount: null, couponError: "There is no coupon \"NOPE\".", couponErrorCode: "coupon_not_found", monthlyCents: 40000 });
    const app = gateway();
    const res = await app.request("/v1/compute/quote?vcpu=2&ram_gb=4&disk_gb=50&coupon=NOPE", { headers: H });
    expect(res.status).toBe(200);
    const data = (await res.json()).data;
    expect(data.coupon_error).toEqual({ code: "coupon_not_found", message: 'There is no coupon "NOPE".' });
    expect(data.price).toMatchObject({ list_monthly_inr: "400.00", monthly_inr: "400.00" });
    expect(vps.previewVpsOrderPrice).toHaveBeenCalledWith(CREATOR, ORG, { custom: { vcpu: 2, ramGb: 4, diskGb: 50 }, image: undefined, region: undefined, coupon: "NOPE", extraIps: 0 });

    for (const [qs, param] of [
      ["", "plan"],
      ["?plan=nano&vcpu=2", "plan"],
      ["?vcpu=2&ram_gb=4", "disk_gb"],
      ["?vcpu=two&ram_gb=4&disk_gb=50", "vcpu"],
      ["?vcpu=0&ram_gb=4&disk_gb=50", "vcpu"],
    ] as const) {
      const bad = await app.request(`/v1/compute/quote${qs}`, { headers: H });
      expect(bad.status, qs).toBe(400);
      expect((await bad.json()).error.param, qs).toBe(param);
    }
    expect(vps.previewVpsOrderPrice).toHaveBeenCalledTimes(1);
  });

  it("lists offers without coupon codes and the custom size limits without the formula", async () => {
    vps.listPublicVpsOffers.mockResolvedValue([OFFER]);
    vps.customServerOffer.mockResolvedValue({ enabled: true, limits: CUSTOM_LIMITS, fromMonthlyCents: 39900 });
    const app = gateway();
    const offers = (await (await app.request("/v1/compute/offers", { headers: H })).json()).data;
    expect(offers[0]).toMatchObject({ name: "Launch offer", kind: "percent", percent_off: 20, duration_months: 3, custom_sizes: true, new_customers_only: true });
    expect(offers[0]).not.toHaveProperty("code");
    const sizes = (await (await app.request("/v1/compute/custom-sizes", { headers: H })).json()).data;
    expect(sizes).toEqual({
      available: true,
      category: "shared",
      limits: { vcpu_min: 1, vcpu_max: 8, ram_gb_min: 1, ram_gb_max: 32, disk_gb_min: 25, disk_gb_max: 400, disk_gb_step: 5 },
      price: { currency: "INR", from_monthly_inr: "399.00" },
    });
  });

  it("resizes to a custom size and quotes it first", async () => {
    vps.resizeInstance.mockResolvedValue(undefined);
    vps.previewVpsResizePrice.mockResolvedValue({ name: "Custom", custom: true, vcpu: 4, ramMb: 8192, diskGb: 160, bandwidthGb: 3000, listMonthlyCents: 200000, priceMonthlyCents: 200000, effectiveMonthlyCents: 240000, discountCents: 0, discountEndsAt: null, fits: false });
    const app = gateway();
    const quote = await app.request(`/v1/compute/servers/${SERVER}/resize/quote?vcpu=4&ram_gb=8&disk_gb=160`, { headers: H });
    expect((await quote.json()).data).toMatchObject({ custom: true, fits: false, price: { monthly_inr: "2400.00", list_monthly_inr: "2000.00", discount: null } });
    expect(vps.previewVpsResizePrice).toHaveBeenCalledWith(ORG, SERVER, { custom: { vcpu: 4, ramGb: 8, diskGb: 160 } });
    const res = await app.request(`/v1/compute/servers/${SERVER}/resize`, { method: "POST", headers: H, body: JSON.stringify({ custom: { vcpu: 4, ram_gb: 8, disk_gb: 160 } }) });
    expect(res.status).toBe(202);
    expect(vps.resizeInstance).toHaveBeenCalledWith(CREATOR, ORG, SERVER, { custom: { vcpu: 4, ramGb: 8, diskGb: 160 } }, expect.any(Object));
    const both = await app.request(`/v1/compute/servers/${SERVER}/resize`, { method: "POST", headers: H, body: JSON.stringify({ plan: "micro", custom: { vcpu: 4, ram_gb: 8, disk_gb: 160 } }) });
    expect(both.status).toBe(400);
    expect(vps.resizeInstance).toHaveBeenCalledTimes(1);
  });
});

describe("rate limits", () => {
  it("limits Cloud VPS requests per key with standard headers", async () => {
    authMock.authenticate.mockResolvedValue(auth(["compute:read"], { keyRpm: 2 }));
    const app = gateway();
    const first = await app.request("/v1/compute/servers", { headers: H });
    expect(first.headers.get("x-ratelimit-limit-requests")).toBe("2");
    expect((await app.request("/v1/compute/servers", { headers: H })).status).toBe(200);
    const third = await app.request("/v1/compute/servers", { headers: H });
    expect(third.status).toBe(429);
    expect(third.headers.get("retry-after")).toBeTruthy();
    expect((await third.json()).error.code).toBe("rate_limit_exceeded");
  });
});

describe("keys with a spend limit", () => {
  // A key's spend limit bounds AI requests only; servers are billed to the organization wallet.
  beforeEach(() => authMock.authenticate.mockResolvedValue(auth(["compute:write"], { keySpendLimitNano: 1_000_000n })));

  it("cannot take on new Cloud VPS charges: order, resize or turn backups on", async () => {
    const app = gateway();
    const order = await app.request("/v1/compute/servers", { method: "POST", headers: H, body: JSON.stringify({ name: "web-1", region: "in-lab-1", image: "ubuntu-24.04", plan: "xl" }) });
    expect(order.status).toBe(403);
    const err = (await order.json()).error;
    expect(err).toMatchObject({ type: "permission_error", code: "key_spend_limit_not_supported" });
    expect(err.message).toContain("AI requests only");
    const resize = await app.request(`/v1/compute/servers/${SERVER}/resize`, { method: "POST", headers: H, body: JSON.stringify({ plan: "xl" }) });
    expect(resize.status).toBe(403);
    const custom = { vcpu: 2, ram_gb: 4, disk_gb: 50 };
    const customOrder = await app.request("/v1/compute/servers", { method: "POST", headers: H, body: JSON.stringify({ name: "web-2", region: "in-lab-1", image: "ubuntu-24.04", custom, coupon: "SAVE20" }) });
    expect((await customOrder.json()).error.code).toBe("key_spend_limit_not_supported");
    const customResize = await app.request(`/v1/compute/servers/${SERVER}/resize`, { method: "POST", headers: H, body: JSON.stringify({ custom }) });
    expect((await customResize.json()).error.code).toBe("key_spend_limit_not_supported");
    const backupsOn = await app.request(`/v1/compute/servers/${SERVER}/backups`, { method: "PUT", headers: H, body: JSON.stringify({ enabled: true }) });
    expect(backupsOn.status).toBe(403);
    expect(vps.createInstance).not.toHaveBeenCalled();
    expect(vps.resizeInstance).not.toHaveBeenCalled();
    expect(vps.setBackups).not.toHaveBeenCalled();
  });

  it("can still read, power-cycle, turn backups off and delete", async () => {
    vps.setBackups.mockResolvedValue({ effectiveMonthlyCents: 400, chargedCents: 0 });
    const app = gateway();
    expect((await app.request("/v1/compute/servers", { headers: H })).status).toBe(200);
    expect((await app.request(`/v1/compute/servers/${SERVER}/actions`, { method: "POST", headers: H, body: JSON.stringify({ type: "reboot" }) })).status).toBe(202);
    expect((await app.request(`/v1/compute/servers/${SERVER}/backups`, { method: "PUT", headers: H, body: JSON.stringify({ enabled: false }) })).status).toBe(200);
    expect((await app.request(`/v1/compute/servers/${SERVER}`, { method: "DELETE", headers: H })).status).toBe(202);
  });

  it("cannot reinstall a failed server whose paid month is over: that pays a new one", async () => {
    vps.reinstallInstance.mockResolvedValue({ rootPassword: "new-pw" });
    const app = gateway();
    const reinstall = () =>
      app.request(`/v1/compute/servers/${SERVER}/actions`, { method: "POST", headers: H, body: JSON.stringify({ type: "reinstall", image: "debian-12" }) });
    vps.loadInstance.mockResolvedValue({ ...server, status: "ERROR", billedThrough: new Date(Date.now() - 1000) });
    expect((await reinstall()).status).toBe(403);
    expect(vps.reinstallInstance).not.toHaveBeenCalled();
    vps.loadInstance.mockResolvedValue({ ...server, status: "ERROR", billedThrough: new Date(Date.now() + 60_000) });
    expect((await reinstall()).status).toBe(202);
  });

  it("does not affect keys without a spend limit", async () => {
    authMock.authenticate.mockResolvedValue(auth(["compute:write"], { keySpendLimitNano: null, projectBudgetNano: null }));
    vps.createInstance.mockResolvedValue({ instance: server, rootPassword: "pw" });
    const res = await gateway().request("/v1/compute/servers", { method: "POST", headers: H, body: JSON.stringify({ name: "web-1", region: "in-lab-1", image: "ubuntu-24.04", plan: "nano" }) });
    expect(res.status).toBe(201);
  });
});

// ── The published OpenAPI document describes what the routes really return ──

type Schema = Record<string, unknown>;
const componentSchemas = OPENAPI_SPEC.components.schemas as unknown as Record<string, Schema>;

function resolveRef(s: Schema): Schema {
  let out = s;
  while (typeof out.$ref === "string") out = componentSchemas[out.$ref.split("/").pop()!]!;
  return out;
}

function jsonType(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

/** A small JSON Schema check covering what the spec uses: $ref, type, const, enum, required, properties, additionalProperties, items. */
function violations(value: unknown, schema: Schema, at = "$", out: string[] = []): string[] {
  const s = resolveRef(schema);
  if ("const" in s) {
    if (value !== s.const) out.push(`${at}: expected ${JSON.stringify(s.const)}, got ${JSON.stringify(value)}`);
    return out;
  }
  if (s.type !== undefined) {
    const allowed = (Array.isArray(s.type) ? s.type : [s.type]) as string[];
    const actual = jsonType(value);
    if (!allowed.includes(actual) && !(actual === "integer" && allowed.includes("number"))) {
      out.push(`${at}: ${actual} is not ${allowed.join(" | ")}`);
      return out;
    }
  }
  if (value === null) return out;
  if (Array.isArray(s.enum) && !s.enum.includes(value)) out.push(`${at}: ${JSON.stringify(value)} is not one of ${s.enum.join(", ")}`);
  if (Array.isArray(value) && s.items) value.forEach((v, i) => violations(v, s.items as Schema, `${at}[${i}]`, out));
  if (jsonType(value) === "object" && s.properties) {
    const props = s.properties as Record<string, Schema>;
    const obj = value as Record<string, unknown>;
    for (const k of (s.required as string[] | undefined) ?? []) if (!(k in obj)) out.push(`${at}.${k}: missing`);
    for (const [k, v] of Object.entries(obj)) {
      if (props[k]) violations(v, props[k], `${at}.${k}`, out);
      else if (s.additionalProperties === false) out.push(`${at}.${k}: returned but not in the schema`);
    }
  }
  return out;
}

type SpecOp = { operationId: string; responses: Record<string, { content?: Record<string, { schema: Schema }> }> };
const computeOps = Object.entries(OPENAPI_SPEC.paths)
  .filter(([path]) => path.startsWith("/compute/"))
  .flatMap(([, item]) => Object.entries(item as Record<string, SpecOp>).map(([method, op]) => ({ method, op })));

describe("OpenAPI response schemas match the Cloud VPS routes", () => {
  const JOB = "44444444-4444-4444-8444-444444444444";
  const SNAP = "55555555-5555-4555-8555-555555555555";
  const RULE = "66666666-6666-4666-8666-666666666666";
  const T = "2026-11-01T00:00:00.000Z";

  beforeEach(() => {
    authMock.authenticate.mockResolvedValue(auth(["compute:write"], { keySpendLimitNano: null }));
    vps.orderCatalog.mockResolvedValue({
      regions: [{ slug: "in-lab-1", name: "Lab", city: "Simulator", country: "IN", simulated: true, freeIps: 3, availablePlans: ["nano"], customAvailable: true, images: ["ubuntu-24.04"] }],
      images: [{ slug: "ubuntu-24.04", name: "Ubuntu 24.04 LTS", family: "ubuntu", os: "linux", version: "24.04", minDiskGb: 10, minRamMb: 0, defaultUser: "root" }],
      plans: [
        { slug: "nano", name: "Nano", category: "SHARED", vcpu: 1, ramMb: 1024, diskGb: 20, bandwidthGb: 1000, tagline: "Small sites", priceMonthlyCents: 400 },
        { slug: "xl", name: "XL", category: "DEDICATED", vcpu: 8, ramMb: 32768, diskGb: 320, bandwidthGb: 8000, tagline: "", priceMonthlyCents: null },
      ],
    });
    vps.createInstance.mockResolvedValue({
      instance: {
        ...server,
        status: "PROVISIONING",
        ipv4: null,
        plan: null,
        custom: true,
        priceMonthlyCents: 839,
        listPriceMonthlyCents: 1049,
        effectiveMonthlyCents: 839,
        discount: { name: "Launch offer", percentOff: 20, savingMonthlyCents: 210, endsAt: "2027-02-01T00:00:00.000Z" },
        provision: {
          stage: "QUEUED",
          kind: "create",
          startedAt: T,
          failed: false,
          track: { at: { QUEUED: T }, typicalMs: server.provision.track.typicalMs, samples: 0, kind: "create" },
        },
      },
      rootPassword: "pw-123",
    });
    vps.instanceActivity.mockResolvedValue([
      { id: JOB, kind: "instance.power", action: "reboot", status: "DONE", attempts: 1, error: null, createdAt: T, finishedAt: T },
      { id: JOB, kind: "instance.provision", action: null, status: "FAILED", attempts: 3, error: "boom", createdAt: T, finishedAt: null },
    ]);
    vps.getInstanceJob.mockResolvedValue({ id: JOB, kind: "instance.power", status: "QUEUED", error: null, attempts: 0, maxAttempts: 3 });
    vps.reinstallInstance.mockResolvedValue({ rootPassword: "pw-456" });
    vps.instanceMetrics.mockResolvedValue({ range: "1h", simulated: false, points: [{ t: T, cpu: 1.5, ram: 20, disk: 30, netIn: 0, netOut: 2.25 }] });
    vps.getFirewall.mockResolvedValue({
      enabled: true,
      outboundSmtpAllowed: true,
      rules: [
        { id: RULE, protocol: "tcp", portRange: "22", sourceCidr: "0.0.0.0/0", note: "ssh" },
        { id: RULE, protocol: "icmp", portRange: "", sourceCidr: "10.0.0.0/8", note: "" },
      ],
    });
    vps.listSnapshots.mockResolvedValue([{ id: SNAP, kind: "BACKUP", name: "nightly", status: "READY", sizeGb: 2.5, automatic: true, createdAt: T }]);
    vps.createSnapshot.mockResolvedValue({ id: SNAP });
    vps.backupNow.mockResolvedValue({ id: SNAP });
    vps.setBackups.mockResolvedValue({ effectiveMonthlyCents: 480, chargedCents: 40 });
    vps.resizeOptions.mockResolvedValue([
      { slug: "micro", name: "Micro", vcpu: 2, ramMb: 2048, diskGb: 40, bandwidthGb: 2000, listMonthlyCents: 800, priceMonthlyCents: 800, effectiveMonthlyCents: 960, discountCents: 0, discountEndsAt: null, dueNowCents: 0, renewalCents: 800, renewsAt: "2026-12-01T00:00:00.000Z" },
      { slug: "small", name: "Small", vcpu: 2, ramMb: 4096, diskGb: 50, bandwidthGb: 2000, listMonthlyCents: 1000, priceMonthlyCents: 800, effectiveMonthlyCents: 800, discountCents: 200, discountEndsAt: null, dueNowCents: 0, renewalCents: 800, renewsAt: "2026-12-01T00:00:00.000Z" },
    ]);
    vps.customResizeOptions.mockResolvedValue({ limits: CUSTOM_LIMITS, min: { vcpu: 1, ramGb: 1, diskGb: 25 }, unavailable: null });
    vps.previewVpsResizePrice.mockResolvedValue({
      name: "Custom (2 vCPU · 4 GB · 50 GB SSD)",
      custom: true,
      vcpu: 2,
      ramMb: 4096,
      diskGb: 50,
      bandwidthGb: 2000,
      listMonthlyCents: 104900,
      priceMonthlyCents: 83920,
      effectiveMonthlyCents: 83920,
      discountCents: 20980,
      discountEndsAt: "2027-02-01T00:00:00.000Z",
      dueNowCents: 1000,
      renewalCents: 83920,
      renewsAt: "2026-12-01T00:00:00.000Z",
      fits: true,
    });
    vps.customServerOffer.mockResolvedValue({ enabled: true, limits: CUSTOM_LIMITS, fromMonthlyCents: 39900 });
    vps.addExtraIps.mockResolvedValue({ addresses: ["203.0.113.11"], chargedCents: 20000, paidThrough: "2026-12-01T00:00:00.000Z" });
    vps.removeExtraIp.mockResolvedValue({ address: "203.0.113.11" });
    vps.listPublicVpsOffers.mockResolvedValue([OFFER]);
    vps.previewVpsOrderPrice.mockResolvedValue(QUOTE);
    vps.listSshKeys.mockResolvedValue([{ id: SSH, name: "laptop", fingerprint: "SHA256:abc", type: "ssh-ed25519", servers: 2, createdAt: T }]);
    vps.addSshKey.mockResolvedValue({ id: SSH, name: "laptop", fingerprint: "SHA256:abc" });
  });

  const S = `/v1/compute/servers/${SERVER}`;
  const calls: Record<string, { method?: string; url: string; body?: unknown; status: number }> = {
    listComputeRegions: { url: "/v1/compute/regions", status: 200 },
    listComputeImages: { url: "/v1/compute/images", status: 200 },
    listComputePlans: { url: "/v1/compute/plans", status: 200 },
    listServers: { url: "/v1/compute/servers", status: 200 },
    createServer: { method: "POST", url: "/v1/compute/servers", body: { name: "web-1", region: "in-lab-1", image: "ubuntu-24.04", plan: "nano" }, status: 201 },
    getServer: { url: S, status: 200 },
    renameServer: { method: "PATCH", url: S, body: { name: "web-2" }, status: 200 },
    deleteServer: { method: "DELETE", url: S, status: 202 },
    listServerActions: { url: `${S}/actions`, status: 200 },
    serverAction: { method: "POST", url: `${S}/actions`, body: { type: "reinstall", image: "ubuntu-24.04" }, status: 202 },
    getServerAction: { url: `${S}/actions/${JOB}`, status: 200 },
    getServerMetrics: { url: `${S}/metrics?range=1h`, status: 200 },
    getServerFirewall: { url: `${S}/firewall`, status: 200 },
    setServerFirewall: { method: "PUT", url: `${S}/firewall`, body: { enabled: true, rules: [{ protocol: "tcp", port_range: "22" }] }, status: 200 },
    listServerSnapshots: { url: `${S}/snapshots`, status: 200 },
    createServerSnapshot: { method: "POST", url: `${S}/snapshots`, body: {}, status: 202 },
    restoreServerSnapshot: { method: "POST", url: `${S}/snapshots/${SNAP}/restore`, status: 202 },
    deleteServerSnapshot: { method: "DELETE", url: `${S}/snapshots/${SNAP}`, status: 202 },
    addServerIps: { method: "POST", url: `${S}/ips`, body: { count: 1 }, status: 201 },
    removeServerIp: { method: "DELETE", url: `${S}/ips/${SNAP}`, status: 202 },
    setServerBackups: { method: "PUT", url: `${S}/backups`, body: { enabled: true }, status: 200 },
    backupServerNow: { method: "POST", url: `${S}/backups`, status: 202 },
    listServerResizeOptions: { url: `${S}/resize`, status: 200 },
    resizeServer: { method: "POST", url: `${S}/resize`, body: { plan: "micro" }, status: 202 },
    quoteServerResize: { url: `${S}/resize/quote?vcpu=2&ram_gb=4&disk_gb=50`, status: 200 },
    getComputeCustomSizes: { url: "/v1/compute/custom-sizes", status: 200 },
    listComputeOffers: { url: "/v1/compute/offers", status: 200 },
    quoteServer: { url: "/v1/compute/quote?plan=nano&image=ubuntu-24.04&region=in-lab-1&coupon=SAVE20", status: 200 },
    listSshKeys: { url: "/v1/compute/ssh-keys", status: 200 },
    addSshKey: { method: "POST", url: "/v1/compute/ssh-keys", body: { name: "laptop", public_key: "ssh-ed25519 AAAA laptop" }, status: 201 },
    deleteSshKey: { method: "DELETE", url: `/v1/compute/ssh-keys/${SSH}`, status: 200 },
  };

  it("exercises every documented Cloud VPS operation", () => {
    expect(Object.keys(calls).sort()).toEqual(computeOps.map((o) => o.op.operationId).sort());
  });

  for (const { method, op } of computeOps) {
    it(`${method.toUpperCase()} ${op.operationId} returns the declared shape`, async () => {
      const call = calls[op.operationId]!;
      const res = await gateway().request(call.url, { method: call.method ?? "GET", headers: H, body: call.body === undefined ? undefined : JSON.stringify(call.body) });
      expect(res.status).toBe(call.status);
      const schema = op.responses[String(call.status)]?.content?.["application/json"]?.schema;
      expect(schema, `${op.operationId} ${call.status} declares a JSON schema`).toBeDefined();
      expect(violations(await res.json(), schema!)).toEqual([]);
    });
  }

  it("describes build progress: steps, estimate and how the first boot ended", async () => {
    const { provisioningJson } = await import("../../src/routes/compute");
    const done = provisioningJson(server.provision);
    expect(done).toMatchObject({
      stage: "ready",
      kind: "create",
      failed: false,
      finished_at: "2026-11-01T00:01:10.000Z",
      estimated_seconds_remaining: null,
      setup_result: "complete",
    });
    expect(done.steps.map((s) => s.stage)).toEqual(["queued", "preparing_disk", "configuring", "starting", "first_boot", "ready"]);
    // Two seconds into "Configuring" (typically 8 s), with "Starting" (4 s) and first boot (45 s) still to come.
    const at = { QUEUED: T, PREPARING_DISK: "2026-11-01T00:00:01.000Z", CONFIGURING: "2026-11-01T00:00:10.000Z" };
    const running = provisioningJson(
      { ...server.provision, stage: "CONFIGURING", track: { ...server.provision.track, at, setupOutcome: undefined } },
      Date.parse("2026-11-01T00:00:12.000Z"),
    );
    expect(running).toMatchObject({ stage: "configuring", stage_started_at: at.CONFIGURING, finished_at: null, estimated_seconds_remaining: 55, setup_result: null });
    expect(running.steps[3]).toEqual({ stage: "starting", started_at: null });
    const failed = provisioningJson({ ...server.provision, stage: "CONFIGURING", failed: true, track: { ...server.provision.track, at, failedAt: "2026-11-01T00:00:20.000Z" } });
    expect(failed).toMatchObject({ stage: "configuring", failed: true, estimated_seconds_remaining: null });
  });

  it("catches a response that leaves out the envelope", () => {
    const op = computeOps.find((o) => o.op.operationId === "getServer")!.op;
    const schema = op.responses["200"]!.content!["application/json"]!.schema;
    expect(violations({ id: SERVER, name: "web-1" }, schema)).toContain("$.data: missing");
    expect(violations({ data: { ...server } }, schema).length).toBeGreaterThan(0);
  });
});

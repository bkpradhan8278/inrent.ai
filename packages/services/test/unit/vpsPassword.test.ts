import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Root password reset: the service call, the worker job and what happens to the password when the
 * job succeeds or fails. The database and the hypervisor are mocked; the encryption is real.
 */

const h = vi.hoisted(() => ({
  db: {
    vpsInstance: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    vpsJob: { create: vi.fn(), update: vi.fn(), findFirst: vi.fn() },
    vpsIpAddress: { updateMany: vi.fn() },
    vpsSnapshot: { findUnique: vi.fn(), update: vi.fn() },
    $transaction: vi.fn(),
  },
  driver: { simulated: false, setPassword: vi.fn() },
  requireOrgPermission: vi.fn(),
  recordAudit: vi.fn(),
  notify: vi.fn(),
  settleInstance: vi.fn(),
}));

vi.mock("@inrent/db", () => ({ prisma: h.db }));
vi.mock("../../src/audit", () => ({ recordAudit: h.recordAudit }));
vi.mock("../../src/authz", () => ({ requireOrgPermission: h.requireOrgPermission }));
vi.mock("../../src/notifications", () => ({ notify: h.notify }));
vi.mock("../../src/billing", () => ({ applyLedgerEntry: vi.fn(), getBalance: vi.fn() }));
vi.mock("../../src/vps/billing", () => ({
  BILLABLE: ["RUNNING", "STOPPED"],
  settleInstance: h.settleInstance,
}));
vi.mock("../../src/vps/virt", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  driverFor: () => h.driver,
}));

import { ForbiddenError, NotFoundError } from "../../src/errors";
import { aad, decrypt, encrypt } from "../../src/secrets";
import { ConflictError } from "../../src/vps/instances";
import { onVpsJobExhausted, runVpsJob, vpsHandlers, type VpsJobRow } from "../../src/vps/jobs";
import { getInstanceJob, resetRootPassword } from "../../src/vps/manage";
import { DriverError } from "../../src/vps/virt";

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER_ORG = "99999999-9999-4999-8999-999999999999";
const INST = "7b9fe5c4-6adb-437b-899d-e9b20ae0e823";
const JOB = "3c1d2e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const USER = "user-1";

/** A server row as loadInstance returns it, running and idle. */
const row = (over: Record<string, unknown> = {}) => ({
  id: INST,
  organizationId: ORG,
  name: "agent-test",
  status: "RUNNING",
  driverRef: "101",
  jobs: [] as { kind: string }[],
  image: { name: "Ubuntu 24.04", family: "ubuntu", defaultUser: "root" },
  guestSetupStartedAt: null,
  // Booting its own disk (not rescue mode or an ISO).
  bootMode: "DISK",
  ...over,
});

/** A server row as the worker loads it (with its node). */
const loaded = (over: Record<string, unknown> = {}) => ({
  ...row(),
  node: { id: "node-1", driver: "proxmox" },
  image: { name: "Ubuntu 24.04", family: "ubuntu", defaultUser: "root" },
  ips: [],
  ...over,
});

const passwordJob = (password: string, over: Partial<VpsJobRow> = {}): VpsJobRow => ({
  id: JOB,
  kind: "instance.password",
  instanceId: INST,
  organizationId: ORG,
  payload: { rootPasswordEnc: encrypt(password, aad.vpsRootPassword(INST)) },
  attempts: 1,
  maxAttempts: 3,
  ...over,
});

/** The payloads written to the job, in order. */
const payloadWrites = () =>
  h.db.vpsJob.update.mock.calls
    .map(([arg]) => (arg as { data: { payload?: unknown } }).data.payload)
    .filter((p) => p !== undefined);

beforeEach(() => {
  vi.clearAllMocks();
  h.requireOrgPermission.mockResolvedValue(undefined);
  h.recordAudit.mockResolvedValue(undefined);
  h.db.vpsInstance.findFirst.mockResolvedValue(row());
  h.db.vpsInstance.findUnique.mockResolvedValue(loaded());
  h.db.vpsJob.create.mockResolvedValue({ id: JOB });
  h.db.vpsJob.update.mockResolvedValue({});
  h.db.$transaction.mockImplementation(async (fn: unknown) =>
    typeof fn === "function" ? fn(h.db) : Promise.all(fn as unknown[]),
  );
  h.driver.setPassword.mockResolvedValue(undefined);
});

describe("resetRootPassword", () => {
  it("needs compute:write and creates no job without it", async () => {
    h.requireOrgPermission.mockRejectedValueOnce(new ForbiddenError("No."));
    await expect(resetRootPassword(USER, ORG, INST)).rejects.toBeInstanceOf(ForbiddenError);
    expect(h.requireOrgPermission).toHaveBeenCalledWith(USER, ORG, "compute:write");
    expect(h.db.vpsJob.create).not.toHaveBeenCalled();
  });

  it("only works on a running server", async () => {
    h.db.vpsInstance.findFirst.mockResolvedValueOnce(row({ status: "STOPPED" }));
    await expect(resetRootPassword(USER, ORG, INST)).rejects.toThrow(/Power the server on/);
    h.db.vpsInstance.findFirst.mockResolvedValueOnce(row({ status: "PROVISIONING" }));
    await expect(resetRootPassword(USER, ORG, INST)).rejects.toBeInstanceOf(ConflictError);
    expect(h.db.vpsJob.create).not.toHaveBeenCalled();
  });

  it("refuses while another operation runs on the server", async () => {
    h.db.vpsInstance.findFirst.mockResolvedValueOnce(row({ jobs: [{ kind: "instance.power" }] }));
    await expect(resetRootPassword(USER, ORG, INST)).rejects.toThrow(/Another operation/);
    expect(h.db.vpsJob.create).not.toHaveBeenCalled();
  });

  it("looks the server up inside the caller's organization only", async () => {
    await resetRootPassword(USER, ORG, INST);
    const where = h.db.vpsInstance.findFirst.mock.calls[0]![0].where;
    expect(where).toMatchObject({ id: INST, organizationId: ORG, deletedAt: null });
  });

  it("queues the password encrypted for this server only, returns it once and audits", async () => {
    const { rootPassword, jobId } = await resetRootPassword(USER, ORG, INST);
    expect(jobId).toBe(JOB);
    expect(rootPassword).toMatch(/^[A-Za-z0-9]{20}$/);
    const data = h.db.vpsJob.create.mock.calls[0]![0].data;
    expect(data).toMatchObject({ kind: "instance.password", instanceId: INST, organizationId: ORG });
    expect(Object.keys(data.payload)).toEqual(["rootPasswordEnc"]);
    expect(JSON.stringify(data)).not.toContain(rootPassword);
    expect(decrypt(data.payload.rootPasswordEnc, aad.vpsRootPassword(INST))).toBe(rootPassword);
    // Bound to the server: it cannot be decrypted as another server's password.
    expect(() =>
      decrypt(data.payload.rootPasswordEnc, aad.vpsRootPassword("00000000-0000-4000-8000-000000000000")),
    ).toThrow();
    const auditCall = h.recordAudit.mock.calls[0]![0];
    expect(auditCall).toMatchObject({ action: "vps.password_reset", targetId: INST });
    expect(JSON.stringify(h.recordAudit.mock.calls)).not.toContain(rootPassword);
  });
});

describe("instance.password job", () => {
  it("sets the decrypted password as root, then wipes it from the job", async () => {
    const job = passwordJob("N3w-Pass-word");
    const result = await vpsHandlers["instance.password"]!(job);
    expect(h.driver.setPassword).toHaveBeenCalledWith("101", "root", "N3w-Pass-word");
    expect(payloadWrites()).toEqual([{}]);
    // Set first, wiped after: a crash in between leaves a job that can still be retried.
    expect(h.driver.setPassword.mock.invocationCallOrder[0]).toBeLessThan(
      h.db.vpsJob.update.mock.invocationCallOrder[0]!,
    );
    expect(JSON.stringify(result)).not.toContain("N3w-Pass-word");
  });

  it("does not touch a server that is no longer running", async () => {
    h.db.vpsInstance.findUnique.mockResolvedValueOnce(loaded({ status: "STOPPED" }));
    const err = await vpsHandlers["instance.password"]!(passwordJob("x")).catch((e) => e);
    expect(err).toBeInstanceOf(DriverError);
    expect((err as DriverError).retryable).toBe(false);
    expect(h.driver.setPassword).not.toHaveBeenCalled();
  });

  it("on a final failure wipes the password, records the error and leaves the server alone", async () => {
    h.driver.setPassword.mockRejectedValueOnce(
      new DriverError("The password was not changed: this server has no QEMU guest agent.", false),
    );
    const outcome = await runVpsJob(passwordJob("N3w-Pass-word"));
    expect(outcome).toBe("failed");
    const failed = h.db.vpsJob.update.mock.calls.find(
      ([a]) => (a as { data: { status?: string } }).data.status === "FAILED",
    )![0] as { data: { error: string } };
    expect(failed.data.error).toMatch(/no QEMU guest agent/);
    expect(payloadWrites()).toEqual([{}]);
    expect(h.db.vpsInstance.update).not.toHaveBeenCalled();
    expect(h.db.vpsInstance.updateMany).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("keeps the password for a retry while the guest agent is not answering yet", async () => {
    h.driver.setPassword.mockRejectedValueOnce(new DriverError("agent did not answer", true));
    expect(await runVpsJob(passwordJob("N3w-Pass-word", { attempts: 1 }))).toBe("retry");
    expect(payloadWrites()).toEqual([]);
    const queued = h.db.vpsJob.update.mock.calls[0]![0] as { data: { status: string } };
    expect(queued.data.status).toBe("QUEUED");
  });

  it("wipes the password when the last retry fails", async () => {
    h.driver.setPassword.mockRejectedValueOnce(new DriverError("agent did not answer", true));
    expect(await runVpsJob(passwordJob("N3w-Pass-word", { attempts: 3 }))).toBe("failed");
    expect(payloadWrites()).toEqual([{}]);
    expect(h.db.vpsInstance.update).not.toHaveBeenCalled();
  });

  it("onVpsJobExhausted keeps the rest of the payload and changes no server status", async () => {
    const job = passwordJob("x");
    job.payload.note = "kept";
    await onVpsJobExhausted(job, "boom");
    expect(payloadWrites()).toEqual([{ note: "kept" }]);
    expect(h.db.vpsInstance.findUnique).not.toHaveBeenCalled();
    expect(h.db.vpsInstance.update).not.toHaveBeenCalled();
  });
});

describe("getInstanceJob", () => {
  beforeEach(() => {
    h.db.vpsJob.findFirst.mockResolvedValue({
      id: JOB,
      kind: "instance.password",
      status: "QUEUED",
      error: "agent did not answer",
      attempts: 1,
      maxAttempts: 3,
    });
  });

  it("never selects or returns the job's payload", async () => {
    const r = await getInstanceJob(ORG, INST, JOB);
    const { select, where } = h.db.vpsJob.findFirst.mock.calls[0]![0];
    expect(select.payload).toBeUndefined();
    expect(Object.keys(select).sort()).toEqual(
      ["attempts", "error", "id", "kind", "maxAttempts", "status"].sort(),
    );
    expect(where).toEqual({ id: JOB, instanceId: INST, organizationId: ORG });
    expect(r).not.toHaveProperty("payload");
    expect(r.error).toBe("agent did not answer");
  });

  it("refuses a job of another server or organization", async () => {
    h.db.vpsJob.findFirst.mockResolvedValueOnce(null);
    await expect(getInstanceJob(ORG, INST, JOB)).rejects.toBeInstanceOf(NotFoundError);
    // A server outside the caller's organization is not found at all.
    h.db.vpsInstance.findFirst.mockResolvedValueOnce(null);
    await expect(getInstanceJob(OTHER_ORG, INST, JOB)).rejects.toBeInstanceOf(NotFoundError);
    expect(h.db.vpsInstance.findFirst.mock.calls.at(-1)![0].where.organizationId).toBe(OTHER_ORG);
  });

  it("rejects a job id that is not a UUID without querying jobs", async () => {
    await expect(getInstanceJob(ORG, INST, "1 OR 1=1")).rejects.toBeInstanceOf(NotFoundError);
    expect(h.db.vpsJob.findFirst).not.toHaveBeenCalled();
  });

  it("hides the last error once the job is done", async () => {
    h.db.vpsJob.findFirst.mockResolvedValueOnce({
      id: JOB,
      kind: "instance.password",
      status: "DONE",
      error: "agent did not answer",
      attempts: 2,
      maxAttempts: 3,
    });
    expect((await getInstanceJob(ORG, INST, JOB)).error).toBeNull();
  });
});

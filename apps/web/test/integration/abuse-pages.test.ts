import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";
import { prisma } from "@inrent/db";
import { closeQueues } from "@inrent/services/queue";
import { closeRedis } from "@inrent/services/redis";
import { createOrg, createUser, resetDatabase } from "@inrent/services/testing";
import { createVpsAbuseComplaint, evaluateAbuseRisk } from "@inrent/services/vps";

/**
 * Renders the abuse monitor's two pages with real data from the test database (every tab, and one
 * server's page), so a page that throws while rendering fails here instead of in production.
 */

let adminId = "";
let canWrite = true;
vi.mock("@/lib/session", () => ({
  requireAdmin: async () => ({ user: { id: adminId }, can: () => canWrite }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh() {}, push() {}, replace() {} }),
  usePathname: () => "/admin/abuse",
  useSearchParams: () => new URLSearchParams(),
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: () => {
    throw new Error("NEXT_REDIRECT");
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));

const { default: AbusePage } = await import("@/app/admin/abuse/page");
const { default: ServerPage } = await import("@/app/admin/abuse/[id]/page");

let serverId = "";

beforeAll(async () => {
  await resetDatabase();
  const admin = await createUser({ platformRole: "SUPER_ADMIN", email: "staff@example.com" });
  adminId = admin.id;
  const owner = await createUser({ name: "Asha" });
  const { org } = await createOrg(owner.id);
  const region = await prisma.vpsRegion.create({ data: { slug: "in-noida-1", name: "Noida", city: "Noida" } });
  const node = await prisma.vpsNode.create({
    data: { name: "pve-01", regionId: region.id, driver: "PROXMOX", status: "ONLINE", cpuCores: 8, cpuThreads: 16, ramMb: 65536, diskGb: 1000 },
  });
  const s = await prisma.vpsInstance.create({
    data: {
      organizationId: org.id, regionId: region.id, nodeId: node.id, name: "server-a", hostname: "server-a", driverRef: "100",
      vcpu: 2, ramMb: 4096, diskGb: 50, bandwidthGb: 1000, priceMonthlyCents: 100_000, status: "RUNNING",
    },
  });
  serverId = s.id;
  await prisma.vpsIpAddress.create({ data: { regionId: region.id, address: "203.0.113.92", status: "ASSIGNED", instanceId: s.id, isPrimary: true } });
  await prisma.vpsIpAddress.create({ data: { regionId: region.id, address: "203.0.113.93" } });
  await prisma.vpsIpHolding.create({ data: { address: "203.0.113.92", instanceId: s.id, organizationId: org.id, from: new Date(Date.now() - 86_400_000) } });
  const now = new Date();
  for (let m = 0; m < 30; m++)
    await prisma.vpsInstanceMetric.create({
      data: { instanceId: s.id, ts: new Date(now.getTime() - m * 120_000), cpuPct: 30 + (m % 5), ramPct: 40, diskPct: 20, netInKbps: 500, netOutKbps: 4000 },
    });
  for (let m = 1; m <= 3; m++) {
    const minute = new Date(now.getTime() - m * 60_000);
    minute.setUTCSeconds(0, 0);
    await prisma.vpsNetflowSample.create({
      data: {
        minute, ip: "203.0.113.92", instanceId: s.id, outNew: 260, outTcpNew: 260, outUdpNew: 0, outDistinctDst: 260, inNew: 4, inDistinctSrc: 3,
        ports: { "22": { conns: 260, distinctDst: 260 } }, topOutPorts: [[22, 260]], topInPorts: [[3389, 4]],
      },
    });
    await prisma.vpsTapSample.create({
      data: { nodeId: node.id, vmid: "100", instanceId: s.id, minute, txPackets: 5000n, txBytes: 400_000n, rxPackets: 100n, rxBytes: 90_000n, smtpDrops: 2, quarantineDrops: 0 },
    });
  }
  await prisma.ipBlocklistStatus.createMany({
    data: [
      { ip: "203.0.113.92", list: "spamhaus", status: "LISTED", detail: "127.0.0.3", checkedAt: now, listedSince: now },
      { ip: "203.0.113.92", list: "spamcop", status: "CLEAN", checkedAt: now },
      { ip: "203.0.113.93", list: "spamhaus", status: "REFUSED", detail: "127.255.255.254", checkedAt: now },
    ],
  });
  await prisma.vpsAbuseCollector.create({ data: { id: "default", lastSeenAt: now, node: "pve", lastSentAt: now } });
  await evaluateAbuseRisk(undefined, now);
  await createVpsAbuseComplaint(adminId, {
    ip: "203.0.113.92", receivedAt: now, occurredAt: new Date(now.getTime() - 3_600_000), reporter: "abuse@example.net",
    category: "BRUTE_FORCE", description: "SSH password guessing from this address", evidence: "log lines",
  });
});

afterAll(async () => {
  await closeQueues().catch(() => {});
  await closeRedis().catch(() => {});
  await prisma.$disconnect();
});

const render = async (el: Promise<unknown>) => renderToString((await el) as React.ReactElement);

describe("abuse monitor pages", () => {
  for (const tab of ["servers", "top", "blocklists", "complaints", "log", "settings"])
    it(`main page renders the ${tab} tab`, async () => {
      const html = await render(AbusePage({ searchParams: Promise.resolve({ tab }) }));
      expect(html).toContain("Abuse monitor");
      if (tab === "servers") expect(html).toContain("server-a");
      if (tab === "blocklists") expect(html).toContain("203.0.113.92");
      if (tab === "complaints") expect(html).toContain("SSH password guessing");
      if (tab === "log") expect(html).toContain("server-a");
      expect(html.toLowerCase()).not.toMatch(/mining|crypto/);
    });

  it("log filters with odd values do not break the page", async () => {
    const html = await render(
      AbusePage({ searchParams: Promise.resolve({ tab: "log", kind: "DROP TABLE", level: "PURPLE", server: "not-a-uuid", from: "yesterday", before: "x" }) }),
    );
    expect(html).toContain("Abuse monitor");
  });

  it("one server's page renders with charts, connections, customer and complaints", async () => {
    const html = await render(ServerPage({ params: Promise.resolve({ id: serverId }) }));
    for (const text of ["server-a", "Asha", "203.0.113.92", "inrent-connlog", "SSH password guessing", "<svg"]) expect(html).toContain(text);
    expect(html.toLowerCase()).not.toMatch(/mining|crypto/);
  });

  it("read-only staff see no action buttons", async () => {
    canWrite = false;
    try {
      const main = await render(AbusePage({ searchParams: Promise.resolve({ tab: "servers" }) }));
      const one = await render(ServerPage({ params: Promise.resolve({ id: serverId }) }));
      // Buttons only: "Quarantine" is also a column heading and a log label.
      const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)</g)].map((m) => m[1]!.trim());
      for (const html of [main, one])
        for (const label of ["Quarantine", "Release", "Suspend for abuse", "Add note", "Check now", "New complaint"])
          expect(buttons(html)).not.toContain(label);
      // With write access the same page has them.
      canWrite = true;
      expect(buttons(await render(ServerPage({ params: Promise.resolve({ id: serverId }) })))).toEqual(
        expect.arrayContaining(["Suspend for abuse", "Add note"]),
      );
    } finally {
      canWrite = true;
    }
  });

  it("an unknown server is a 404", async () => {
    await expect(ServerPage({ params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000000" }) })).rejects.toThrow("NEXT_NOT_FOUND");
  });
});

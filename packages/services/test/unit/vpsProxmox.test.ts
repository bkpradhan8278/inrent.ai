import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { guestMemPct, memPct, ProxmoxDriver, systemDiskPct } from "../../src/vps/virt/proxmox";
import { DriverError, type NodeRecord, type VmSpec } from "../../src/vps/virt/types";

/**
 * The Proxmox driver against a fake Proxmox VE API that speaks the same protocol: the same paths,
 * form-encoded bodies, PVEAPIToken authentication, `{ data }` envelopes, and asynchronous tasks
 * (UPIDs that are polled until they stop). It records every request so the tests can assert on
 * exactly what the driver sent.
 *
 * This verifies the driver's half of the contract. It does not replace a run against real
 * hardware — see docs/cloud-vps.md for the acceptance checklist on the first server.
 */
interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  form: URLSearchParams;
  auth: string | undefined;
}

const TOKEN = "inrent@pve!control=0b1e5c8a-77aa-4f1c-9d2e-3a4b5c6d7e8f";
let calls: Call[] = [];
let failTask: string | null = null;
let rejectPath: RegExp | null = null;
/** VMs whose guest agent does not answer (an image without qemu-guest-agent). */
/** VMs whose guest agent does not answer (still booting, or not installed in the image). */
const noAgent = new Set<number>();
/** VMs with no guest agent device in their configuration. */
const agentOff = new Set<number>();
const passwords = new Map<string, string>();
/** Files inside guests, for agent/file-read: "<vmid>:<path>" → content. */
const guestFiles = new Map<string, string>();
/** What a command run through agent/exec ends with, after one "still running" answer. */
let execResult: Record<string, unknown> = { exited: 1, exitcode: 0 };
let execPolls = 0;
const vms = new Map<
  number,
  {
    status: string;
    config: Record<string, string>;
    snapshots: string[];
    rules: Record<string, string>[];
    ipsets: Map<string, string[]>;
    options: Record<string, string>;
  }
>();
/** Ids /cluster/nextid hands out, in order (then 105 forever). */
let nextIds: number[] = [];
/** Datacenter firewall "enable" as /cluster/firewall/options reports it. */
let datacenterFirewall = 1;
/** The QEMU process id a running VM reports (a restart from Proxmox starts a new process). */
let qemuPid = 4242;
/** Every rule-list length seen while rules were being replaced. */
let ruleCounts: number[] = [];
/** vzdump tasks /nodes/pve1/tasks?source=active lists (an earlier attempt's backup still running). */
let activeTasks: { upid: string; type: string }[] = [];
/** The backup storage as GET /nodes/pve1/storage/backups/status describes it. */
let backupStorage: Record<string, unknown> = { storage: "backups", type: "pbs" };
/**
 * Configuration keys a backup restore or snapshot rollback brings back, as Proxmox puts back the
 * archive's or snapshot's whole configuration (null: the fake leaves the configuration alone).
 */
let restoredConfig: Record<string, string> | null = null;
/** Network byte counters the VM listing reports, per VMID. */
const netCounters = new Map<number, { netin: number; netout: number }>();
/**
 * What a guest's balloon driver reports, per VMID (a VM with the balloon device whose driver has
 * reported). Like Proxmox VE 9.2: status/current carries it, the node listing only with full=1.
 * (Proxmox then also reports mem as total_mem - free_mem; the fake keeps mem at the host's 50% so
 * a test sees which figure the driver used.)
 */
const balloonStats = new Map<number, { total_mem: number; free_mem: number }>();
let server: http.Server;
let base = "";

function upid(kind: string, id: number | string) {
  return `UPID:pve1:0000ABCD:0001:6738F0A0:${kind}:${id}:inrent@pve!control:`;
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const call: Call = {
        method: req.method!,
        path: url.pathname.replace("/api2/json", ""),
        query: url.searchParams,
        form: new URLSearchParams(body),
        auth: req.headers.authorization,
      };
      calls.push(call);
      const send = (status: number, data: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(status < 300 ? { data } : { errors: data, message: "error" }));
      };
      if (call.auth !== `PVEAPIToken=${TOKEN}`) return send(401, { auth: "invalid token" });
      if (rejectPath?.test(call.path)) return send(400, { param: "invalid" });
      const p = call.path;
      let m: RegExpMatchArray | null;

      if (p === "/version") return send(200, { version: "9.1.2", release: "9.1" });
      if (p === "/nodes/pve1/status")
        return send(200, {
          cpuinfo: { model: "AMD EPYC 7B13", cpus: 80, cores: 40, sockets: 2 },
          memory: { total: 512 * 1024 ** 3, used: 100 * 1024 ** 3 },
          cpu: 0.25,
          loadavg: ["3.10", "2.9", "2.5"],
        });
      if (p === "/nodes/pve1/storage/local-zfs/status")
        return send(200, { total: 3500 * 1024 ** 3, used: 800 * 1024 ** 3 });
      if (p === "/cluster/nextid") return send(200, String(nextIds.shift() ?? 105));
      if (p === "/cluster/firewall/options") return send(200, { enable: datacenterFirewall });
      // GET /storage/{id} needs Datastore.Allocate, which the INRENT role lacks (as on a real node).
      if (p === "/storage/backups") return send(403, { perm: "Datastore.Allocate" });
      if (p === "/nodes/pve1/storage/backups/status") return send(200, backupStorage);
      if (p === "/nodes/pve1/tasks" && call.method === "GET") return send(200, activeTasks);
      if (p === "/nodes/pve1/qemu" && call.method === "GET")
        return send(
          200,
          [...vms].map(([vmid, vm]) => ({
            vmid,
            name: vm.config.name,
            status: vm.status,
            cpu: 0.42,
            mem: 2 * 1024 ** 3,
            maxmem: 4 * 1024 ** 3,
            ...(call.query.get("full") === "1" && balloonStats.has(vmid)
              ? { ballooninfo: balloonStats.get(vmid) }
              : {}),
            disk: 0,
            maxdisk: 60 * 1024 ** 3,
            // Lifetime byte counters, as Proxmox reports them in the listing.
            netin: netCounters.get(vmid)?.netin ?? 0,
            netout: netCounters.get(vmid)?.netout ?? 0,
          })),
        );
      if (p === "/nodes/pve1/qemu" && call.method === "POST") {
        const restored = vms.get(Number(call.form.get("vmid")));
        if (restored && restoredConfig) Object.assign(restored.config, restoredConfig);
        return send(200, upid("qmrestore", call.form.get("vmid")!));
      }
      if ((m = p.match(/^\/nodes\/pve1\/tasks\/(.+)\/status$/))) {
        const id = decodeURIComponent(m[1] ?? "");
        return send(200, {
          status: "stopped",
          exitstatus: failTask && id.includes(failTask) ? "clone failed: storage full" : "OK",
        });
      }
      if ((m = p.match(/^\/nodes\/pve1\/qemu\/(\d+)\/clone$/))) {
        const newid = Number(call.form.get("newid"));
        if (vms.has(newid))
          return send(500, { vmid: `unable to create VM ${newid}: config file already exists` });
        vms.set(newid, {
          status: "stopped",
          config: {
            scsi0: "local-zfs:vm-105-disk-0,size=10G",
            // Proxmox gives a clone a fresh MAC; cloud-init pins the guest's network to it.
            net0: "virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,firewall=1",
            name: call.form.get("name") ?? "",
            description: call.form.get("description") ?? "",
          },
          snapshots: [],
          rules: [],
          ipsets: new Map(),
          options: {},
        });
        return send(200, upid("qmclone", newid));
      }
      if ((m = p.match(/^\/nodes\/pve1\/qemu\/(\d+)(\/.*)?$/))) {
        const id = Number(m[1]);
        const rest = m[2] ?? "";
        const vm = vms.get(id);
        if (!vm) return send(500, { vmid: `VM ${id} does not exist` });
        if (rest === "/config" && call.method === "POST") {
          for (const [k, v] of call.form) {
            // Like Proxmox: "delete" lists options to remove.
            if (k === "delete") for (const d of v.split(",")) delete vm.config[d];
            else vm.config[k] = v;
          }
          return send(200, null);
        }
        if (rest === "/config" && call.method === "GET") return send(200, vm.config);
        if (rest === "/resize") {
          // Like Proxmox: the size changes, the volume's other options stay.
          const [volume, ...options] = (vm.config.scsi0 ?? `local-zfs:vm-${id}-disk-0`).split(",");
          vm.config.scsi0 = [
            volume,
            `size=${call.form.get("size")}`,
            ...options.filter((o) => !o.startsWith("size=")),
          ].join(",");
          return send(200, null);
        }
        if (rest === "/status/start")
          return ((vm.status = "running"), send(200, upid("qmstart", id)));
        if (rest === "/status/shutdown" || rest === "/status/stop")
          return ((vm.status = "stopped"), send(200, upid("qmstop", id)));
        if (rest === "/status/reboot") return send(200, upid("qmreboot", id));
        if (rest === "/status/current")
          return send(200, {
            status: vm.status,
            ...(vm.status === "running" ? { pid: qemuPid } : {}),
            cpu: 0.42,
            mem: 2 * 1024 ** 3,
            maxmem: 4 * 1024 ** 3,
            ...(balloonStats.has(id) ? { ballooninfo: balloonStats.get(id) } : {}),
            disk: 0,
            maxdisk: 60 * 1024 ** 3,
          });
        if (rest.startsWith("/rrddata")) return send(200, [{ netin: 125000, netout: 250000 }]);
        if (rest === "/agent/get-fsinfo")
          return send(200, {
            result: [
              { mountpoint: "/", "used-bytes": 15 * 1024 ** 3, "total-bytes": 60 * 1024 ** 3 },
            ],
          });
        if (rest === "/snapshot" && call.method === "POST")
          return (vm.snapshots.push(call.form.get("snapname")!), send(200, upid("qmsnapshot", id)));
        if ((m = rest.match(/^\/snapshot\/([^/]+)\/rollback$/))) {
          if (restoredConfig) Object.assign(vm.config, restoredConfig);
          if (call.form.get("start") === "1") vm.status = "running";
          return send(200, upid("qmrollback", id));
        }
        if ((m = rest.match(/^\/snapshot\/([^/]+)$/)) && call.method === "DELETE")
          return (
            (vm.snapshots = vm.snapshots.filter((s) => s !== decodeURIComponent(m![1] ?? ""))),
            send(200, upid("qmdelsnapshot", id))
          );
        if (rest === "/firewall/rules" && call.method === "GET")
          return send(
            200,
            vm.rules.map((r, pos) => ({ ...r, pos })),
          );
        if ((m = rest.match(/^\/firewall\/rules\/(\d+)$/)) && call.method === "DELETE")
          return (vm.rules.splice(Number(m[1]), 1), ruleCounts.push(vm.rules.length), send(200, null));
        if (rest === "/firewall/rules" && call.method === "POST") {
          const rule = Object.fromEntries(call.form);
          vm.rules.splice(Number(rule.pos ?? 0), 0, rule);
          ruleCounts.push(vm.rules.length);
          return send(200, null);
        }
        if (rest === "/firewall/options" && call.method === "PUT")
          return ((vm.options = Object.fromEntries(call.form)), send(200, null));
        if (rest === "/firewall/ipset" && call.method === "GET")
          return send(
            200,
            [...vm.ipsets.keys()].map((name) => ({ name })),
          );
        if (rest === "/firewall/ipset" && call.method === "POST")
          return (vm.ipsets.set(call.form.get("name")!, []), send(200, null));
        if ((m = rest.match(/^\/firewall\/ipset\/([^/]+)$/))) {
          const set = vm.ipsets.get(m[1]!);
          if (!set) return send(500, { name: "no such IPSet" });
          if (call.method === "GET") return send(200, set.map((cidr) => ({ cidr })));
          if (call.method === "POST") return (set.push(call.form.get("cidr")!), send(200, null));
        }
        if ((m = rest.match(/^\/firewall\/ipset\/([^/]+)\/(.+)$/)) && call.method === "DELETE") {
          const set = vm.ipsets.get(m[1]!) ?? [];
          const cidr = decodeURIComponent(m[2]!);
          vm.ipsets.set(
            m[1]!,
            set.filter((c) => c !== cidr),
          );
          return send(200, null);
        }
        if (rest === "/termproxy")
          return send(200, { port: "5900", ticket: "PVEVNC:TERM", user: "inrent@pve!control" });
        if (rest === "/vncproxy")
          return send(200, {
            ticket: "PVEVNC:ABC",
            port: "5901",
            ...(call.form.get("generate-password") === "1" ? { password: "Xy7!kQ2z" } : {}),
          });
        if (rest === "/agent/file-read" && call.method === "GET") {
          if (agentOff.has(id)) return send(500, { agent: "No QEMU guest agent configured" });
          if (noAgent.has(id)) return send(500, { agent: "QEMU guest agent is not running" });
          const content = guestFiles.get(`${id}:${call.query.get("file")}`);
          return content === undefined
            ? send(500, { agent: "can't open file: The system cannot find the file specified." })
            : send(200, { content });
        }
        if (rest === "/agent/exec" && call.method === "POST") {
          if (agentOff.has(id)) return send(500, "No QEMU guest agent configured");
          if (noAgent.has(id)) return send(500, "QEMU guest agent is not running");
          execPolls = 0;
          return send(200, { pid: 77 });
        }
        if (rest === "/agent/exec-status" && call.query.get("pid") === "77")
          return send(200, execPolls++ ? execResult : { exited: 0 });
        if (rest === "/agent/set-user-password" && call.method === "POST") {
          if (agentOff.has(id)) return send(500, { agent: "No QEMU guest agent configured" });
          if (noAgent.has(id)) return send(500, { agent: "QEMU guest agent is not running" });
          passwords.set(`${id}:${call.form.get("username")}`, call.form.get("password")!);
          return send(200, null);
        }
        if (rest === "" && call.method === "DELETE")
          return (vms.delete(id), send(200, upid("qmdestroy", id)));
      }
      if (p === "/nodes/pve1/vzdump") return send(200, upid("vzdump", call.form.get("vmid")!));
      if (p === "/nodes/pve1/storage/backups/content")
        return send(200, [
          {
            volid: "backups:backup/vzdump-qemu-105-2026_11_21.vma.zst",
            size: 3 * 1024 ** 3,
            ctime: 1763700000,
          },
        ]);
      return send(501, { path: `not implemented in fake: ${call.method} ${p}` });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.PVE_POLL_MS = "5";
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

beforeEach(() => {
  calls = [];
  failTask = null;
  rejectPath = null;
  vms.clear();
  balloonStats.clear();
  netCounters.clear();
  noAgent.clear();
  agentOff.clear();
  passwords.clear();
  guestFiles.clear();
  execResult = { exited: 1, exitcode: 0 };
  nextIds = [];
  datacenterFirewall = 1;
  qemuPid = 4242;
  ruleCounts = [];
  activeTasks = [];
  backupStorage = { storage: "backups", type: "pbs" };
  restoredConfig = null;
});

const node = (overrides: Partial<NodeRecord> = {}): NodeRecord => ({
  id: "n1",
  name: "pve-test-01",
  driver: "PROXMOX",
  apiUrl: base,
  token: TOKEN,
  driverConfig: {
    pveNode: "pve1",
    storage: "local-zfs",
    backupStorage: "backups",
    bridge: "vmbr0",
  },
  cpuCores: 0,
  cpuThreads: 0,
  ramMb: 0,
  diskGb: 0,
  ...overrides,
});

const spec: VmSpec = {
  instanceId: "7a1b2c3d-0000-4000-8000-000000000001",
  hostname: "web-1",
  vcpu: 2,
  ramMb: 4096,
  diskGb: 60,
  dedicated: false,
  templateRef: "9000",
  ip: { address: "203.0.113.10", prefixLen: 24, gateway: "203.0.113.1" },
  sshKeys: ["ssh-ed25519 AAAAC3Nza first@laptop", "ssh-ed25519 AAAAC3Nzb second@desk"],
  rootPassword: "S3cret+Pass/word=",
};

describe("ProxmoxDriver", () => {
  it("reads real hardware on discovery", async () => {
    const info = await new ProxmoxDriver(node()).discover();
    expect(info).toEqual({
      cpuModel: "AMD EPYC 7B13",
      cpuCores: 40,
      cpuThreads: 80,
      ramMb: 524288,
      diskGb: 3500,
      version: "Proxmox VE 9.1.2",
      firewallEnforced: true,
      backupStorage: { type: "pbs", shared: false },
    });
    expect(calls.every((c) => c.auth === `PVEAPIToken=${TOKEN}`)).toBe(true);
  });

  it("reports when the datacenter firewall is off, so VM firewalls are not enforced", async () => {
    datacenterFirewall = 0;
    expect((await new ProxmoxDriver(node()).discover()).firewallEnforced).toBe(false);
  });

  it("refuses to be built without the configuration it needs", () => {
    expect(() => new ProxmoxDriver(node({ apiUrl: "" }))).toThrow(DriverError);
    expect(() => new ProxmoxDriver(node({ token: null }))).toThrow(/token/);
    expect(() => new ProxmoxDriver(node({ driverConfig: { storage: "x" } }))).toThrow(/pveNode/);
  });

  it("creates a VM: clone, configure cloud-init, resize, start — waiting for each task", async () => {
    const { ref } = await new ProxmoxDriver(node()).createVm(spec);
    expect(ref).toBe("105");
    const steps = calls
      .filter((c) => !c.path.includes("/tasks/"))
      .map((c) => `${c.method} ${c.path}`);
    expect(steps).toEqual([
      "GET /cluster/nextid",
      "POST /nodes/pve1/qemu/9000/clone",
      "GET /nodes/pve1/qemu/105/config",
      "POST /nodes/pve1/qemu/105/config",
      "PUT /nodes/pve1/qemu/105/resize",
      "GET /nodes/pve1/qemu/105/status/current",
      "POST /nodes/pve1/qemu/105/status/start",
    ]);
    // Each asynchronous step is followed by polling its task until it stops.
    expect(calls.filter((c) => c.path.includes("/tasks/")).length).toBe(2);

    const clone = calls.find((c) => c.path.endsWith("/clone"))!.form;
    expect(Object.fromEntries(clone)).toMatchObject({
      newid: "105",
      name: "web-1",
      full: "1",
      storage: "local-zfs",
    });

    const cfg = calls.find((c) => c.method === "POST" && c.path.endsWith("/config"))!.form;
    expect(cfg.get("cores")).toBe("2");
    expect(cfg.get("memory")).toBe("4096");
    // The balloon device for usage figures, never ballooning: its minimum is the whole memory.
    expect(cfg.get("balloon")).toBe("4096");
    expect(cfg.get("cpuunits")).toBe("1024");
    // The clone's MAC is kept: a NIC without one gets a new MAC on every config write.
    expect(cfg.get("net0")).toBe("virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,firewall=1");
    expect(cfg.get("ipconfig0")).toBe("ip=203.0.113.10/24,gw=203.0.113.1");
    expect(cfg.get("cipassword")).toBe("S3cret+Pass/word=");
    // Proxmox wants the key list URL-encoded inside the form value.
    expect(decodeURIComponent(cfg.get("sshkeys")!)).toBe(spec.sshKeys.join("\n"));
    expect(cfg.get("ciuser")).toBe("root");
    // No full package upgrade at first boot: templates carry the updates already.
    expect(cfg.get("ciupgrade")).toBe("0");
    expect(calls.find((c) => c.path.endsWith("/resize"))!.form.get("size")).toBe("60G");
  });

  it("gives dedicated plans the highest CPU weight", async () => {
    await new ProxmoxDriver(node()).createVm({ ...spec, dedicated: true });
    expect(
      calls.find((c) => c.method === "POST" && c.path.endsWith("/config"))!.form.get("cpuunits"),
    ).toBe("4096");
  });

  it("surfaces a failed hypervisor task as a retryable error", async () => {
    failTask = "qmclone";
    const err = await new ProxmoxDriver(node()).createVm(spec).catch((e) => e);
    expect(err).toBeInstanceOf(DriverError);
    expect(err.message).toMatch(/storage full/);
    expect(err.retryable).toBe(true);
  });

  it("marks a rejected request (4xx) as not retryable", async () => {
    rejectPath = /\/clone$/;
    const err = await new ProxmoxDriver(node()).createVm(spec).catch((e) => e);
    expect(err).toBeInstanceOf(DriverError);
    expect(err.retryable).toBe(false);
  });

  it("refuses an image with no template mapped, without calling the hypervisor", async () => {
    const err = await new ProxmoxDriver(node())
      .createVm({ ...spec, templateRef: "simulated" })
      .catch((e) => e);
    expect(err.retryable).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("reports a connection failure as retryable", async () => {
    const err = await new ProxmoxDriver(node({ apiUrl: "http://127.0.0.1:1" }))
      .discover()
      .catch((e) => e);
    expect(err).toBeInstanceOf(DriverError);
    expect(err.retryable).toBe(true);
  });

  it("powers a VM off and on, and reads its usage including guest disk", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    expect((await d.vmUsage(ref)).state).toBe("running");
    const u = await d.vmUsage(ref);
    expect(u).toMatchObject({
      cpuPct: 42,
      ramPct: 50,
      diskPct: 25,
      netInKbps: 1000,
      netOutKbps: 2000,
    });
    await d.stopVm(ref);
    expect(
      calls.some((c) => c.path.endsWith("/status/shutdown") && c.form.get("forceStop") === "1"),
    ).toBe(true);
    expect((await d.vmUsage(ref)).state).toBe("stopped");
    await d.startVm(ref);
    await d.stopVm(ref, true);
    expect(calls.some((c) => c.path.endsWith("/status/stop"))).toBe(true);
  });

  it("reads memory from the guest's balloon driver when it reports, else the host's view", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    // No balloon figures (a VM built before the device, or its driver not loaded yet): host view.
    expect((await d.vmUsage(ref)).ramPct).toBe(50);
    // Figures from a Windows Server 2022 guest on Proxmox VE 9.2 (Task Manager showed ~48% in use).
    balloonStats.set(Number(ref), { total_mem: 2146893824, free_mem: 1125470208 });
    expect((await d.vmUsage(ref)).ramPct).toBe(47.6);
  });

  it("replaces firewall rules in order and only then sets default-deny", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    const rules = [
      {
        direction: "in" as const,
        action: "accept" as const,
        protocol: "tcp" as const,
        portRange: "22",
        sourceCidr: "0.0.0.0/0",
        note: "SSH",
      },
      {
        direction: "in" as const,
        action: "accept" as const,
        protocol: "tcp" as const,
        portRange: "5432",
        sourceCidr: "198.51.100.7/32",
        note: "DB",
      },
      {
        direction: "in" as const,
        action: "accept" as const,
        protocol: "icmp" as const,
        portRange: "",
        sourceCidr: "0.0.0.0/0",
        note: "Ping",
      },
    ];
    await d.applyFirewall(ref, true, rules, ["203.0.113.10"], spec.instanceId);
    ruleCounts = [];
    await d.applyFirewall(ref, true, rules, ["203.0.113.10"], spec.instanceId); // idempotent: old rules replaced
    // New rules go in before the old ones come out: the list is never empty mid-way.
    expect(Math.min(...ruleCounts)).toBeGreaterThanOrEqual(rules.length);
    const vm = vms.get(105)!;
    // INRENT's port 25 block sits above the customer's rules, which keep their order.
    expect(vm.rules.map((r) => r.comment)).toEqual([
      ProxmoxDriver.SMTP_BLOCK_COMMENT,
      "SSH",
      "DB",
      "Ping",
    ]);
    expect(vm.rules[2]).toMatchObject({
      type: "in",
      action: "ACCEPT",
      proto: "tcp",
      dport: "5432",
      source: "198.51.100.7/32",
    });
    expect(vm.rules[3]?.dport).toBeUndefined();
    const options = calls.filter((c) => c.path.endsWith("/firewall/options"));
    expect(Object.fromEntries(options.at(-1)!.form)).toEqual({
      enable: "1",
      ipfilter: "1",
      macfilter: "1",
      policy_in: "DROP",
      policy_out: "ACCEPT",
    });
    const lastPost = calls
      .map((c, i) => (c.path.endsWith("/firewall/rules") && c.method === "POST" ? i : -1))
      .filter((i) => i >= 0)
      .at(-1)!;
    expect(calls.findIndex((c) => c.path.endsWith("/firewall/options"))).toBeGreaterThan(-1);
    expect(calls.lastIndexOf(options.at(-1)!)).toBeGreaterThan(lastPost);
  });

  it("blocks outbound SMTP above the customer's rules unless the organization may send mail", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    const vm = vms.get(Number(ref))!;
    const ssh = {
      direction: "in" as const,
      action: "accept" as const,
      protocol: "tcp" as const,
      portRange: "22",
      sourceCidr: "0.0.0.0/0",
      note: "SSH",
    };
    const smtpBlock = {
      type: "out",
      action: "DROP",
      enable: "1",
      proto: "tcp",
      dport: "25",
      log: "info",
      comment: ProxmoxDriver.SMTP_BLOCK_COMMENT,
    };
    const blocks = () => vm.rules.filter((r) => r.type === "out" && r.dport === "25");

    // Default (no policy given) and an explicit block: the same single rule at the top.
    await d.applyFirewall(ref, true, [ssh], ["203.0.113.10"], spec.instanceId);
    expect(vm.rules[0]).toEqual({ ...smtpBlock, pos: "0" });
    await d.applyFirewall(ref, true, [ssh], ["203.0.113.10"], spec.instanceId, {
      allowOutboundSmtp: false,
    });
    expect(vm.rules.map((r) => r.comment)).toEqual([ProxmoxDriver.SMTP_BLOCK_COMMENT, "SSH"]);

    // Still enforced when the customer turns their firewall off (accept-all inbound).
    await d.applyFirewall(ref, false, [], ["203.0.113.10"], spec.instanceId);
    expect(blocks()).toHaveLength(1);
    expect(vm.rules).toHaveLength(1);
    expect(vm.options).toMatchObject({ enable: "1", policy_in: "ACCEPT", policy_out: "ACCEPT" });

    // Switching the block on keeps the rule list from ever losing it once it is in: while the old
    // rules are removed, the new block is already at the top.
    await d.applyFirewall(ref, true, [ssh], ["203.0.113.10"], spec.instanceId, {
      allowOutboundSmtp: true,
    });
    expect(blocks()).toHaveLength(0);
    expect(vm.rules.map((r) => r.comment)).toEqual(["SSH"]);
    calls = [];
    await d.applyFirewall(ref, true, [ssh], ["203.0.113.10"], spec.instanceId, {
      allowOutboundSmtp: false,
    });
    const posts = calls.filter((c) => c.path.endsWith("/firewall/rules") && c.method === "POST");
    expect(Object.fromEntries(posts[0]!.form)).toMatchObject({ type: "out", dport: "25", pos: "0" });
    expect(posts[1]!.form.get("pos")).toBe("1"); // the customer's rules go in under the block
    const firstDelete = calls.findIndex((c) => c.method === "DELETE");
    expect(firstDelete).toBeGreaterThan(calls.indexOf(posts.at(-1)!));
    expect(vm.rules.map((r) => r.comment)).toEqual([ProxmoxDriver.SMTP_BLOCK_COMMENT, "SSH"]);
    expect(blocks()).toHaveLength(1);
  });

  it("locks each VM to its own addresses, and keeps that when the customer turns rules off", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    const vm = vms.get(Number(ref))!;
    await d.applyFirewall(ref, true, [], ["203.0.113.10", "203.0.113.11"], spec.instanceId);
    expect(vm.ipsets.get("ipfilter-net0")).toEqual(["203.0.113.10", "203.0.113.11"]);
    expect(vm.options).toMatchObject({ enable: "1", ipfilter: "1", macfilter: "1" });

    // An address taken away is removed from the set; a stored "/32" counts as the bare address.
    vm.ipsets.set("ipfilter-net0", ["203.0.113.10/32", "203.0.113.11"]);
    await d.applyFirewall(ref, false, [], ["203.0.113.10"], spec.instanceId);
    expect(vm.ipsets.get("ipfilter-net0")).toEqual(["203.0.113.10/32"]);
    // "Firewall off" accepts all inbound but never disables the VM firewall (and anti-spoofing).
    expect(vm.options).toEqual({
      enable: "1",
      ipfilter: "1",
      macfilter: "1",
      policy_in: "ACCEPT",
      policy_out: "ACCEPT",
    });
    expect(calls.some((c) => c.path.endsWith("/firewall/options") && c.form.get("enable") === "0")).toBe(
      false,
    );
  });

  it("finds a VM an earlier attempt cloned but never recorded, by name and instance marker", async () => {
    const d = new ProxmoxDriver(node());
    await d.cloneVm(spec);
    expect(await d.findVm(spec.instanceId, spec.hostname)).toBe("105");
    // Same hostname in another workspace, different instance: not ours.
    expect(await d.findVm("7a1b2c3d-0000-4000-8000-0000000000ff", spec.hostname)).toBeNull();
    expect(await d.findVm(spec.instanceId, "other-host")).toBeNull();
    expect(vms.get(105)!.config.description).toBe(`inrent:${spec.instanceId}`);
  });

  it("asks for another VM id when the one it was given was taken first", async () => {
    const d = new ProxmoxDriver(node());
    await d.cloneVm({ ...spec, instanceId: "7a1b2c3d-0000-4000-8000-0000000000aa" }); // takes 105
    nextIds = [105, 106];
    const { ref } = await d.cloneVm(spec);
    expect(ref).toBe("106");
    expect(vms.get(106)!.config.description).toBe(`inrent:${spec.instanceId}`);
  });

  it("clones without starting, so the firewall can be pushed before the VM sends a packet", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.cloneVm(spec);
    await d.configureVm(ref, spec);
    expect(vms.get(Number(ref))!.status).toBe("stopped");
    expect(calls.some((c) => c.path.endsWith("/status/start"))).toBe(false);
  });

  it("does not start a VM that is already running", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    calls = [];
    await d.startVm(ref);
    expect(calls.some((c) => c.path.endsWith("/status/start"))).toBe(false);
  });

  it("restores a backup and leaves the VM off for the caller to secure and start", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    calls = [];
    await d.restoreBackup(ref, "backups:backup/vzdump-qemu-105-2026_11_21.vma.zst");
    const restore = calls.find((c) => c.method === "POST" && c.path === "/nodes/pve1/qemu")!;
    expect(restore.form.get("force")).toBe("1");
    expect(calls.some((c) => c.path.endsWith("/status/start"))).toBe(false);
  });

  it("puts the balloon minimum back to memory when a restore brings back an older configuration", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    // A backup taken before INRENT used the balloon device.
    restoredConfig = { memory: "2048", balloon: "0" };
    await d.restoreBackup(ref, "backups:backup/vzdump-qemu-105-2026_11_21.vma.zst");
    expect(vms.get(Number(ref))!.config).toMatchObject({ memory: "2048", balloon: "2048" });
    // Still off: the caller re-applies the firewall before starting it.
    expect(vms.get(Number(ref))!.status).toBe("stopped");

    // A snapshot rollback does the same (pending on the running VM until its next stop and start).
    const snap = await d.createSnapshot(ref, "old");
    restoredConfig = { memory: "4096", balloon: "0" };
    await d.restoreSnapshot(ref, snap.ref);
    expect(vms.get(Number(ref))!.config).toMatchObject({ memory: "4096", balloon: "4096" });

    // A configuration that already has it is not written again.
    restoredConfig = { memory: "4096", balloon: "4096" };
    calls = [];
    await d.restoreBackup(ref, "backups:backup/vzdump-qemu-105-2026_12_01.vma.zst");
    expect(calls.some((c) => c.method === "POST" && c.path.endsWith("/config"))).toBe(false);
  });

  it("does not fail a restore when the balloon minimum cannot be written", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    restoredConfig = { memory: "2048", balloon: "0" };
    rejectPath = new RegExp(`/qemu/${ref}/config$`);
    await expect(
      d.restoreBackup(ref, "backups:backup/vzdump-qemu-105-2026_11_21.vma.zst"),
    ).resolves.toBeUndefined();
  });

  it("takes, rolls back to and deletes snapshots with safe names", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    const snap = await d.createSnapshot(ref, "Before Upgrade!");
    expect(snap.ref).toBe("sbefore_upgrade_");
    await d.restoreSnapshot(ref, snap.ref);
    await d.deleteSnapshot(ref, snap.ref);
    expect(vms.get(105)!.snapshots).toEqual([]);
  });

  it("rolls back without starting when asked, so the caller can fix the boot media first", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    const snap = await d.createSnapshot(ref, "before");
    calls = [];
    await d.restoreSnapshot(ref, snap.ref, { start: false });
    const rollback = calls.find((c) => c.path.endsWith("/rollback"))!;
    expect(rollback.form.has("start")).toBe(false);
    expect(calls.some((c) => c.path.endsWith("/status/current") || c.path.endsWith("/status/start"))).toBe(false);
    // The default still starts it as part of the rollback.
    calls = [];
    await d.restoreSnapshot(ref, snap.ref);
    expect(calls.find((c) => c.path.endsWith("/rollback"))!.form.get("start")).toBe("1");
  });

  it("backs up with vzdump and finds the archive", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    const b = await d.createBackup(ref);
    expect(b).toEqual({ ref: "backups:backup/vzdump-qemu-105-2026_11_21.vma.zst", sizeGb: 3 });
    expect(Object.fromEntries(calls.find((c) => c.path.endsWith("/vzdump"))!.form)).toMatchObject({
      vmid: "105",
      storage: "backups",
      mode: "snapshot",
      compress: "zstd",
    });
  });

  it("deletes a running VM by stopping it first, and treats an already-deleted VM as done", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    await d.deleteVm(ref, spec.instanceId);
    expect(vms.has(105)).toBe(false);
    const del = calls.find((c) => c.method === "DELETE" && c.path === "/nodes/pve1/qemu/105")!;
    expect(del.query.get("purge")).toBe("1");
    await expect(d.deleteVm(ref, spec.instanceId)).resolves.toBeUndefined();
  });

  it("resizes CPU and memory, and only grows the disk", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    calls = [];
    await d.resizeVm(ref, { vcpu: 4, ramMb: 8192, diskGb: 40 });
    expect(calls.some((c) => c.path.endsWith("/resize"))).toBe(false);
    await d.resizeVm(ref, { vcpu: 4, ramMb: 8192, diskGb: 120 });
    expect(
      calls
        .filter((c) => c.path.endsWith("/resize"))
        .at(-1)!
        .form.get("size"),
    ).toBe("120G");
  });

  it("opens a graphical console with a generated one-time VNC password", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    calls = [];
    const vnc = await d.vncConsole(ref);
    const proxy = calls.find((c) => c.path.endsWith("/vncproxy"))!;
    expect(proxy.form.get("websocket")).toBe("1");
    expect(proxy.form.get("generate-password")).toBe("1");
    expect(vnc).toEqual({
      kind: "proxmox-vnc",
      url: `${base.replace("http:", "ws:")}/api2/json/nodes/pve1/qemu/${ref}/vncwebsocket?port=5901&vncticket=PVEVNC%3AABC`,
      headers: { authorization: `PVEAPIToken=${TOKEN}` },
      tlsFingerprint: undefined,
      password: "Xy7!kQ2z",
    });
  });

  it("opens a text console that can tell when the VM was restarted underneath it", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    calls = [];
    const sc = await d.serialConsole(ref);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET /nodes/pve1/qemu/${ref}/status/current`,
      `POST /nodes/pve1/qemu/${ref}/termproxy`,
    ]);
    expect(calls.at(-1)!.form.get("serial")).toBe("serial0");
    if (sc.kind !== "proxmox-termproxy") throw new Error("expected a termproxy console");
    expect(sc.url).toBe(`${base.replace("http:", "ws:")}/api2/json/nodes/pve1/qemu/${ref}/vncwebsocket?port=5900&vncticket=PVEVNC%3ATERM`);
    expect(await sc.sameVm!()).toBe(true);
    // A restart from Proxmox: the VM runs again, but in a new QEMU process.
    qemuPid = 5151;
    expect(await sc.sameVm!()).toBe(false);
    qemuPid = 4242;
    expect(await sc.sameVm!()).toBe(true);
    // Shut down.
    await d.stopVm(ref);
    expect(await sc.sameVm!()).toBe(false);
  });

  it("sets a user's password through the guest agent", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    await d.setPassword(ref, "root", "N3w-Pass+word");
    expect(passwords.get(`${ref}:root`)).toBe("N3w-Pass+word");
    const call = calls.find((c) => c.path.endsWith("/agent/set-user-password"))!;
    expect(call.method).toBe("POST");
    expect(call.form.get("username")).toBe("root");
  });

  it("retries when the guest agent does not answer yet, as right after a start or restart", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    noAgent.add(Number(ref));
    const err = await d.setPassword(ref, "root", "N3w-Pass+word").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DriverError);
    expect((err as DriverError).retryable).toBe(true);
    expect((err as DriverError).message).toMatch(/did not answer/);
    expect((err as DriverError).message).toMatch(/just started/);
    // Not a reason to wipe the disk: a booting server is the common case.
    expect((err as DriverError).message).not.toMatch(/reinstall/i);
    expect((err as DriverError).message).not.toContain("N3w-Pass+word");
    // Once the system has booted, the same call works.
    noAgent.delete(Number(ref));
    await d.setPassword(ref, "root", "N3w-Pass+word");
    expect(passwords.get(`${ref}:root`)).toBe("N3w-Pass+word");
  });

  it("explains, without retrying, that a server with no guest agent device cannot have its password reset", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    agentOff.add(Number(ref));
    const err = await d.setPassword(ref, "root", "N3w-Pass+word").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DriverError);
    expect((err as DriverError).retryable).toBe(false);
    expect((err as DriverError).message).toMatch(/no QEMU guest agent/);
    expect((err as DriverError).message).toMatch(/passwd/);
    expect((err as DriverError).message).not.toContain("N3w-Pass+word");
  });

  it("keeps the NIC's MAC address when configure is repeated, so the guest keeps its network", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.cloneVm(spec);
    await d.configureVm(ref, spec);
    await d.configureVm(ref, spec); // a retried build
    const posted = calls
      .filter((c) => c.method === "POST" && c.path === `/nodes/pve1/qemu/${ref}/config`)
      .map((c) => c.form.get("net0"));
    expect(posted).toHaveLength(2);
    for (const net0 of posted) expect(net0).toMatch(/^virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,firewall=1$/);
    expect(vms.get(Number(ref))!.config.net0).toContain("virtio=BC:24:11:AA:BB:CC");
  });

  it("reports whether a VM is running", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.cloneVm(spec);
    expect(await d.vmRunning(ref)).toBe(false);
    await d.startVm(ref);
    expect(await d.vmRunning(ref)).toBe(true);
  });

  it("never deletes a VM whose id now belongs to another server", async () => {
    const d = new ProxmoxDriver(node());
    // The id this server's VM had was freed and handed to another customer's clone.
    const { ref } = await d.createVm({ ...spec, instanceId: "7a1b2c3d-0000-4000-8000-0000000000bb" });
    calls = [];
    await d.deleteVm(ref, spec.instanceId);
    expect(vms.has(Number(ref))).toBe(true);
    expect(vms.get(Number(ref))!.status).toBe("running");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(calls.some((c) => /\/status\/(stop|shutdown)$/.test(c.path))).toBe(false);
  });

  it("refuses to push a firewall to another server's VM, or an empty address list", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.cloneVm({ ...spec, instanceId: "7a1b2c3d-0000-4000-8000-0000000000bb" });
    calls = [];
    const foreign = await d
      .applyFirewall(ref, true, [], ["203.0.113.10"], spec.instanceId)
      .catch((e: unknown) => e);
    expect(foreign).toBeInstanceOf(DriverError);
    expect((foreign as DriverError).retryable).toBe(false);
    // An empty ipfilter-net0 set would cut the VM off: refused before anything is sent.
    const empty = await d
      .applyFirewall(ref, true, [], [], "7a1b2c3d-0000-4000-8000-0000000000bb")
      .catch((e: unknown) => e);
    expect(empty).toBeInstanceOf(DriverError);
    expect((empty as DriverError).retryable).toBe(false);
    expect(calls.some((c) => c.path.includes("/firewall"))).toBe(false);
    expect(vms.get(Number(ref))!.ipsets.size).toBe(0);
  });

  it("does nothing when asked to stop a VM that is already off or gone", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.cloneVm(spec);
    await d.stopVm(ref, true);
    await expect(d.stopVm("999", true)).resolves.toBeUndefined();
    expect(calls.some((c) => /\/status\/(stop|shutdown)$/.test(c.path))).toBe(false);
  });

  it("grows the disk before changing CPU and memory, and reports the size the VM has", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    calls = [];
    expect(await d.resizeVm(ref, { vcpu: 4, ramMb: 8192, diskGb: 120 })).toEqual({
      vcpu: 4,
      ramMb: 8192,
      diskGb: 120,
    });
    const resize = calls.findIndex((c) => c.path.endsWith("/resize"));
    const config = calls.findIndex((c) => c.method === "POST" && c.path.endsWith("/config"));
    expect(resize).toBeGreaterThan(-1);
    expect(config).toBeGreaterThan(resize);
    // A disk step that fails leaves CPU and memory as they were.
    rejectPath = /\/resize$/;
    await expect(d.resizeVm(ref, { vcpu: 8, ramMb: 16384, diskGb: 240 })).rejects.toThrow(DriverError);
    expect(vms.get(Number(ref))!.config).toMatchObject({ cores: "4", memory: "8192" });
    // Disks never shrink: asking for less reports the larger disk the VM still has.
    rejectPath = null;
    expect(await d.resizeVm(ref, { vcpu: 2, ramMb: 4096, diskGb: 60 })).toEqual({
      vcpu: 2,
      ramMb: 4096,
      diskGb: 120,
    });
  });

  it("adopts a backup an earlier attempt made, waiting for one still running", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    const running = upid("vzdump", ref);
    activeTasks = [{ upid: running, type: "vzdump" }];
    calls = [];
    // The fake archive was made at ctime 1763700000.
    const found = await d.findBackup(ref, new Date(1763700000 * 1000 - 60_000));
    expect(found).toEqual({ ref: "backups:backup/vzdump-qemu-105-2026_11_21.vma.zst", sizeGb: 3 });
    const list = calls.find((c) => c.path === "/nodes/pve1/tasks")!;
    expect(list.query.get("vmid")).toBe(ref);
    expect(list.query.get("source")).toBe("active");
    expect(calls.some((c) => c.path.includes(encodeURIComponent(running)))).toBe(true);
    expect(calls.some((c) => c.path.endsWith("/vzdump"))).toBe(false);
    // An archive older than the backup that was asked for is not this one.
    activeTasks = [];
    expect(await d.findBackup(ref, new Date(1763700000 * 1000 + 3_600_000))).toBeNull();
  });

  it("reports a backup storage on the host's own disks", async () => {
    backupStorage = { storage: "backups", type: "dir", content: "backup" };
    expect((await new ProxmoxDriver(node()).discover()).backupStorage).toEqual({
      type: "dir",
      shared: false,
    });
    backupStorage = { storage: "backups", type: "nfs", shared: 1 };
    expect((await new ProxmoxDriver(node()).discover()).backupStorage).toEqual({
      type: "nfs",
      shared: true,
    });
  });

  it("measures the VM disk storage and the backup storage (storage levels)", async () => {
    backupStorage = {
      storage: "backups",
      type: "dir",
      content: "backup",
      total: 1117 * 1024 ** 3,
      used: 300 * 1024 ** 3,
    };
    expect(await new ProxmoxDriver(node()).usage()).toEqual({
      cpuPct: 25,
      ramUsedMb: 100 * 1024,
      diskUsedGb: 800,
      diskTotalGb: 3500,
      backup: { usedGb: 300, totalGb: 1117 },
      load1: 3.1,
    });
    // A backup storage Proxmox gives no figures for (or cannot read) is unknown, never a failure.
    backupStorage = { storage: "backups", type: "pbs" };
    expect((await new ProxmoxDriver(node()).usage()).backup).toBeNull();
    rejectPath = /storage\/backups\/status/;
    const u = await new ProxmoxDriver(node()).usage();
    expect(u.backup).toBeNull();
    expect(u.diskUsedGb).toBe(800);
  });

  it("describes the VM disk storage on discovery, to prove a new one before it is saved", async () => {
    // Point the VM disks at the storage the fake answers for "backups".
    const onPool = node({ driverConfig: { ...node().driverConfig, storage: "backups", backupStorage: "local" } });
    backupStorage = {
      storage: "backups",
      type: "lvmthin",
      active: 1,
      content: "images,rootdir",
      total: 894 * 1024 ** 3,
      used: 0,
    };
    const info = await new ProxmoxDriver(onPool).discover();
    expect(info.diskGb).toBe(894);
    expect(info.vmStorage).toEqual({ type: "lvmthin", active: true, content: ["images", "rootdir"] });
    backupStorage = { ...backupStorage, active: 0 };
    expect((await new ProxmoxDriver(onPool).discover()).vmStorage?.active).toBe(false);
    // A storage the node does not have fails discovery.
    rejectPath = /storage\/backups\/status/;
    await expect(new ProxmoxDriver(onPool).discover()).rejects.toThrow(DriverError);
  });
  it("applies the plan's disk and network limits on configure, keeping the NIC's MAC", async () => {
    const d = new ProxmoxDriver(node({ driverConfig: { ...node().driverConfig, rateMbps: 200 } }));
    const { ref } = await d.cloneVm(spec);
    await d.configureVm(ref, {
      ...spec,
      limits: { diskReadIops: 3000, diskWriteIops: 1500, diskReadMBps: 200, diskWriteMBps: null, netRateMbps: 1000 },
    });
    const config = vms.get(Number(ref))!.config;
    // 1,000 Mbit/s = 125 MB/s, the plan's rate over the node's own 200 Mbit/s.
    expect(config.net0).toBe("virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,firewall=1,rate=125");
    expect(config.scsi0).toMatch(/^local-zfs:vm-\d+-disk-0,size=60G,iops_rd=3000,iops_wr=1500,mbps_rd=200$/);
    // Without plan limits the node's rate applies, and throttles come off.
    await d.configureVm(ref, {
      ...spec,
      limits: { diskReadIops: null, diskWriteIops: null, diskReadMBps: null, diskWriteMBps: null, netRateMbps: null },
    });
    expect(vms.get(Number(ref))!.config.net0).toBe("virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,firewall=1,rate=25");
    expect(vms.get(Number(ref))!.config.scsi0).toMatch(/^local-zfs:vm-\d+-disk-0,size=60G$/);
  });

  it("replaces only the throttles on the disk line, keeping the volume and its other options", () => {
    const none = { diskReadIops: null, diskWriteIops: null, diskReadMBps: null, diskWriteMBps: null, netRateMbps: null };
    expect(
      ProxmoxDriver.diskLine("local-zfs:vm-105-disk-0,discard=on,iops_rd=100,size=60G,ssd=1", {
        ...none,
        diskWriteIops: 800,
      }),
    ).toBe("local-zfs:vm-105-disk-0,discard=on,size=60G,ssd=1,iops_wr=800");
    expect(ProxmoxDriver.diskLine("local-zfs:vm-105-disk-0,size=60G,mbps_wr=50", none)).toBe(
      "local-zfs:vm-105-disk-0,size=60G",
    );
  });

  it("applies the new plan's limits on resize, and leaves them alone when none are given", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    calls = [];
    await d.resizeVm(ref, { vcpu: 4, ramMb: 8192, diskGb: 60 });
    const plain = calls.filter((c) => c.method === "POST" && c.path.endsWith("/config")).at(-1)!;
    expect(plain.form.has("net0")).toBe(false);
    expect(plain.form.has("scsi0")).toBe(false);
    await d.resizeVm(
      ref,
      { vcpu: 4, ramMb: 8192, diskGb: 120 },
      { diskReadIops: 6000, diskWriteIops: 3000, diskReadMBps: null, diskWriteMBps: null, netRateMbps: 2000 },
    );
    const config = vms.get(Number(ref))!.config;
    expect(config.net0).toBe("virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,firewall=1,rate=250");
    // The throttles sit on the grown disk.
    expect(config.scsi0).toMatch(/size=120G,iops_rd=6000,iops_wr=3000$/);
    expect(config.cores).toBe("4");
  });

  it("keeps the balloon minimum equal to memory on resize, also for a VM built without the device", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    // A server built before INRENT used the balloon device.
    vms.get(Number(ref))!.config.balloon = "0";
    await d.resizeVm(ref, { vcpu: 4, ramMb: 8192, diskGb: 60 });
    expect(vms.get(Number(ref))!.config).toMatchObject({ memory: "8192", balloon: "8192" });
    await d.resizeVm(ref, { vcpu: 2, ramMb: 2048, diskGb: 60 });
    expect(vms.get(Number(ref))!.config).toMatchObject({ memory: "2048", balloon: "2048" });
  });

  it("reads lifetime network bytes in one listing, and changes only the network speed of a VM", async () => {
    const d = new ProxmoxDriver(node());
    nextIds = [105, 106];
    const a = await d.createVm(spec);
    const b = await d.createVm({ ...spec, instanceId: "7a1b2c3d-0000-4000-8000-000000000002", hostname: "web-2" });
    await d.startVm(a.ref);
    await d.stopVm(b.ref);
    netCounters.set(Number(a.ref), { netin: 5_000_000_000, netout: 7_000_000_000 });
    const traffic = await d.vmTraffic();
    expect(traffic.get(a.ref)).toEqual({ inBytes: 5_000_000_000n, outBytes: 7_000_000_000n });
    expect(traffic.has(b.ref)).toBe(false);

    const config = vms.get(Number(a.ref))!.config;
    const before = { ...config };
    await d.setNetRate(a.ref, spec.instanceId, 200);
    expect(config.net0).toBe(`${before.net0},rate=25`);
    await d.setNetRate(a.ref, spec.instanceId, 10);
    expect(config.net0).toBe(`${before.net0},rate=1.3`);
    expect({ ...config, net0: before.net0 }).toEqual(before);
    // Already at that speed: nothing is written.
    calls = [];
    await d.setNetRate(a.ref, spec.instanceId, 10);
    expect(calls.some((c) => c.method !== "GET")).toBe(false);
    // Another customer's VM is never touched.
    await expect(d.setNetRate(a.ref, "7a1b2c3d-0000-4000-8000-000000000099", 200)).rejects.toThrow();
    expect(config.net0).toContain("rate=1.3");
    await d.setNetRate(a.ref, spec.instanceId, null);
    expect(config.net0).toBe(before.net0);
  });

  it("reads the usage of every VM on a node with one listing, rating traffic between passes", async () => {
    const d = new ProxmoxDriver(node());
    nextIds = [105, 106];
    const a = await d.createVm(spec);
    const b = await d.createVm({ ...spec, instanceId: "7a1b2c3d-0000-4000-8000-000000000002", hostname: "web-2" });
    await d.stopVm(b.ref);
    const size = { vcpu: 2, ramMb: 4096, diskGb: 60 };
    const vmsAsked = [
      { ref: a.ref, size },
      { ref: b.ref, size },
      { ref: "999", size },
    ];
    netCounters.set(Number(a.ref), { netin: 1_000_000, netout: 2_000_000 });
    calls = [];
    const first = await d.vmUsageAll(vmsAsked);
    // No rate yet for the running VM; the stopped and the missing one are reported as such.
    expect(first.has(a.ref)).toBe(false);
    expect(first.get(b.ref)?.state).toBe("stopped");
    expect(first.get("999")?.state).toBe("unknown");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /nodes/pve1/qemu"]);
    // full=1, or the listing has no balloon figures (its mem is then the host's view).
    expect(calls[0]!.query.get("full")).toBe("1");

    await new Promise((r) => setTimeout(r, 50));
    netCounters.set(Number(a.ref), { netin: 1_000_000 + 125_000, netout: 2_000_000 + 250_000 });
    calls = [];
    const second = await d.vmUsageAll(vmsAsked);
    const u = second.get(a.ref)!;
    expect(u).toMatchObject({ state: "running", cpuPct: 42, ramPct: 50, diskPct: 25 });
    expect(u.netInKbps).toBeGreaterThan(0);
    expect(u.netOutKbps).toBeCloseTo(u.netInKbps * 2, 0);
    // One listing, plus one guest-agent read for the disk (cached for the next passes).
    expect(calls.map((c) => c.path)).toEqual(["/nodes/pve1/qemu", `/nodes/pve1/qemu/${a.ref}/agent/get-fsinfo`]);
    calls = [];
    await d.vmUsageAll(vmsAsked);
    expect(calls.map((c) => c.path)).toEqual(["/nodes/pve1/qemu"]);
    // Once the guest's balloon driver reports, its own figure is used (Ubuntu 24.04 on PVE 9.2).
    balloonStats.set(Number(a.ref), { total_mem: 2063544320, free_mem: 1669902336 });
    // A pass in the same millisecond as the previous one has no rate and leaves the VM out.
    await new Promise((r) => setTimeout(r, 20));
    expect((await d.vmUsageAll(vmsAsked)).get(a.ref)?.ramPct).toBe(19.1);
  });

  // ── Windows ───────────────────────────────────────────────────────────────

  const windowsSpec: VmSpec = {
    ...spec,
    hostname: "win-1",
    templateRef: "9010",
    os: "windows",
    user: "Administrator",
    rootPassword: "Kq7!vR2-mXp9=Lw4sT8a",
  };

  it("configures a Windows server for Cloudbase-Init: Administrator, configdrive2, no SSH keys", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(windowsSpec);
    const cfg = calls.find((c) => c.method === "POST" && c.path === `/nodes/pve1/qemu/${ref}/config`)!.form;
    expect(cfg.get("ciuser")).toBe("Administrator");
    expect(cfg.get("cipassword")).toBe(windowsSpec.rootPassword);
    expect(cfg.get("citype")).toBe("configdrive2");
    expect(cfg.get("ostype")).toBe("win11");
    expect(cfg.has("sshkeys")).toBe(false);
    expect(cfg.get("ipconfig0")).toBe("ip=203.0.113.10/24,gw=203.0.113.1");
    expect(cfg.get("nameserver")).toBe("1.1.1.1 8.8.8.8");
    // No serial port is added: Windows uses the Screen console.
    expect(cfg.has("serial0")).toBe(false);
    // The same NIC (MAC kept), firewall flag, memory and CPU handling as Linux.
    expect(cfg.get("net0")).toBe("virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,firewall=1");
    expect(cfg.get("memory")).toBe("4096");
    expect(cfg.get("balloon")).toBe("4096");
    expect(cfg.get("cpuunits")).toBe("1024");
    expect(calls.find((c) => c.path.endsWith("/resize"))!.form.get("size")).toBe("60G");
  });

  it("builds the same form for Linux as before: root, keys, no Windows options", () => {
    const form = ProxmoxDriver.configForm({}, spec, "virtio,bridge=vmbr0,firewall=1", "9.9.9.9");
    expect(form.ciuser).toBe("root");
    expect(form.citype).toBeUndefined();
    expect(form.ostype).toBeUndefined();
    expect(decodeURIComponent(String(form.sshkeys))).toBe(spec.sshKeys.join("\n"));
    // A spec that names Windows drops the keys even if some were passed.
    const win = ProxmoxDriver.configForm({}, { ...spec, os: "windows" }, "virtio,bridge=vmbr0,firewall=1", "9.9.9.9");
    expect(win.sshkeys).toBeUndefined();
    expect(win.ciuser).toBe("Administrator");
  });

  it("applies the same anti-spoofing and SMTP block to a Windows server's VM", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(windowsSpec);
    await d.applyFirewall(
      ref,
      true,
      [{ direction: "in", action: "accept", protocol: "tcp", portRange: "3389", sourceCidr: "0.0.0.0/0", note: "RDP" }],
      ["203.0.113.10"],
      windowsSpec.instanceId,
    );
    const vm = vms.get(Number(ref))!;
    expect(vm.rules[0]).toMatchObject({ type: "out", action: "DROP", proto: "tcp", dport: "25" });
    expect(vm.rules[1]).toMatchObject({ type: "in", action: "ACCEPT", proto: "tcp", dport: "3389" });
    expect(vm.ipsets.get(ProxmoxDriver.IPFILTER_SET)).toEqual(["203.0.113.10"]);
    expect(vm.options).toMatchObject({ enable: "1", ipfilter: "1", macfilter: "1", policy_in: "DROP" });
  });

  it("reports Windows setup as complete only once the guest agent reads Cloudbase-Init's marker", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(windowsSpec);
    noAgent.add(Number(ref));
    expect(await d.guestSetupState(ref, new Date(), "windows")).toBe("pending");
    noAgent.delete(Number(ref));
    expect(await d.guestSetupState(ref, new Date(), "windows")).toBe("pending");
    guestFiles.set(`${ref}:${ProxmoxDriver.WINDOWS_READY_MARKER}`, "ready 2026-11-30T12:00:00 WIN-1\r\n");
    expect(await d.guestSetupState(ref, new Date(), "windows")).toBe("complete");
    const read = calls.filter((c) => c.path.endsWith("/agent/file-read")).at(-1)!;
    expect(read.method).toBe("GET");
    expect(read.query.get("file")).toBe("C:\\ProgramData\\INRENT\\setup-complete.txt");
  });

  it("reports Linux first boot from cloud-init's result file, read through the guest agent", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(spec);
    const since = new Date();
    // The agent is not up yet (the VM is still booting).
    noAgent.add(Number(ref));
    expect(await d.guestSetupState(ref, since)).toBe("no_agent");
    noAgent.delete(Number(ref));
    // The agent answers, cloud-init has not written its result yet.
    expect(await d.guestSetupState(ref, since)).toBe("pending");
    guestFiles.set(`${ref}:/run/cloud-init/result.json`, JSON.stringify({ v1: { datasource: "DataSourceNoCloud", errors: [] } }));
    expect(await d.guestSetupState(ref, since, "linux")).toBe("complete");
    const read = calls.filter((c) => c.path.endsWith("/agent/file-read")).at(-1)!;
    expect(read.query.get("file")).toBe("/run/cloud-init/result.json");
    guestFiles.set(`${ref}:/run/cloud-init/result.json`, JSON.stringify({ v1: { errors: ["('scripts_user', RuntimeError())"] } }));
    expect(await d.guestSetupState(ref, since)).toBe("errors");
    // A VM without an agent device can never be asked.
    agentOff.add(Number(ref));
    expect(await d.guestSetupState(ref, since)).toBe("unobservable");
  });

  it("classifies guest-agent read failures, and never blames the guest for an unreachable host", () => {
    const fail = (m: string) =>
      ProxmoxDriver.guestReadFailure(new DriverError(`Proxmox GET /nodes/pve/qemu/101/agent/file-read failed: 500 ${m}`));
    expect(fail(`{"agent":"Agent error: Failed to open file '/run/cloud-init/result.json': No such file or directory"}`)).toBe("pending");
    expect(fail('{"agent":"Agent error: The command guest-file-open has been disabled for this instance"}')).toBe("unobservable");
    expect(fail("VM 101 qmp command 'guest-file-open' failed - got timeout")).toBe("no_agent");
    expect(fail("VM 101 is not running")).toBe("no_agent");
    expect(
      ProxmoxDriver.guestReadFailure(new DriverError("Proxmox GET /x failed: 403 Permission check failed (/vms/101, VM.GuestAgent.FileRead)")),
    ).toBe("unobservable");
    expect(() => ProxmoxDriver.guestReadFailure(new DriverError("Cannot reach Proxmox at pve:8006: ECONNREFUSED"))).toThrow(/Cannot reach/);
    expect(() => ProxmoxDriver.guestReadFailure(new DriverError("Proxmox GET /x timed out."))).toThrow(/timed out/);
    expect(ProxmoxDriver.cloudInitResult('{"v1": {"errors": []')).toBe("complete");
  });

  it("removes the plain-text Windows password from the VM configuration once it was applied", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(windowsSpec);
    expect(vms.get(Number(ref))!.config.cipassword).toBe(windowsSpec.rootPassword);
    // Removing it makes the next start a first boot for Cloudbase-Init (a random password), so it
    // stays until the guest confirmed that setup will not run again.
    execResult = { exited: 1, exitcode: 1, "err-data": "Access denied" };
    await expect(d.forgetCloudInitPassword(ref)).rejects.toThrow(/setup is done \(Access denied\)/);
    noAgent.add(Number(ref));
    await expect(d.forgetCloudInitPassword(ref)).rejects.toThrow(/no_agent/);
    noAgent.delete(Number(ref));
    expect(vms.get(Number(ref))!.config.cipassword).toBe(windowsSpec.rootPassword);
    execResult = { exited: 1, exitcode: 0 };
    await d.forgetCloudInitPassword(ref);
    expect(vms.get(Number(ref))!.config.cipassword).toBeUndefined();
    const told = calls.filter((c) => c.path.endsWith("/agent/exec")).at(-1)!.form.getAll("command");
    expect(Buffer.from(told.at(-1)!, "base64").toString("utf16le")).toContain("$only = 'plugins=cloudbaseinit.plugins.windows.extendvolumes.ExtendVolumesPlugin'");
    const doneScript = Buffer.from(told.at(-1)!, "base64").toString("utf16le");
    // Windows Update never restarts a customer's server in the night by itself.
    expect(doneScript).toContain("Set-ItemProperty -Path $au -Name AUOptions -Type DWord -Value 3");
    expect(doneScript).toContain("Name NoAutoRebootWithLoggedOnUsers -Type DWord -Value 1");
    expect(doneScript).toContain("$au = 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate\\AU'");
    const del = calls.find((c) => c.method === "POST" && c.form.get("delete") === "cipassword")!;
    expect(del.path).toBe(`/nodes/pve1/qemu/${ref}/config`);
    // Again (a retried check) or for a VM that is gone: nothing to do, no error.
    const before = calls.length;
    await d.forgetCloudInitPassword(ref);
    await d.forgetCloudInitPassword("999");
    expect(calls.slice(before).filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("resets the Administrator password of a Windows server through the guest agent", async () => {
    const d = new ProxmoxDriver(node());
    const { ref } = await d.createVm(windowsSpec);
    await d.setPassword(ref, "Administrator", "Zx8@nQ4-pLm7+Rt2wYe5");
    expect(passwords.get(`${ref}:Administrator`)).toBe("Zx8@nQ4-pLm7+Rt2wYe5");
    agentOff.add(Number(ref));
    const err = await d.setPassword(ref, "Administrator", "Zx8@nQ4-pLm7+Rt2wYe5").catch((e: unknown) => e);
    expect((err as DriverError).message).toMatch(/in Windows/);
    expect((err as DriverError).message).not.toMatch(/passwd/);
  });
});

describe("extra addresses inside the guest", () => {
  const { instanceId } = spec;
  const build = async () => {
    const driver = new ProxmoxDriver(node());
    const { ref } = await driver.createVm(spec);
    calls = [];
    return { driver, ref };
  };
  const exec = () => calls.filter((c) => c.path.endsWith("/agent/exec"));

  it("Linux: sends the script on stdin to /bin/sh, as a list parameter, and waits for it", async () => {
    const { driver, ref } = await build();
    expect(await driver.setGuestAddresses(ref, instanceId, "linux", ["203.0.113.11", "203.0.113.12"])).toEqual({ state: "applied" });
    expect(exec()).toHaveLength(1);
    expect(exec()[0]!.form.getAll("command")).toEqual(["/bin/sh", "-s"]);
    const script = exec()[0]!.form.get("input-data")!;
    expect(script).toContain("WANT='203.0.113.11 203.0.113.12'\n");
    // A stray control character (a lost backslash) breaks a command in it.
    expect(script).not.toMatch(/[^\P{Cc}\n]/u);
    expect(Buffer.byteLength(script)).toBeLessThan(64 * 1024);
    expect(execPolls).toBe(2);
    // Cloud-init is never touched: a change there would make the next start a first boot.
    expect(calls.some((c) => c.method !== "GET" && c.path.endsWith("/config"))).toBe(false);
  });

  it("Windows: one encoded PowerShell command that fits a Windows command line", async () => {
    const { driver, ref } = await build();
    const nine = Array.from({ length: 9 }, (_, i) => `203.113.113.${110 + i}`);
    expect(await driver.setGuestAddresses(ref, instanceId, "windows", nine)).toEqual({ state: "applied" });
    const command = exec()[0]!.form.getAll("command");
    expect(command.slice(0, -1).join(" ")).toMatch(/powershell\.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand$/);
    expect(command.join(" ").length).toBeLessThan(32_000);
    const script = Buffer.from(command.at(-1)!, "base64").toString("utf16le");
    expect(script).toContain(`$want = @(${nine.map((a) => `'${a}'`).join(", ")})`);
    expect(script).toContain("-PrefixLength 32 -SkipAsSource $true");
  });

  it("puts nothing but IPv4 addresses into a script", async () => {
    const { driver, ref } = await build();
    for (const bad of ["203.0.113.11'; reboot; '", "203.0.113.11 ", "203.0.113", "2001:db8::1", "203.0.113.11/32", ""])
      for (const os of ["linux", "windows"] as const)
        await expect(driver.setGuestAddresses(ref, instanceId, os, [bad])).rejects.toThrow(/not an IPv4 address/);
    expect(calls).toEqual([]);
  });

  it("never runs anything in another server's VM", async () => {
    const { driver, ref } = await build();
    const other = "7a1b2c3d-0000-4000-8000-000000000999";
    await expect(driver.setGuestAddresses(ref, other, "linux", [])).rejects.toMatchObject({ retryable: false });
    expect(exec()).toEqual([]);
  });

  it("says whether the guest can ever do it, is not answering, or failed", async () => {
    const { driver, ref } = await build();
    const run = () => driver.setGuestAddresses(ref, instanceId, "linux", ["203.0.113.11"]);
    execResult = { exited: 1, exitcode: 1, "err-data": "ip: warning\nNo network card with a default route was found.\n" };
    expect(await run()).toEqual({ state: "failed", detail: "No network card with a default route was found." });
    // Written by the customer's server: never control characters, or an exit code that is not a number.
    execResult = { exited: 1, exitcode: 1, "err-data": "bo\0om\u001b[31m\0\n\0\n" };
    expect(await run()).toEqual({ state: "failed", detail: "bo om [31m" });
    execResult = { exited: 1, exitcode: "x\0" };
    expect(await run()).toEqual({ state: "failed", detail: "exit code unknown" });
    execResult = { exited: true, signal: 9 };
    expect(await run()).toEqual({ state: "failed", detail: "exit code unknown" });
    noAgent.add(Number(ref));
    expect(await run()).toEqual({ state: "no_agent" });
    agentOff.add(Number(ref));
    expect(await run()).toEqual({ state: "unsupported" });
    // A request Proxmox itself refuses is INRENT's fault, not the guest's.
    rejectPath = /agent\/exec$/;
    await expect(run()).rejects.toMatchObject({ retryable: false });
  });
});

describe("usage helpers", () => {
  it("takes memory from the guest's balloon figures, falling back to the host's view", () => {
    const maxmem = 2 * 1024 ** 3;
    // Windows Server 2022 on PVE 9.2 with balloon = memory: the guest's figure, not QEMU's 102%.
    expect(
      guestMemPct({ mem: 1021423616, maxmem, ballooninfo: { total_mem: 2146893824, free_mem: 1125470208 } }),
    ).toBeCloseTo(47.58, 2);
    // Without the device (or before the driver reports): host memory, capped.
    expect(guestMemPct({ mem: 2190336000, maxmem })).toBe(100);
    expect(guestMemPct({ mem: 522993664, maxmem })).toBeCloseTo(24.35, 2);
    // The device is there but the driver has not reported yet: only max_mem/actual, no totals.
    expect(guestMemPct({ mem: maxmem / 2, maxmem, ballooninfo: {} })).toBe(50);
    expect(guestMemPct({ mem: 1, maxmem, ballooninfo: { total_mem: 0, free_mem: 0 } })).toBeCloseTo(0, 5);
    // Never outside 0–100.
    expect(guestMemPct({ ballooninfo: { total_mem: 100, free_mem: 150 } })).toBe(0);
    expect(guestMemPct({})).toBe(0);
  });

  it("caps memory at 100% when QEMU's host memory exceeds the VM's size", () => {
    expect(memPct(2, 4)).toBe(50);
    expect(memPct(4.3, 4)).toBe(100);
    expect(memPct(1, 0)).toBe(0);
  });

  it("reads the system disk on Linux (/) and Windows (C:)", () => {
    const gb = 1024 ** 3;
    const fs = (mountpoint: string, used: number, total: number) => ({
      mountpoint,
      "used-bytes": used * gb,
      "total-bytes": total * gb,
    });
    expect(systemDiskPct([fs("/boot", 1, 2), fs("/", 15, 60)])).toBe(25);
    expect(systemDiskPct([fs("D:\\", 1, 10), fs("C:\\", 30, 60)])).toBe(50);
    expect(systemDiskPct([fs("E:\\", 1, 4)])).toBe(25);
    expect(systemDiskPct(undefined)).toBe(0);
  });
});

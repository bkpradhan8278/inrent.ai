# Tests for the abuse monitoring collector (../inrent-netflow) and the search tool
# (../inrent-connlog). No root, conntrack or network needed: clocks, paths and the HTTP post
# are injected.
#
#   cd infrastructure/proxmox/netflow/test && python -m unittest -v
import collections
import gzip
import importlib.machinery
import importlib.util
import io
import json
import queue
import os
import shutil
import tempfile
import unittest
import unittest.mock
from contextlib import redirect_stdout
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))


def load(name, filename):
    path = os.path.join(HERE, "..", filename)
    loader = importlib.machinery.SourceFileLoader(name, path)
    spec = importlib.util.spec_from_loader(name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


nf = load("inrent_netflow", "inrent-netflow")
cl = load("inrent_connlog", "inrent-connlog")
nf.log.disabled = True

TCP = ("    [NEW] tcp      6 120 SYN_SENT src=203.174.23.92 dst=1.2.3.4 sport=50000 dport=443 "
       "[UNREPLIED] src=1.2.3.4 dst=203.174.23.92 sport=443 dport=50000")
UDP = ("    [NEW] udp      17 30 src=203.174.23.92 dst=8.8.8.8 sport=5353 dport=53 [UNREPLIED] "
       "src=8.8.8.8 dst=203.174.23.92 sport=53 dport=5353 mark=0 zone=1 use=1")
ICMP = ("    [NEW] icmp     1 30 src=203.174.23.92 dst=1.1.1.1 type=8 code=0 id=7 [UNREPLIED] "
        "src=1.1.1.1 dst=203.174.23.92 type=0 code=0 id=7")
FW = ("{vm} 6 tap{vm}i0-{chain} 13/Dec/2026:10:00:00 +0530 {verdict}: IN=fwbr{vm}i0 OUT=fwbr{vm}i0 "
      "PHYSIN=tap{vm}i0 PHYSOUT=fwln{vm}i0 MAC=00 SRC=203.174.23.95 DST=1.2.3.4 LEN=60 TOS=0x00 "
      "PREC=0x00 TTL=64 ID=1 DF PROTO={proto} SPT=50000 DPT={dpt} SEQ=1 ACK=0 WINDOW=64240 SYN")
T0 = datetime(2026, 12, 13, 10, 0, 0, tzinfo=timezone.utc).timestamp()
Usage = collections.namedtuple("Usage", "total used free")


def ev(proto, src, dst, sport=1000, dport=80):
    return nf.Event(proto, src, dst, sport=sport, dport=dport)


class TempDir(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="inrent-netflow-test-")
        self.addCleanup(shutil.rmtree, self.d, True)


class NullLog:
    paused = False

    def write(self, now, fields):
        pass

    def rotate(self, now):
        pass

    def flush(self):
        pass


def collector(ips=("203.174.23.92/32", "203.174.23.94/31")):
    cs = nf.CustomerSet(nf.parse_customer_ips("\n".join(ips)))
    return nf.Collector(cs, NullLog(), "pve")


class ParserTests(unittest.TestCase):
    def test_tcp_line_uses_original_direction(self):
        e = nf.parse_conntrack_line(TCP)
        self.assertEqual((e.proto, e.src, e.sport, e.dst, e.dport), ("tcp", "203.174.23.92", 50000, "1.2.3.4", 443))
        self.assertEqual(e.log_fields(), "tcp 203.174.23.92 50000 1.2.3.4 443")

    def test_udp_line_with_extra_keys(self):
        e = nf.parse_conntrack_line(UDP)
        self.assertEqual((e.proto, e.src, e.sport, e.dst, e.dport), ("udp", "203.174.23.92", 5353, "8.8.8.8", 53))

    def test_icmp_line_logs_type_and_code(self):
        e = nf.parse_conntrack_line(ICMP)
        self.assertEqual(e.log_fields(), "icmp 203.174.23.92 1.1.1.1 type=8 code=0")
        self.assertIsNone(e.dport)

    def test_other_lines_are_ignored(self):
        for line in ("", "NOTICE: Netlink socket buffer size has been set to 16777216 bytes.",
                     "    [DESTROY] tcp 6 src=1.1.1.1 dst=2.2.2.2 sport=1 dport=2", "    [NEW] tcp 6 120"):
            self.assertIsNone(nf.parse_conntrack_line(line), line)

    def test_only_buffer_errors_count_as_overruns(self):
        self.assertTrue(nf.is_overrun("conntrack v1.4.8 (conntrack-tools): Operation failed: No buffer space available"))
        self.assertTrue(nf.is_overrun("WARNING: We have hit ENOBUFS! We are losing events."))
        self.assertFalse(nf.is_overrun("NOTICE: Netlink socket buffer size has been set to 16777216 bytes."))
        self.assertFalse(nf.is_overrun("conntrack v1.4.8 (conntrack-tools): 70 flow events have been shown."))

    def test_customer_list_comments_blocks_and_matching(self):
        nets = nf.parse_customer_ips("# customers\n203.174.23.92\n\n203.174.23.94/31  # two\n")
        cs = nf.CustomerSet(nets)
        self.assertIn("203.174.23.92", cs)
        self.assertIn("203.174.23.95", cs)
        self.assertNotIn("203.174.23.93", cs)
        self.assertNotIn("1.2.3.4", cs)
        with self.assertRaises(ValueError):
            nf.parse_customer_ips("not-an-ip\n")

    def test_env_file(self):
        with tempfile.NamedTemporaryFile("w", delete=False, suffix=".env") as f:
            f.write("# c\nNETFLOW_URL=https://example.test/x\nNETFLOW_KEY='a=b'\n\n")
        self.addCleanup(os.remove, f.name)
        self.assertEqual(nf.read_env(f.name), {"NETFLOW_URL": "https://example.test/x", "NETFLOW_KEY": "a=b"})

    def test_firewall_lines(self):
        smtp = FW.format(vm=101, chain="OUT", verdict="DROP", proto="TCP", dpt=25)
        other = FW.format(vm=101, chain="OUT", verdict="DROP", proto="UDP", dpt=53)
        accept = FW.format(vm=101, chain="OUT", verdict="ACCEPT", proto="TCP", dpt=25)
        inbound = FW.format(vm=101, chain="IN", verdict="DROP", proto="TCP", dpt=22)
        self.assertEqual(nf.parse_fw_line(smtp), ("101", "smtp"))
        self.assertEqual(nf.parse_fw_line(other), ("101", "quarantine"))
        self.assertIsNone(nf.parse_fw_line(accept))
        self.assertIsNone(nf.parse_fw_line(inbound))
        self.assertIsNone(nf.parse_fw_line("0 5 - 13/Dec/2026:10:00:00 +0530 starting pvefw logger"))


class DedupTests(unittest.TestCase):
    def test_dedup_within_two_seconds(self):
        c = collector()
        e = nf.parse_conntrack_line(TCP)
        c.on_event(e, T0 + 1)
        c.on_event(nf.parse_conntrack_line(TCP + " zone=2"), T0 + 2.5)   # second entry, other zone
        c.on_event(e, T0 + 5)                                            # later: a new connection
        s = c.build_batch(T0 + 61)["ips"]
        self.assertEqual(s[0]["outNew"], 2)

    def test_dedup_prunes_old_keys(self):
        d = nf.Dedup()
        for i in range(100):
            d.is_new(("tcp", "a", i, "b", 1), T0)
        d.is_new(("tcp", "a", 0, "b", 1), T0 + 10)
        self.assertEqual(len(d.seen), 1)


class SamplingTests(unittest.TestCase):
    def test_counts_per_address(self):
        c = collector()
        t = T0 + 5
        for i in range(3):
            c.on_event(ev("tcp", "203.174.23.92", f"9.9.9.{i}", sport=40000 + i, dport=25), t)
        c.on_event(ev("tcp", "203.174.23.92", "9.9.9.0", sport=40010, dport=22), t)
        c.on_event(ev("udp", "203.174.23.92", "8.8.8.8", sport=5353, dport=53), t)
        c.on_event(nf.parse_conntrack_line(ICMP), t)
        c.on_event(ev("tcp", "5.5.5.5", "203.174.23.92", sport=1, dport=3389), t)
        c.on_event(ev("tcp", "5.5.5.6", "203.174.23.92", sport=1, dport=3389), t)
        c.on_event(ev("tcp", "203.174.23.92", "203.174.23.95", sport=2, dport=80), t)   # customer to customer
        c.on_event(ev("tcp", "1.1.1.1", "2.2.2.2"), t)                                   # not ours
        b = c.build_batch(T0 + 61)
        by_ip = {s["ip"]: s for s in b["ips"]}
        self.assertEqual(sorted(by_ip), ["203.174.23.92", "203.174.23.95"])
        a = by_ip["203.174.23.92"]
        self.assertEqual(a["minute"], "2026-12-13T10:00:00Z")
        self.assertEqual((a["outNew"], a["outTcpNew"], a["outUdpNew"]), (7, 5, 1))
        self.assertEqual(a["outDistinctDst"], 6)
        self.assertEqual((a["inNew"], a["inDistinctSrc"]), (2, 2))
        self.assertEqual(a["ports"], {"22": {"conns": 1, "distinctDst": 1}, "25": {"conns": 3, "distinctDst": 3}})
        self.assertEqual(a["topOutPorts"], [[25, 3], [22, 1], [53, 1], [80, 1]])
        self.assertEqual(a["topInPorts"], [[3389, 2]])
        peer = by_ip["203.174.23.95"]
        self.assertEqual((peer["outNew"], peer["inNew"], peer["topInPorts"]), (0, 1, [[80, 1]]))

    def test_minutes_are_separate_and_current_minute_waits(self):
        c = collector()
        c.on_event(ev("tcp", "203.174.23.92", "1.1.1.1"), T0 + 10)
        c.on_event(ev("tcp", "203.174.23.92", "1.1.1.2"), T0 + 70)
        b = c.build_batch(T0 + 71)
        self.assertEqual([s["minute"] for s in b["ips"]], ["2026-12-13T10:00:00Z"])
        b = c.build_batch(T0 + 121)
        self.assertEqual([s["minute"] for s in b["ips"]], ["2026-12-13T10:01:00Z"])
        self.assertEqual(c.build_batch(T0 + 181)["ips"], [])

    def test_distinct_destinations_capped_at_100000(self):
        s = nf.IpMinute()
        for i in range(100_005):
            s.outbound(nf.Event("udp", "203.174.23.92", str(i), sport=1, dport=9))
        self.assertEqual(s.sample(T0, "x")["outDistinctDst"], 100_000)
        self.assertEqual(s.sample(T0, "x")["outNew"], 100_005)

    def test_batch_shape_and_events_lost_reset(self):
        c = collector()
        c.lost(3)
        b = c.build_batch(T0 + 61)
        self.assertEqual(set(b), {"v", "node", "sentAt", "logPaused", "eventsLost", "ips", "vms"})
        self.assertEqual((b["v"], b["node"], b["sentAt"], b["eventsLost"], b["logPaused"]),
                         (1, "pve", "2026-12-13T10:01:01Z", 3, False))
        self.assertEqual(c.build_batch(T0 + 121)["eventsLost"], 0)


class TapTests(TempDir):
    def tap(self, dev, rx_p, rx_b, tx_p, tx_b):
        st = os.path.join(self.d, dev, "statistics")
        os.makedirs(st, exist_ok=True)
        for k, v in (("rx_packets", rx_p), ("rx_bytes", rx_b), ("tx_packets", tx_p), ("tx_bytes", tx_b)):
            with open(os.path.join(st, k), "w") as f:
                f.write(f"{v}\n")

    def test_taps_summed_per_vm_and_direction_swapped(self):
        self.tap("tap100i0", 10, 1000, 20, 2000)
        self.tap("tap100i1", 1, 100, 2, 200)
        self.tap("vmbr1", 5, 5, 5, 5)
        self.assertEqual(nf.read_taps(self.d), {"100": (11, 1100, 22, 2200)})

    def test_vm_samples_deltas_and_skips(self):
        c = collector()
        c.build_batch(T0 + 1, {"100": (10, 1000, 20, 2000), "101": (5, 5, 5, 5)})
        c.on_fw_line(FW.format(vm=101, chain="OUT", verdict="DROP", proto="TCP", dpt=25), T0 + 30)
        c.on_fw_line(FW.format(vm=101, chain="OUT", verdict="DROP", proto="TCP", dpt=443), T0 + 31)
        b = c.build_batch(T0 + 61, {"100": (15, 1500, 30, 3000), "101": (6, 6, 6, 6), "102": (1, 1, 1, 1)})
        self.assertEqual(b["vms"], [
            {"minute": "2026-12-13T10:00:00Z", "vmid": "100", "txPackets": 5, "txBytes": 500,
             "rxPackets": 10, "rxBytes": 1000, "smtpDrops": 0, "quarantineDrops": 0},
            {"minute": "2026-12-13T10:00:00Z", "vmid": "101", "txPackets": 1, "txBytes": 1,
             "rxPackets": 1, "rxBytes": 1, "smtpDrops": 1, "quarantineDrops": 1},
        ])
        # 100's counter went down (restart): that minute is skipped.
        b = c.build_batch(T0 + 121, {"100": (1, 1, 1, 1), "101": (7, 7, 7, 7), "102": (2, 2, 2, 2)})
        self.assertEqual([v["vmid"] for v in b["vms"]], ["101", "102"])


class TailerTests(TempDir):
    def test_truncation(self):
        p = os.path.join(self.d, "pve-firewall.log")
        with open(p, "w") as f:
            f.write("old line\n")
        t = nf.Tailer(p)
        self.addCleanup(lambda: t.f.close())
        self.assertEqual(t.poll(), [])
        with open(p, "a") as f:
            f.write("a\nb")
        self.assertEqual(t.poll(), ["a"])
        with open(p, "a") as f:
            f.write("\n")
        self.assertEqual(t.poll(), ["b"])
        with open(p, "w") as f:
            f.write("e\n")
        self.assertEqual(t.poll(), ["e"])

    @unittest.skipUnless(os.name == "posix", "an open file cannot be renamed on Windows")
    def test_follows_rotation(self):
        p = os.path.join(self.d, "pve-firewall.log")
        open(p, "w").close()
        t = nf.Tailer(p)
        self.addCleanup(lambda: t.f.close())
        with open(p, "a") as f:
            f.write("c\n")
        os.replace(p, p + ".1")
        with open(p, "w") as f:
            f.write("d\n")
        self.assertEqual(t.poll(), ["c", "d"])
        with open(p, "a") as f:
            f.write("e\n")
        self.assertEqual(t.poll(), ["e"])


class ConnLogTests(TempDir):
    def test_day_rotation_and_gzip(self):
        w = nf.ConnLog(self.d, disk_usage=lambda p: Usage(100, 10, 90))
        day1 = datetime(2026, 12, 13, 23, 59, 59, tzinfo=timezone.utc).timestamp()
        w.write(day1, "tcp 203.174.23.92 1 1.1.1.1 80")
        w.write(day1 + 2, "udp 203.174.23.92 2 8.8.8.8 53")
        w.rotate(day1 + 2)
        w.flush()
        w.housekeep(day1 + 2)
        self.assertEqual(sorted(os.listdir(self.d)), ["conn-20261213.log.gz", "conn-20261214.log"])
        with gzip.open(os.path.join(self.d, "conn-20261213.log.gz"), "rt") as f:
            self.assertEqual(f.read(), "2026-12-13T23:59:59Z tcp 203.174.23.92 1 1.1.1.1 80\n")
        w.close()
        with open(os.path.join(self.d, "conn-20261214.log")) as f:
            self.assertEqual(f.read(), "2026-12-14T00:00:01Z udp 203.174.23.92 2 8.8.8.8 53\n")

    def test_files_older_than_181_days_deleted(self):
        for n in ("conn-20260614.log.gz", "conn-20260615.log.gz", "conn-20261212.log", "other.txt"):
            open(os.path.join(self.d, n), "w").close()
        w = nf.ConnLog(self.d)
        w.housekeep(T0)   # 2026-12-13: 2026-06-15 is 181 days back, 2026-06-14 is 182
        self.assertEqual(sorted(os.listdir(self.d)), ["conn-20260615.log.gz", "conn-20261212.log.gz", "other.txt"])

    def test_disk_full_pauses_until_under_85_percent(self):
        usage = [Usage(100, 91, 9)]
        w = nf.ConnLog(self.d, disk_usage=lambda p: usage[0], check_every=0)
        w.write(T0, "a")
        self.assertTrue(w.paused)
        usage[0] = Usage(100, 87, 13)
        w.write(T0 + 1, "b")
        self.assertTrue(w.paused)
        usage[0] = Usage(100, 84, 16)
        w.write(T0 + 2, "c")
        self.assertFalse(w.paused)
        w.close()
        with open(os.path.join(self.d, "conn-20261213.log")) as f:
            self.assertEqual(f.read(), "2026-12-13T10:00:02Z c\n")

    def test_paused_log_still_counts_and_reports(self):
        cs = nf.CustomerSet(nf.parse_customer_ips("203.174.23.92"))
        w = nf.ConnLog(self.d, disk_usage=lambda p: Usage(100, 95, 5))
        c = nf.Collector(cs, w, "pve")
        c.on_event(ev("tcp", "203.174.23.92", "1.1.1.1"), T0 + 1)
        b = c.build_batch(T0 + 61)
        self.assertTrue(b["logPaused"])
        self.assertEqual(b["ips"][0]["outNew"], 1)
        self.assertEqual(os.listdir(self.d), [])


class SpoolTests(TempDir):
    def test_hmac_matches_documented_scheme(self):
        self.assertEqual(nf.sign("k", 1700000000, b"{}"),
                         "c6ef4734033cee2367414a0939385eca0397754aa7a59716da7463a9298b5146")

    def test_headers(self):
        s = nf.Sender(nf.Spool(self.d), "https://example.test/x", "k", clock=lambda: 1700000000.7)
        self.assertEqual(s.headers(b"{}"), {
            "Content-Type": "application/json", "User-Agent": "inrent-netflow/1",
            "X-Inrent-Timestamp": "1700000000",
            "X-Inrent-Signature": "c6ef4734033cee2367414a0939385eca0397754aa7a59716da7463a9298b5146"})

    def test_spool_keeps_at_most_1440_oldest_dropped(self):
        n = iter(range(1, 10_000))
        sp = nf.Spool(self.d, clock=lambda: next(n))
        for i in range(1445):
            sp.save(json.dumps({"i": i}).encode())
        files = sp.files()
        self.assertEqual(len(files), 1440)
        with open(os.path.join(self.d, files[0]), "rb") as f:
            self.assertEqual(json.loads(f.read()), {"i": 5})

    def run_flush(self, statuses):
        sp = nf.Spool(self.d, clock=iter(range(1, 100)).__next__)
        for i in range(len(statuses)):
            sp.save(json.dumps({"i": i}).encode())
        seen = []

        def post(url, body, headers):
            seen.append(json.loads(body)["i"])
            r = statuses[len(seen) - 1]
            if isinstance(r, Exception):
                raise r
            return r

        sent = nf.Sender(sp, "https://example.test/x", "k", post=post).flush()
        left = []
        for name in sp.files():
            with open(os.path.join(self.d, name), "rb") as f:
                left.append(json.loads(f.read())["i"])
        return sent, seen, left

    def test_rejected_batch_dropped_so_queue_moves(self):
        self.assertEqual(self.run_flush([200, 400, 204, 403]), (4, [0, 1, 2, 3], []))

    def test_retryable_answers_keep_the_batch_and_stop(self):
        for r in (500, 503, 408, 429, OSError("unreachable"), TimeoutError()):
            for n in os.listdir(self.d):
                os.remove(os.path.join(self.d, n))
            self.assertEqual(self.run_flush([200, r, 200]), (1, [0, 1], [1, 2]), r)

    def test_classify(self):
        self.assertEqual([nf.classify(s) for s in (200, 202, 400, 401, 404, 408, 429, 500, 302)],
                         ["delivered", "delivered", "rejected", "rejected", "rejected", "retry", "retry", "retry", "retry"])


class CustomerWatchTests(TempDir):
    def test_reload_on_change_and_keep_old_list_on_error(self):
        p = os.path.join(self.d, "customer-ips")
        with open(p, "w") as f:
            f.write("203.174.23.92\n")
        w = nf.CustomerWatch(p)
        c = collector(())
        self.assertIsNotNone(w.check(c))
        self.assertIsNone(w.check(c))
        self.assertIn("203.174.23.92", c.customers)
        with open(p, "w") as f:
            f.write("203.174.23.93\nbad line\n")
        os.utime(p, ns=(1, 1))
        self.assertIsNone(w.check(c))
        self.assertIn("203.174.23.92", c.customers)
        with open(p, "w") as f:
            f.write("203.174.23.93\n")
        os.utime(p, ns=(2, 2))
        w.check(c)
        self.assertNotIn("203.174.23.92", c.customers)
        self.assertIn("203.174.23.93", c.customers)


class ConnlogSearchTests(TempDir):
    def setUp(self):
        super().setUp()
        with gzip.open(os.path.join(self.d, "conn-20261212.log.gz"), "wt") as f:
            f.write("2026-12-12T09:00:00Z tcp 203.174.23.92 1 1.1.1.1 80\n"
                    "2026-12-12T09:00:01Z tcp 203.174.23.93 1 1.1.1.1 80\n")
        with open(os.path.join(self.d, "conn-20261213.log"), "w") as f:
            f.write("2026-12-13T08:00:00Z udp 5.5.5.5 9 203.174.23.92 53\n"
                    "2026-12-13T09:00:00Z icmp 203.174.23.92 1.1.1.1 type=8 code=0\n")

    def run_cli(self, *args):
        out = io.StringIO()
        with redirect_stdout(out):
            cl.main(list(args) + ["--dir", self.d])
        return [line.split()[0] for line in out.getvalue().splitlines()]

    def test_address_as_source_or_destination_in_time_order(self):
        self.assertEqual(self.run_cli("203.174.23.92"),
                         ["2026-12-12T09:00:00Z", "2026-12-13T08:00:00Z", "2026-12-13T09:00:00Z"])

    def test_cidr_and_time_range(self):
        self.assertEqual(self.run_cli("203.174.23.92/31", "--to", "2026-12-13"),
                         ["2026-12-12T09:00:00Z", "2026-12-12T09:00:01Z"])
        self.assertEqual(self.run_cli("203.174.23.92", "--from", "2026-12-13T13:30:00+05:30", "--to", "2026-12-14"),
                         ["2026-12-13T08:00:00Z", "2026-12-13T09:00:00Z"])


if __name__ == "__main__":
    unittest.main()


class HostFixTests(TempDir):
    def test_sender_survives_a_malformed_http_answer(self):      # (a)
        import http.client
        spool = nf.Spool(self.d)
        spool.save(b"{}")
        calls = []

        def post(url, body, headers):
            calls.append(1)
            if len(calls) == 1:
                raise http.client.BadStatusLine("garbage")
            return 200

        s = nf.Sender(spool, "https://x/", "k", post=post)
        q = queue.Queue()
        nf.sender_step(s, q, timeout=0)
        self.assertEqual(len(spool.files()), 1)
        nf.sender_step(s, q, timeout=0)
        self.assertEqual((len(calls), spool.files()), (2, []))

    def test_guarded_step_swallows_any_exception(self):
        def boom():
            raise RuntimeError("x")
        with unittest.mock.patch.object(nf.time, "sleep"):
            nf.guarded("t", boom)

    def test_housekeep_appends_to_an_archived_day(self):          # (b)
        gz = os.path.join(self.d, "conn-20261212.log.gz")
        with gzip.open(gz, "wt") as f:
            f.write("old line\n")
        with open(os.path.join(self.d, "conn-20261212.log"), "w") as f:
            f.write("new line\n")
        nf.ConnLog(self.d).housekeep(T0)
        self.assertEqual(os.listdir(self.d), ["conn-20261212.log.gz"])
        with gzip.open(gz, "rt") as f:
            self.assertEqual(f.read(), "old line\nnew line\n")

    def test_rotate_never_goes_back_and_open_file_is_kept(self):
        w = nf.ConnLog(self.d, disk_usage=lambda p: Usage(100, 10, 90))
        w.write(T0, "a")
        w.rotate(T0 - 86400 * 2)
        self.assertEqual(w.day, "20261213")
        w.housekeep(T0 + 86400 * 3)    # the clock ran ahead of the writer: its open day stays plain
        self.assertEqual(os.listdir(self.d), ["conn-20261213.log"])
        w.close()

    def test_policy_drop_line(self):                              # (c)
        line = ("101 6 tap101i0-OUT 13/Dec/2026:10:00:00 +0530 policy DROP: IN=fwbr101i0 OUT=fwbr101i0 "
                "PHYSIN=tap101i0 PHYSOUT=fwln101i0 SRC=203.174.23.95 DST=1.2.3.4 LEN=60 PROTO=TCP "
                "SPT=50000 DPT=443 SYN")
        self.assertEqual(nf.parse_fw_line(line), ("101", "quarantine"))
        self.assertEqual(nf.parse_fw_line(line.replace("DPT=443", "DPT=25")), ("101", "smtp"))

    def test_redirect_is_not_followed_or_delivered(self):          # (d)
        import http.server
        import threading

        class H(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                self.send_response(301)
                self.send_header("Location", "/there")
                self.end_headers()

            def do_GET(self):
                self.send_response(200)
                self.end_headers()

            def log_message(self, *a):
                pass

        srv = http.server.HTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        url = f"http://127.0.0.1:{srv.server_port}/"
        self.assertEqual(nf.http_post(url, b"{}", {}), 301)
        spool = nf.Spool(self.d)
        spool.save(b"{}")
        s = nf.Sender(spool, url, "k")
        self.assertEqual(s.flush(), 0)
        self.assertEqual(len(spool.files()), 1)

    def test_dedup_keeps_first_seen_time(self):
        d = nf.Dedup()
        k = ("tcp", "a", 1, "b", 2)
        self.assertTrue(d.is_new(k, T0))
        self.assertFalse(d.is_new(k, T0 + 1.5))
        self.assertTrue(d.is_new(k, T0 + 2.5))      # 2.5 s after the first, not 1 s after the last

    def test_late_event_counts_in_the_open_minute(self):          # (e)
        c = collector()
        e = nf.parse_conntrack_line(TCP)
        c.on_event(e, T0 + 1)
        c.build_batch(T0 + 61)
        c.on_event(nf.parse_conntrack_line(TCP + " zone=2"), T0 + 30)   # late, minute already sent
        self.assertEqual([k[0] for k in c.ips], [T0 + 60 - T0 % 60])
        c.on_fw_line(FW.format(vm=101, chain="OUT", verdict="DROP", proto="TCP", dpt=25), T0 + 30)
        self.assertEqual([k[0] for k in c.drops], [T0 + 60 - T0 % 60])

"""The memory guard: a Mac's reading comes from macOS's own memory pressure, finished agents end
when memory is truly short, and the alert card has its own off switch. hc is never run."""
import os
import sys
import tempfile
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(ROOT, "mods", "tasks", "bin"))
from herdr_task import machine, tick  # noqa: E402

GB = 2 ** 30
# vm_stat of a healthy 8 GB Mac: by used pages it reads ~82% full, macOS itself says 36% free.
VM = """Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     4765.
Pages inactive:                                82147.
Pages speculative:                              4410.
Pages purgeable:                                   2.
"""


def fake_run(level):
    def run(argv, timeout=10):
        if argv[:2] == ["sysctl", "-n"] and argv[2] == "hw.memsize":
            return "%d\n" % (8 * GB)
        if argv[:2] == ["sysctl", "-n"] and argv[2] == "kern.memorystatus_level":
            return "" if level is None else "%d\n" % level
        if argv[0] == "vm_stat":
            return VM
        return ""
    return run


class MacReading(unittest.TestCase):
    def reading(self, level):
        with mock.patch.object(machine, "MAC", True), mock.patch.object(machine, "_run", fake_run(level)):
            total, used = machine._memory()
        return round(used * 100 / total)

    def test_healthy_mac_reads_by_pressure(self):
        self.assertEqual(self.reading(36), 64)

    def test_short_mac_reads_high(self):
        self.assertEqual(self.reading(8), 92)

    def test_without_pressure_falls_back_to_pages(self):
        self.assertEqual(self.reading(None), 83)


class Guard(unittest.TestCase):
    def run_guard(self, memory, option):
        """memory_guard at a given reading; returns (report, ended-passes, alert labels set)."""
        report, labels, passes = {}, [], []
        tmp = tempfile.mkdtemp()
        health = {"memory": memory}

        def ended(report, folder=None, pressed=False):
            passes.append(pressed)
            return ["a1"] if pressed else []

        with mock.patch.object(tick, "GUARD_FILE", os.path.join(tmp, "g.json")), \
                mock.patch("herdr_task.machine.sample", lambda: dict(health)), \
                mock.patch.object(tick, "end_done_pass", ended), \
                mock.patch.object(tick, "machine_option", lambda name, default=None, machine=None: option), \
                mock.patch.object(tick, "hc_json", lambda *a: {"state": "live", "terminals": []}), \
                mock.patch.object(tick, "run", lambda argv: labels.append(argv) or mock.Mock(returncode=0)):
            tick.memory_guard(report)
        return report, passes, labels

    def test_comfortable_memory_does_nothing(self):
        report, passes, labels = self.run_guard(64, True)
        self.assertEqual((report, passes, labels), ({}, [], []))

    def test_short_memory_ends_finished_agents_and_alerts(self):
        report, passes, labels = self.run_guard(92, True)
        self.assertEqual(passes, [True])
        self.assertEqual(report["memory_guard"]["ended"], ["a1"])
        self.assertEqual(len(labels), 1)

    def test_alert_off_still_ends_finished_agents(self):
        report, passes, labels = self.run_guard(92, False)
        self.assertEqual(passes, [True])
        self.assertEqual(report["memory_guard"]["ended"], ["a1"])
        self.assertEqual(report["memory_guard"]["alert"], "off")
        self.assertEqual(labels, [])


if __name__ == "__main__":
    unittest.main()

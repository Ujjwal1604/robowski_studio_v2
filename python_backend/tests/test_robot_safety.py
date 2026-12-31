"""
Automated safety, security, and reliability tests for the Robowski Studio
robot subsystem (`robot_safety.py`, `robot_pc_agent.py`, and `app.py` relay).

Runs completely offline with fake `zeus`, `pipetter`, and `breadboard` hardware
modules so every safety guard can be verified without touching a live robot.
"""

from __future__ import annotations

import copy
import os
import sys
import tempfile
import threading
import time
import types
import unittest
import zipfile
from pathlib import Path
from unittest import mock

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import robot_safety  # noqa: E402
import robot_pc_agent  # noqa: E402


class FakeContainer:
    def __init__(self, x: float, y: float) -> None:
        self.xy = [x, y]
        self.x = x
        self.y = y
        self.liquid_surface_height = 1900


class FakePlate:
    def __init__(self, count: int) -> None:
        self.containers = [FakeContainer(float(i * 10), float((i % 6) * 10)) for i in range(count)]


class FakeBreadboard:
    def __init__(self) -> None:
        self.plate_list = [
            FakePlate(54),
            FakePlate(54),
            FakePlate(54),
            FakePlate(8),
            FakePlate(8),
            FakePlate(8),
            FakePlate(2),
            FakePlate(2),
        ]
        self.trash = FakeContainer(10.0, 10.0)
        self.balance_location = FakeContainer(20.0, 20.0)
        self.nanodrop_location = FakeContainer(30.0, 30.0)


class FakeZeus:
    def __init__(self) -> None:
        self.tip_present = False
        self.tip_on_zeus = ""
        self.emergency_stop_calls: list[int] = []
        self.emergency_stop_times: list[float] = []
        self.last_z = 880

    def getTipPresenceStatus(self) -> bool:
        return self.tip_present

    def setEmergencyStop(self, value: int) -> None:
        self.emergency_stop_calls.append(int(value))
        self.emergency_stop_times.append(time.monotonic())

    def moveZDrive(self, z: int) -> None:
        self.last_z = int(z)

    def move_zeus_to_traverse_height(self) -> None:
        self.last_z = 880

    def getZPosition(self) -> int:
        return self.last_z


class FakeGantry:
    def __init__(self) -> None:
        self.homed_count = 0
        self.xy = [0.0, 0.0]
        self.alarm_killed = 0

    def home_xy(self) -> None:
        self.homed_count += 1
        self.xy = [0.0, 0.0]

    def move_to_xy(self, xy: list[float]) -> None:
        self.xy = [float(xy[0]), float(xy[1])]

    def get_xy(self) -> list[float]:
        return list(self.xy)

    def kill_alarm(self) -> None:
        self.alarm_killed += 1


class FakePipetter:
    def __init__(self, zm: FakeZeus, gt: FakeGantry, slow_transfer_event: threading.Event | None = None) -> None:
        self.zm = zm
        self.gt = gt
        self.current_tip = ""
        self.slow_transfer_event = slow_transfer_event
        self.transfer_started = threading.Event()
        self.transfers: list[dict] = []
        self.discard_calls = 0

    def move_z_to_traverse_height(self) -> None:
        self.zm.moveZDrive(880)

    def pick_tip(self, tip_type: str) -> None:
        self.current_tip = tip_type
        self.zm.tip_present = True
        self.zm.tip_on_zeus = tip_type

    def discard_tip(self) -> None:
        self.discard_calls += 1
        self.current_tip = ""
        self.zm.tip_present = False
        self.zm.tip_on_zeus = ""

    def move_to_container(self, container: FakeContainer) -> None:
        self.gt.move_to_xy(container.xy)

    def move_to_idle_position(self) -> None:
        self.gt.move_to_xy([0.0, 0.0])

    def transfer_liquid(self, **kwargs) -> None:
        self.transfer_started.set()
        if self.slow_transfer_event is not None:
            # Block until test releases or times out
            self.slow_transfer_event.wait(timeout=5.0)
        self.transfers.append(kwargs)


def _install_fake_hardware_on_agent(
    agent: robot_pc_agent.RobotPcAgent,
    *,
    connected: bool = True,
    homed: bool = True,
    tip_present: bool = False,
    slow_transfer_event: threading.Event | None = None,
):
    zm = FakeZeus()
    zm.tip_present = tip_present
    gt = FakeGantry()
    pt = FakePipetter(zm, gt, slow_transfer_event=slow_transfer_event)
    brb = FakeBreadboard()
    agent.hw.update(
        {
            "zm": zm if connected else None,
            "gt": gt if connected else None,
            "pt": pt if connected else None,
            "brb": brb if connected else None,
            "connected": connected,
            "homed": homed,
            "lastActivityMono": time.monotonic(),
        }
    )
    return zm, gt, pt, brb


class TestSharedValidationAndAuth(unittest.TestCase):
    def test_unknown_solvent_is_rejected_not_silently_ethanol(self) -> None:
        with self.assertRaises(ValueError):
            robot_safety.validate_solvent("acetone_unknown")
        with self.assertRaises(ValueError):
            robot_safety.validate_solvent("")
        with self.assertRaises(ValueError):
            robot_safety.validate_robot_command_params(
                "single_transfer",
                {"solvent": "magic_liquid", "volume_ul": 100, "tip_type": "auto"},
            )
        with self.assertRaises(ValueError):
            robot_safety.validate_robot_command_params(
                "plate_transfer_start",
                {
                    "src_plate": 0,
                    "dst_plate": 1,
                    "solvent": "invalid_solvent",
                    "volume_ul": 50,
                    "wells": [0],
                },
            )
        self.assertEqual(robot_safety.validate_solvent("DMF"), "DMF")

    def test_tip_capacity_and_single_pass_volume_limits(self) -> None:
        # 50 uL tip cannot hold 100 uL
        with self.assertRaises(ValueError):
            robot_safety.resolve_and_validate_tip_and_volume(100, "50ul")
        # 300 uL tip cannot hold 500 uL
        with self.assertRaises(ValueError):
            robot_safety.resolve_and_validate_tip_and_volume(500, "300ul")
        # > 1000 uL single-pass rejected even with auto or 1000ul
        with self.assertRaises(ValueError):
            robot_safety.resolve_and_validate_tip_and_volume(1200, "auto")
        with self.assertRaises(ValueError):
            robot_safety.resolve_and_validate_tip_and_volume(1500, "1000ul")
        # Valid boundaries succeed
        self.assertEqual(robot_safety.resolve_and_validate_tip_and_volume(50, "50ul"), (50.0, "50ul", "50ul"))
        self.assertEqual(robot_safety.resolve_and_validate_tip_and_volume(250, "auto"), (250.0, "auto", "300ul"))
        self.assertEqual(robot_safety.resolve_and_validate_tip_and_volume(1000, "auto"), (1000.0, "auto", "1000ul"))

    def test_pin_rate_limiter_locks_after_5_wrong_attempts_for_5_minutes(self) -> None:
        limiter = robot_safety.PinRateLimiter(max_attempts=5, lockout_sec=300.0)
        t0 = 1000.0
        for i in range(4):
            fails, lock = limiter.record_failure("clientA", now_mono=t0 + i)
            self.assertEqual(fails, i + 1)
            self.assertIsNone(lock)
            self.assertIsNone(limiter.check_locked("clientA", now_mono=t0 + i))

        # 5th failure locks for 300 seconds
        fails, lock = limiter.record_failure("clientA", now_mono=t0 + 4)
        self.assertEqual(fails, 5)
        self.assertEqual(lock, 300)
        self.assertGreater(limiter.check_locked("clientA", now_mono=t0 + 100) or 0, 190)

        # Unlocks after 300 seconds
        self.assertIsNone(limiter.check_locked("clientA", now_mono=t0 + 305))

        # Success resets failure count
        limiter.record_failure("clientB", now_mono=t0)
        limiter.record_success("clientB")
        self.assertIsNone(limiter.check_locked("clientB", now_mono=t0 + 1))

    def test_relay_command_hmac_signing_and_tamper_rejection(self) -> None:
        token = "shared-lab-secret-token-2026"
        issued = 1700000000.0
        params = {"src_plate": 3, "dst_plate": 0, "volume_ul": 100.0, "solvent": "ethanol"}
        sig = robot_safety.sign_relay_command(token, "cmd-1", "single_transfer", params, issued)

        ok, msg = robot_safety.verify_relay_command(
            token, "cmd-1", "single_transfer", params, issued, sig, now_ts=issued + 5.0
        )
        self.assertTrue(ok, msg)

        # Tampering with params fails
        tampered = dict(params, volume_ul=999.0)
        ok_tamper, _ = robot_safety.verify_relay_command(
            token, "cmd-1", "single_transfer", tampered, issued, sig, now_ts=issued + 5.0
        )
        self.assertFalse(ok_tamper)

        # Wrong token fails
        ok_wrong, _ = robot_safety.verify_relay_command(
            "wrong-token", "cmd-1", "single_transfer", params, issued, sig, now_ts=issued + 5.0
        )
        self.assertFalse(ok_wrong)

        # Expired (> 60 s) fails
        ok_exp, _ = robot_safety.verify_relay_command(
            token, "cmd-1", "single_transfer", params, issued, sig, now_ts=issued + 120.0
        )
        self.assertFalse(ok_exp)

    def test_custom_plate_3_corner_geometry_and_validation(self) -> None:
        preset = robot_safety.normalize_plate_preset(
            {
                "name": "96-well Corning",
                "plate_slot": 1,
                "rows": 8,
                "cols": 12,
                "corner_a1": [100.0, 200.0],
                "corner_top_right": [199.0, 200.0],  # 9.0 mm pitch × 11
                "corner_bottom_left": [100.0, 263.0],  # 9.0 mm pitch × 7
                "default_z": 1950,
            }
        )
        self.assertAlmostEqual(preset["colPitchMm"], 9.0, places=2)
        self.assertAlmostEqual(preset["rowPitchMm"], 9.0, places=2)
        # Well H12 is index 95 -> (199.0, 263.0)
        self.assertEqual(robot_safety.compute_preset_well_xy(preset, 95), (199.0, 263.0))
        # Well B2 is index 13 -> (109.0, 209.0)
        self.assertEqual(robot_safety.compute_preset_well_xy(preset, 13), (109.0, 209.0))

        # Impossible pitch (< 2 mm) rejected
        with self.assertRaises(ValueError):
            robot_safety.normalize_plate_preset(
                {
                    "name": "Bad Pitch",
                    "plate_slot": 0,
                    "rows": 8,
                    "cols": 12,
                    "corner_a1": [100.0, 200.0],
                    "corner_top_right": [105.0, 200.0],
                    "corner_bottom_left": [100.0, 263.0],
                }
            )


class TestRobotPcAgentSafety(unittest.TestCase):
    def _make_agent(self, **kwargs) -> robot_pc_agent.RobotPcAgent:
        with mock.patch.object(robot_pc_agent, "_read_optional_text_file", return_value=""):
            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("ROBOWSKI_CONTROL_PIN", None)
                os.environ.pop("ROBOWSKI_RELAY_TOKEN", None)
                return robot_pc_agent.RobotPcAgent(
                    server_url="https://example-lab-pc.local",
                    **kwargs,
                )

    def test_pinless_hardware_backdoor_is_closed(self) -> None:
        # Starting with enable_hardware=True and NO pin and NO relay_token must keep hardware locked
        agent = self._make_agent(enable_hardware=True, control_pin="", relay_token="")
        self.assertFalse(agent.enable_hardware)
        res = agent.execute_command("c1", "home_xy", {})
        self.assertFalse(res["ok"])
        self.assertFalse(res["executed"])

    def test_unknown_solvent_and_tip_overflow_rejected_by_agent(self) -> None:
        agent = self._make_agent(enable_hardware=True, relay_token="secret-token")
        _install_fake_hardware_on_agent(agent, connected=True, homed=True)

        bad_solv = agent.execute_command(
            "c-solv",
            "single_transfer",
            {"src_plate": 3, "src_slot": 0, "dst_plate": 0, "dst_slot": 0, "volume_ul": 50, "solvent": "bad_solvent"},
            verified_relay=True,
        )
        self.assertFalse(bad_solv["ok"])
        self.assertIn("Unsupported solvent", bad_solv["humanMessage"])

        bad_tip = agent.execute_command(
            "c-tip",
            "single_transfer",
            {"src_plate": 3, "src_slot": 0, "dst_plate": 0, "dst_slot": 0, "volume_ul": 200, "tip_type": "50ul", "solvent": "ethanol"},
            verified_relay=True,
        )
        self.assertFalse(bad_tip["ok"])
        self.assertIn("exceeds the capacity", bad_tip["humanMessage"])

    def test_preemptive_software_stop_interrupts_during_busy_transfer(self) -> None:
        agent = self._make_agent(enable_hardware=True, relay_token="secret-token")
        release_transfer = threading.Event()
        zm, _gt, pt, _brb = _install_fake_hardware_on_agent(
            agent, connected=True, homed=True, tip_present=True, slow_transfer_event=release_transfer
        )
        zm.tip_on_zeus = "300ul"

        # Start a slow transfer in a worker thread (holding agent._hw_lock)
        worker_out: dict = {}

        def _run_transfer():
            worker_out["res"] = agent.execute_command(
                "c-move",
                "single_transfer",
                {
                    "src_plate": 3,
                    "src_slot": 0,
                    "dst_plate": 0,
                    "dst_slot": 0,
                    "volume_ul": 100,
                    "solvent": "ethanol",
                    "tip_type": "300ul",
                    "pick_tip": False,
                    "drop_tip": False,
                },
                verified_relay=True,
            )

        t = threading.Thread(target=_run_transfer, daemon=True)
        t.start()
        self.assertTrue(pt.transfer_started.wait(timeout=2.0), "Transfer should start inside worker thread")

        # Now fire Software Stop while the worker thread STILL holds _hw_lock!
        t_start = time.monotonic()
        stop_res = agent.execute_command("c-stop", "emergency_stop", {}, verified_relay=True)
        elapsed = time.monotonic() - t_start

        try:
            self.assertTrue(stop_res["ok"])
            self.assertTrue(stop_res["executed"])
            self.assertEqual(zm.emergency_stop_calls, [1])
            self.assertLess(elapsed, 0.5, "Software Stop must NOT wait behind the busy worker lock")
        finally:
            release_transfer.set()
            t.join(timeout=2.0)

    def test_no_silent_auto_home_and_refuse_home_with_tip_attached(self) -> None:
        agent = self._make_agent(enable_hardware=True, relay_token="secret-token")
        zm, gt, pt, _brb = _install_fake_hardware_on_agent(
            agent, connected=True, homed=False, tip_present=True
        )

        # 1. Motion command while unhomed must be refused (no silent auto-home)
        move_res = agent.execute_command(
            "c-unhomed",
            "move_to_container",
            {"plate_id": 3, "container_id": 0},
            verified_relay=True,
        )
        self.assertFalse(move_res["ok"])
        self.assertEqual(gt.homed_count, 0)
        self.assertIn("homed", move_res["humanMessage"].lower())

        # 2. Explicit home_xy must refuse while a tip is detected by Zeus
        home_blocked = agent.execute_command("c-home-tip", "home_xy", {}, verified_relay=True)
        self.assertFalse(home_blocked["ok"])
        self.assertEqual(gt.homed_count, 0)
        self.assertIn("tip", home_blocked["humanMessage"].lower())

        # 3. discard_tip IS allowed without prior homing so user can drop the stuck tip
        drop_res = agent.execute_command("c-drop", "discard_tip", {}, verified_relay=True)
        self.assertTrue(drop_res["ok"])
        self.assertEqual(pt.discard_calls, 1)
        self.assertFalse(zm.tip_present)

        # 4. Now home_xy succeeds cleanly and marks homed=True
        home_ok = agent.execute_command("c-home-ok", "home_xy", {}, verified_relay=True)
        self.assertTrue(home_ok["ok"])
        self.assertEqual(gt.homed_count, 1)
        self.assertTrue(agent.hw["homed"])

        # 5. Disconnected robot also refuses motion commands without auto-connecting & auto-homing
        agent.hw["connected"] = False
        agent.hw["homed"] = False
        disc_res = agent.execute_command(
            "c-disc",
            "move_to_container",
            {"plate_id": 3, "container_id": 0},
            verified_relay=True,
        )
        self.assertFalse(disc_res["ok"])
        self.assertIn("connect & home", disc_res["humanMessage"].lower())

    def test_direct_pin_lockout_on_agent(self) -> None:
        agent = self._make_agent(enable_hardware=True, control_pin="LabPin2026")
        _install_fake_hardware_on_agent(agent, connected=True, homed=True)

        for _ in range(4):
            r = agent.execute_command("bad", "check_tip_status", {}, supplied_pin="wrong", verified_relay=False)
            self.assertFalse(r["ok"])
            self.assertEqual(r.get("error"), "Invalid PIN")

        # 5th wrong PIN triggers lockout
        r5 = agent.execute_command("bad5", "check_tip_status", {}, supplied_pin="wrong", verified_relay=False)
        self.assertFalse(r5["ok"])
        self.assertIn("Locked", r5["humanMessage"])

        # Even the right PIN is blocked while locked out
        r_good = agent.execute_command("good", "check_tip_status", {}, supplied_pin="LabPin2026", verified_relay=False)
        self.assertFalse(r_good["ok"])
        self.assertEqual(r_good.get("error"), "PIN locked")

    def test_simulate_dry_run_mode_works_without_real_hardware(self) -> None:
        agent = self._make_agent(simulate=True, relay_token="dry-run-secret")
        self.assertTrue(agent.simulate)
        self.assertTrue(agent.enable_hardware)
        self.assertIn("Dry-Run Simulator", agent.robot_name)

        # Unhomed move refused even in dry-run mode
        r0 = agent.execute_command("s0", "move_to_container", {"plate_id": 3, "container_id": 0}, verified_relay=True)
        self.assertFalse(r0["ok"])

        # Connect & Home succeeds using built-in virtual hardware (no USB/CAN modules needed)
        r1 = agent.execute_command("s1", "init_hardware", {}, verified_relay=True)
        self.assertTrue(r1["ok"])
        self.assertTrue(r1["hardware"]["simulated"])
        self.assertTrue(r1["hardware"]["homed"])

        # Single transfer succeeds cleanly against virtual breadboard/pipetter
        r2 = agent.execute_command(
            "s2",
            "single_transfer",
            {
                "src_plate": 3,
                "src_slot": 0,
                "dst_plate": 0,
                "dst_slot": 0,
                "volume_ul": 120,
                "solvent": "ethanol",
                "tip_type": "auto",
                "src_z": 1900,
                "dst_z": 2100,
            },
            verified_relay=True,
        )
        self.assertTrue(r2["ok"], r2.get("humanMessage"))

        # Sideways XY jog while Z is lowered is blocked as crash prevention
        self.assertTrue(agent.execute_command("s3", "move_z", {"z": 1600}, verified_relay=True)["ok"])
        r4 = agent.execute_command("s4", "move_xy_rel", {"dx": 10, "dy": 0}, verified_relay=True)
        self.assertFalse(r4["ok"])
        self.assertIn("crash", r4["humanMessage"].lower())

    def test_find_zeus_dir_and_accurate_import_error_reporting(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            nested = root / "robowski_project" / "sub" / "zeus-pipetter"
            nested.mkdir(parents=True)
            (nested / "breadboard.py").write_text("X = 1\n", encoding="utf-8")
            (nested / "pipetter.py").write_text("import nonexistent_lab_driver_xyz\n", encoding="utf-8")
            (nested / "zeus.py").write_text("Z = 1\n", encoding="utf-8")

            # 1. Recursive discovery finds nested zeus-pipetter even when pointed at top repo folder with quotes
            agent = self._make_agent(
                enable_hardware=True,
                relay_token="secret-token",
                repo_path=f'"{root}"',
            )
            found = agent._find_zeus_dir()
            self.assertEqual(found, nested.resolve())

            # 2. Missing third-party import reports the actual missing module & PYTHON_EXE hint (NOT 'could not find main.py')
            orig_cwd = os.getcwd()
            try:
                with self.assertRaises(RuntimeError) as ctx:
                    agent._connect_hardware_only()
            finally:
                os.chdir(orig_cwd)
                for mod_name in ("breadboard", "pipetter", "zeus"):
                    sys.modules.pop(mod_name, None)
            err_msg = str(ctx.exception)
            self.assertIn("nonexistent_lab_driver_xyz", err_msg)
            self.assertIn("PYTHON_EXE=", err_msg)
            self.assertNotIn("Could not find Robowski's", err_msg)


class TestBackendRelayHardening(unittest.TestCase):
    """Tests app.py relay endpoints directly when FastAPI is installed in the test Python env."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.app_mod = None
        cls.client = None
        try:
            from fastapi.testclient import TestClient  # type: ignore
            import app as backend_app  # type: ignore

            cls.app_mod = backend_app
            cls.client = TestClient(backend_app.app)
        except Exception:
            cls.app_mod = None
            cls.client = None

    def setUp(self) -> None:
        if self.app_mod is None:
            self.skipTest("FastAPI / app dependencies not installed in this Python runtime")
        # Reset relay state & PIN limiter cleanly for each test
        mod = self.app_mod
        with mod._RELAY_LOCK:
            mod._RELAY_STATE["pushedAt"] = 0.0
            mod._RELAY_STATE["status"] = None
            mod._RELAY_STATE["pendingCommand"] = None
            mod._RELAY_STATE["stopSignal"] = None
            mod._RELAY_STATE["activeCommandId"] = None
            mod._RELAY_STATE["pollGen"] = 0
            mod._RELAY_STATE["commands"].clear()
            mod._RELAY_STATE["waiters"].clear()
        mod._PIN_RATE_LIMITER = robot_safety.PinRateLimiter(max_attempts=5, lockout_sec=300.0)

    def test_status_only_push_never_steals_commands_or_interrupts_long_poll(self) -> None:
        mod = self.app_mod
        assert mod is not None and self.client is not None

        with mock.patch.object(mod, "_get_relay_token", return_value="top-secret-relay"):
            # Seed online status
            r0 = self.client.post(
                "/api/robot/relay/push",
                headers={"X-Robowski-Agent-Token": "top-secret-relay"},
                json={"status": {"state": "idle", "hardware": {"controlEnabled": True, "connected": True, "homed": True}}, "waitSec": 0.0},
            )
            self.assertEqual(r0.status_code, 200)
            with mod._RELAY_LOCK:
                gen_before = mod._RELAY_STATE["pollGen"]
                mod._RELAY_STATE["pendingCommand"] = {
                    "id": "cmd-keep-me",
                    "command": "move_idle",
                    "params": {},
                    "issuedAt": time.time(),
                    "signature": "sig",
                    "createdAt": time.time(),
                }

            # A fire-and-forget statusOnly push MUST update status without bumping pollGen or popping pendingCommand
            r_so = self.client.post(
                "/api/robot/relay/push",
                headers={"X-Robowski-Agent-Token": "top-secret-relay"},
                json={
                    "status": {"state": "running", "headline": "Micro-step update"},
                    "waitSec": 0.0,
                    "statusOnly": True,
                },
            )
            self.assertEqual(r_so.status_code, 200)
            self.assertTrue(r_so.json().get("statusOnly"))
            self.assertNotIn("pendingCommand", r_so.json())
            with mod._RELAY_LOCK:
                self.assertEqual(mod._RELAY_STATE["pollGen"], gen_before)
                self.assertIsNotNone(mod._RELAY_STATE["pendingCommand"])
                self.assertEqual(mod._RELAY_STATE["pendingCommand"]["id"], "cmd-keep-me")
                self.assertEqual(mod._RELAY_STATE["status"]["headline"], "Micro-step update")

            # Now a real poller push DOES pop the pending command cleanly
            r_poll = self.client.post(
                "/api/robot/relay/push",
                headers={"X-Robowski-Agent-Token": "top-secret-relay"},
                json={"status": {"state": "idle"}, "waitSec": 0.0},
            )
            self.assertEqual(r_poll.status_code, 200)
            self.assertEqual((r_poll.json().get("pendingCommand") or {}).get("id"), "cmd-keep-me")

    def test_relay_requires_token_and_never_exposes_pin(self) -> None:
        mod = self.app_mod
        assert mod is not None and self.client is not None

        # Without relay token configured -> HTTP 503
        with mock.patch.object(mod, "_get_relay_token", return_value=""):
            r = self.client.post("/api/robot/relay/push", json={"status": {"state": "idle"}})
            self.assertEqual(r.status_code, 503)

        # With token configured, wrong token -> HTTP 403
        with mock.patch.object(mod, "_get_relay_token", return_value="top-secret-relay"):
            r_bad = self.client.post(
                "/api/robot/relay/push",
                headers={"X-Robowski-Agent-Token": "wrong"},
                json={"status": {"state": "idle"}},
            )
            self.assertEqual(r_bad.status_code, 403)

            # Valid push seeds relay status with controlEnabled=True and reports longPollSupported=True
            r_ok = self.client.post(
                "/api/robot/relay/push",
                headers={"X-Robowski-Agent-Token": "top-secret-relay"},
                json={"status": {"state": "idle", "hardware": {"controlEnabled": True, "connected": True, "homed": True}}, "waitSec": 0.0},
            )
            self.assertEqual(r_ok.status_code, 200)
            self.assertTrue(r_ok.json().get("longPollSupported"))

            # Queue a command from browser with PIN in a background thread while a real long-poll waits
            with mock.patch.object(mod, "_get_control_pin", return_value="LabSecret99"):
                lp_holder: dict = {}

                def _long_poll() -> None:
                    t0 = time.monotonic()
                    lp_holder["resp"] = self.client.post(
                        "/api/robot/relay/push",
                        headers={"X-Robowski-Agent-Token": "top-secret-relay"},
                        json={"status": {"state": "idle", "hardware": {"controlEnabled": True, "connected": True, "homed": True}}, "waitSec": 5.0},
                    )
                    lp_holder["elapsed"] = time.monotonic() - t0

                lp_thread = threading.Thread(target=_long_poll, daemon=True)
                lp_thread.start()
                time.sleep(0.08)

                cmd_resp_holder: dict = {}

                def _send_cmd() -> None:
                    cmd_resp_holder["resp"] = self.client.post(
                        "/api/robot/command",
                        headers={"X-Robowski-Pin": "LabSecret99"},
                        json={"command": "check_tip_status", "params": {}},
                    )

                t = threading.Thread(target=_send_cmd, daemon=True)
                t.start()

                lp_thread.join(timeout=2.0)
                self.assertIn("resp", lp_holder)
                self.assertEqual(lp_holder["resp"].status_code, 200)
                self.assertLess(lp_holder["elapsed"], 1.5)
                pending = lp_holder["resp"].json().get("pendingCommand")

                self.assertIsNotNone(pending)
                # CRITICAL: PIN must NEVER appear in the relay push payload!
                self.assertNotIn("pin", pending)
                self.assertIn("signature", pending)
                self.assertIn("issuedAt", pending)
                # Verify HMAC signature matches
                sig_ok, _ = robot_safety.verify_relay_command(
                    "top-secret-relay",
                    pending["id"],
                    pending["command"],
                    pending["params"],
                    pending["issuedAt"],
                    pending["signature"],
                )
                self.assertTrue(sig_ok)

                # Ack running, then post result
                ack_r = self.client.post(
                    "/api/robot/relay/ack",
                    headers={"X-Robowski-Agent-Token": "top-secret-relay"},
                    json={"commandId": pending["id"], "state": "running"},
                )
                self.assertEqual(ack_r.status_code, 200)

                st_r = self.client.get(f"/api/robot/command/{pending['id']}")
                self.assertEqual(st_r.json()["state"], "running")

                res_r = self.client.post(
                    "/api/robot/relay/result",
                    headers={"X-Robowski-Agent-Token": "top-secret-relay"},
                    json={
                        "commandId": pending["id"],
                        "ok": True,
                        "executed": True,
                        "command": "check_tip_status",
                        "humanMessage": "No tip attached",
                    },
                )
                self.assertEqual(res_r.status_code, 200)
                t.join(timeout=3.0)
                self.assertEqual(cmd_resp_holder["resp"].status_code, 200)
                self.assertTrue(cmd_resp_holder["resp"].json()["executed"])

    def test_cancel_queued_command_and_pin_lockout(self) -> None:
        mod = self.app_mod
        assert mod is not None and self.client is not None

        with (
            mock.patch.object(mod, "_get_relay_token", return_value="top-secret-relay"),
            mock.patch.object(mod, "_get_control_pin", return_value="LabSecret99"),
        ):
            # Seed online relay
            self.client.post(
                "/api/robot/relay/push",
                headers={"X-Robowski-Agent-Token": "top-secret-relay"},
                json={"status": {"state": "idle", "hardware": {"controlEnabled": True, "connected": True, "homed": True}}},
            )

            # 5 wrong PINs trigger HTTP 429 lockout
            for _ in range(4):
                r = self.client.post(
                    "/api/robot/command",
                    headers={"X-Robowski-Pin": "wrong"},
                    json={"command": "check_tip_status", "params": {}},
                )
                self.assertEqual(r.status_code, 403)
            r5 = self.client.post(
                "/api/robot/command",
                headers={"X-Robowski-Pin": "wrong"},
                json={"command": "check_tip_status", "params": {}},
            )
            self.assertEqual(r5.status_code, 429)

            # Reset limiter, queue a command, and cancel it before the agent picks it up
            mod._PIN_RATE_LIMITER = robot_safety.PinRateLimiter(max_attempts=5, lockout_sec=300.0)
            cmd_resp_holder: dict = {}

            def _send_cmd():
                cmd_resp_holder["resp"] = self.client.post(
                    "/api/robot/command",
                    headers={"X-Robowski-Pin": "LabSecret99"},
                    json={"command": "move_idle", "params": {}},
                )

            t = threading.Thread(target=_send_cmd, daemon=True)
            t.start()

            cmd_id = None
            for _ in range(30):
                with mod._RELAY_LOCK:
                    pc = mod._RELAY_STATE.get("pendingCommand")
                    if pc:
                        cmd_id = pc["id"]
                        break
                time.sleep(0.05)

            self.assertIsNotNone(cmd_id)
            cancel_r = self.client.post(
                f"/api/robot/command/{cmd_id}/cancel",
                headers={"X-Robowski-Pin": "LabSecret99"},
            )
            self.assertEqual(cancel_r.status_code, 200)
            self.assertTrue(cancel_r.json()["cancelled"])

            t.join(timeout=3.0)
            self.assertEqual(cmd_resp_holder["resp"].status_code, 200)
            self.assertEqual(cmd_resp_holder["resp"].json().get("state"), "cancelled")


class TestRobowskiScriptRunner(unittest.TestCase):
    def test_script_param_validation_and_security_guards(self) -> None:
        import base64

        fake_xlsx_b64 = base64.b64encode(b"PK\x03\x04dummy-xlsx-content").decode("ascii")

        # Valid main_auto_liquid_height with upload
        clean = robot_safety.validate_robot_command_params(
            "run_robowski_script",
            {
                "script": "main_auto_liquid_height",
                "excel_source": "upload",
                "excel_filename": "my_run.xlsx",
                "excel_base64": fake_xlsx_b64,
                "plate_barcodes": "1, 2",
                "plate_dilution": "0, 0",
                "reaction_temperature": 25.5,
                "initial_level_source": "liquid_surface_height",
            },
        )
        self.assertEqual(clean["script"], "main_auto_liquid_height")
        self.assertEqual(clean["plate_barcodes"], "1,2")
        self.assertEqual(clean["initial_level_source"], "liquid_surface_height")

        # Reject unknown script / injection attempt
        with self.assertRaises(ValueError):
            robot_safety.validate_robot_command_params(
                "run_robowski_script", {"script": "evil.py; rm -rf /", "excel_source": "none"}
            )

        # Reject path traversal in existing Excel path
        with self.assertRaises(ValueError):
            robot_safety.validate_robot_command_params(
                "run_robowski_script",
                {"script": "main", "excel_source": "existing", "excel_rel_path": "../../secret.xlsx"},
            )

        # Reject non-ZIP upload disguised as .xlsx
        with self.assertRaises(ValueError):
            robot_safety.validate_robot_command_params(
                "run_robowski_script",
                {
                    "script": "main",
                    "excel_source": "upload",
                    "excel_filename": "fake.xlsx",
                    "excel_base64": base64.b64encode(b"not a zip file").decode("ascii"),
                },
            )

        # Reject measure_spectrum without blanking confirmation
        with self.assertRaises(ValueError):
            robot_safety.validate_robot_command_params(
                "run_robowski_script",
                {"script": "measure_spectrum", "match_uuid": False, "blanking_confirmed": False},
            )

        # Accept measure_spectrum without Excel when match_uuid=False and blanking confirmed
        spec_clean = robot_safety.validate_robot_command_params(
            "run_robowski_script",
            {
                "script": "measure_spectrum",
                "match_uuid": False,
                "blanking_confirmed": True,
                "start_id": 2,
                "end_id": 10,
                "only_do_ids": "2, 5, 8",
            },
        )
        self.assertEqual(spec_clean["only_do_ids"], "2,5,8")

    def test_headless_shim_drives_all_four_scripts_1_to_1(self) -> None:
        import json
        import tempfile
        import robowski_script_runner

        with tempfile.TemporaryDirectory() as tmp:
            zeus_dir = Path(tmp) / "zeus-pipetter"
            zeus_dir.mkdir()
            out_json = Path(tmp) / "captured.json"

            # Synthetic 1-to-1 copy of main_auto_liquid_height.py prompts
            (zeus_dir / "main_auto_liquid_height.py").write_text(
                f"""
import json, PySimpleGUI as sg
ev1, v1 = sg.Window('Excel file path', [[sg.Input(key='-FILE_PATH-')]]).read()
ev2, _ = sg.Window('Check the input', [[sg.Button('Yes, proceed')]]).read()
ev3, v3 = sg.Window('Initial liquid level', [[sg.Radio('vol', 'SRC', key='volume')]]).read()
ev4, _ = sg.Window('Check stock solution volumes', [[sg.Table(values=[['subA', 3, 0]], headings=['substance', 'plate', 'container'])], [sg.Button('Yes, proceed')]]).read()
with open({str(out_json)!r}, 'w') as f:
    json.dump({{'ev1': ev1, 'v1': v1, 'ev2': ev2, 'ev3': ev3, 'v3': v3, 'ev4': ev4}}, f)
""",
                encoding="utf-8",
            )

            # Synthetic 1-to-1 copy of main.py prompts
            (zeus_dir / "main.py").write_text(
                f"""
import json, PySimpleGUI as sg
ev1, v1 = sg.Window('Excel file path', [[sg.Input(key='-FILE_PATH-')]]).read()
ev2, v2 = sg.Window('Yes or No Input', [[sg.Text('Check liquid surface height in vials?')]]).read()
ev3, _ = sg.Window('Time Delay Option', [[sg.Text('Do you need delay between substances?')]]).read()
ev4, v4 = sg.Window('Substance Delays', [[sg.Input(key='solvent')], [sg.Input(key='A_1')]]).read()
ev5, _ = sg.Window('Pipetting Method Selection', [[sg.Button('x', key='by_vial')]]).read()
with open({str(out_json)!r}, 'w') as f:
    json.dump({{'ev1': ev1, 'v1': v1, 'v2': v2, 'ev3': ev3, 'v4': v4, 'ev5': ev5}}, f)
""",
                encoding="utf-8",
            )

            # Synthetic 1-to-1 copy of diluter.py prompts
            (zeus_dir / "diluter.py").write_text(
                f"""
import json, PySimpleGUI as sg
ev1, v1 = sg.Window('Crude Volume Input', [[sg.InputText(key='CRUDE_VOL')]]).read()
ev2, v2 = sg.Window('Excel file', [[sg.Input()]]).read()
ev3, v3 = sg.Window('Dilution', [[sg.Text('Which plate do you want to dilute?')]]).read()
ev4, v4 = sg.Window('Dilution', [[sg.Text('Dilute 2 times for plate 1.')], [sg.Text('What is the second destination plate?')]]).read()
ev5, v5 = sg.Window('Volume Input', [[sg.InputText(key='VOLUME1')]]).read()
ev6, v6 = sg.Window('Event ID Setup', [[sg.InputText(key='A_start_alpha')]]).read()
ev7, _ = sg.Window('Visible / Invisible Element Demo', [[sg.Text('Dilution summary, check carefully!')]]).read()
with open({str(out_json)!r}, 'w') as f:
    json.dump({{'v1': v1, 'v2': str(v2[0]), 'v3': v3[0], 'v4': [v4[0], v4[1]], 'v5': v5, 'v6_vals': [int(x) for x in v6.values()], 'ev7': ev7}}, f)
""",
                encoding="utf-8",
            )

            # Synthetic 1-to-1 copy of measure_spectrum.py prompts
            (zeus_dir / "measure_spectrum.py").write_text(
                f"""
import json, PySimpleGUI as sg
ev1, _ = sg.Window('Yes or No', [[sg.Text('Do you need spectrum match to UUID?')]]).read()
ev2, v2 = sg.Window('Excel file', [[sg.Input()]]).read()
ev3, v3 = sg.Window('Plate barcode', [[sg.Input()]]).read()
ev4, v4 = sg.Window('Yes or No Input', [[sg.Text('Wash Nanodrop pedestal?')]]).read()
ev5, _ = sg.Window('Yes or No', [[sg.Text('Have you prepared the software and done blanking?')]]).read()
ev6, v6 = sg.Window('Dilution', [[sg.Text('Please enter the starting and ending id.')]]).read()
with open({str(out_json)!r}, 'w') as f:
    json.dump({{'ev1': ev1, 'excel': v2[0], 'pb': v3[0], 'wash': v4['yes'], 'ev5': ev5, 'ids': [v6[0], v6[1], v6[2]]}}, f)
""",
                encoding="utf-8",
            )

            orig_cwd = os.getcwd()
            try:
                # 1. main_auto_liquid_height
                rc = robowski_script_runner.run_robowski_script(
                    {
                        "script": "main_auto_liquid_height",
                        "zeus_dir": str(zeus_dir),
                        "excel_path": "/tmp/run1.xlsx",
                        "plate_barcodes": "1,2",
                        "plate_dilution": "0,0",
                        "reaction_temperature": 30,
                        "initial_level_source": "liquid_surface_height",
                    }
                )
                self.assertEqual(rc, 0)
                d1 = json.loads(out_json.read_text(encoding="utf-8"))
                self.assertEqual(d1["v1"]["-FILE_PATH-"], "/tmp/run1.xlsx")
                self.assertEqual(d1["v1"]["-PLATE_BARCODES-"], "1,2")
                self.assertTrue(d1["v3"]["liquid_surface_height"])
                self.assertEqual(d1["ev4"], "Yes, proceed")

                # 2. main.py
                rc = robowski_script_runner.run_robowski_script(
                    {
                        "script": "main",
                        "zeus_dir": str(zeus_dir),
                        "excel_path": "/tmp/run2.xlsx",
                        "check_liquid_height": True,
                        "enable_time_delay": True,
                        "substance_delays": {"solvent": 0, "A_1": 5},
                        "pipetting_method": "by_vial",
                    }
                )
                self.assertEqual(rc, 0)
                d2 = json.loads(out_json.read_text(encoding="utf-8"))
                self.assertTrue(d2["v2"]["yes"])
                self.assertEqual(d2["ev3"], "YES")
                self.assertEqual(d2["v4"]["A_1"], "5")
                self.assertEqual(d2["ev5"], "by_vial")

                # 3. diluter.py
                rc = robowski_script_runner.run_robowski_script(
                    {
                        "script": "diluter",
                        "zeus_dir": str(zeus_dir),
                        "excel_path": "/tmp/run3.xlsx",
                        "crude_volume_ul": 450,
                        "source_plate_barcode": 7,
                        "dest_barcode_0": 8,
                        "dest_barcode_1": 9,
                        "dilution_volumes": [400, 50, 0, 900, 100, 0],
                    }
                )
                self.assertEqual(rc, 0)
                d3 = json.loads(out_json.read_text(encoding="utf-8"))
                self.assertEqual(d3["v1"]["CRUDE_VOL"], "450")
                self.assertEqual(d3["v3"], "7")
                self.assertEqual(d3["v4"], ["8", "9"])
                self.assertEqual(d3["v5"]["VOLUME4"], "900")
                self.assertEqual(len(d3["v6_vals"]), 12)
                self.assertEqual(d3["ev7"], "Correct, proceed!")

                # 4. measure_spectrum.py
                rc = robowski_script_runner.run_robowski_script(
                    {
                        "script": "measure_spectrum",
                        "zeus_dir": str(zeus_dir),
                        "excel_path": "/tmp/run4.xlsx",
                        "match_uuid": True,
                        "plate_barcode": 12,
                        "wash_pedestal": False,
                        "blanking_confirmed": True,
                        "start_id": 1,
                        "end_id": 20,
                        "only_do_ids": "1,3,5",
                    }
                )
                self.assertEqual(rc, 0)
                d4 = json.loads(out_json.read_text(encoding="utf-8"))
                self.assertEqual(d4["ev1"], "Yes")
                self.assertEqual(d4["pb"], "12")
                self.assertFalse(d4["wash"])
                self.assertEqual(d4["ev5"], "Yes")
                self.assertEqual(d4["ids"], ["1", "20", "1,3,5"])
            finally:
                os.chdir(orig_cwd)
                sys.modules.pop("PySimpleGUI", None)

    def test_agent_launches_streams_and_stops_script_subprocess(self) -> None:
        import base64
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            zeus_dir = Path(tmp) / "zeus-pipetter"
            zeus_dir.mkdir()
            data_dir = Path(tmp) / "data"
            data_dir.mkdir()
            (zeus_dir / "main.py").write_text(
                "import time\nprint('HELLO_FROM_MAIN', flush=True)\ntime.sleep(30)\n",
                encoding="utf-8",
            )
            # Mark folder as valid zeus_dir (requires pipetter.py + zeus.py + breadboard.py)
            (zeus_dir / "pipetter.py").write_text("# stub\n", encoding="utf-8")
            (zeus_dir / "zeus.py").write_text("# stub\n", encoding="utf-8")
            (zeus_dir / "breadboard.py").write_text("# stub\n", encoding="utf-8")

            with mock.patch.dict(os.environ, {"ROBOCHEM_DATA_PATH": str(data_dir)}):
                agent = robot_pc_agent.RobotPcAgent(
                    server_url="http://localhost:8000",
                    enable_hardware=True,
                    repo_path=str(zeus_dir),
                    relay_token="test-relay",
                    control_pin="123456",
                )
                fake_xlsx_b64 = base64.b64encode(b"PK\x03\x04fake-workbook").decode("ascii")
                res = agent.execute_command(
                    "cmd-script-1",
                    "run_robowski_script",
                    {
                        "script": "main",
                        "excel_source": "upload",
                        "excel_filename": "smoke.xlsx",
                        "excel_base64": fake_xlsx_b64,
                        "plate_barcodes": "1",
                        "plate_dilution": "0",
                        "reaction_temperature": 25,
                    },
                    verified_relay=True,
                )
                self.assertTrue(res["ok"], res)
                self.assertTrue(agent._is_script_running())

                # Wait briefly for stdout line to arrive
                deadline = time.monotonic() + 5.0
                while time.monotonic() < deadline:
                    sr = agent.hw.get("scriptRun") or {}
                    if any("HELLO_FROM_MAIN" in ln for ln in sr.get("logTail", [])):
                        break
                    time.sleep(0.1)
                self.assertTrue(
                    any("HELLO_FROM_MAIN" in ln for ln in (agent.hw.get("scriptRun") or {}).get("logTail", []))
                )

                # Conflicting hardware move must be blocked while script runs
                blocked = agent.execute_command("cmd-blocked", "move_idle", {}, verified_relay=True)
                self.assertFalse(blocked["ok"])
                self.assertEqual(blocked.get("error"), "Script active")

                # Stop script immediately
                stopped = agent.execute_command("cmd-stop", "stop_robowski_script", {}, verified_relay=True)
                self.assertTrue(stopped["ok"])
                self.assertFalse(agent._is_script_running())
                self.assertEqual((agent.hw.get("scriptRun") or {}).get("state"), "stopped")

    def test_any_robot_path_custom_save_dir_and_system_path_guards(self) -> None:
        import base64
        import tempfile

        fake_xlsx_b64 = base64.b64encode(b"PK\x03\x04custom-workbook").decode("ascii")

        # Reject OS system paths & UNC paths
        for bad_path in (
            r"C:\Windows\System32\run.xlsx",
            r"\\evil-server\share\run.xlsx",
            "/etc/run.xlsx",
            r"C:\Users\Roboski2\..\Windows\run.xlsx",
        ):
            with self.assertRaises(ValueError):
                robot_safety.validate_robot_command_params(
                    "run_robowski_script",
                    {"script": "main", "excel_source": "robot_path", "excel_full_path": bad_path},
                )
        with self.assertRaises(ValueError):
            robot_safety.validate_robot_command_params(
                "run_robowski_script",
                {
                    "script": "main",
                    "excel_source": "upload",
                    "excel_filename": "a.xlsx",
                    "excel_base64": fake_xlsx_b64,
                    "save_dir": r"C:\Windows\Temp",
                },
            )

        with tempfile.TemporaryDirectory() as tmp:
            external_dir = Path(tmp) / "desktop_anywhere"
            external_dir.mkdir()
            ext_xlsx = external_dir / "my_exp.xlsx"
            ext_xlsx.write_bytes(b"PK\x03\x04valid-external-xlsx")

            custom_save_dir = Path(tmp) / "my_custom_save_location"
            data_dir = Path(tmp) / "data"
            data_dir.mkdir()

            with mock.patch.dict(os.environ, {"ROBOCHEM_DATA_PATH": str(data_dir)}):
                agent = robot_pc_agent.RobotPcAgent(
                    server_url="http://localhost:8000",
                    enable_hardware=True,
                    relay_token="test-relay",
                    control_pin="123456",
                )
                # 1. Run an .xlsx from ANY non-system folder in place
                resolved = agent._prepare_script_excel_path(
                    {"excel_source": "robot_path", "excel_full_path": f'"{ext_xlsx}"'}
                )
                self.assertEqual(Path(resolved).resolve(), ext_xlsx.resolve())

                # 2. Save uploaded recipe into a user-chosen custom folder
                saved = agent._prepare_script_excel_path(
                    {
                        "excel_source": "upload",
                        "excel_filename": "amidation.xlsx",
                        "excel_base64": fake_xlsx_b64,
                        "save_dir": str(custom_save_dir),
                    }
                )
                saved_path = Path(saved).resolve()
                self.assertTrue(saved_path.is_file())
                self.assertEqual(saved_path.parent, custom_save_dir.resolve())

    def test_dilution_sheet_validation_and_xlsx_writer(self) -> None:
        import tempfile

        valid_rows = [
            {
                "substance": "reaction_crude",
                "breadboard_plate_id": 0,
                "container_id": 0,
                "solvent": "ethanol",
                "density": 0.789,
                "volume": 500,
                "liquid_surface_height": 2112,
                "pipetting_mode": "empty",
            },
            {
                "substance": "diluting_solvent_0",
                "breadboard_plate_id": 6,
                "container_id": 0,
                "solvent": "ethanol",
                "density": 0.789,
                "volume": 80000,
                "liquid_surface_height": 1743,
                "pipetting_mode": "empty",
            },
            {
                "substance": "diluting_solvent_1",
                "breadboard_plate_id": 6,
                "container_id": 1,
                "solvent": "MeCN",
                "density": 0.786,
                "volume": 60000,
                "liquid_surface_height": 1837,
                "pipetting_mode": "empty",
            },
        ]

        # Valid diluter payload with dilution_sheet_rows
        clean = robot_safety.validate_robot_command_params(
            "run_robowski_script",
            {
                "script": "diluter",
                "excel_source": "existing",
                "excel_rel_path": "exp1.xlsx",
                "crude_volume_ul": 500,
                "source_plate_barcode": 1,
                "dest_barcode_0": 2,
                "dest_barcode_1": 3,
                "dilution_volumes": [0, 50, 950, 0, 50, 950],
                "update_dilution_sheet": True,
                "dilution_sheet_rows": valid_rows,
            },
        )
        self.assertTrue(clean["update_dilution_sheet"])
        self.assertEqual(len(clean["dilution_sheet_rows"]), 3)
        self.assertEqual(clean["dilution_sheet_rows"][2]["solvent"], "MeCN")

        # Missing diluting_solvent_1 must fail validation
        with self.assertRaises(ValueError):
            robot_safety.validate_robot_command_params(
                "run_robowski_script",
                {
                    "script": "diluter",
                    "excel_source": "existing",
                    "excel_rel_path": "exp1.xlsx",
                    "dilution_volumes": [0, 50, 950, 0, 0, 0],
                    "dilution_sheet_rows": valid_rows[:2],
                },
            )

        # Invalid container_id on jar plate6 (max is 1) must fail validation
        bad_jar = [dict(valid_rows[0]), dict(valid_rows[1], container_id=5), dict(valid_rows[2])]
        with self.assertRaises(ValueError):
            robot_safety.validate_robot_command_params(
                "run_robowski_script",
                {
                    "script": "diluter",
                    "excel_source": "existing",
                    "excel_rel_path": "exp1.xlsx",
                    "dilution_volumes": [0, 50, 950, 0, 0, 0],
                    "dilution_sheet_rows": bad_jar,
                },
            )

        # If openpyxl is available, verify writing & preserving other sheets
        if robot_pc_agent.openpyxl is not None:
            with tempfile.TemporaryDirectory() as tmp:
                wb_path = Path(tmp) / "run_test.xlsx"
                wb = robot_pc_agent.openpyxl.Workbook()
                ws = wb.active
                ws.title = "reactions_with_run_info"
                ws.append(["local_index", "global_index"])
                ws.append([0, 0])
                wb.save(wb_path)
                wb.close()

                agent = robot_pc_agent.RobotPcAgent(
                    server_url="http://localhost:8000",
                    enable_hardware=True,
                    relay_token="test-relay",
                    control_pin="123456",
                )
                summary = agent._write_dilution_sheet_to_xlsx(str(wb_path), clean["dilution_sheet_rows"])
                self.assertIn("diluting_solvent_0=ethanol@plate6:0", summary)

                wb2 = robot_pc_agent.openpyxl.load_workbook(wb_path, data_only=True)
                try:
                    self.assertIn("reactions_with_run_info", wb2.sheetnames)
                    self.assertIn("stock_solutions_dilution", wb2.sheetnames)
                    dws = wb2["stock_solutions_dilution"]
                    drows = list(dws.iter_rows(values_only=True))
                    self.assertEqual(
                        list(drows[0]),
                        [
                            "substance",
                            "breadboard_plate_id",
                            "container_id",
                            "solvent",
                            "density",
                            "volume",
                            "liquid_surface_height",
                            "pipetting_mode",
                        ],
                    )
                    self.assertEqual(len(drows), 4)
                    self.assertEqual(drows[2][0], "diluting_solvent_0")
                    self.assertEqual(drows[2][1], 6)
                    self.assertEqual(drows[3][3], "MeCN")
                finally:
                    wb2.close()

    def test_native_multi_stage_diluter_validation_and_execution(self):
        # 1) Validation checks: valid 2-stage serial dilution (20x * 25x = 500x) with >1000 uL solvent pass splitting
        valid_params = {
            "crude_volume_ul": 500,
            "wells": [0, 1, 2],
            "stages": [
                {
                    "label": "Stage 1 (20x)",
                    "src_plate": 0,
                    "dst_plate": 1,
                    "aliquot_ul": 50,
                    "solvent_ul": 1200,  # >1000 uL -> auto-splits into 2 x 600 uL passes
                    "pre_dilute_source_ul": 0,
                    "solvent": "ethanol",
                    "source_kind": "jar",
                    "source_plate": 6,
                    "source_pos": 0,
                    "source_fill_ml": 85,
                    "dispense_order": "solvent_first",
                    "prewet": True,
                    "mix_after": True,
                    "mix_cycles": 3,
                    "fresh_tip_per_vial": True,
                },
                {
                    "label": "Stage 2 (25x)",
                    "src_plate": 1,
                    "dst_plate": 2,
                    "aliquot_ul": 40,
                    "solvent_ul": 960,
                    "pre_dilute_source_ul": 0,
                    "solvent": "MeCN",
                    "source_kind": "jar",
                    "source_plate": 6,
                    "source_pos": 1,
                    "source_fill_ml": 80,
                    "dispense_order": "solvent_first",
                    "prewet": True,
                    "mix_after": True,
                    "mix_cycles": 2,
                    "fresh_tip_per_vial": True,
                },
            ],
            "drop_tip_at_end": True,
        }
        clean = robot_safety.validate_robot_command_params("native_dilute_start", valid_params)
        self.assertEqual(len(clean["stages"]), 2)
        self.assertEqual(clean["wells"], [0, 1, 2])

        # Reject destination vial overflow (>2000 uL)
        bad_overflow = copy.deepcopy(valid_params)
        bad_overflow["stages"][0]["aliquot_ul"] = 500
        bad_overflow["stages"][0]["solvent_ul"] = 1600
        with self.assertRaises(ValueError):
            robot_safety.validate_robot_command_params("native_dilute_start", bad_overflow)

        # Reject same src & dst plate
        bad_same_plate = copy.deepcopy(valid_params)
        bad_same_plate["stages"][0]["dst_plate"] = 0
        with self.assertRaises(ValueError):
            robot_safety.validate_robot_command_params("native_dilute_start", bad_same_plate)

        # Reject jar placed on bottle slot plate3
        bad_jar_slot = copy.deepcopy(valid_params)
        bad_jar_slot["stages"][0]["source_plate"] = 3
        with self.assertRaises(ValueError):
            robot_safety.validate_robot_command_params("native_dilute_start", bad_jar_slot)

        # 2) Execute full 2-stage dilution in simulate dry-run mode on RobotPcAgent
        agent = robot_pc_agent.RobotPcAgent(
            server_url="http://localhost:8000",
            enable_hardware=True,
            relay_token="test-relay",
            control_pin="123456",
            simulate=True,
        )
        init_res = agent.execute_command("init-nd", "init_hardware", {}, supplied_pin="123456")
        self.assertTrue(init_res["ok"])

        start_res = agent.execute_command("run-nd", "native_dilute_start", valid_params, supplied_pin="123456")
        self.assertTrue(start_res["ok"], start_res)
        self.assertTrue(start_res["executed"])

        # Wait up to 4s for dry-run worker thread to complete cleanly
        for _ in range(80):
            nd_state = agent.hw.get("nativeDilution")
            if isinstance(nd_state, dict) and not nd_state.get("active"):
                break
            time.sleep(0.05)

        nd_final = agent.hw.get("nativeDilution")
        self.assertIsNotNone(nd_final)
        self.assertEqual(nd_final["state"], "completed", nd_final)
        self.assertEqual(nd_final["completedOps"], nd_final["totalOps"])
        self.assertEqual(nd_final["stages"][0]["stageFactor"], 25.0)
        self.assertEqual(nd_final["stages"][1]["stageFactor"], 25.0)
        self.assertEqual(nd_final["stages"][1]["cumulativeFactor"], 625.0)
        self.assertEqual(agent.hw["currentTip"], "")

        # 3) Validate 40 mL bottle fill & multi-bottle solvent_sources switching in dry-run worker
        split_bottle_params = {
            "crude_volume_ul": 500,
            "wells": [0, 1, 2, 3],
            "stages": [
                {
                    "label": "Split 40 mL Bottles",
                    "src_plate": 0,
                    "dst_plate": 1,
                    "aliquot_ul": 50,
                    "solvent_ul": 950,
                    "pre_dilute_source_ul": 0,
                    "solvent": "ethanol",
                    "source_kind": "bottle",
                    "source_plate": 3,
                    "source_pos": 0,
                    "source_fill_ml": 3.9,  # 1.9 mL usable above 2.0 mL dead -> covers wells 0 & 1 (1.9 mL), then switches to pos 1
                    "solvent_sources": [
                        {"source_kind": "bottle", "source_plate": 3, "source_pos": 0, "source_fill_ml": 3.9},
                        {"source_kind": "bottle", "source_plate": 3, "source_pos": 1, "source_fill_ml": 40.0},
                    ],
                    "dispense_order": "solvent_first",
                    "prewet": False,
                    "mix_after": False,
                    "mix_cycles": 0,
                    "fresh_tip_per_vial": True,
                }
            ],
            "drop_tip_at_end": True,
        }
        clean_split = robot_safety.validate_robot_command_params("native_dilute_start", split_bottle_params)
        self.assertEqual(len(clean_split["stages"][0]["solvent_sources"]), 2)
        self.assertEqual(clean_split["stages"][0]["solvent_sources"][1]["source_fill_ml"], 40.0)

        # Reject bottle fill > 42 mL
        bad_bottle_fill = copy.deepcopy(split_bottle_params)
        bad_bottle_fill["stages"][0]["solvent_sources"][1]["source_fill_ml"] = 45.0
        with self.assertRaises(ValueError):
            robot_safety.validate_robot_command_params("native_dilute_start", bad_bottle_fill)

        split_res = agent.execute_command("run-nd-split", "native_dilute_start", split_bottle_params, supplied_pin="123456")
        self.assertTrue(split_res["ok"], split_res)
        for _ in range(80):
            nd_state = agent.hw.get("nativeDilution")
            if isinstance(nd_state, dict) and not nd_state.get("active"):
                break
            time.sleep(0.05)
        nd_split_final = agent.hw.get("nativeDilution")
        self.assertIsNotNone(nd_split_final)
        self.assertEqual(nd_split_final["state"], "completed", nd_split_final)
        self.assertTrue(
            any("Switching solvent source to bottle plate3[1]" in line for line in nd_split_final.get("logTail", [])),
            nd_split_final.get("logTail"),
        )

    def test_dynamic_deck_layout_introspection_and_validation(self) -> None:
        # Roboski#1 (left hood) offline layout: plate0-2 vials, plate3 removed, plate4 jars, plate5-6 bottles
        brb1 = robot_pc_agent._SimBreadboard("Roboski#1")
        layout1 = robot_safety.introspect_deck_layout(brb1)
        self.assertEqual(len(layout1), 8)
        self.assertEqual(layout1[3]["slotCount"], 0)
        self.assertEqual(layout1[3]["label"], "plate3 (Removed)")
        self.assertEqual(layout1[4]["kind"], "jar")
        self.assertEqual(layout1[4]["slotCount"], 2)
        self.assertEqual(layout1[4]["label"], "plate4 (Jars 0–1)")
        self.assertEqual(layout1[5]["kind"], "bottle")
        self.assertEqual(layout1[5]["slotCount"], 8)
        self.assertEqual(layout1[6]["kind"], "bottle")
        self.assertEqual(layout1[6]["slotCount"], 8)

        # Validation with Roboski#1 rejects removed plate3, allows jar 1 on plate4 and bottle 7 on plate6
        with self.assertRaises(ValueError):
            robot_safety.validate_robot_command_params(
                "move_to_container",
                {"plate_id": 3, "container_id": 0},
                deck_layout=layout1,
            )

        ok_p4 = robot_safety.validate_robot_command_params(
            "move_to_container",
            {"plate_id": 4, "container_id": 1},
            deck_layout=layout1,
        )
        self.assertEqual(ok_p4["container_id"], 1)

        ok_p6 = robot_safety.validate_robot_command_params(
            "move_to_container",
            {"plate_id": 6, "container_id": 7},
            deck_layout=layout1,
        )
        self.assertEqual(ok_p6["container_id"], 7)

        # Robowski#2 (right hood): plate3-5 bottles (0-7), plate6-7 jars (0-1)
        brb2 = robot_pc_agent._SimBreadboard("Robowski#2")
        layout2 = robot_safety.introspect_deck_layout(brb2)
        self.assertEqual(layout2[3]["kind"], "bottle")
        self.assertEqual(layout2[3]["label"], "plate3 (Bottles 0–7)")
        self.assertEqual(layout2[6]["kind"], "jar")
        self.assertEqual(layout2[6]["slotCount"], 2)
        with self.assertRaises(ValueError):
            robot_safety.validate_robot_command_params(
                "move_to_container",
                {"plate_id": 6, "container_id": 7},
                deck_layout=layout2,
            )

        # Custom live breadboard object (e.g. 96-well plate3 + 20-tube plate7) is introspected dynamically
        class _CustomLivePlate:
            def __init__(self, count: int, ctype: str):
                self.containers = [type("C", (), {"name": ctype})() for _ in range(count)]

        class _CustomLiveBrb:
            def __init__(self):
                self.plate_list = [
                    _CustomLivePlate(54, "vial_2ml"),
                    _CustomLivePlate(54, "vial_2ml"),
                    _CustomLivePlate(54, "vial_2ml"),
                    _CustomLivePlate(96, "well_bio"),
                    _CustomLivePlate(8, "bottle_20ml"),
                    _CustomLivePlate(8, "bottle_20ml"),
                    _CustomLivePlate(2, "jar_100ml"),
                    _CustomLivePlate(20, "tube_1500ul"),
                ]

        live_layout = robot_safety.introspect_deck_layout(_CustomLiveBrb())
        self.assertEqual(live_layout[3]["kind"], "well")
        self.assertEqual(live_layout[3]["slotCount"], 96)
        self.assertEqual(live_layout[7]["kind"], "tube")
        self.assertEqual(live_layout[7]["slotCount"], 20)
        ok_live = robot_safety.validate_robot_command_params(
            "move_to_container",
            {"plate_id": 3, "container_id": 95},
            deck_layout=live_layout,
        )
        self.assertEqual(ok_live["container_id"], 95)

    def test_windows_config_file_detection_and_relay_unlock(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            # 1. Windows Explorer hidden-extension double suffix + missing scheme + KEY=VALUE
            (d / "server_url.txt.txt").write_bytes(
                "server_url = my-lab-pc.ts.net/\r\n".encode("utf-8-sig")
            )
            # 2. PowerShell UTF-16LE redirection for robot_pin.txt with quotes
            (d / "robot_pin.txt").write_bytes('"LabPin2026"\r\n'.encode("utf-16"))
            # 3. Bare filename without .txt extension for relay_token
            (d / "relay_token").write_text("RELAY_TOKEN=shared-secret-xyz\n", encoding="utf-8")
            # 4. Folder path with spaces & quotes in robowski_folder.txt.txt
            (d / "robowski_folder.txt.txt").write_text(
                '"C:\\Users\\Lab\\robowski\\zeus-pipetter\\main.py"\n', encoding="utf-8"
            )

            self.assertEqual(
                robot_pc_agent._normalize_server_url(
                    robot_safety.read_config_text_file("server_url.txt", [d])
                ),
                "https://my-lab-pc.ts.net",
            )
            self.assertEqual(robot_safety.read_config_text_file("robot_pin.txt", [d]), "LabPin2026")
            self.assertEqual(robot_safety.read_config_text_file("relay_token.txt", [d]), "shared-secret-xyz")
            self.assertEqual(
                robot_safety.read_config_text_file("robowski_folder.txt", [d]),
                "C:\\Users\\Lab\\robowski\\zeus-pipetter\\main.py",
            )

            # Local IP without scheme should get http://, URLs with ?query=param stay intact
            self.assertEqual(
                robot_pc_agent._normalize_server_url("192.168.1.50:8000/"),
                "http://192.168.1.50:8000",
            )
            (d / "url_q.txt").write_text("https://pc.ts.net/api?k=1\n", encoding="utf-8")
            self.assertEqual(
                robot_safety.read_config_text_file("url_q.txt", [d]),
                "https://pc.ts.net/api?k=1",
            )

        # RobotPcAgent launched via .bat (enable_hardware=False) with ONLY relay_token.txt
        # must auto-enable signed hardware control; --read-only keeps it locked
        with mock.patch.object(robot_pc_agent, "_read_optional_text_file", return_value=""):
            agent_relay = robot_pc_agent.RobotPcAgent(
                server_url="https://lab-pc.ts.net",
                enable_hardware=False,
                relay_token="shared-secret-xyz",
                control_pin="",
            )
            self.assertTrue(agent_relay.enable_hardware)

            agent_ro = robot_pc_agent.RobotPcAgent(
                server_url="https://lab-pc.ts.net",
                enable_hardware=False,
                relay_token="shared-secret-xyz",
                control_pin="",
                read_only=True,
            )
            self.assertFalse(agent_ro.enable_hardware)

    def test_hardware_audit_guards_and_fast_polling(self) -> None:
        import json
        import tempfile
        from types import SimpleNamespace

        # 1. Default idle polling interval is now 1.0s (down from 5.0s) with 0.5s minimum floor
        with mock.patch.object(robot_pc_agent, "_read_optional_text_file", return_value=""):
            agent_fast = robot_pc_agent.RobotPcAgent(
                server_url="https://lab-pc.ts.net",
                relay_token="tok",
            )
            self.assertEqual(agent_fast.interval_sec, 1.0)
            agent_half = robot_pc_agent.RobotPcAgent(
                server_url="https://lab-pc.ts.net",
                interval_sec=0.5,
                relay_token="tok",
            )
            self.assertEqual(agent_half.interval_sec, 0.5)

        # 2. Empty tip rack blocks BEFORE pt.pick_tip() so pipetter.py never hangs on input()
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            pdir = data_dir / "pipetter_files"
            pdir.mkdir(parents=True)
            (pdir / "tip_rack.json").write_text(
                json.dumps(
                    {
                        "300ul": {"tips": [{"exists": False}, {"exists": False}]},
                        "1000ul": {"tips": [{"exists": True}]},
                    }
                ),
                encoding="utf-8",
            )
            agent = robot_pc_agent.RobotPcAgent(
                server_url="https://lab-pc.ts.net",
                relay_token="tok",
                simulate=False,
            )
            fake_zm = SimpleNamespace(tip_on_zeus="", getTipPresenceStatus=lambda: False)
            pick_called = {"count": 0}
            fake_pt = SimpleNamespace(
                pick_tip=lambda tt: pick_called.__setitem__("count", pick_called["count"] + 1)
            )
            with self.assertRaises(RuntimeError) as ctx_empty:
                agent._safe_pick_tip(fake_zm, fake_pt, "300ul", data_dir=data_dir)
            self.assertEqual(pick_called["count"], 0)
            self.assertIn("Reload Tip Rack", str(ctx_empty.exception))

            # 3. Double tip-pick is blocked when physical tip sensor reports a tip attached
            fake_zm_tip = SimpleNamespace(tip_on_zeus="", getTipPresenceStatus=lambda: True)
            with self.assertRaises(RuntimeError) as ctx_dbl:
                agent._safe_pick_tip(fake_zm_tip, fake_pt, "1000ul", data_dir=data_dir)
            self.assertEqual(pick_called["count"], 0)
            self.assertIn("already attached", str(ctx_dbl.exception))

        # 4. Out-of-bounds XY jog is blocked before hitting limit switches
        agent_sim = robot_pc_agent.RobotPcAgent(
            server_url="https://lab-pc.ts.net",
            relay_token="tok",
            simulate=True,
        )
        gt = robot_pc_agent._SimGantry(robot_pc_agent._SimZeus())
        gt.xy = [-5.0, -5.0]
        agent_sim.hw["currentXY"] = [-5.0, -5.0]
        with self.assertRaises(RuntimeError) as ctx_jog:
            agent_sim._check_xy_soft_limits(gt, +10.0, 0.0)
        self.assertIn("limit switch", str(ctx_jog.exception))
        # Valid inward jog passes
        agent_sim._check_xy_soft_limits(gt, -10.0, -10.0)

        # 5. Routing out of balance zone moves to idle first before moving to NanoDrop
        routed = {"idle": 0}
        fake_gt_zone = SimpleNamespace(
            arm_position="in_balance",
            move_to_idle_position=lambda: routed.__setitem__("idle", routed["idle"] + 1),
        )
        agent_sim._route_out_of_instrument_zone(fake_gt_zone)
        self.assertEqual(routed["idle"], 1)

        # 6. read_instrument_status reads zm.r.received_msg when real zeus.py getErrorCode() returns None
        agent_sim.execute_command("init-1", "init_hardware", {}, verified_relay=True)
        zm_sim = agent_sim.hw["zm"]
        zm_sim.r = SimpleNamespace(received_msg="REid0001er00")
        with mock.patch.object(zm_sim, "getErrorCode", return_value=None):
            res_stat = agent_sim.execute_command("stat-1", "read_instrument_status", {}, verified_relay=True)
            self.assertTrue(res_stat["ok"])
            self.assertEqual(res_stat["data"]["errorCode"], "REid0001er00")

        # 7. Friendly plain-English error messages for COM5 PermissionError, missing port, Kvaser CAN, and Alarm
        com5_msg = robot_safety.format_friendly_hardware_error(
            "init_hardware",
            RuntimeError("could not open port 'COM5': PermissionError(13, 'Access is denied.', None, 5)"),
        )
        self.assertIn("Connect & Home failed", com5_msg)
        self.assertIn("COM5 (XY gantry)", com5_msg)
        self.assertIn("already in use", com5_msg)
        self.assertIn("main.py", com5_msg)
        self.assertNotIn("PermissionError(13", com5_msg)

        missing_msg = robot_safety.format_friendly_hardware_error(
            "nanodrop_connect",
            RuntimeError("could not open port 'COM6': FileNotFoundError(2, 'The system cannot find the file specified.')"),
        )
        self.assertIn("COM6 (NanoDrop Arduino)", missing_msg)
        self.assertIn("not found", missing_msg)

        can_msg = robot_safety.format_friendly_hardware_error(
            "init_hardware",
            RuntimeError("canlib.exceptions.CanNotFound: Specified device not found"),
        )
        self.assertIn("Kvaser CAN", can_msg)

        alarm_msg = robot_safety.format_friendly_hardware_error(
            "move_xy_rel",
            RuntimeError("ALARM:1 Hard limit triggered"),
        )
        self.assertIn("Clear Alarm", alarm_msg)

    def test_keep_alive_and_zero_ack_command_dispatch(self) -> None:
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        import json

        seen_paths: list[str] = []

        class _KeepAliveHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                pass

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length") or 0)
                if length:
                    self.rfile.read(length)
                seen_paths.append(self.path)
                body = json.dumps({"ok": True, "longPollSupported": True}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "keep-alive")
                self.end_headers()
                self.wfile.write(body)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), _KeepAliveHandler)
        srv.daemon_threads = True
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            agent = robot_pc_agent.RobotPcAgent(
                server_url=f"http://127.0.0.1:{port}",
                relay_token="tok",
                simulate=True,
            )
            # 1. Two consecutive _post_json calls reuse the exact same 'poll' HTTPConnection socket
            r1 = agent._post_json("/api/robot/relay/push", {"status": {}, "waitSec": 0.0})
            conn1 = agent._http_channels["poll"]["conn"]
            r2 = agent._post_json("/api/robot/relay/push", {"status": {}, "waitSec": 0.0})
            conn2 = agent._http_channels["poll"]["conn"]
            self.assertIsNotNone(r1)
            self.assertIsNotNone(r2)
            self.assertIsNotNone(conn1)
            self.assertIs(conn1, conn2)

            # 2. _run_command_worker executes immediately (no /relay/ack) AND reuses the SAME
            #    'result' Keep-Alive socket even across separate worker threads!
            seen_paths.clear()
            t1 = threading.Thread(target=agent._run_command_worker, args=("cmd-fast-1", "init_hardware", {}))
            t1.start()
            t1.join(timeout=3.0)
            res_conn_1 = agent._http_channels["result"]["conn"]

            t2 = threading.Thread(target=agent._run_command_worker, args=("cmd-fast-2", "check_tip_status", {}))
            t2.start()
            t2.join(timeout=3.0)
            res_conn_2 = agent._http_channels["result"]["conn"]

            self.assertEqual(seen_paths, ["/api/robot/relay/result", "/api/robot/relay/result"])
            self.assertIsNotNone(res_conn_1)
            self.assertIs(res_conn_1, res_conn_2)

            # 3. collect_status() called twice within 5s hits the disk cache cleanly with rawLogTail intact
            st_first = agent.collect_status()
            st_cached = agent.collect_status()
            self.assertIn("rawLogTail", st_first)
            self.assertIn("rawLogTail", st_cached)
            self.assertEqual(st_first["rawLogTail"], st_cached["rawLogTail"])

            agent._close_all_http_channels()
        finally:
            srv.shutdown()
            srv.server_close()

        # 4. Regression guard: verify app.py imports 'time' at module scope (prevents HTTP 500 on long-poll)
        import ast

        app_src = (Path(__file__).resolve().parent.parent / "app.py").read_text(encoding="utf-8")
        tree = ast.parse(app_src, filename="app.py")
        top_imports = {
            (a.asname or a.name.split(".")[0])
            for node in tree.body
            if isinstance(node, ast.Import)
            for a in node.names
        }
        self.assertIn("time", top_imports)

    def test_low_z_calibration_jog_and_safe_lift_return(self) -> None:
        # 1. Validation strips allow_low_z when step > 10 mm
        v_small = robot_safety.validate_robot_command_params(
            "move_xy_rel", {"dx": 2.0, "dy": 0, "allow_low_z": True}
        )
        self.assertTrue(v_small.get("allow_low_z"))
        v_big = robot_safety.validate_robot_command_params(
            "move_xy_rel", {"dx": 20.0, "dy": 0, "allow_low_z": True}
        )
        self.assertFalse(v_big.get("allow_low_z", False))

        # 2. Simulated robot allows <= 10 mm calibration jog at low Z (e.g. z=1650), blocks > 10 mm
        agent = robot_pc_agent.RobotPcAgent(
            server_url="http://127.0.0.1:8000",
            relay_token="tok",
            simulate=True,
        )
        agent.execute_command("init-lz", "init_hardware", {}, verified_relay=True)
        agent.execute_command("mv-p0", "move_to_container", {"plate_id": 0, "container_id": 0}, verified_relay=True)
        agent.execute_command("z-low", "move_z", {"z": 1650}, verified_relay=True)

        # Without allow_low_z, jog at low Z is blocked
        blocked = agent.execute_command("jog-blk", "move_xy_rel", {"dx": -2.0, "dy": 0}, verified_relay=True)
        self.assertFalse(blocked["ok"])
        self.assertIn("safe travel height", blocked["humanMessage"].lower())

        # With allow_low_z and <= 10 mm, calibration jog succeeds at z=1650
        ok_fine = agent.execute_command(
            "jog-ok", "move_xy_rel", {"dx": -2.0, "dy": 0, "allow_low_z": True}, verified_relay=True
        )
        self.assertTrue(ok_fine["ok"], ok_fine)
        self.assertEqual(agent.hw["currentZ"], 1650)

        # 3. Real gantry that enforces traverse height automatically lifts -> jogs -> dips back to z=1650
        z_trace: list[int] = []

        class _StrictRealZm:
            ZeusTraversePosition = 880
            minZPosition = 500
            maxZPosition = 2200

            def __init__(self) -> None:
                self.pos = 1650

            def getAbsoluteZPosition(self) -> int:
                return self.pos

            def move_zeus_to_traverse_height(self) -> None:
                self.pos = 880
                z_trace.append(880)

            def move_z(self, z: int) -> None:
                self.pos = int(z)
                z_trace.append(int(z))

        class _StrictRealGt:
            max_x = -440.0
            max_y = -420.0

            def __init__(self, zm: _StrictRealZm) -> None:
                self.zm = zm
                self.xy = [-100.0, -100.0]

            def move_xy_rel(self, delta: tuple[float, float]) -> None:
                if self.zm.pos > 880:
                    raise RuntimeError("Zeus is not at safe traverse height!")
                self.xy = [self.xy[0] + delta[0], self.xy[1] + delta[1]]

        strict_zm = _StrictRealZm()
        strict_gt = _StrictRealGt(strict_zm)
        agent.hw["zm"] = strict_zm
        agent.hw["gt"] = strict_gt
        agent.hw["currentXY"] = [-100.0, -100.0]
        agent.hw["currentZ"] = 1650

        res_auto = agent.execute_command(
            "jog-auto", "move_xy_rel", {"dx": -1.5, "dy": 0.5, "allow_low_z": True}, verified_relay=True
        )
        self.assertTrue(res_auto["ok"], res_auto)
        self.assertEqual(z_trace, [880, 1650])
        self.assertEqual(strict_gt.xy, [-101.5, -99.5])
        self.assertEqual(agent.hw["currentZ"], 1650)
        self.assertIn("dipped back to z = 1650", res_auto["humanMessage"])

    def test_non_blocking_collect_status_and_xlsx_cache(self) -> None:
        agent = robot_pc_agent.RobotPcAgent(server_url="http://127.0.0.1:8787", relay_token="tok", simulate=True)
        # Non-blocking collect_status(allow_disk_scan=False) must NEVER invoke _refresh_disk_scan_cache
        with mock.patch.object(agent, "_refresh_disk_scan_cache", side_effect=AssertionError("should not scan disk")):
            st = agent.collect_status(allow_disk_scan=False)
            self.assertIn("hardware", st)
            self.assertIn("state", st)

        # _is_robowski_run_xlsx_cached must cache unchanged files by (mtime_ns, size)
        with tempfile.TemporaryDirectory() as td:
            fp = Path(td) / "sample_run.xlsx"
            with zipfile.ZipFile(fp, "w") as zf:
                zf.writestr("xl/workbook.xml", '<workbook><sheets><sheet name="reactions"/></sheets></workbook>')
            with mock.patch.object(
                robot_pc_agent.RobotPcAgent, "_is_robowski_run_xlsx", wraps=robot_pc_agent.RobotPcAgent._is_robowski_run_xlsx
            ) as spy:
                self.assertTrue(agent._is_robowski_run_xlsx_cached(fp))
                self.assertTrue(agent._is_robowski_run_xlsx_cached(fp))
                self.assertEqual(spy.call_count, 1)

    def test_in_liquid_mixing_cycles_and_vial_area(self) -> None:
        # 1. Vial area must match breadboard.py (75.0 mm^2), giving 13.3 mm liquid column for 1000 uL
        self.assertEqual(robot_pc_agent._VIAL_AREA_MM2, 75.0)
        self.assertEqual(robot_pc_agent.RobotPcAgent._calc_surface_z("vial", 1000.0), 2057)

        # 2. single_transfer with mix_after=True must NOT rely on Zeus Jet-mode disp_mixCycles,
        #    and MUST run 3 real dst->dst submerged mixing cycles via purpose="mixing".
        agent = robot_pc_agent.RobotPcAgent(
            server_url="http://127.0.0.1:8787",
            relay_token="tok",
            simulate=True,
        )
        agent.execute_command("init-mix", "init_hardware", {}, verified_relay=True)
        pt = agent.hw["pt"]
        pt.transfer_log.clear()

        res = agent.execute_command(
            "st-mix",
            "single_transfer",
            {
                "src_plate": 3,
                "src_slot": 0,
                "dst_plate": 0,
                "dst_slot": 0,
                "volume_ul": 200.0,
                "solvent": "ethanol",
                "tip_type": "300ul",
                "src_z": 1950,
                "dst_z": 2100,
                "pick_tip": True,
                "prewet": False,
                "mix_after": True,
                "drop_tip": True,
            },
            verified_relay=True,
        )
        self.assertTrue(res["ok"], res)
        reaction_ops = [e for e in pt.transfer_log if e["purpose"] == "reaction"]
        mix_ops = [e for e in pt.transfer_log if e["purpose"] == "mixing"]
        self.assertEqual(len(reaction_ops), 1)
        self.assertEqual(reaction_ops[0]["disp_mixCycles"], 0)
        self.assertEqual(len(mix_ops), 3)
        for m in mix_ops:
            self.assertTrue(m["same_container"])
            self.assertEqual(m["disp_mixCycles"], 0)
            self.assertEqual(m["volume_ul"], 200.0)
            self.assertLessEqual(m["src_z"], 2190 - 25)
            self.assertGreaterEqual(m["src_z"], 2100)

        # 3. native_dilute_start with mix_cycles=3 must perform 3 real submerged dst->dst mix
        #    cycles per well at >= true liquid surface height (with safe bottom clearance).
        pt.transfer_log.clear()
        nd_res = agent.execute_command(
            "nd-mix",
            "native_dilute_start",
            {
                "wells": [0, 1],
                "crude_volume_ul": 500.0,
                "mix_cycles": 3,
                "prewet": False,
                "drop_tip_at_end": True,
                "stages": [
                    {
                        "src_plate": 0,
                        "dst_plate": 1,
                        "aliquot_ul": 200.0,
                        "solvent_ul": 800.0,
                        "pre_dilute_ul": 0.0,
                        "solvent": "ethanol",
                        "sample_solvent": "ethanol",
                        "source_kind": "bottle",
                        "source_plate": 3,
                        "source_pos": 0,
                        "source_fill_ml": 20.0,
                        "fresh_tip_per_vial": True,
                    }
                ],
            },
            verified_relay=True,
        )
        self.assertTrue(nd_res["ok"], nd_res)
        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline:
            st = agent.hw.get("nativeDilution") or {}
            if not st.get("active"):
                break
            time.sleep(0.05)
        st = agent.hw.get("nativeDilution") or {}
        self.assertEqual(st.get("state"), "completed", st)

        # 2 wells × 3 mix cycles = 6 real in-liquid mixing transfers; zero disp_mixCycles anywhere
        nd_mix_ops = [e for e in pt.transfer_log if e["purpose"] == "mixing"]
        self.assertEqual(len(nd_mix_ops), 6)
        self.assertTrue(all(e["disp_mixCycles"] == 0 for e in pt.transfer_log))
        expected_surf = robot_pc_agent.RobotPcAgent._calc_surface_z("vial", 1000.0)
        for m in nd_mix_ops:
            self.assertTrue(m["same_container"])
            # 200 uL aliquot uses 300ul tip -> max mix vol is 300 * 0.8 = 240 uL
            self.assertEqual(m["volume_ul"], 240.0)
            self.assertGreaterEqual(m["src_z"], expected_surf)
            self.assertLessEqual(m["src_z"], 2190 - 25)


if __name__ == "__main__":
    unittest.main()




"""Unit tests for the Security, SonarQube, and test-runner orchestrator in home_hub.security.

Covers scanner status and OpenAPI discovery, scan detail baseline diffs,
Markdown/SARIF/JSON/prompt exports, suppression CRUD, dual sec-scanner +
SonarQube HA scans with pre-Sonar unit test execution, subprocess trigger
sanitization, OpenAPI/base64 uploads, custom targets, and POST-only secret
config updates.
"""

from __future__ import annotations

import base64
import json
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from home_hub import security
from unit.fixtures.ha_stubs import FakeHomeAssistant, FakeRequest


class TestSecurityDomain(unittest.IsolatedAsyncioTestCase):
    # --- Scan Status, Diffs, Exports & Suppressions ---

    async def test_status_scan_detail_export_and_suppressions(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            hass = FakeHomeAssistant(config_dir=td)
            finding_cur = {
                "scanner": "semgrep",
                "severity": "high",
                "rule_id": "python.sec.rule",
                "file": "a.py",
                "line": 10,
                "message": "Bad call",
                "fingerprint": "fp_new",
            }
            finding_old = {
                "scanner": "gitleaks",
                "severity": "low",
                "rule_id": "rule.old",
                "file": "b.py",
                "line": 2,
                "message": "Old",
                "fingerprint": "fp_old",
            }
            scans = [
                {"job_id": "j2", "target_name": "ha-home-hub-backend", "status": "completed", "counts": {"high": 1, "low": 1, "total": 2}, "created_at": "2026-11-25T12:00:00Z"},
                {"job_id": "j1", "target_name": "ha-home-hub-backend", "status": "completed", "counts": {"low": 1, "total": 1}, "created_at": "2026-11-24T12:00:00Z"},
            ]

            async def fake_get_scan(_h, jid, **_kw):
                if jid == "j2":
                    return True, {"job_id": "j2", "target_name": "ha-home-hub-backend", "status": "completed", "tools": ["semgrep"], "counts": {"high": 1, "low": 1, "total": 2}, "findings": [dict(finding_cur), dict(finding_old)]}, ""
                return True, {"job_id": "j1", "target_name": "ha-home-hub-backend", "status": "completed", "tools": ["gitleaks"], "counts": {"low": 1, "total": 1}, "findings": [dict(finding_old)]}, ""

            with (
                patch.object(security.scanner_conn, "async_get_scanner_config", AsyncMock(return_value={"url": "http://192.168.1.139:8090", "api_key": "k", "configured": True, "api_key_configured": True})),
                patch.object(security.scanner_conn, "async_get_health", AsyncMock(return_value={"online": True, "tools": {"gitleaks": True}})),
                patch.object(security.scanner_conn, "async_list_scans", AsyncMock(return_value=(True, scans, ""))),
                patch.object(security.scanner_conn, "async_get_scan", side_effect=fake_get_scan),
                patch.object(security.scanner_conn, "async_get_openapi", AsyncMock(return_value=(True, {"info": {"title": "Scanner", "version": "1.0"}, "paths": {"/health": {}}}))),
                patch.object(security.sonar_conn, "get_status", AsyncMock(return_value={"online": True, "api_key_configured": True, "status": "UP"})),
                patch.object(security.sonar_conn, "get_runner_health", AsyncMock(return_value={"online": True, "engine": "docker"})),
                patch.object(security.sonar_conn, "list_runner_jobs", AsyncMock(return_value=[{"job_id": "sq-1"}])),
            ):
                r_st = await security.handle_security_hub(hass, FakeRequest({"cmd": "status", "include_openapi": "1"}))
                body = r_st.json()
                self.assertTrue(body["ok"])
                self.assertTrue(body["openapi_ok"])
                self.assertEqual(body["kpis"]["total_scans"], 2)

                r_det = await security.handle_security_hub(hass, FakeRequest({"cmd": "scan_detail", "job_id": "j2"}))
                det = r_det.json()
                self.assertTrue(det["ok"])
                self.assertEqual(det["previous_job_id"], "j1")
                self.assertEqual(det["diff"]["new_count"], 1)

                # Export in markdown, sarif, json, and attachment download mode
                for fmt in ("md", "sarif", "json"):
                    r_exp = await security.handle_security_hub(hass, FakeRequest({"cmd": "export", "job_id": "j2", "format": fmt}))
                    self.assertTrue(r_exp.json()["ok"])
                r_dl = await security.handle_security_hub(hass, FakeRequest({"cmd": "export", "job_id": "j2", "format": "prompt", "download": "1"}))
                self.assertIn("attachment", r_dl.headers["Content-Disposition"])
                self.assertEqual((await security.handle_security_hub(hass, FakeRequest({"cmd": "export", "job_id": "j2", "format": "pdf"}))).status, 400)

            # Suppression add/list/delete CRUD
            r_add = await security.handle_security_hub(hass, FakeRequest({"cmd": "add_suppression", "rule_id": "python.sec.rule", "file": "a.py"}))
            self.assertTrue(r_add.json()["ok"])
            sup_id = r_add.json()["suppression"]["id"]
            r_list = await security.handle_security_hub(hass, FakeRequest({"cmd": "suppressions"}))
            self.assertTrue(any(s["id"] == sup_id for s in r_list.json()["suppressions"]))
            r_del = await security.handle_security_hub(hass, FakeRequest({"cmd": "delete_suppression", "id": sup_id}))
            self.assertTrue(r_del.json()["ok"])

    # --- Scans, Uploads, SonarQube & Unit Test Runner ---

    async def test_scan_ha_openapi_upload_targets_config_sonarqube_and_unit_tests(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "custom_components" / "home_hub").mkdir(parents=True)
            (root / "custom_components" / "home_hub" / "mod.py").write_text("x = 1\n", encoding="utf-8")
            (root / "testing").mkdir()
            (root / "testing" / "run_tests.py").write_text("# runner stub\n", encoding="utf-8")
            hass = FakeHomeAssistant(config_dir=td)

            # Fake subprocess for async_run_unit_tests writes test_results.json & coverage.xml
            captured_cmds: list[tuple[object, ...]] = []

            async def fake_subproc(*cmd, **_kw):
                captured_cmds.append(cmd)
                rep_dir = root / "testing" / "reports"
                rep_dir.mkdir(parents=True, exist_ok=True)
                (rep_dir / "coverage.xml").write_text("<coverage/>", encoding="utf-8")
                (rep_dir / "test_results.json").write_text(
                    json.dumps({"passed": True, "counts": {"total": 5, "passed": 5}, "coverage": {"percent": 90.0, "total_lines": 100, "covered_lines": 90, "missed_lines": 10, "xml_ready": True}}),
                    encoding="utf-8",
                )
                return types.SimpleNamespace(returncode=0, communicate=AsyncMock(return_value=(b"PASS", b"")), kill=lambda: None, wait=AsyncMock())

            with (
                patch("home_hub.security.asyncio.create_subprocess_exec", side_effect=fake_subproc),
                patch.object(security.scanner_conn, "async_upload_scan", AsyncMock(return_value=(True, {"job_id": "j9", "status": "queued"}, ""))),
                patch.object(security.scanner_conn, "async_fetch_lan_spec", AsyncMock(return_value=(True, b'{"openapi":"3.1.0"}', "openapi.json", ""))),
                patch.object(security.sonar_conn, "trigger_runner_scan", AsyncMock(return_value=(True, {"job_id": "sq-9", "status": "queued"}, ""))),
                patch.object(security.sonar_conn, "get_status", AsyncMock(return_value={"online": True, "api_key_configured": True})),
                patch.object(security.sonar_conn, "get_runner_health", AsyncMock(return_value={"online": True})),
                patch.object(security.sonar_conn, "list_runner_jobs", AsyncMock(return_value=[])),
                patch.object(security.sonar_conn, "list_projects", AsyncMock(return_value=[{"key": "Home-Assistant", "name": "HA"}])),
                patch.object(security.sonar_conn, "get_project_summary", AsyncMock(return_value={"ok": True, "quality_gate": {"status": "OK"}})),
                patch.object(security.sonar_conn, "get_project_issues", AsyncMock(return_value=[])),
                patch.object(security.sonar_conn, "create_project", AsyncMock(return_value={"ok": True, "project": {"key": "Demo"}})),
                patch.object(security.scanner_conn, "async_get_health", AsyncMock(return_value={"online": True, "api_key_configured": True, "url": "http://192.168.1.139:8090"})),
                patch.object(security.scanner_conn, "async_list_scans", AsyncMock(return_value=(True, [], ""))),
            ):
                # Dual scan (sec-scanner + SonarQube with pre-sonar unit test run)
                r_ha = await security.handle_security_hub(
                    hass, FakeRequest({"cmd": "scan_ha", "target_id": "ha_home_hub", "tools": "gitleaks,sonarqube"})
                )
                ha_body = r_ha.json()
                self.assertTrue(ha_body["ok"])
                self.assertEqual(ha_body["sonar_job"]["job_id"], "sq-9")
                self.assertEqual(ha_body["test_run"]["coverage"]["percent"], 90.0)
                self.assertIn("--all-backend", captured_cmds[0])

                # Test results endpoint
                r_tr = await security.handle_security_hub(hass, FakeRequest({"cmd": "test_results"}))
                self.assertTrue(r_tr.json()["runner_available"])
                self.assertEqual(r_tr.json()["latest"]["coverage"]["percent"], 90.0)

                # Direct run_tests endpoint (default + all_backend with sanitized trigger)
                r_rt = await security.handle_security_hub(hass, FakeRequest({"cmd": "run_tests"}))
                self.assertTrue(r_rt.json()["ok"])
                r_rt_all = await security.handle_security_hub(
                    hass, FakeRequest({"cmd": "run_tests", "all_backend": "true", "trigger": "--evil; rm -rf /"})
                )
                self.assertTrue(r_rt_all.json()["ok"])
                self.assertEqual(captured_cmds[-1][0], "python3")
                self.assertEqual(captured_cmds[-1][1], "testing/run_tests.py")
                self.assertIn("--all-backend", captured_cmds[-1])
                trig_idx = captured_cmds[-1].index("--trigger")
                self.assertEqual(captured_cmds[-1][trig_idx + 1], "evilrm-rf")

                # OpenAPI target scan
                r_oa = await security.handle_security_hub(hass, FakeRequest({"cmd": "scan_openapi", "url": "http://192.168.1.169:9925/openapi.json"}))
                self.assertTrue(r_oa.json()["ok"])

                # Custom base64 upload scan
                b64 = base64.b64encode(b"print('hello')").decode()
                r_up = await security.handle_security_hub(
                    hass, FakeRequest({"cmd": "scan_upload"}, body={"file_b64": b64, "filename": "demo.py", "tools": ["semgrep"]}, method="POST")
                )
                self.assertTrue(r_up.json()["ok"])

                # Custom target save & delete
                r_stgt = await security.handle_security_hub(
                    hass, FakeRequest({"cmd": "save_target", "kind": "openapi_url", "name": "My Spec", "url": "http://192.168.1.10/openapi.json"})
                )
                self.assertTrue(r_stgt.json()["ok"])
                tid = r_stgt.json()["target"]["id"]
                self.assertTrue((await security.handle_security_hub(hass, FakeRequest({"cmd": "delete_target", "id": tid}))).json()["ok"])

                # Save config (GET with secret rejected; POST succeeds)
                self.assertEqual((await security.handle_security_hub(hass, FakeRequest({"cmd": "save_config", "api_key": "k"}))).status, 400)
                r_cfg = await security.handle_security_hub(
                    hass,
                    FakeRequest(
                        {"cmd": "save_config"},
                        body={"api_key": "k1", "scanner_url": "http://192.168.1.139:8090", "sonarqube_api_key": "sq1", "sonarqube_url": "http://192.168.1.168:9000", "sonarqube_runner_url": "http://192.168.1.168:9090"},
                        method="POST",
                    ),
                )
                self.assertTrue(r_cfg.json()["ok"])

                # SonarQube status, project, create_project, and unknown cmd
                self.assertTrue((await security.handle_security_hub(hass, FakeRequest({"cmd": "sonarqube_status"}))).json()["ok"])
                self.assertTrue((await security.handle_security_hub(hass, FakeRequest({"cmd": "sonarqube_project", "project_key": "Home-Assistant"}))).json()["ok"])
                self.assertTrue((await security.handle_security_hub(hass, FakeRequest({"cmd": "sonarqube_create_project", "project_key": "Demo", "name": "Demo"}))).json()["ok"])
                self.assertEqual((await security.handle_security_hub(hass, FakeRequest({"cmd": "unknown_cmd"}))).status, 400)


if __name__ == "__main__":
    unittest.main()

"""Unit tests for home_hub.connections.sonarqube."""

from __future__ import annotations

import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from home_hub import env_config
from home_hub.connections import sonarqube
from unit.fixtures.ha_stubs import FakeClientSession, FakeHomeAssistant, FakeResponse


class TestSonarQubeConnector(unittest.IsolatedAsyncioTestCase):
    """Covers SonarQube Web API project/issue/suppression sync and external scanner runner endpoints."""

    def setUp(self) -> None:
        self._env_patch = patch.multiple(
            env_config,
            SONARQUBE_URL="http://192.168.1.179:9000",
            SONARQUBE_RUNNER_URL="http://192.168.1.139:8091",
        )
        self._env_patch.start()
        self.addCleanup(self._env_patch.stop)

    def _make_hass(self, td: str, session: FakeClientSession, *, with_key: bool = True) -> FakeHomeAssistant:
        if with_key:
            (Path(td) / "secrets.yaml").write_text('sonarqube_api_key: "sqa_unit_token"\n', encoding="utf-8")
        return FakeHomeAssistant(config_dir=td, clientsession=session)

    async def test_status_projects_summary_and_issues(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            def responder(method: str, url: str, _kw: dict):
                if url.endswith("/api/system/status"):
                    return FakeResponse(status=200, text_data=json.dumps({"status": "UP", "version": "25.4", "id": "sq1"}))
                if "/api/projects/search" in url:
                    return FakeResponse(
                        status=200,
                        text_data=json.dumps({"components": [{"key": "Home-Assistant", "name": "HA", "lastAnalysisDate": "2026-11-25"}]}),
                    )
                if "/api/projects/create" in url:
                    return FakeResponse(status=200, text_data=json.dumps({"project": {"key": "NewProj", "name": "New"}}))
                if "/api/qualitygates/project_status" in url:
                    return FakeResponse(status=200, text_data=json.dumps({"projectStatus": {"status": "OK", "conditions": []}}))
                if "/api/measures/component_tree" in url:
                    return FakeResponse(
                        status=200,
                        text_data=json.dumps({
                            "paging": {"total": 1},
                            "components": [{"path": "custom_components/home_hub/a.py", "language": "py", "measures": [{"metric": "ncloc", "value": "120"}]}],
                        }),
                    )
                if "/api/measures/component" in url:
                    return FakeResponse(
                        status=200,
                        text_data=json.dumps(
                            {"component": {"name": "Home Assistant", "measures": [{"metric": "bugs", "value": "0"}, {"metric": "reliability_rating", "value": "1.0"}]}}
                        ),
                    )
                if "/api/issues/search" in url:
                    return FakeResponse(
                        status=200,
                        text_data=json.dumps({"issues": [{"key": "i1", "rule": "python:S1", "severity": "MAJOR", "component": "HA:a.py", "line": 3, "message": "Fix"}]}),
                    )
                if "/api/issues/do_transition" in url:
                    return FakeResponse(status=200, text_data=json.dumps({"issue": {"key": "i1"}}))
                if "/api/issues/add_comment" in url:
                    return FakeResponse(status=200, text_data=json.dumps({"issue": {"key": "i1"}}))
                return FakeResponse(status=404, text_data='{"errors":[{"msg":"not found"}]}')

            hass = self._make_hass(td, FakeClientSession(responder=responder))

            st = await sonarqube.get_status(hass)
            self.assertTrue(st["online"])
            self.assertEqual(st["version"], "25.4")

            projs = await sonarqube.list_projects(hass)
            self.assertEqual(projs[0]["key"], "Home-Assistant")

            created = await sonarqube.create_project(hass, "NewProj", "New")
            self.assertTrue(created["ok"])
            self.assertFalse((await sonarqube.create_project(hass, "123", "bad"))["ok"])

            summ = await sonarqube.get_project_summary(hass, "Home-Assistant")
            self.assertTrue(summ["ok"])
            self.assertEqual(summ["quality_gate"]["label"], "PASSED")
            self.assertEqual(summ["measures"]["reliability_grade"], "A")

            issues = await sonarqube.get_project_issues(hass, "Home-Assistant", limit=25)
            self.assertEqual(len(issues), 1)
            self.assertEqual(issues[0]["canonical_severity"], "high")

            paged = await sonarqube.get_project_issues_paged(hass, "Home-Assistant", limit=2000)
            self.assertEqual(len(paged["issues"]), 1)
            self.assertEqual(paged["total"], 1)

            bd = await sonarqube.get_project_ncloc_breakdown(hass, "Home-Assistant")
            self.assertTrue(bd["ok"])
            self.assertEqual(bd["total_ncloc"], 120)
            self.assertEqual(bd["folders"][0]["folder"], "custom_components/home_hub")

            sync = await sonarqube.sync_suppressions_to_project(
                hass,
                "Home-Assistant",
                [{"source": "sonarqube", "rule_id": "python:S1", "file": "a.py", "reason": "LAN only"}],
            )
            self.assertTrue(sync["ok"])
            self.assertEqual(sync["transitioned"], 1)

            reopen = await sonarqube.reopen_suppressed_in_project(
                hass,
                "Home-Assistant",
                {"source": "sonarqube", "rule_id": "python:S1", "file": "a.py"},
            )
            self.assertTrue(reopen["ok"])
            self.assertEqual(reopen["reopened"], 1)

    async def test_runner_health_jobs_trigger_and_error_paths(self) -> None:
        """Verify runner job CRUD, path-traversal/input guards, and issueStatuses 400 -> legacy resolutions fallback."""
        with tempfile.TemporaryDirectory() as td:
            def responder(method: str, url: str, _kw: dict):
                if url.endswith("/health"):
                    return FakeResponse(status=200, text_data=json.dumps({"status": "ok", "engine": "docker", "active_jobs": 1}))
                if url.endswith("/scans"):
                    return FakeResponse(status=200, text_data=json.dumps({"jobs": [{"job_id": "sq-1", "status": "completed"}]}))
                if "/scans/sq-1" in url:
                    return FakeResponse(status=200, text_data=json.dumps({"job_id": "sq-1", "status": "completed"}))
                if "/api/projects/search" in url:
                    return FakeResponse(status=200, text_data=json.dumps({"components": []}))
                if "/api/projects/create" in url:
                    return FakeResponse(status=200, text_data=json.dumps({"project": {"key": "Home-Assistant", "name": "HA"}}))
                if "/scans/upload" in url:
                    return FakeResponse(status=202, text_data=json.dumps({"ok": True, "job_id": "sq-2", "status": "queued"}))
                return FakeResponse(status=500, text_data="error")

            hass = self._make_hass(td, FakeClientSession(responder=responder))

            rh = await sonarqube.get_runner_health(hass)
            self.assertTrue(rh["online"])
            self.assertEqual(rh["engine"], "docker")

            jobs = await sonarqube.list_runner_jobs(hass)
            self.assertEqual(jobs[0]["job_id"], "sq-1")

            self.assertIsNotNone(await sonarqube.get_runner_job(hass, "sq-1"))
            self.assertIsNone(await sonarqube.get_runner_job(hass, "../escape"))

            ok, rec, err = await sonarqube.trigger_runner_scan(
                hass, project_key="Home-Assistant", project_name="HA", zip_bytes=b"PK\x03\x04zip"
            )
            self.assertTrue(ok)
            self.assertEqual(err, "")
            self.assertEqual(rec["job_id"], "sq-2")

            # Validation & error paths
            self.assertFalse((await sonarqube.trigger_runner_scan(hass, project_key="123", project_name="x", zip_bytes=b"a"))[0])
            self.assertFalse((await sonarqube.trigger_runner_scan(hass, project_key="Valid-Key", project_name="x", zip_bytes=b""))[0])

            # Timeout handled cleanly
            hass_to = self._make_hass(td, FakeClientSession(responses=[asyncio.TimeoutError()]))
            st_off = await sonarqube.get_status(hass_to)
            self.assertFalse(st_off["online"])
            self.assertIn("timed out", st_off["error"])

            # Runner offline & error paths + empty key + reopen fallback
            hass_no_key = self._make_hass(td, FakeClientSession(responses=[]), with_key=False)
            self.assertEqual(await sonarqube.list_runner_jobs(hass_no_key), [])
            rh_off = await sonarqube.get_runner_health(
                self._make_hass(td, FakeClientSession(responses=[RuntimeError("refused")]))
            )
            self.assertFalse(rh_off["online"])
            self.assertIn("unreachable", rh_off["error"])

            # Reopen fallback when issueStatuses returns 400 (older SonarQube resolutions fallback)
            def reopen_fallback_responder(method: str, url: str, kw: dict):
                params = kw.get("params") or {}
                if "/api/issues/search" in url and "issueStatuses" in params:
                    return FakeResponse(status=400, text_data='{"errors":[{"msg":"Unknown param"}]}')
                if "/api/issues/search" in url and "resolutions" in params:
                    return FakeResponse(
                        status=200,
                        text_data=json.dumps({
                            "issues": [
                                {"key": "i2", "rule": "python:S1", "severity": "MAJOR", "component": "HA:a.py", "line": 4, "message": "Fix"},
                                {"key": "i3", "rule": "python:S999", "severity": "MINOR", "component": "HA:b.py", "line": 9, "message": "Other"},
                            ]
                        }),
                    )
                if "/api/issues/do_transition" in url:
                    return FakeResponse(status=200, text_data=json.dumps({"issue": {"key": "i2"}}))
                if "/api/issues/add_comment" in url:
                    return FakeResponse(status=200, text_data=json.dumps({"issue": {"key": "i2"}}))
                return FakeResponse(status=500, text_data="boom")

            hass_rf = self._make_hass(td, FakeClientSession(responder=reopen_fallback_responder))
            reopen_fb = await sonarqube.reopen_suppressed_in_project(
                hass_rf,
                "Home-Assistant",
                {"source": "sonarqube", "rule_id": "python:S1", "file": "a.py"},
            )
            self.assertTrue(reopen_fb["ok"])
            self.assertEqual(reopen_fb["reopened"], 1)
            reopen_skip = await sonarqube.reopen_suppressed_in_project(
                hass_rf,
                "Home-Assistant",
                {"source": "scanner", "rule_id": "semgrep.x", "file": "a.py"},
            )
            self.assertEqual(reopen_skip["reopened"], 0)
            reopen_bad = await sonarqube.reopen_suppressed_in_project(hass_rf, "123", {"source": "sonarqube"})
            self.assertFalse(reopen_bad["ok"])


if __name__ == "__main__":
    unittest.main()

"""Unit tests for pure security-scanner and SonarQube helpers in home_hub.helpers.security_helpers.

Covers scanner tool normalization and SonarQube splitting, target/job ID
validation, severity ranking, finding normalization and baseline diffs,
Markdown/SARIF/JSON report exporters, OpenAPI upload field detection, safe zip
packaging with secret exclusion, SonarQube project/gate/measure/issue parsers,
and suppression signature hashing.
"""

from __future__ import annotations

import io
import os
import tempfile
import unittest
import zipfile
from pathlib import Path

from home_hub.helpers import security_helpers as sh


# --- Air-Gapped Security Scanner, Report Exporters & Safe Zip Packaging ---


class TestSecurityScannerHelpers(unittest.TestCase):
    def test_tool_normalization_split_and_identifiers(self) -> None:
        self.assertEqual(sh.normalize_tools("semgrep, gitleaks, invalid"), ["gitleaks", "semgrep"])
        self.assertEqual(sh.normalize_tools(["unknown"]), ["gitleaks", "semgrep"])

        sec, sonar = sh.split_requested_tools(["sonarqube", "gitleaks"])
        self.assertEqual(sec, ["gitleaks"])
        self.assertTrue(sonar)

        sec_only_sq, sonar_only = sh.split_requested_tools("sonar")
        self.assertEqual(sec_only_sq, [])
        self.assertTrue(sonar_only)

        sec_def, sonar_def = sh.split_requested_tools([])
        self.assertEqual(sec_def, ["gitleaks", "semgrep"])
        self.assertFalse(sonar_def)

        ha_full = next(t for t in sh.HA_PRESET_TARGETS if t["id"] == "ha_full")
        self.assertEqual(ha_full["default_tools"], ["gitleaks", "semgrep", "vacuum", "sonarqube"])

        self.assertEqual(sh.target_to_sonar_key("ha-full-codebase"), "Home-Assistant")
        self.assertEqual(sh.target_to_sonar_key("My App!"), "My-App")
        self.assertEqual(sh.target_to_sonar_key("12345"), "Home-Assistant")

        self.assertEqual(sh.sanitize_target_name("../weird\\name$$"), "weird/name")
        self.assertEqual(sh.sanitize_target_name("   "), "custom-target")

        self.assertTrue(sh.is_valid_job_id("scan-2026.11.25_01:ab"))
        self.assertFalse(sh.is_valid_job_id("../etc/passwd"))
        self.assertFalse(sh.is_valid_job_id(""))

    def test_severity_error_extraction_and_finding_normalization(self) -> None:
        self.assertEqual(sh.normalize_severity("BLOCKER"), "critical")
        self.assertEqual(sh.normalize_severity("warning"), "medium")
        self.assertEqual(sh.normalize_severity("high-impact"), "high")
        self.assertEqual(sh.normalize_severity(""), "info")
        self.assertLess(sh.severity_rank("critical"), sh.severity_rank("low"))

        self.assertIn("body.file: required", sh.extract_error_message(422, '{"detail":[{"loc":["body","file"],"msg":"required"}]}'))
        self.assertEqual(sh.extract_error_message(401, '{"detail":"bad key"}'), "HTTP 401: bad key")
        self.assertEqual(sh.extract_error_message(500, "plain crash"), "HTTP 500: plain crash")
        self.assertEqual(sh.extract_error_message(503, ""), "HTTP 503")

        non_dict = sh.normalize_finding("oops")
        self.assertEqual(non_dict["scanner"], "unknown")

        f1 = sh.normalize_finding({
            "tool": "Semgrep",
            "level": "ERROR",
            "check_id": "python.lang.sec.eval",
            "path": "src/a.py",
            "start_line": 42,
            "description": "Avoid eval",
            "code_snippet": "x" * 700,
        })
        self.assertEqual(f1["scanner"], "semgrep")
        self.assertEqual(f1["severity"], "high")
        self.assertEqual(f1["line"], 42)
        self.assertTrue(f1["snippet"].endswith("…"))
        self.assertEqual(len(f1["fingerprint"]), 12)

    def test_scan_summary_detail_diff_and_filtering(self) -> None:
        summary = sh.normalize_scan_summary({
            "id": "job-1",
            "target": "ha-backend",
            "state": "COMPLETED",
            "scanners": "gitleaks,semgrep",
            "severity_counts": {"high": 2, "warn": 1},
            "started_at": "2026-11-25T10:00:00Z",
            "completed_at": "2026-11-25T10:00:12.5Z",
        })
        self.assertEqual(summary["job_id"], "job-1")
        self.assertEqual(summary["counts"]["high"], 2)
        self.assertEqual(summary["counts"]["medium"], 1)
        self.assertEqual(summary["counts"]["total"], 3)
        self.assertEqual(summary["duration_sec"], 12.5)
        self.assertEqual(sh.normalize_scan_summary("not-dict"), {})

        detail = sh.normalize_scan_detail({
            "job_id": "job-2",
            "target_name": "ha-full",
            "status": "completed",
            "tools": ["gitleaks", "semgrep"],
            "results": [
                {"scanner": "semgrep", "severity": "low", "rule_id": "r2", "file": "b.py", "line": 5, "message": "low issue"},
                {"scanner": "gitleaks", "severity": "critical", "rule_id": "r1", "file": "a.py", "line": 2, "message": "secret leak"},
            ],
        })
        self.assertEqual(detail["findings"][0]["severity"], "critical")
        self.assertEqual(detail["by_scanner"], {"gitleaks": 1, "semgrep": 1})
        self.assertEqual(detail["counts"]["total"], 2)

        diff_none = sh.compute_finding_diff(detail["findings"], None)
        self.assertFalse(diff_none["has_baseline"])
        diff = sh.compute_finding_diff(detail["findings"], [detail["findings"][0]])
        self.assertTrue(diff["has_baseline"])
        self.assertEqual(diff["new_count"], 1)
        self.assertEqual(diff["unchanged_count"], 1)
        self.assertEqual(diff["resolved_count"], 0)

        # Filtering & report exporters (Markdown, SARIF, JSON)
        detail["findings"][1]["is_new"] = True
        only_new = sh.filter_findings(detail["findings"], severity="low", tool="semgrep", new_only=True, query="b.py")
        self.assertEqual(len(only_new), 1)
        self.assertEqual(sh.build_export_filename(detail, ".md"), "ha-full_job-2.md")

        md_prompt = sh.format_report_markdown(detail, detail["findings"], diff=diff, prompt_mode=True)
        self.assertIn("Security Remediation Plan", md_prompt)
        self.assertIn("Fix Checklist", md_prompt)
        md_clean = sh.format_report_markdown(detail, [], prompt_mode=False)
        self.assertIn("Clean scan.", md_clean)

        sarif = sh.format_report_sarif(detail, detail["findings"])
        self.assertEqual(sarif["version"], "2.1.0")
        self.assertEqual(len(sarif["runs"]), 2)

        rep_json = sh.format_report_json(detail, detail["findings"], diff=diff)
        self.assertEqual(rep_json["schema"], "home_hub.security_report.v1")
        self.assertIn("a.py", rep_json["findings_by_file"])

    def test_openapi_field_detection_lan_url_and_safe_zip_packaging(self) -> None:
        openapi = {
            "paths": {
                "/scans/upload": {
                    "post": {
                        "requestBody": {
                            "content": {
                                "multipart/form-data": {
                                    "schema": {"$ref": "#/components/schemas/BodyUpload"}
                                }
                            }
                        }
                    }
                }
            },
            "components": {
                "schemas": {
                    "BodyUpload": {
                        "properties": {
                            "archive": {"type": "string", "format": "binary"}
                        }
                    }
                }
            },
        }
        self.assertEqual(sh.detect_upload_field_name(openapi), "archive")
        self.assertEqual(sh.detect_upload_field_name(None), "file")

        self.assertTrue(sh.validate_lan_spec_url("http://192.168.1.139:8090/openapi.json")[0])
        self.assertTrue(sh.validate_lan_spec_url("http://scanner.local/openapi.json")[0])
        self.assertFalse(sh.validate_lan_spec_url("https://evil.example.com/spec.json")[0])
        self.assertFalse(sh.validate_lan_spec_url("file:///etc/passwd")[0])

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "configuration.yaml").write_text("homeassistant:\n", encoding="utf-8")
            (root / "secrets.yaml").write_text("token: secret\n", encoding="utf-8")
            (root / ".env").write_text("HOST=1.2.3.4\n", encoding="utf-8")
            (root / "home-assistant_v2.db").write_bytes(b"sqlite")
            (root / "packages").mkdir()
            (root / "packages" / "lights.yaml").write_text("light:\n", encoding="utf-8")
            (root / "custom_components" / "home_hub" / "__pycache__").mkdir(parents=True)
            (root / "custom_components" / "home_hub" / "mod.py").write_text("x = 1\n", encoding="utf-8")
            (root / "custom_components" / "home_hub" / "__pycache__" / "mod.pyc").write_bytes(b"pyc")

            self.assertFalse(sh.resolve_safe_subpath(td, "../outside")[0])
            self.assertTrue(sh.resolve_safe_subpath(td, ".")[0])

            packed = sh.build_zip_from_ha_paths(
                td,
                ["custom_components/home_hub", "../escape"],
                include_root_yaml=True,
            )
            self.assertEqual(packed["files_packed"], 3)
            with zipfile.ZipFile(io.BytesIO(packed["zip_bytes"])) as zf:
                names = set(zf.namelist())
            self.assertIn("configuration.yaml", names)
            self.assertIn("packages/lights.yaml", names)
            self.assertIn("custom_components/home_hub/mod.py", names)
            self.assertNotIn("secrets.yaml", names)
            self.assertNotIn(".env", names)

            single_zip = sh.wrap_single_file_as_zip("path/to/openapi spec.yaml", b"openapi: 3.1.0")
            with zipfile.ZipFile(io.BytesIO(single_zip)) as zf:
                self.assertEqual(zf.namelist(), ["openapi_spec.yaml"])

            # inject_files_into_zip adds/replaces files and ignores traversal paths
            injected = sh.inject_files_into_zip(
                single_zip,
                {
                    "sonar-project.properties": sh.build_sonar_project_properties(has_python_coverage=True),
                    "../evil.txt": b"nope",
                    "openapi_spec.yaml": b"openapi: 3.1.1",
                },
            )
            with zipfile.ZipFile(io.BytesIO(injected)) as zf:
                self.assertEqual(set(zf.namelist()), {"openapi_spec.yaml", "sonar-project.properties"})
                self.assertIn("sonar.python.coverage.reportPaths=coverage.xml", zf.read("sonar-project.properties").decode())
            self.assertEqual(sh.inject_files_into_zip(single_zip, {}), single_zip)
            self.assertEqual(sh.inject_files_into_zip(single_zip, {"../bad": b"x"}), single_zip)

            # build_sonar_project_properties without coverage omits reportPaths
            props_plain = sh.build_sonar_project_properties(has_python_coverage=False)
            self.assertIn("sonar.exclusions=", props_plain)
            self.assertNotIn("reportPaths", props_plain)

            # normalize_test_run_summary full & compact modes
            self.assertEqual(sh.normalize_test_run_summary("bad"), {})
            raw_run = {
                "run_at": "2026-11-25T13:00:00Z",
                "duration_sec": 3.456,
                "passed": True,
                "threshold": 80,
                "counts": {"total": 10, "passed": 10},
                "coverage": {"total_lines": 100, "covered_lines": 92, "missed_lines": 8, "percent": 92.0, "xml_ready": True, "xml_path": "coverage.xml"},
                "modules": [{"module": "shared.py", "stmts": 100, "covered": 92, "missed": 8, "percent": 92.0}],
                "suites": [{"suite": "unit.core", "total": 10, "passed": 10, "duration_sec": 1.2}],
                "tests": [{"id": "t1", "suite": "unit.core", "name": "test_ok", "status": "passed", "duration_sec": 0.1, "message": "x" * 2500}],
            }
            full_s = sh.normalize_test_run_summary(raw_run, include_tests=True)
            self.assertEqual(full_s["status"], "passed")
            self.assertTrue(full_s["coverage_passed"])
            self.assertEqual(len(full_s["tests"][0]["message"]), 2400)
            compact_s = sh.normalize_test_run_summary(raw_run, include_tests=False)
            self.assertEqual(compact_s["module_count"], 1)
            self.assertNotIn("tests", compact_s)


# --- SonarQube Validation, Measures, Issues & Suppression Signatures ---


class TestSonarQubeHelpers(unittest.TestCase):
    def test_sonar_validation_ratings_gate_measures_and_issues(self) -> None:
        self.assertEqual(sh.validate_sonar_project_key("Home-Assistant"), (True, "Home-Assistant", ""))
        self.assertFalse(sh.validate_sonar_project_key("")[0])
        self.assertFalse(sh.validate_sonar_project_key("bad key!")[0])
        self.assertFalse(sh.validate_sonar_project_key("123456")[0])

        self.assertEqual(sh.normalize_sonar_rating("1.0"), "A")
        self.assertEqual(sh.normalize_sonar_rating("B"), "B")
        self.assertEqual(sh.normalize_sonar_rating(""), "—")
        self.assertEqual(sh.normalize_sonar_rating("bad"), "—")

        self.assertEqual(sh.normalize_sonar_gate_status("OK")["label"], "PASSED")
        self.assertEqual(sh.normalize_sonar_gate_status("ERROR")["tone"], "fail")
        self.assertEqual(sh.normalize_sonar_gate_status("WARN")["tone"], "warn")
        self.assertEqual(sh.normalize_sonar_gate_status(None)["raw"], "NONE")

        gate = sh.parse_sonar_quality_gate({
            "projectStatus": {
                "status": "ERROR",
                "conditions": [
                    {"metricKey": "new_coverage", "status": "ERROR", "comparator": "LT", "errorThreshold": "80", "actualValue": "62.5"},
                    {"metricKey": "bugs", "status": "OK", "comparator": "GT", "errorThreshold": "0", "actualValue": "0"},
                ],
            }
        })
        self.assertEqual(gate["label"], "FAILED")
        self.assertEqual(len(gate["failing_conditions"]), 1)
        self.assertEqual(sh.parse_sonar_quality_gate(None)["status"], "NONE")

        meas = sh.parse_sonar_measures({
            "component": {
                "measures": [
                    {"metric": "bugs", "value": "2"},
                    {"metric": "coverage", "value": "91.64"},
                    {"metric": "new_coverage", "value": "88.2"},
                    {"metric": "lines_to_cover", "value": "1000"},
                    {"metric": "uncovered_lines", "value": "84"},
                    {"metric": "duplicated_lines_density", "value": "1.46"},
                    {"metric": "reliability_rating", "value": "2.0"},
                    {"metric": "ncloc", "period": {"value": "1500"}},
                    {"metric": "custom_metric", "value": "ok"},
                ]
            }
        })
        self.assertEqual(meas["bugs"], 2)
        self.assertEqual(meas["coverage"], 91.6)
        self.assertEqual(meas["new_coverage"], 88.2)
        self.assertEqual(meas["lines_to_cover"], 1000)
        self.assertEqual(meas["uncovered_lines"], 84)
        self.assertEqual(meas["covered_lines"], 916)
        self.assertEqual(meas["duplicated_lines_density"], 1.5)
        self.assertEqual(meas["reliability_grade"], "B")
        self.assertEqual(meas["ncloc"], 1500)

        # Zip injection, sonar-project.properties & test run summary normalization
        base_zip = sh.wrap_single_file_as_zip("app.py", b"print(1)\n")
        injected = sh.inject_files_into_zip(
            base_zip,
            {
                "coverage.xml": b"<coverage/>",
                "sonar-project.properties": sh.build_sonar_project_properties(has_python_coverage=True).encode("utf-8"),
                "../evil.txt": b"blocked",
            },
        )
        with zipfile.ZipFile(io.BytesIO(injected)) as zf:
            names = set(zf.namelist())
            props_body = zf.read("sonar-project.properties").decode("utf-8")
        self.assertEqual(names, {"app.py", "coverage.xml", "sonar-project.properties"})
        self.assertIn("sonar.python.coverage.reportPaths=coverage.xml", props_body)
        self.assertNotIn("reportPaths", sh.build_sonar_project_properties(has_python_coverage=False))
        props_with_sup = sh.build_sonar_project_properties(
            has_python_coverage=False,
            suppressions=[
                {"source": "sonarqube", "rule_id": "javascript:S1523", "file": "www/hub/dashboards/unified-shopping-hub.js"},
                {"source": "scanner", "rule_id": "semgrep.foo", "file": ""},
            ],
        )
        self.assertIn("sonar.issue.ignore.multicriteria=sup1", props_with_sup)
        self.assertIn("sonar.issue.ignore.multicriteria.sup1.ruleKey=javascript:S1523", props_with_sup)
        self.assertIn("sonar.issue.ignore.multicriteria.sup1.resourceKey=**/www/hub/dashboards/unified-shopping-hub.js", props_with_sup)

        norm_run = sh.normalize_test_run_summary({
            "run_at": "2026-11-25T17:00:00Z",
            "duration_sec": 12.345,
            "trigger": "pre_sonar:ha-home-hub-backend",
            "passed": True,
            "threshold": 80,
            "counts": {"total": 72, "passed": 72, "failed": 0, "errors": 0, "skipped": 0},
            "coverage": {"total_lines": 6000, "covered_lines": 5500, "missed_lines": 500, "percent": 91.666, "xml_ready": True},
            "modules": [{"module": "shared.py", "stmts": 224, "covered": 220, "missed": 4, "percent": 98.2, "missing_ranges": "63-64"}],
            "suites": [{"suite": "unit.core.test_shared", "total": 5, "passed": 5, "duration_sec": 0.25}],
            "tests": [{"id": "unit.core.test_shared.TestShared.test_a", "suite": "unit.core.test_shared", "name": "test_a", "status": "passed", "duration_sec": 0.05}],
        })
        self.assertTrue(norm_run["passed"])
        self.assertEqual(norm_run["coverage"]["percent"], 91.67)
        self.assertEqual(len(norm_run["modules"]), 1)
        self.assertEqual(len(norm_run["tests"]), 1)
        compact_run = sh.normalize_test_run_summary(norm_run, include_tests=False)
        self.assertNotIn("tests", compact_run)
        self.assertEqual(compact_run["module_count"], 1)
        self.assertEqual(sh.normalize_test_run_summary("bad"), {})

        bd = sh.build_sonar_ncloc_breakdown([
            {"path": "www/hub/dashboards/a.js", "language": "js", "measures": [{"metric": "ncloc", "value": "3000"}, {"metric": "bugs", "value": "2"}]},
            {"path": "custom_components/home_hub/b.py", "language": "py", "measures": [{"metric": "ncloc", "value": "1000"}, {"metric": "code_smells", "value": "5"}]},
        ])
        self.assertEqual(bd["total_ncloc"], 4000)
        self.assertEqual(bd["total_files"], 2)
        self.assertEqual(bd["folders"][0]["folder"], "www/hub/dashboards")
        self.assertEqual(bd["folders"][0]["share_pct"], 75.0)
        self.assertEqual(bd["by_language"][0]["language"], "js")

        proj = sh.normalize_sonar_project({"key": "Home-Assistant", "name": "HA", "visibility": "private"})
        self.assertEqual(proj["key"], "Home-Assistant")
        self.assertEqual(sh.normalize_sonar_project(None), {})

        issue = sh.normalize_sonar_issue({
            "key": "AY123",
            "rule": "python:S1234",
            "impacts": [{"severity": "HIGH"}],
            "component": "Home-Assistant:backend/home_hub/shared.py",
            "textRange": {"startLine": 77},
            "message": "Refactor function",
            "debt": "10min",
        })
        self.assertEqual(issue["file"], "backend/home_hub/shared.py")
        self.assertEqual(issue["line"], 77)
        self.assertEqual(issue["canonical_severity"], "high")
        self.assertEqual(sh.normalize_sonar_issue("bad"), {})

        sig_a = sh.suppressions_signature([
            {"source": "scanner", "rule_id": "rules.python.sec.demo", "file": "src/a.py", "target": "HA"},
            {"source": "sonarqube", "rule_id": "python:S1234", "file": "./b.py", "target": ""},
            "ignore-non-dict",
        ])
        sig_b = sh.suppressions_signature([
            {"source": "sonarqube", "rule_id": "python:S1234", "file": "b.py", "target": ""},
            {"source": "scanner", "rule_id": "python.sec.demo", "file": "a.py", "target": "ha"},
        ])
        self.assertEqual(sig_a, sig_b)
        self.assertEqual(len(sig_a), 16)


if __name__ == "__main__":
    unittest.main()

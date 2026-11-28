#!/usr/bin/env python3
"""Zero-dependency Home Hub unit test runner + bytecode-accurate line coverage gate.

Runs all tests under ``testing/unit/`` via Python stdlib ``unittest``, measures
exact executable line coverage across the tested ``home_hub`` modules using
``sys.settrace`` + ``dis.findlinestarts``, emits a SonarQube-compatible
Cobertura XML report at ``testing/reports/coverage.xml`` (plus optional
structured JSON test & coverage summary), and enforces a minimum coverage
threshold (default: 80.0%).

Supports both workspace staging (``backend/home_hub``) and live Home Assistant OS
(``custom_components/home_hub``) directory layouts automatically.

Usage:
  python testing/run_tests.py
  python testing/run_tests.py --threshold 80 --pattern "test_*.py"
  python testing/run_tests.py --json testing/reports/test_results.json
  python testing/run_tests.py --filename-prefix custom_components/home_hub --source-dir .
  python testing/run_tests.py --all-backend
"""

from __future__ import annotations

import argparse
import dis
import json
import os
import sys
import time
import types
import unittest
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Set, Tuple

# --- Layout Detection & Module Inventory ---
# Auto-detect whether running in workspace staging (backend/home_hub) or live HA OS (custom_components/home_hub)
TESTING_DIR = Path(__file__).resolve().parent
REPO_ROOT = TESTING_DIR.parent
if (REPO_ROOT / "backend" / "home_hub").is_dir():
    BACKEND_DIR = REPO_ROOT / "backend"
    DEFAULT_FILENAME_PREFIX = "home_hub"
    LAYOUT_MODE = "staging"
else:
    BACKEND_DIR = REPO_ROOT / "custom_components"
    DEFAULT_FILENAME_PREFIX = "custom_components/home_hub"
    LAYOUT_MODE = "ha_live"

HOME_HUB_DIR = BACKEND_DIR / "home_hub"
UNIT_DIR = TESTING_DIR / "unit"
REPORTS_DIR = TESTING_DIR / "reports"

# Ensure backend/ (or custom_components/) and testing/ are importable
for _p in (str(BACKEND_DIR), str(TESTING_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

# All backend home_hub modules covered by the unit test suite (measured for >= 80% gate)
UNIT_TESTED_MODULES: Tuple[str, ...] = (
    "__init__.py",
    "admin.py",
    "appliances.py",
    "cleaning.py",
    "config_flow.py",
    "dashboards.py",
    "env_config.py",
    "games.py",
    "home_ops.py",
    "matter.py",
    "meals.py",
    "music.py",
    "network.py",
    "profile_config.py",
    "remote.py",
    "school.py",
    "secrets_config.py",
    "security.py",
    "shared.py",
    "shopping.py",
    "vehicles.py",
    "weather.py",
    "helpers/__init__.py",
    "helpers/admin_helpers.py",
    "helpers/cleaning_helpers.py",
    "helpers/games_catalog.py",
    "helpers/games_helpers.py",
    "helpers/home_helpers.py",
    "helpers/meals_helpers.py",
    "helpers/meals_planner_helpers.py",
    "helpers/network_helpers.py",
    "helpers/security_helpers.py",
    "helpers/shopping_helpers.py",
    "helpers/walmart_staples.py",
    "connections/__init__.py",
    "connections/asus.py",
    "connections/barcodes.py",
    "connections/game_server.py",
    "connections/gemini.py",
    "connections/mealie.py",
    "connections/moen.py",
    "connections/myride.py",
    "connections/netgear.py",
    "connections/osrm.py",
    "connections/pihole.py",
    "connections/proxmox.py",
    "connections/roku.py",
    "connections/sec_scanner.py",
    "connections/sonarqube.py",
    "connections/tailscale.py",
    "connections/weather_api.py",
)


# --- Bytecode-Accurate Line Coverage ---
def _collect_executable_lines(py_path: Path) -> Set[int]:
    """Compile a Python file and collect all bytecode-executable line numbers.

    Walks nested ``CodeType`` objects inside ``co_consts`` via ``dis.findlinestarts``
    so functions, classes, and comprehensions are included while comments, blank
    lines, and docstrings are excluded.
    """
    source = py_path.read_text(encoding="utf-8-sig")
    code_obj = compile(source, str(py_path), "exec")
    lines: Set[int] = set()
    stack: List[types.CodeType] = [code_obj]
    while stack:
        co = stack.pop()
        for _offset, lineno in dis.findlinestarts(co):
            if lineno is not None and lineno > 0:
                lines.add(lineno)
        for const in co.co_consts:
            if isinstance(const, types.CodeType):
                stack.append(const)
    return lines


def _format_ranges(lines: Iterable[int], max_groups: int = 10) -> str:
    """Collapse sorted line numbers into compact range strings (e.g. ``12, 15-19``)."""
    ordered = sorted(set(lines))
    if not ordered:
        return "-"
    groups: List[str] = []
    start = prev = ordered[0]
    for ln in ordered[1:]:
        if ln == prev + 1:
            prev = ln
        else:
            groups.append(str(start) if start == prev else f"{start}-{prev}")
            start = prev = ln
    groups.append(str(start) if start == prev else f"{start}-{prev}")
    if len(groups) > max_groups:
        return ", ".join(groups[:max_groups]) + f" (+{len(groups) - max_groups} more)"
    return ", ".join(groups)


class LineCoverageTracer:
    """Lightweight stdlib line tracer restricted to target source files.

    Caches both hits and ``None`` misses per raw ``co_filename`` to avoid repeated
    ``realpath`` syscalls, and returns ``None`` for non-target frames so CPython
    skips per-line callbacks outside ``home_hub``.
    """

    def __init__(self, target_files: Iterable[Path]) -> None:
        self.targets: Dict[str, Path] = {
            os.path.normcase(os.path.realpath(str(p))): p for p in target_files
        }
        self.hits: Dict[str, Dict[int, int]] = {k: {} for k in self.targets}
        self._file_cache: Dict[str, Dict[int, int] | None] = {}

    def _resolve_bucket(self, raw_filename: str) -> Dict[int, int] | None:
        bucket = self._file_cache.get(raw_filename)
        if bucket is not None or raw_filename in self._file_cache:
            return bucket
        norm = os.path.normcase(os.path.realpath(raw_filename))
        resolved = self.hits.get(norm)
        self._file_cache[raw_filename] = resolved
        return resolved

    def _trace(self, frame: types.FrameType, event: str, _arg: object) -> object:
        raw_fn = frame.f_code.co_filename
        bucket = self._file_cache.get(raw_fn)
        if bucket is None:
            if raw_fn in self._file_cache:
                return None
            bucket = self._resolve_bucket(raw_fn)
            if bucket is None:
                return None
        if event == "line":
            ln = frame.f_lineno
            bucket[ln] = bucket.get(ln, 0) + 1
        return self._trace

    def start(self) -> None:
        sys.settrace(self._trace)

    def stop(self) -> None:
        sys.settrace(None)


# --- Structured Test Result Recording ---
class _RecordingTestResult(unittest.TextTestResult):
    """TextTestResult subclass that records structured per-test outcomes and timings."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._t_start: Dict[str, float] = {}
        self.records: List[Dict[str, Any]] = []

    def _meta(self, test: unittest.TestCase) -> Tuple[str, str, str, str]:
        tid = test.id()
        parts = tid.split(".")
        method = parts[-1] if parts else tid
        cls_name = parts[-2] if len(parts) >= 2 else ""
        suite = ".".join(parts[:-2]) if len(parts) >= 3 else (parts[0] if parts else "unit")
        return tid, suite, cls_name, method

    def startTest(self, test: unittest.TestCase) -> None:
        self._t_start[test.id()] = time.monotonic()
        super().startTest(test)

    def _push(self, test: unittest.TestCase, status: str, message: str = "") -> None:
        tid, suite, cls_name, method = self._meta(test)
        dur = round(max(0.0, time.monotonic() - self._t_start.get(tid, time.monotonic())), 4)
        self.records.append(
            {
                "id": tid,
                "suite": suite,
                "class_name": cls_name,
                "name": method,
                "status": status,
                "duration_sec": dur,
                "message": message[-2400:] if message else "",
            }
        )

    def addSuccess(self, test: unittest.TestCase) -> None:
        super().addSuccess(test)
        self._push(test, "passed")

    def addFailure(self, test: unittest.TestCase, err: Any) -> None:
        super().addFailure(test, err)
        self._push(test, "failed", self._exc_info_to_string(err, test))

    def addError(self, test: unittest.TestCase, err: Any) -> None:
        super().addError(test, err)
        self._push(test, "error", self._exc_info_to_string(err, test))

    def addSkip(self, test: unittest.TestCase, reason: str) -> None:
        super().addSkip(test, reason)
        self._push(test, "skipped", str(reason or ""))

    def addExpectedFailure(self, test: unittest.TestCase, err: Any) -> None:
        super().addExpectedFailure(test, err)
        self._push(test, "passed", "expected failure")

    def addUnexpectedSuccess(self, test: unittest.TestCase) -> None:
        super().addUnexpectedSuccess(test)
        self._push(test, "failed", "unexpected success")


# --- Report Generators (Cobertura XML & JSON) ---
def write_cobertura_xml(
    out_path: Path,
    stats: List[Tuple[str, Set[int], Dict[int, int]]],
    *,
    filename_prefix: str = DEFAULT_FILENAME_PREFIX,
    source_dir: str = "",
) -> None:
    """Write a SonarQube & check_coverage.py compatible Cobertura XML report."""
    total_lines = sum(len(exec_lines) for _, exec_lines, _ in stats)
    covered_lines = sum(len(exec_lines & set(hits.keys())) for _, exec_lines, hits in stats)
    line_rate = (covered_lines / total_lines) if total_lines else 1.0
    clean_prefix = str(filename_prefix or "home_hub").strip("/")
    clean_source = str(source_dir or "").strip() or str(BACKEND_DIR).replace("\\", "/")

    cov_el = ET.Element(
        "coverage",
        {
            "version": "1.0",
            "timestamp": str(int(datetime.now(timezone.utc).timestamp())),
            "lines-valid": str(total_lines),
            "lines-covered": str(covered_lines),
            "line-rate": f"{line_rate:.4f}",
            "branches-valid": "0",
            "branches-covered": "0",
            "branch-rate": "0.0",
            "complexity": "0",
        },
    )
    sources_el = ET.SubElement(cov_el, "sources")
    src_el = ET.SubElement(sources_el, "source")
    src_el.text = clean_source

    pkgs_el = ET.SubElement(cov_el, "packages")
    pkg_el = ET.SubElement(
        pkgs_el,
        "package",
        {
            "name": "home_hub",
            "line-rate": f"{line_rate:.4f}",
            "branch-rate": "0.0",
            "complexity": "0",
        },
    )
    classes_el = ET.SubElement(pkg_el, "classes")

    for rel_path, exec_lines, hits in stats:
        rel_clean = rel_path.replace(os.sep, "/").lstrip("/")
        rel_posix = f"{clean_prefix}/{rel_clean}" if clean_prefix else rel_clean
        f_tot = len(exec_lines)
        f_cov = len(exec_lines & set(hits.keys()))
        f_rate = (f_cov / f_tot) if f_tot else 1.0
        cls_el = ET.SubElement(
            classes_el,
            "class",
            {
                "name": f"home_hub.{rel_clean}".replace("/", ".").removesuffix(".py"),
                "filename": rel_posix,
                "line-rate": f"{f_rate:.4f}",
                "branch-rate": "0.0",
                "complexity": "0",
            },
        )
        ET.SubElement(cls_el, "methods")
        lines_el = ET.SubElement(cls_el, "lines")
        for ln in sorted(exec_lines):
            ET.SubElement(
                lines_el,
                "line",
                {
                    "number": str(ln),
                    "hits": str(hits.get(ln, 0)),
                },
            )

    out_path.parent.mkdir(parents=True, exist_ok=True)
    tree = ET.ElementTree(cov_el)
    ET.indent(tree, space="  ")
    tree.write(out_path, encoding="utf-8", xml_declaration=True)


def build_json_report(
    *,
    records: List[Dict[str, Any]],
    stats: List[Tuple[str, Set[int], Dict[int, int]]],
    duration_sec: float,
    threshold: float,
    tests_passed: bool,
    xml_path: Path,
    filename_prefix: str,
    trigger: str,
) -> Dict[str, Any]:
    """Assemble structured JSON summary for Home Assistant Security Hub UI."""
    total_exec = sum(len(ex) for _, ex, _ in stats)
    total_cov = sum(len(ex & set(h.keys())) for _, ex, h in stats)
    overall_pct = round((total_cov / total_exec * 100.0) if total_exec else 100.0, 2)
    cov_passed = overall_pct >= threshold

    counts = {
        "total": len(records),
        "passed": sum(1 for r in records if r["status"] == "passed"),
        "failed": sum(1 for r in records if r["status"] == "failed"),
        "errors": sum(1 for r in records if r["status"] == "error"),
        "skipped": sum(1 for r in records if r["status"] == "skipped"),
    }

    suite_map: Dict[str, Dict[str, Any]] = {}
    for rec in records:
        s_name = rec["suite"]
        bucket = suite_map.setdefault(
            s_name,
            {
                "suite": s_name,
                "total": 0,
                "passed": 0,
                "failed": 0,
                "errors": 0,
                "skipped": 0,
                "duration_sec": 0.0,
            },
        )
        bucket["total"] += 1
        st = rec["status"]
        if st == "passed":
            bucket["passed"] += 1
        elif st == "failed":
            bucket["failed"] += 1
        elif st == "error":
            bucket["errors"] += 1
        elif st == "skipped":
            bucket["skipped"] += 1
        bucket["duration_sec"] = round(bucket["duration_sec"] + float(rec.get("duration_sec") or 0.0), 3)

    clean_prefix = str(filename_prefix or "home_hub").strip("/")
    modules: List[Dict[str, Any]] = []
    for rel, ex, hits in stats:
        tot = len(ex)
        cov = len(ex & set(hits.keys()))
        miss = sorted(ex - set(hits.keys()))
        pct = round((cov / tot * 100.0) if tot else 100.0, 1)
        rel_clean = rel.replace(os.sep, "/").lstrip("/")
        modules.append(
            {
                "module": rel_clean,
                "filename": f"{clean_prefix}/{rel_clean}" if clean_prefix else rel_clean,
                "stmts": tot,
                "covered": cov,
                "missed": len(miss),
                "percent": pct,
                "missing_ranges": _format_ranges(miss),
            }
        )

    passed_all = bool(tests_passed and cov_passed)
    return {
        "schema": "home_hub.unit_tests.v1",
        "run_at": datetime.now(timezone.utc).isoformat(),
        "duration_sec": round(duration_sec, 2),
        "layout": LAYOUT_MODE,
        "trigger": str(trigger or "cli"),
        "status": "passed" if passed_all else "failed",
        "passed": passed_all,
        "tests_passed": bool(tests_passed),
        "coverage_passed": bool(cov_passed),
        "threshold": round(float(threshold), 1),
        "counts": counts,
        "coverage": {
            "total_lines": total_exec,
            "covered_lines": total_cov,
            "missed_lines": total_exec - total_cov,
            "percent": overall_pct,
            "xml_ready": xml_path.is_file(),
            "xml_path": str(xml_path),
        },
        "modules": modules,
        "suites": sorted(suite_map.values(), key=lambda x: x["suite"]),
        "tests": records,
    }


# --- CLI Entrypoint ---
def resolve_target_files(all_backend: bool) -> List[Tuple[str, Path]]:
    """Return ``(relative_posix_path, Path)`` pairs for the coverage-gated modules."""
    if all_backend:
        found: List[Tuple[str, Path]] = []
        for py_file in sorted(HOME_HUB_DIR.rglob("*.py")):
            if "__pycache__" in py_file.parts:
                continue
            rel = py_file.relative_to(HOME_HUB_DIR).as_posix()
            found.append((rel, py_file))
        return found
    out: List[Tuple[str, Path]] = []
    for rel in UNIT_TESTED_MODULES:
        fp = HOME_HUB_DIR / rel
        if fp.is_file():
            out.append((rel, fp))
    return out


def main(argv: List[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run Home Hub unit tests with 80%+ coverage enforcement.")
    parser.add_argument("--threshold", type=float, default=80.0, help="Minimum overall line coverage %% (default: 80.0)")
    parser.add_argument("--pattern", default="test_*.py", help="unittest discovery filename pattern")
    parser.add_argument("--verbosity", type=int, default=2, help="unittest verbosity (default: 2)")
    parser.add_argument("--all-backend", action="store_true", help="Measure coverage across all home_hub/*.py files")
    parser.add_argument(
        "--filename-prefix",
        default=DEFAULT_FILENAME_PREFIX,
        help=f"Prefix for Cobertura XML class filenames (default: {DEFAULT_FILENAME_PREFIX})",
    )
    parser.add_argument(
        "--source-dir",
        default="",
        help="Optional <source> directory written into Cobertura XML (e.g. '.' for SonarQube zip root)",
    )
    parser.add_argument(
        "--xml",
        default=str(REPORTS_DIR / "coverage.xml"),
        help="Path for Cobertura XML output (default: testing/reports/coverage.xml)",
    )
    parser.add_argument(
        "--json",
        default="",
        help="Optional path for structured JSON test & coverage summary",
    )
    parser.add_argument(
        "--trigger",
        default="cli",
        help="Trigger label stored in JSON summary (e.g. cli, manual, pre_sonar)",
    )
    args = parser.parse_args(argv)

    # Install lightweight HA / third-party stubs BEFORE discovering tests so modules import hermetically
    from unit.fixtures.ha_stubs import install_stubs

    install_stubs(force=True)

    targets = resolve_target_files(args.all_backend)
    tracer = LineCoverageTracer([p for _, p in targets])

    t0 = time.monotonic()
    loader = unittest.TestLoader()
    # Start tracing BEFORE test discovery so module-level definitions/imports count as covered
    tracer.start()
    try:
        suite = loader.discover(start_dir=str(UNIT_DIR), pattern=args.pattern, top_level_dir=str(TESTING_DIR))
        runner = unittest.TextTestRunner(verbosity=args.verbosity, resultclass=_RecordingTestResult)
        result = runner.run(suite)
    finally:
        tracer.stop()
    duration_sec = time.monotonic() - t0

    stats: List[Tuple[str, Set[int], Dict[int, int]]] = []
    for rel, path in targets:
        norm = os.path.normcase(os.path.realpath(str(path)))
        exec_lines = _collect_executable_lines(path)
        hits = tracer.hits.get(norm, {})
        stats.append((rel, exec_lines, hits))

    xml_out = Path(args.xml)
    write_cobertura_xml(
        xml_out,
        stats,
        filename_prefix=args.filename_prefix,
        source_dir=args.source_dir,
    )

    records = getattr(result, "records", [])
    report_obj = build_json_report(
        records=records,
        stats=stats,
        duration_sec=duration_sec,
        threshold=args.threshold,
        tests_passed=result.wasSuccessful(),
        xml_path=xml_out,
        filename_prefix=args.filename_prefix,
        trigger=args.trigger,
    )

    if args.json:
        json_out = Path(args.json)
        json_out.parent.mkdir(parents=True, exist_ok=True)
        json_out.write_text(json.dumps(report_obj, indent=2), encoding="utf-8")

    total_exec = report_obj["coverage"]["total_lines"]
    total_cov = report_obj["coverage"]["covered_lines"]
    overall_pct = report_obj["coverage"]["percent"]

    print("\n" + "=" * 88)
    print(f"HOME HUB UNIT TEST COVERAGE REPORT (Target: >= {args.threshold:.1f}%)")
    print("=" * 88)
    print(f"{'Module':<38} {'Stmts':>6} {'Miss':>6} {'Cover':>8}  Missing Lines")
    print("-" * 88)
    for mod in report_obj["modules"]:
        print(
            f"{mod['module']:<38} {mod['stmts']:>6} {mod['missed']:>6} {mod['percent']:>7.1f}%  {mod['missing_ranges']}"
        )
    print("-" * 88)
    print(f"{'TOTAL':<38} {total_exec:>6} {total_exec - total_cov:>6} {overall_pct:>7.2f}%")
    print(f"Cobertura XML written to: {xml_out}")
    if args.json:
        print(f"JSON summary written to: {args.json}")
    print("=" * 88)

    if not result.wasSuccessful():
        print("FAIL: Unit test failures or errors occurred.", file=sys.stderr)
        return 1
    if overall_pct < args.threshold:
        print(
            f"FAIL: Overall line coverage {overall_pct:.2f}% is below threshold {args.threshold:.1f}%.",
            file=sys.stderr,
        )
        return 1
    print(f"PASS: All {result.testsRun} unit test(s) passed with {overall_pct:.2f}% coverage (>= {args.threshold:.1f}%).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

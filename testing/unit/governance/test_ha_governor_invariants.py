"""Governance tests verifying ha-governor & modular-architecture invariants."""

from __future__ import annotations

import ast
import json
import re
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
if (REPO_ROOT / "backend" / "home_hub").is_dir():
    BACKEND_HUB = REPO_ROOT / "backend" / "home_hub"
    FRONTEND_DIR = REPO_ROOT / "frontend"
    VERSIONS_PATH = REPO_ROOT / "versions.json"
    ENV_EXAMPLE_PATH = REPO_ROOT / "config" / ".env.example"
else:
    BACKEND_HUB = REPO_ROOT / "custom_components" / "home_hub"
    FRONTEND_DIR = REPO_ROOT / "www" / "hub"
    VERSIONS_PATH = BACKEND_HUB / "versions.json"
    ENV_EXAMPLE_PATH = REPO_ROOT / "testing" / ".env.example"


class TestHaGovernorInvariants(unittest.TestCase):
    """Static architecture & contract checks enforcing ha-governor and modular-architecture rules."""

    def test_versions_json_manifest_integrity_and_disk_presence(self) -> None:
        """Ensure versions.json is a valid single source of truth with unique IDs/URLs and existing files."""
        manifest = json.loads(VERSIONS_PATH.read_text(encoding="utf-8"))
        extra = manifest.get("extra_modules") or []
        dashboards = manifest.get("dashboards") or []
        assets = manifest.get("assets") or []

        self.assertGreaterEqual(len(extra), 12)
        self.assertGreaterEqual(len(dashboards), 12)
        self.assertGreaterEqual(len(assets), 5)

        seen_ids: set[str] = set()
        seen_urls: set[str] = set()
        for entry in extra + dashboards:
            eid = entry["id"]
            url = entry["url"]
            rel_file = entry["file"]
            self.assertNotIn(eid, seen_ids, f"Duplicate resource id: {eid}")
            self.assertNotIn(url, seen_urls, f"Duplicate resource url: {url}")
            seen_ids.add(eid)
            seen_urls.add(url)
            self.assertGreaterEqual(int(entry["v"]), 1)
            self.assertTrue(url.startswith("/local/hub/"), f"Unexpected URL prefix: {url}")
            self.assertTrue((FRONTEND_DIR / rel_file).is_file(), f"Missing frontend file: {rel_file}")

        for asset in assets:
            self.assertTrue((FRONTEND_DIR / asset).is_file(), f"Missing static asset: {asset}")

    def test_extra_modules_load_order_respects_dependencies(self) -> None:
        """Guard extra_modules load sequence so globals (HubCore, HubApi, HubTheme, HubPrivacy) exist before consumers."""
        manifest = json.loads(VERSIONS_PATH.read_text(encoding="utf-8"))
        files = [m["file"] for m in manifest["extra_modules"]]

        # Core primitives load first; HubTheme loads before Sidebar/Shell/SettingsUI/Assist
        self.assertLess(files.index("core/ha-modal-core.js"), files.index("core/hub-core.js"))
        self.assertLess(files.index("core/hub-core.js"), files.index("core/hub-api.js"))
        api_idx = files.index("core/hub-api.js")
        for shared_mod in (
            "core/hub-ui.js",
            "core/hub-widgets.js",
            "core/hub-home-registry.js",
        ):
            self.assertIn(shared_mod, files, f"Missing universal core module {shared_mod}")
            self.assertLess(api_idx, files.index(shared_mod), f"HubApi must load before {shared_mod}")
        theme_idx = files.index("core/ha-seasonal-themes.js")
        for consumer in (
            "core/hub-sidebar.js",
            "core/hub-shell.js",
            "core/hub-privacy.js",
            "core/hub-settings-ui.js",
            "core/hub-assist.js",
        ):
            self.assertLess(theme_idx, files.index(consumer), f"HubTheme must load before {consumer}")
        self.assertLess(
            files.index("core/hub-privacy.js"),
            files.index("core/hub-settings-ui.js"),
            "HubPrivacy must load before HubSettingsUI",
        )

    def test_dashboards_use_universal_register_card_without_legacy_hot_upgrade_boilerplate(self) -> None:
        """Enforce centralized HubCore.registerCard so iOS WKWebView tabs hot-upgrade cleanly without duplicated patches."""
        dash_dir = FRONTEND_DIR / "dashboards"
        for js_file in sorted(dash_dir.glob("unified-*.js")):
            text = js_file.read_text(encoding="utf-8-sig")
            self.assertIn(
                "HubCore.registerCard(",
                text,
                f"{js_file.name} must register via HubCore.registerCard(...)",
            )
            self.assertNotIn(
                "Object.getOwnPropertyNames(",
                text,
                f"Legacy hot-upgrade boilerplate still present in {js_file.name}",
            )

    def test_dashboards_have_no_dangling_private_method_calls(self) -> None:
        """Catch typos or orphaned this._method() calls after refactoring shared logic into HubCardBase or submodules."""
        core_txt = (FRONTEND_DIR / "core" / "hub-core.js").read_text(encoding="utf-8-sig")
        base_start = core_txt.index("class HubCardBase extends HTMLElement")
        base_end = core_txt.index("window.HubCardBase = HubCardBase;")
        base_methods = set(re.findall(r"(?m)^\s+(?:async\s+)?(_[a-zA-Z0-9_]+)\s*\(", core_txt[base_start:base_end]))

        dash_dir = FRONTEND_DIR / "dashboards"
        sub_methods_by_dash: dict[str, set[str]] = {}
        for sub_name, dash_file in (("shopping", "unified-shopping-hub.js"), ("meals", "unified-meals-hub.js")):
            sub_dir = dash_dir / sub_name
            methods: set[str] = set()
            if sub_dir.is_dir():
                for sp in sorted(sub_dir.glob("*.js")):
                    methods.update(
                        re.findall(r"(?m)^\s+(?:async\s+)?(_[a-zA-Z0-9_]+)\s*\(", sp.read_text(encoding="utf-8-sig"))
                    )
            sub_methods_by_dash[dash_file] = methods

        # Known callback/handle properties invoked as functions (e.g., layout unbinders)
        allowed_fn_props = {"_layoutUnbind", "_unbindLayout", "_layoutCleanup", "_hubLayoutOff"}

        for js_file in sorted(dash_dir.glob("unified-*.js")):
            text = js_file.read_text(encoding="utf-8-sig")
            defined = set(re.findall(r"(?m)^\s+(?:async\s+)?(_[a-zA-Z0-9_]+)\s*\(", text))
            defined.update(re.findall(r"this\.(_[a-zA-Z0-9_]+)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[a-zA-Z0-9_]+)\s*=>", text))
            defined.update(re.findall(r"this\.(_[a-zA-Z0-9_]+)\s*=\s*function", text))
            defined.update(base_methods)
            defined.update(allowed_fn_props)
            if js_file.name in sub_methods_by_dash:
                defined.update(sub_methods_by_dash[js_file.name])

            called = set(re.findall(r"this\.(_[a-zA-Z0-9_]+)\s*\(", text))
            missing = sorted(called - defined)
            self.assertEqual(
                missing,
                [],
                f"Dangling private method call(s) in {js_file.name}: {missing}",
            )

    def test_helpers_layer_has_zero_ha_or_aiohttp_imports(self) -> None:
        """Keep backend helpers/ strictly pure and side-effect-free (no HA runtime or aiohttp transport coupling)."""
        helpers_dir = BACKEND_HUB / "helpers"
        forbidden_roots = {"homeassistant", "aiohttp"}
        for py_file in sorted(helpers_dir.glob("*.py")):
            tree = ast.parse(py_file.read_text(encoding="utf-8-sig"), filename=str(py_file))
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        root = alias.name.split(".")[0]
                        self.assertNotIn(root, forbidden_roots, f"{py_file.name} imports forbidden {alias.name}")
                elif isinstance(node, ast.ImportFrom) and node.module:
                    root = node.module.split(".")[0]
                    self.assertNotIn(root, forbidden_roots, f"{py_file.name} imports forbidden {node.module}")

    def test_reload_dag_contains_all_helpers_connections_and_domains_in_order(self) -> None:
        """Verify ?reload=1 hot-reload DAG covers every helper/connection in dependency order so stale refs never linger."""
        init_src = (BACKEND_HUB / "__init__.py").read_text(encoding="utf-8-sig")
        tree = ast.parse(init_src)
        reload_tuple: list[str] = []
        for node in tree.body:
            if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.target.id == "_RELOAD_SUBMODULES":
                if isinstance(node.value, ast.Tuple):
                    reload_tuple = [elt.value for elt in node.value.elts if isinstance(elt, ast.Constant)]

        self.assertTrue(reload_tuple, "_RELOAD_SUBMODULES not found in home_hub/__init__.py")
        # Core foundation must reload first
        self.assertEqual(reload_tuple[:4], ["env_config", "secrets_config", "profile_config", "shared"])

        # Every helper file must be registered before "helpers" and before every connection
        helpers_idx = reload_tuple.index("helpers")
        conns_idx = reload_tuple.index("connections")
        self.assertLess(helpers_idx, conns_idx)

        for helper_file in sorted((BACKEND_HUB / "helpers").glob("*.py")):
            if helper_file.name == "__init__.py":
                continue
            mod_name = f"helpers.{helper_file.stem}"
            self.assertIn(mod_name, reload_tuple, f"Missing {mod_name} in _RELOAD_SUBMODULES")
            self.assertLess(reload_tuple.index(mod_name), helpers_idx)

        for conn_file in sorted((BACKEND_HUB / "connections").glob("*.py")):
            if conn_file.name == "__init__.py":
                continue
            mod_name = f"connections.{conn_file.stem}"
            self.assertIn(mod_name, reload_tuple, f"Missing {mod_name} in _RELOAD_SUBMODULES")
            self.assertGreater(reload_tuple.index(mod_name), helpers_idx)
            self.assertLess(reload_tuple.index(mod_name), conns_idx)

    def test_no_cross_card_es_imports_in_dashboards(self) -> None:
        """Prevent fragile cross-dashboard dynamic ES imports; shared frontend code must live in core/ extra_modules."""
        dash_dir = FRONTEND_DIR / "dashboards"
        import_re = re.compile(r"""(?:^|\s)import\s*\(\s*['"]/local/""", re.MULTILINE)
        for js_file in sorted(dash_dir.glob("*.js")):
            text = js_file.read_text(encoding="utf-8-sig")
            self.assertIsNone(
                import_re.search(text),
                f"Cross-card dynamic import('/local/...') found in {js_file.name}",
            )

    def test_no_calendar_url_path_collision_in_dashboards_py(self) -> None:
        """Prevent colliding with HA's built-in /calendar panel; custom calendar dashboard must stay at /dashboard-calendar."""
        dash_py = (BACKEND_HUB / "dashboards.py").read_text(encoding="utf-8-sig")
        self.assertIn("dashboard-calendar", dash_py)
        # Ensure no custom dashboard is registered directly at url_path="calendar"
        self.assertIsNone(re.search(r"""["']url_path["']\s*:\s*["']calendar["']""", dash_py))

    def test_hub_access_keeps_kids_restricted_to_allowed_dashboards(self) -> None:
        """Verify restricted-user dashboard allowlist is server-synced and contains no hardcoded household names."""
        hub_core = (FRONTEND_DIR / "core" / "hub-core.js").read_text(encoding="utf-8-sig")
        for expected_path in ("/dashboard-calendar", "/dashboard-school", "/dashboard-roku", "/dashboard-shopping", "/dashboard-games"):
            self.assertIn(expected_path, hub_core)
        self.assertIn("RESTRICTED_USER_NAMES", hub_core)
        self.assertIn("syncAccessFromServer", hub_core)
        self.assertNotIn("'" + "em" + "ily'", hub_core.lower())
        self.assertNotIn("'" + "li" + "ly'", hub_core.lower())

    def test_env_example_exists_and_contains_no_secret_keys(self) -> None:
        """Enforce strict .env vs secrets.yaml separation and 1:1 key parity between env_config.py and .env.example."""
        env_example = ENV_EXAMPLE_PATH
        self.assertTrue(env_example.is_file(), f".env.example must exist at {env_example}")
        text = env_example.read_text(encoding="utf-8-sig")
        self.assertIn("MAIN_ROUTER_HOST", text)
        self.assertIn("SONARQUBE_URL", text)

        example_keys: set[str] = set()
        ipv4_rx = re.compile(r"\b\d{1,3}(?:\.\d{1,3}){3}\b")
        for line in text.splitlines():
            stripped = line.strip()
            if not stripped or stripped.startswith("#") or "=" not in stripped:
                continue
            key, val = stripped.split("=", 1)
            key = key.strip()
            val = val.strip()
            example_keys.add(key)
            for forbidden in ("API_KEY=", "PASSWORD=", "TOKEN=", "SECRET="):
                self.assertNotIn(forbidden, stripped.upper(), f"Secret-like key found in .env.example: {stripped}")
            self.assertIsNone(
                ipv4_rx.search(val),
                f"Hardcoded IPv4 value found in .env.example: {stripped}",
            )

        # Enforce strict 1:1 key parity between backend/home_hub/env_config.py and config/.env.example
        env_cfg_text = (BACKEND_HUB / "env_config.py").read_text(encoding="utf-8-sig")
        code_keys = set(re.findall(r'env_(?:str|int|float|list|int_list)\(\s*"([A-Z0-9_]+)"', env_cfg_text))
        self.assertEqual(
            example_keys,
            code_keys,
            f".env.example keys drifted from env_config.py! "
            f"Missing: {sorted(code_keys - example_keys)} | Extra: {sorted(example_keys - code_keys)}",
        )

        # If a local gitignored config/.env exists in the staging repo, verify it stays 1:1 with .env.example
        local_env = REPO_ROOT / "config" / ".env"
        if (REPO_ROOT / "backend" / "home_hub").is_dir() and local_env.is_file():
            local_keys = {
                ln.strip().split("=", 1)[0].strip()
                for ln in local_env.read_text(encoding="utf-8-sig").splitlines()
                if ln.strip() and not ln.strip().startswith("#") and "=" in ln
            }
            self.assertEqual(
                local_keys,
                example_keys,
                f"config/.env keys drifted from config/.env.example! "
                f"Missing: {sorted(example_keys - local_keys)} | Extra: {sorted(local_keys - example_keys)}",
            )

    def test_modal_scroll_boomerang_guards_are_intact(self) -> None:
        """Protect iOS WKWebView modals against scroll-to-top boomerang regressions caused by shell polling or touch guards."""
        modal_core = (FRONTEND_DIR / "core" / "ha-modal-core.js").read_text(encoding="utf-8-sig")
        self.assertIn("function preserveScroll(", modal_core)
        self.assertIn("function installBodyScrollGuard(", modal_core)
        self.assertIn("atTop && dy > 0", modal_core)
        self.assertNotIn("atTop && dy >= 0", modal_core)

        settings_ui = (FRONTEND_DIR / "core" / "hub-settings-ui.js").read_text(encoding="utf-8-sig")
        self.assertIn("_syncFloatingChrome(", settings_ui)
        self.assertIn("this._lastModalSig === modalSig", settings_ui)
        self.assertIn("nextBody.scrollTop = preserveScrollTop", settings_ui)
        # syncHeaderMetrics must never call applyTheme/re-render modal on the 750ms shell poll
        sync_hdr = settings_ui[settings_ui.index("syncHeaderMetrics("):settings_ui.index("applyTheme(")]
        self.assertIn("_syncFloatingChrome(", sync_hdr)
        self.assertNotIn("applyTheme(", sync_hdr)

        hub_shell = (FRONTEND_DIR / "core" / "hub-shell.js").read_text(encoding="utf-8-sig")
        self.assertIn("if (!modalLocked) {\n          for (const elClr of", hub_shell)

    def test_privacy_mode_module_and_settings_cog_wiring_invariants(self) -> None:
        """Ensure global Privacy Mode redaction API and Settings Cog toggle hooks remain intact without hardcoded PII."""
        privacy_js = (FRONTEND_DIR / "core" / "hub-privacy.js").read_text(encoding="utf-8-sig")
        for required_symbol in (
            "window.HubPrivacy = Object.freeze(",
            "collectSensitiveNames",
            "redactText:",
            "applyNow:",
            "restoreAll:",
            "hub-privacy-change",
            "data-hub-privacy-blur",
            "hub_privacy_mode_v1",
            "BUS_NUM_RE",
            "CITY_STATE_RE",
            "NWS_STATION_RE",
            "getDynamicAreaPlaceRegex",
            "UUID_RE",
            "HEX_ID_RE",
            "initials: '••'",
        ):
            self.assertIn(required_symbol, privacy_js, f"Missing {required_symbol} in hub-privacy.js")

        # Generic naming rule: no hardcoded family surname in hub-privacy.js (discovered dynamically from hass)
        self.assertNotIn("cala" + "brese", privacy_js.lower())

        # Settings Cog modal must expose the Hide IPs, Names & Areas toggle & auto-upgrade hub-privacy.js
        settings_ui = (FRONTEND_DIR / "core" / "hub-settings-ui.js").read_text(encoding="utf-8-sig")
        for required_hook in (
            'data-toggle-privacy="1"',
            "Hide IPs, Names &amp; Areas",
            "['hub-privacy.js', '__hubPrivacyVer']",
            "hub-privacy-change",
            "data-privacy-on",
            "privacyOn ? '1' : '0'",
        ):
            self.assertIn(required_hook, settings_ui, f"Missing {required_hook} in hub-settings-ui.js")

    def test_weather_modal_shows_area_badge_with_privacy_hook_and_synced_version(self) -> None:
        """Keep hub-weather.js version synced with versions.json and preserve the modal location/privacy badge hooks."""
        weather_js = (FRONTEND_DIR / "core" / "hub-weather.js").read_text(encoding="utf-8-sig")
        manifest = json.loads(VERSIONS_PATH.read_text(encoding="utf-8"))
        wx_entry = next(m for m in manifest["extra_modules"] if m["file"] == "core/hub-weather.js")
        self.assertIn(f"const HUB_WEATHER_VER = {wx_entry['v']};", weather_js)
        for token in (
            "get showLocation()",
            "this.mode === 'modal'",
            "modal-loc-bar",
            'class="weather-loc-badge"',
            "modal-station-lbl",
        ):
            self.assertIn(token, weather_js, f"Missing {token} in hub-weather.js")

    def test_unit_tested_modules_covers_every_backend_module(self) -> None:
        """Prevent new backend modules from slipping past the >=80% coverage gate in testing/run_tests.py."""
        import run_tests

        expected = {
            py_file.relative_to(BACKEND_HUB).as_posix()
            for py_file in BACKEND_HUB.rglob("*.py")
            if "__pycache__" not in py_file.parts
        }
        registered = set(run_tests.UNIT_TESTED_MODULES)
        missing = sorted(expected - registered)
        self.assertEqual(
            missing,
            [],
            f"Backend module(s) omitted from testing/run_tests.py UNIT_TESTED_MODULES: {missing}",
        )


if __name__ == "__main__":
    unittest.main()

"""Governance test guaranteeing zero personal PII, household data, local paths, or secrets in tracked code."""

from __future__ import annotations

import re
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
if (REPO_ROOT / "backend" / "home_hub").is_dir():
    SCAN_ROOTS = (
        REPO_ROOT / "backend" / "home_hub",
        REPO_ROOT / "frontend",
        REPO_ROOT / "config",
        REPO_ROOT / "scripts",
        REPO_ROOT / "infra",
        REPO_ROOT / "docs",
        REPO_ROOT / ".agents",
        REPO_ROOT / ".github",
        REPO_ROOT / "testing",
        REPO_ROOT / "README.md",
        REPO_ROOT / "GEMINI.md",
        REPO_ROOT / "deploy.ps1",
        REPO_ROOT / "deploy.sh",
        REPO_ROOT / ".deploy.env.example",
    )
else:
    SCAN_ROOTS = (
        REPO_ROOT / "custom_components" / "home_hub",
        REPO_ROOT / "www" / "hub",
        REPO_ROOT / "testing",
    )

SELF_PATH = Path(__file__).resolve()

# File extensions scanned for leaked PII / LAN IPs / local paths / credentials
TEXT_EXTS = {".py", ".js", ".json", ".html", ".css", ".yaml", ".yml", ".example", ".env", ".md", ".sh", ".ps1", ".toml"}

# Skip vendor / minified bundles and gitignored local configs
SKIP_FILENAMES = {
    "three.min.js",
    "secrets.yaml",
    ".env",
    "home_hub_profile.json",
    ".deploy.env",
    "configuration.yaml",
    "automations.yaml",
    "scripts.yaml",
    "scenes.yaml",
}

SKIP_DIRS = {"__pycache__", ".esphome", ".esphome-venv", "reports"}

# Build forbidden patterns dynamically so this governance test never triggers on itself
_WIN_USER_PATH = r"C:\\Users\\" + "rob" + "er"
_UNIX_USER_PATH = r"Users/" + "rob" + "er"
_SURNAME = "cala" + "brese"
_FIRST_1 = r"\b" + "rob" + r"ert\b"
_FIRST_2 = r"\b" + "bri" + r"anna\b"
_FIRST_3 = r"\b" + "em" + r"ily\b"
_FIRST_4 = r"\b" + "li" + r"ly\b"
_FIRST_5 = r"\b" + "ga" + r"yle\b"
_STREET_1 = "gul" + "lott"
_STREET_2 = "helder" + "berg"
_SCHOOL_1 = "moho" + "nasen"
_SCHOOL_2 = "pine" + "wood"
_CITY_1 = "schenec" + "tady"
_CITY_2 = "rotter" + "dam"
_NWS_LOCAL = "NWS " + "Alb" + "any"
_GUEST_NET = "rob" + "erts" + "guest" + "network"
_PRIV_SUBNET = "192\\.168\\." + "50\\."
_TS_IP = "100\\.115\\." + "200\\."
_REAL_MAC_1 = "24:e8:53:" + "8c:84:1a"
_REAL_MAC_2 = "b0:37:95:" + "02:5b:11"
_REAL_VIN_1 = "7SAYGDEE4S" + "A415471"
_REAL_VIN_2 = "7SAYGDEF4P" + "F657587"
_REAL_VIN_3 = "7SAYGDEE1T" + "F588915"
_REAL_VIN_4 = "7SAYGAEE3S" + "F255774"
_REAL_TWC = "B7S24135" + "J02305"
_KID_UUID_1 = "b6bb2d77d5d64cee" + "8449934ff1c67a21"
_KID_UUID_2 = "f8d04a1b9b6a481e" + "b0b9f4e935f1a9c2"
_HOME_LAT = "42\\.788" + "405"
_HOME_LON = "-73\\.962" + "7078"
_GAME_USER = "thunder" + "blaze"
_PERSONAL_VM = r"\bVM " + "102\b"

FORBIDDEN_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("local Windows user path", re.compile(_WIN_USER_PATH, re.IGNORECASE)),
    ("local Unix user path", re.compile(_UNIX_USER_PATH, re.IGNORECASE)),
    ("family surname", re.compile(_SURNAME, re.IGNORECASE)),
    ("personal first name 1", re.compile(_FIRST_1, re.IGNORECASE)),
    ("personal first name 2", re.compile(_FIRST_2, re.IGNORECASE)),
    ("personal first name 3", re.compile(_FIRST_3, re.IGNORECASE)),
    ("personal first name 4", re.compile(_FIRST_4, re.IGNORECASE)),
    ("personal first name 5", re.compile(_FIRST_5, re.IGNORECASE)),
    ("personal street 1", re.compile(_STREET_1, re.IGNORECASE)),
    ("personal street 2", re.compile(_STREET_2, re.IGNORECASE)),
    ("personal school district", re.compile(_SCHOOL_1, re.IGNORECASE)),
    ("personal school name", re.compile(_SCHOOL_2, re.IGNORECASE)),
    ("personal city 1", re.compile(_CITY_1, re.IGNORECASE)),
    ("personal city 2", re.compile(_CITY_2, re.IGNORECASE)),
    ("personal weather office", re.compile(_NWS_LOCAL, re.IGNORECASE)),
    ("personal guest wifi ssid", re.compile(_GUEST_NET, re.IGNORECASE)),
    ("personal LAN subnet", re.compile(_PRIV_SUBNET)),
    ("personal Tailscale IP", re.compile(_TS_IP)),
    ("personal TV MAC 1", re.compile(_REAL_MAC_1, re.IGNORECASE)),
    ("personal TV MAC 2", re.compile(_REAL_MAC_2, re.IGNORECASE)),
    ("personal vehicle VIN 1", re.compile(_REAL_VIN_1, re.IGNORECASE)),
    ("personal vehicle VIN 2", re.compile(_REAL_VIN_2, re.IGNORECASE)),
    ("personal vehicle VIN 3", re.compile(_REAL_VIN_3, re.IGNORECASE)),
    ("personal vehicle VIN 4", re.compile(_REAL_VIN_4, re.IGNORECASE)),
    ("personal wall connector serial", re.compile(_REAL_TWC, re.IGNORECASE)),
    ("personal HA user UUID 1", re.compile(_KID_UUID_1, re.IGNORECASE)),
    ("personal HA user UUID 2", re.compile(_KID_UUID_2, re.IGNORECASE)),
    ("exact home latitude", re.compile(_HOME_LAT)),
    ("exact home longitude", re.compile(_HOME_LON)),
    ("personal game server username", re.compile(_GAME_USER, re.IGNORECASE)),
    ("personal Proxmox VM ID label", re.compile(_PERSONAL_VM, re.IGNORECASE)),
    ("real Gemini API key", re.compile(r"AIzaSy[0-9A-Za-z_-]{30,}")),
    ("real Proxmox/Bearer token", re.compile(r"PVEAPIToken=[^\s\"']+=[0-9a-f-]{20,}")),
)


class TestNoPiiOrSecrets(unittest.TestCase):
    """Static repository scan preventing household PII or live secrets from entering tracked files."""

    def _iter_target_files(self) -> list[Path]:
        """Collect all tracked text files under SCAN_ROOTS, skipping vendor bundles and local configs."""
        files: list[Path] = []
        for root in SCAN_ROOTS:
            if not root.exists():
                continue
            if root.is_file():
                files.append(root)
                continue
            for p in sorted(root.rglob("*")):
                if not p.is_file():
                    continue
                if any(part in SKIP_DIRS for part in p.parts):
                    continue
                if p.resolve() == SELF_PATH:
                    continue
                if p.name in SKIP_FILENAMES:
                    continue
                if ".local." in p.name.lower():
                    continue
                if p.suffix.lower() not in TEXT_EXTS and ".example" not in p.name:
                    continue
                files.append(p)
        return files

    def test_zero_personal_pii_lan_ips_or_secrets_in_template_codebase(self) -> None:
        """Keep the codebase template-safe so it can be shared/audited with zero leaked household data or tokens."""
        violations: list[str] = []
        for path in self._iter_target_files():
            try:
                content = path.read_text(encoding="utf-8-sig", errors="ignore")
            except Exception:
                continue
            rel = path.relative_to(REPO_ROOT).as_posix()
            for label, rx in FORBIDDEN_PATTERNS:
                m = rx.search(content)
                if m:
                    line_no = content.count("\n", 0, m.start()) + 1
                    violations.append(f"{rel}:{line_no} matched forbidden [{label}]")
        self.assertEqual(
            violations,
            [],
            "Personal PII / LAN IP / local path / secret leaked into template codebase:\n  "
            + "\n  ".join(violations),
        )


if __name__ == "__main__":
    unittest.main()

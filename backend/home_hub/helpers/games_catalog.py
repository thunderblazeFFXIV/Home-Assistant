"""Curated catalog of self-hostable dedicated game servers & pure SteamCMD parsers.

Pure, side-effect-free stdlib module (zero Home Assistant or ``aiohttp`` imports)
supplying:
  - Verified Linux/Docker provisioning recipes (``PROVISION_RECIPES``)
  - Instant ranked search across popular dedicated game servers (``HOSTABLE_GAMES_CATALOG``)
  - Live ``api.steamcmd.net`` app-info parsing into uniform catalog templates

Recipe template placeholders supported in ``exec_start``:
  ``{install_dir}``, ``{port}``, ``{server_name}``, ``{password}``,
  ``{world_name}``, ``{max_players}``, ``{ram_gb}``.
"""

from __future__ import annotations

import re
from typing import Any

from .games_helpers import sanitize_game_id

__all__ = [
    "CATALOG_CATEGORIES",
    "HOSTABLE_GAMES_CATALOG",
    "PROVISION_RECIPES",
    "get_provision_recipe",
    "parse_steamcmd_app_info",
    "search_hostable_games",
]

# --- Verified Provisioning Recipes ---
# Keyed by sanitized catalog game ID. Each recipe defines:
#   - method: Provisioner strategy ("steamcmd_linux", "paper_mc",
#             "factorio_headless", "terraria_dedicated", or "docker").
#   - exec_start (optional): Single-line systemd ExecStart template.
#   - docker_image (docker only): Container image tag for Wine/Proton-wrapped servers.
#   - save_subdir: Relative path inside install_dir backed up by cron/backup scripts.
#   - needs_password (optional): Signals UI to prompt for an initial server password.
PROVISION_RECIPES: dict[str, dict[str, Any]] = {
    "palworld": {
        "method": "steamcmd_linux",
        "exec_start": "{install_dir}/PalServer.sh -port={port} -players={max_players} -useperfthreads -NoAsyncLoadingThread -UseMultithreadForDS",
        "save_subdir": "Pal/Saved/SaveGames",
    },
    "valheim": {
        "method": "steamcmd_linux",
        "exec_start": "/bin/bash -c 'export LD_LIBRARY_PATH={install_dir}/linux64:${{LD_LIBRARY_PATH:-}}; exec {install_dir}/valheim_server.x86_64 -name \"{server_name}\" -port {port} -world \"{world_name}\" -password \"{password}\" -savedir {install_dir}/saved -public 0'",
        "save_subdir": "saved",
        "needs_password": True,
    },
    "satisfactory": {
        "method": "steamcmd_linux",
        "exec_start": "{install_dir}/FactoryServer.sh -Port={port} -unattended",
        "save_subdir": ".config/Epic/FactoryGame/Saved/SaveGames",
    },
    "7daystodie": {
        "method": "steamcmd_linux",
        "exec_start": "{install_dir}/startserver.sh -configfile={install_dir}/serverconfig.xml",
        "save_subdir": "Data/Worlds",
    },
    "core-keeper": {
        "method": "steamcmd_linux",
        "exec_start": "/bin/bash {install_dir}/_launch.sh -batchmode -logfile {install_dir}/CoreKeeperServerLog.txt -world 0 -worldname \"{world_name}\" -datapath {install_dir}/saved",
        "save_subdir": "saved",
    },
    "project-zomboid": {
        "method": "steamcmd_linux",
        "exec_start": "{install_dir}/start-server.sh -servername \"{world_name}\"",
        "save_subdir": "Zomboid/Saves",
    },
    "rust": {
        "method": "steamcmd_linux",
        "exec_start": "{install_dir}/RustDedicated -batchmode +server.port {port} +server.hostname \"{server_name}\" +server.identity \"{world_name}\" +server.maxplayers {max_players}",
        "save_subdir": "server",
    },
    "soulmask": {
        "method": "steamcmd_linux",
        "exec_start": "{install_dir}/StartServer.sh -server -log -Port={port} -MaxPlayers={max_players} -ServerName=\"{server_name}\"",
        "save_subdir": "WS/Saved",
    },
    "necesse": {
        "method": "steamcmd_linux",
        "exec_start": "{install_dir}/StartServer-nogui.sh -world \"{world_name}\" -port {port} -slots {max_players}",
        "save_subdir": "saves",
    },
    "tmodloader": {
        "method": "steamcmd_linux",
        "exec_start": "{install_dir}/start-tModLoaderServer.sh -nosteam -port {port} -maxplayers {max_players}",
        "save_subdir": "Worlds",
    },
    "ark-se": {
        "method": "steamcmd_linux",
        "exec_start": "{install_dir}/ShooterGame/Binaries/Linux/ShooterGameServer TheIsland?listen?SessionName={world_name}?Port={port}?MaxPlayers={max_players} -server -log",
        "save_subdir": "ShooterGame/Saved/SavedArks",
    },
    "stationeers": {
        "method": "steamcmd_linux",
        "exec_start": "{install_dir}/rocketstation_DedicatedServer.x86_64 -loadworld=\"{world_name}\" -settings StartLocalHost true ServerName \"{server_name}\" GamePort {port}",
        "save_subdir": "saves",
    },
    "eco": {
        "method": "steamcmd_linux",
        "exec_start": "{install_dir}/EcoServer",
        "save_subdir": "Storage",
    },
    "unturned": {
        "method": "steamcmd_linux",
        "exec_start": "{install_dir}/ServerHelper.sh +InternetServer/{world_name}",
        "save_subdir": "Servers",
    },
    "tf2": {
        "method": "steamcmd_linux",
        "exec_start": "{install_dir}/srcds_run -game tf -port {port} +maxplayers {max_players} +map ctf_2fort",
        "save_subdir": "tf/cfg",
    },
    "l4d2": {
        "method": "steamcmd_linux",
        "exec_start": "{install_dir}/srcds_run -game left4dead2 -port {port} +maxplayers {max_players} +map c1m1_hotel",
        "save_subdir": "left4dead2/cfg",
    },
    "gmod": {
        "method": "steamcmd_linux",
        "exec_start": "{install_dir}/srcds_run -game garrysmod -port {port} +maxplayers {max_players} +map gm_flatgrass",
        "save_subdir": "garrysmod/data",
    },
    "killing-floor-2": {
        "method": "steamcmd_linux",
        "exec_start": "{install_dir}/Binaries/Win64/KFGameSteamServer.bin.x86_64 kf-bioticslab?Port={port}",
        "save_subdir": "KFGame/Config",
    },
    "arma-reforger": {
        "method": "steamcmd_linux",
        "exec_start": "{install_dir}/ArmaReforgerServer -config {install_dir}/config.json -profile {install_dir}/profile",
        "save_subdir": "profile",
    },
    "squad": {
        "method": "steamcmd_linux",
        "exec_start": "{install_dir}/SquadGameServer.sh Port={port} FIXEDMAXPLAYERS={max_players}",
        "save_subdir": "SquadGame/ServerConfig",
    },
    "minecraft-java": {
        "method": "paper_mc",
        "exec_start": "/usr/bin/java -Xms{ram_gb}G -Xmx{ram_gb}G -jar {install_dir}/paper.jar --nogui",
        "save_subdir": "world",
    },
    "factorio": {
        "method": "factorio_headless",
        "exec_start": "{install_dir}/bin/x64/factorio --start-server {install_dir}/saves/{world_name}.zip --port {port}",
        "save_subdir": "saves",
    },
    "terraria": {
        "method": "terraria_dedicated",
        "exec_start": "",
        "save_subdir": "Worlds",
    },
    "enshrouded": {
        "method": "docker",
        "docker_image": "mornedhels/enshrouded-server:latest",
        "save_subdir": "savegame",
    },
    "vrising": {
        "method": "docker",
        "docker_image": "trueosiris/vrising:latest",
        "save_subdir": "persistentdata/Saves",
    },
    "sons-of-the-forest": {
        "method": "docker",
        "docker_image": "jammsen/sons-of-the-forest-dedicated-server:latest",
        "save_subdir": "userdata/Saves",
    },
}


def get_provision_recipe(game_id: str, *, steam_app_id: str = "", platform: str = "", linux_executable: str = "") -> dict[str, Any]:
    """Return provisioning metadata for a catalog game or generic SteamCMD Linux app.

    Checks ``PROVISION_RECIPES`` first, then falls back to generic ``steamcmd_linux``
    provisioning for any numeric Steam App ID supporting Linux, and finally to
    ``method="manual"`` when automated installation is unavailable.

    Args:
        game_id: Raw or sanitized catalog game identifier.
        steam_app_id: Optional SteamCMD dedicated server App ID.
        platform: Optional runtime platform label (checked for ``"linux"``).
        linux_executable: Optional relative Linux binary path discovered via SteamCMD.

    Returns:
        Provisioning dictionary containing ``method``, ``save_subdir``,
        ``auto_installable``, and method-specific keys (``exec_start``,
        ``docker_image``, or ``needs_password``).
    """
    gid = sanitize_game_id(game_id)
    if gid in PROVISION_RECIPES:
        # Return a shallow copy so callers cannot mutate the global recipe table.
        rec = dict(PROVISION_RECIPES[gid])
        rec["auto_installable"] = True
        return rec
    # Fallback: any uncurated numeric SteamCMD app with Linux support can still be auto-installed.
    if str(steam_app_id or "").strip().isdigit() and "linux" in str(platform or "").lower():
        exe = str(linux_executable or "").strip()
        return {
            "method": "steamcmd_linux",
            "exec_start": f"{{install_dir}}/{exe}" if exe else "",
            "save_subdir": "Saved",
            "auto_installable": True,
        }
    return {
        "method": "manual",
        "exec_start": "",
        "save_subdir": "saves",
        "auto_installable": False,
    }


# --- Curated Hostable Dedicated Game Servers Catalog ---
# Filter tabs shown in the Game Servers Hub catalog browser.
CATALOG_CATEGORIES: tuple[str, ...] = (
    "All",
    "Survival",
    "Sandbox",
    "Co-op",
    "Factory",
    "Shooters",
)

# Catalog entry contract:
#   - id (str): Canonical lowercase slug matching PROVISION_RECIPES keys when auto-installable.
#   - name (str) / icon (str) / category (str): UI display metadata & filter bucket.
#   - steam_app_id (str): SteamCMD Dedicated Server App ID ("" for non-Steam tarballs/JVM).
#   - port (int) / protocol (str): Primary game port and transport ("UDP", "TCP", "TCP/UDP").
#   - show_connect (bool): False for lobby/invite-only servers where IP:port copy is unhelpful.
#   - platform (str): Runtime target ("Linux Native", "Proton / Wine", "Java").
#   - anonymous (bool): True if SteamCMD downloads without a paid Steam login.
#   - min_ram_gb (int): Recommended baseline RAM for host sizing guidance.
#   - aliases (tuple[str, ...]) / notes (str): Search terms and operational port/runtime hints.
HOSTABLE_GAMES_CATALOG: tuple[dict[str, Any], ...] = (
    {
        "id": "dragonwilds",
        "name": "RuneScape: Dragonwilds",
        "icon": "🐉",
        "category": "Survival",
        "steam_app_id": "4019830",
        "port": 7777,
        "protocol": "UDP",
        "show_connect": False,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 4,
        "aliases": ("rs", "runescape", "rsdw", "dragon wilds"),
        "notes": "Unreal Engine dedicated server; players join via lobby/friends.",
    },
    {
        "id": "palworld",
        "name": "Palworld",
        "icon": "🦊",
        "category": "Survival",
        "steam_app_id": "2394010",
        "port": 8211,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 8,
        "aliases": ("pal", "pals", "pokemon"),
        "notes": "Open-world creature survival; benefits from 8–16 GB RAM.",
    },
    {
        "id": "valheim",
        "name": "Valheim",
        "icon": "🪓",
        "category": "Survival",
        "steam_app_id": "896660",
        "port": 2456,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 4,
        "aliases": ("viking", "valheim plus"),
        "notes": "Uses UDP ports 2456–2458; lightweight Linux native server.",
    },
    {
        "id": "enshrouded",
        "name": "Enshrouded",
        "icon": "🔥",
        "category": "Survival",
        "steam_app_id": "2278520",
        "port": 15636,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Proton / Wine",
        "anonymous": True,
        "min_ram_gb": 8,
        "aliases": ("shroud", "keen"),
        "notes": "Windows dedicated binary on SteamCMD; runs on Linux via Proton/Wine.",
    },
    {
        "id": "satisfactory",
        "name": "Satisfactory",
        "icon": "🏭",
        "category": "Factory",
        "steam_app_id": "1690800",
        "port": 7777,
        "protocol": "TCP/UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 8,
        "aliases": ("ficsit", "automation"),
        "notes": "Factory builder; 1.0+ uses single port 7777 TCP/UDP.",
    },
    {
        "id": "factorio",
        "name": "Factorio",
        "icon": "⚙️",
        "category": "Factory",
        "steam_app_id": "",
        "port": 34197,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 2,
        "aliases": ("headless", "automation", "space age"),
        "notes": "Standalone free Linux headless tarball from factorio.com (no SteamCMD).",
    },
    {
        "id": "minecraft-java",
        "name": "Minecraft (Java / Paper)",
        "icon": "⛏️",
        "category": "Sandbox",
        "steam_app_id": "",
        "port": 25565,
        "protocol": "TCP",
        "show_connect": True,
        "platform": "Java",
        "anonymous": True,
        "min_ram_gb": 4,
        "aliases": ("mc", "paper", "fabric", "forge", "spigot", "purpur"),
        "notes": "Java Edition (PaperMC / Fabric / Forge); runs via JVM.",
    },
    {
        "id": "minecraft-bedrock",
        "name": "Minecraft (Bedrock)",
        "icon": "🧱",
        "category": "Sandbox",
        "steam_app_id": "",
        "port": 19132,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 2,
        "aliases": ("mcbe", "bedrock", "xbox", "switch", "ipad"),
        "notes": "Cross-play Bedrock Dedicated Server for mobile, console, and Windows.",
    },
    {
        "id": "vrising",
        "name": "V Rising",
        "icon": "🦇",
        "category": "Survival",
        "steam_app_id": "1829350",
        "port": 9876,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Proton / Wine",
        "anonymous": True,
        "min_ram_gb": 6,
        "aliases": ("vampire", "v-rising"),
        "notes": "Uses UDP 9876 (game) & 9877 (query); runs on Linux via Wine/Proton.",
    },
    {
        "id": "7daystodie",
        "name": "7 Days to Die",
        "icon": "🧟",
        "category": "Survival",
        "steam_app_id": "294420",
        "port": 26900,
        "protocol": "TCP/UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 8,
        "aliases": ("7d2d", "7dtd", "zombies"),
        "notes": "Voxel zombie survival; uses 26900 TCP & 26900–26902 UDP.",
    },
    {
        "id": "core-keeper",
        "name": "Core Keeper",
        "icon": "💎",
        "category": "Sandbox",
        "steam_app_id": "1963720",
        "port": 27015,
        "protocol": "UDP",
        "show_connect": False,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 2,
        "aliases": ("corekeeper", "underground"),
        "notes": "Underground co-op sandbox; joins via Game ID printed in server logs.",
    },
    {
        "id": "terraria",
        "name": "Terraria (Dedicated / TShock)",
        "icon": "🌳",
        "category": "Sandbox",
        "steam_app_id": "",
        "port": 7777,
        "protocol": "TCP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 1,
        "aliases": ("tshock", "tmodloader", "2d"),
        "notes": "Official dedicated server zip or TShock on Linux; very lightweight.",
    },
    {
        "id": "tmodloader",
        "name": "tModLoader (Modded Terraria)",
        "icon": "🧪",
        "category": "Sandbox",
        "steam_app_id": "1281930",
        "port": 7777,
        "protocol": "TCP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 2,
        "aliases": ("terraria", "calamity", "modded"),
        "notes": "Modded Terraria dedicated server via SteamCMD.",
    },
    {
        "id": "ark-se",
        "name": "ARK: Survival Evolved",
        "icon": "🦖",
        "category": "Survival",
        "steam_app_id": "376030",
        "port": 7777,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 8,
        "aliases": ("ark", "ase", "dinosaurs"),
        "notes": "Uses UDP 7777, 7778, and 27015 (query); ~25+ GB disk.",
    },
    {
        "id": "ark-sa",
        "name": "ARK: Survival Ascended",
        "icon": "🦕",
        "category": "Survival",
        "steam_app_id": "2430930",
        "port": 7777,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Proton / Wine",
        "anonymous": True,
        "min_ram_gb": 12,
        "aliases": ("ark", "asa", "ascended"),
        "notes": "UE5 remake of ARK; Windows server binary via Proton/Wine.",
    },
    {
        "id": "project-zomboid",
        "name": "Project Zomboid",
        "icon": "☣️",
        "category": "Survival",
        "steam_app_id": "380870",
        "port": 16261,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 4,
        "aliases": ("pz", "zomboid", "zombies"),
        "notes": "Uses UDP 16261 & 16262; Linux native SteamCMD dedicated server.",
    },
    {
        "id": "dont-starve-together",
        "name": "Don't Starve Together",
        "icon": "🕯️",
        "category": "Co-op",
        "steam_app_id": "343050",
        "port": 10999,
        "protocol": "UDP",
        "show_connect": False,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 2,
        "aliases": ("dst", "klei"),
        "notes": "Requires a free Klei cluster token; Master + Caves shards.",
    },
    {
        "id": "rust",
        "name": "Rust",
        "icon": "☢️",
        "category": "Survival",
        "steam_app_id": "258550",
        "port": 28015,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 8,
        "aliases": ("facepunch", "oxide", "umod"),
        "notes": "UDP 28015 (game) & TCP 28016 (RCON); RAM scales with map size.",
    },
    {
        "id": "abiotic-factor",
        "name": "Abiotic Factor",
        "icon": "🔬",
        "category": "Co-op",
        "steam_app_id": "2857200",
        "port": 7777,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Proton / Wine",
        "anonymous": True,
        "min_ram_gb": 4,
        "aliases": ("abf", "science", "half-life"),
        "notes": "Co-op sci-fi facility survival; UDP 7777 + 27015 query.",
    },
    {
        "id": "soulmask",
        "name": "Soulmask",
        "icon": "🎭",
        "category": "Survival",
        "steam_app_id": "3017300",
        "port": 8777,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 8,
        "aliases": ("tribe", "mask"),
        "notes": "Native Linux SteamCMD server; UDP 8777 (game) & 27015 (query).",
    },
    {
        "id": "sons-of-the-forest",
        "name": "Sons of the Forest",
        "icon": "🌲",
        "category": "Survival",
        "steam_app_id": "2465200",
        "port": 8766,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Proton / Wine",
        "anonymous": True,
        "min_ram_gb": 4,
        "aliases": ("sotf", "forest 2"),
        "notes": "Uses UDP 8766, 27016, 9700; runs on Linux via Proton/Wine.",
    },
    {
        "id": "the-forest",
        "name": "The Forest",
        "icon": "🏕️",
        "category": "Survival",
        "steam_app_id": "556450",
        "port": 27015,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Proton / Wine",
        "anonymous": True,
        "min_ram_gb": 4,
        "aliases": ("forest", "cannibal"),
        "notes": "Classic co-op island survival; runs via Wine/Proton.",
    },
    {
        "id": "necesse",
        "name": "Necesse",
        "icon": "⚔️",
        "category": "Sandbox",
        "steam_app_id": "1169370",
        "port": 14159,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 2,
        "aliases": ("colony", "top-down"),
        "notes": "Top-down sandbox colony adventure; lightweight Java/Linux server.",
    },
    {
        "id": "conan-exiles",
        "name": "Conan Exiles",
        "icon": "🗡️",
        "category": "Survival",
        "steam_app_id": "443030",
        "port": 7777,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Proton / Wine",
        "anonymous": True,
        "min_ram_gb": 8,
        "aliases": ("conan", "barbarian"),
        "notes": "Uses UDP 7777, 7778, 27015; Windows binary via Wine/Proton.",
    },
    {
        "id": "icarus",
        "name": "Icarus",
        "icon": "🚀",
        "category": "Survival",
        "steam_app_id": "2089300",
        "port": 17777,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Proton / Wine",
        "anonymous": True,
        "min_ram_gb": 8,
        "aliases": ("prospect", "rocketwerkz"),
        "notes": "Session/open-world survival; UDP 17777 (game) & 27015 (query).",
    },
    {
        "id": "astroneer",
        "name": "Astroneer",
        "icon": "🪐",
        "category": "Co-op",
        "steam_app_id": "728470",
        "port": 8777,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Proton / Wine",
        "anonymous": True,
        "min_ram_gb": 4,
        "aliases": ("space", "planets"),
        "notes": "Co-op planetary exploration; Windows dedicated server via Wine/Proton.",
    },
    {
        "id": "space-engineers",
        "name": "Space Engineers",
        "icon": "🛸",
        "category": "Factory",
        "steam_app_id": "298740",
        "port": 27016,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Proton / Wine",
        "anonymous": True,
        "min_ram_gb": 8,
        "aliases": ("se", "ships", "keen"),
        "notes": "Voxel space engineering sandbox; Windows server via Wine/Proton.",
    },
    {
        "id": "stationeers",
        "name": "Stationeers",
        "icon": "🛰️",
        "category": "Factory",
        "steam_app_id": "600760",
        "port": 27016,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 4,
        "aliases": ("rocketwerkz", "space station"),
        "notes": "Hardcore station engineering; native Linux SteamCMD server.",
    },
    {
        "id": "eco",
        "name": "Eco",
        "icon": "🌍",
        "category": "Sandbox",
        "steam_app_id": "739590",
        "port": 3000,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 4,
        "aliases": ("ecology", "economy", "civilization"),
        "notes": "Civilization/ecosystem co-op sim; UDP 3000 (game) & TCP 3001 (web).",
    },
    {
        "id": "vintage-story",
        "name": "Vintage Story",
        "icon": "🏺",
        "category": "Sandbox",
        "steam_app_id": "",
        "port": 42420,
        "protocol": "TCP/UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 4,
        "aliases": ("vs", "voxel", "homestead"),
        "notes": "Standalone .NET Linux server tarball from vintagestory.at.",
    },
    {
        "id": "humanitz",
        "name": "HumanitZ",
        "icon": "🪓",
        "category": "Survival",
        "steam_app_id": "2728330",
        "port": 7777,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Proton / Wine",
        "anonymous": True,
        "min_ram_gb": 6,
        "aliases": ("zeek", "isometric", "zombies"),
        "notes": "Isometric co-op zombie survival; UDP 7777 + 27015 query.",
    },
    {
        "id": "dayz",
        "name": "DayZ",
        "icon": "🎒",
        "category": "Survival",
        "steam_app_id": "223350",
        "port": 2302,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": False,
        "min_ram_gb": 6,
        "aliases": ("bohemia", "chernarus"),
        "notes": "Linux experimental server; SteamCMD requires a Steam account owning DayZ.",
    },
    {
        "id": "unturned",
        "name": "Unturned",
        "icon": "🟩",
        "category": "Survival",
        "steam_app_id": "1110390",
        "port": 27015,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 2,
        "aliases": ("smartly dressed", "zombies"),
        "notes": "Free-to-play blocky survival; native Linux SteamCMD server.",
    },
    {
        "id": "cs2",
        "name": "Counter-Strike 2",
        "icon": "🎯",
        "category": "Shooters",
        "steam_app_id": "730",
        "port": 27015,
        "protocol": "TCP/UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 4,
        "aliases": ("cs", "csgo", "counter strike"),
        "notes": "Requires a free Steam Game Server Login Token (GSLT) for public listing.",
    },
    {
        "id": "tf2",
        "name": "Team Fortress 2",
        "icon": "🎩",
        "category": "Shooters",
        "steam_app_id": "232250",
        "port": 27015,
        "protocol": "TCP/UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 2,
        "aliases": ("team fortress", "valve"),
        "notes": "Classic Source dedicated server; native Linux via SteamCMD.",
    },
    {
        "id": "l4d2",
        "name": "Left 4 Dead 2",
        "icon": "🧟‍♂️",
        "category": "Shooters",
        "steam_app_id": "222860",
        "port": 27015,
        "protocol": "TCP/UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 2,
        "aliases": ("left 4 dead", "l4d", "coop"),
        "notes": "4-player co-op zombie shooter; native Linux SteamCMD server.",
    },
    {
        "id": "gmod",
        "name": "Garry's Mod",
        "icon": "🔧",
        "category": "Sandbox",
        "steam_app_id": "4020",
        "port": 27015,
        "protocol": "TCP/UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 2,
        "aliases": ("garrys mod", "ttt", "prop hunt"),
        "notes": "Source sandbox (TTT, Prop Hunt, DarkRP); native Linux SteamCMD.",
    },
    {
        "id": "killing-floor-2",
        "name": "Killing Floor 2",
        "icon": "🔫",
        "category": "Shooters",
        "steam_app_id": "232130",
        "port": 7777,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 4,
        "aliases": ("kf2", "zed"),
        "notes": "6-player wave survival shooter; UDP 7777 & 27015 query.",
    },
    {
        "id": "arma-reforger",
        "name": "Arma Reforger",
        "icon": "🪖",
        "category": "Shooters",
        "steam_app_id": "1874900",
        "port": 2001,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 6,
        "aliases": ("arma", "bohemia", "milsim"),
        "notes": "Enfusion engine milsim; native Linux SteamCMD server.",
    },
    {
        "id": "squad",
        "name": "Squad",
        "icon": "🎖️",
        "category": "Shooters",
        "steam_app_id": "403240",
        "port": 7787,
        "protocol": "UDP",
        "show_connect": True,
        "platform": "Linux Native",
        "anonymous": True,
        "min_ram_gb": 8,
        "aliases": ("owi", "tactical"),
        "notes": "Large-scale tactical shooter; UDP 7787 (game) & 27165 (query).",
    },
)


# --- Template Assembly, Catalog Search & Live SteamCMD Parsing ---


def _build_template_fields(item: dict[str, Any]) -> dict[str, Any]:
    """Hydrate a raw catalog or SteamCMD dict with default service/backup paths and recipe.

    Args:
        item: Raw entry from ``HOSTABLE_GAMES_CATALOG`` or :func:`parse_steamcmd_app_info`.

    Returns:
        Uniform frontend-ready game template dict containing canonical ``service``,
        ``install_dir``, ``backup_script``, ``backup_dir``, ``backup_mount_expected``,
        metadata fields, and nested ``provision`` recipe.
    """
    gid = sanitize_game_id(item.get("id") or item.get("name"))
    steam_app_id = str(item.get("steam_app_id") or "")
    platform = str(item.get("platform") or "Linux Native")
    linux_exe = str(item.get("linux_executable") or "")
    # Attach verified recipe (or generic Linux SteamCMD / manual fallback).
    recipe = get_provision_recipe(
        gid,
        steam_app_id=steam_app_id,
        platform=platform,
        linux_executable=linux_exe,
    )
    return {
        "id": gid,
        "name": str(item.get("name") or gid),
        "icon": str(item.get("icon") or "🎮"),
        "category": str(item.get("category") or "Other"),
        "steam_app_id": steam_app_id,
        "port": int(item.get("port") or 0),
        "protocol": str(item.get("protocol") or "UDP"),
        "show_connect": bool(item.get("show_connect", True)),
        "platform": platform,
        "anonymous": bool(item.get("anonymous", True)),
        "min_ram_gb": int(item.get("min_ram_gb") or 4),
        "notes": str(item.get("notes") or ""),
        "service": f"{gid}.service",
        "install_dir": f"/opt/{gid}",
        "backup_script": f"/opt/{gid}/backup.sh",
        "backup_dir": f"/mnt/backups-drive/{gid}_backups",
        "backup_mount_expected": "/mnt/backups-drive",
        "source": str(item.get("source") or "catalog"),
        "verified": bool(item.get("verified", True)),
        "install_size_gb": item.get("install_size_gb"),
        "linux_executable": linux_exe,
        "provision": recipe,
    }


def search_hostable_games(
    query: str = "",
    *,
    category: str = "All",
    limit: int = 30,
) -> list[dict[str, Any]]:
    """Rank and filter hostable dedicated game servers by name, alias, category, or Steam App ID.

    Args:
        query: Free-text search string or numeric Steam App ID; empty string browses
            alphabetically within the selected category.
        category: Category filter tab from ``CATALOG_CATEGORIES`` (case-insensitive;
            ``"All"`` matches every category).
        limit: Maximum number of results to return, clamped to ``[1, 100]``.

    Returns:
        List of hydrated template dicts from :func:`_build_template_fields` sorted by
        descending relevance score, then alphabetically by lowercase game name.
    """
    q = str(query or "").strip().lower()
    cat = str(category or "All").strip().lower()
    tokens = [t for t in re.split(r"[\s:_-]+", q) if t]

    scored: list[tuple[int, str, dict[str, Any]]] = []
    for raw in HOSTABLE_GAMES_CATALOG:
        item_cat = str(raw.get("category") or "").lower()
        if cat and cat != "all" and item_cat != cat:
            continue

        # Empty query returns all matching category entries in alphabetical order.
        if not q:
            scored.append((100, str(raw["name"]).lower(), _build_template_fields(raw)))
            continue

        name_l = str(raw["name"]).lower()
        id_l = str(raw["id"]).lower()
        app_id = str(raw.get("steam_app_id") or "")
        aliases = [str(a).lower() for a in (raw.get("aliases") or ())]
        notes_l = str(raw.get("notes") or "").lower()
        plat_l = str(raw.get("platform") or "").lower()
        haystack = " ".join([name_l, id_l, app_id, item_cat, plat_l, notes_l, *aliases])

        # Tiered relevance score: exact App ID > exact slug/name/alias > prefix > substring > token match.
        score = 0
        if q == app_id and app_id:
            score = 1000
        elif q == id_l or q == name_l or q in aliases:
            score = 900
        elif name_l.startswith(q) or any(a.startswith(q) for a in aliases):
            score = 750
        elif q in name_l or any(q in a for a in aliases):
            score = 600
        elif tokens and all(tok in haystack for tok in tokens):
            score = 450
        elif q in haystack:
            score = 300

        if score > 0:
            scored.append((score, name_l, _build_template_fields(raw)))

    # Sort highest relevance first, breaking ties alphabetically by display name.
    scored.sort(key=lambda t: (-t[0], t[1]))
    return [entry for _sc, _nm, entry in scored[: max(1, min(100, int(limit or 30)))]]


def parse_steamcmd_app_info(
    app_id: str | int,
    raw_payload: Any,
    *,
    port_hint: int = 0,
    protocol_hint: str = "UDP",
    notes_hint: str = "",
) -> dict[str, Any] | None:
    """Parse a live ``api.steamcmd.net/v1/info/<appid>`` JSON payload into a catalog entry.

    Inspects ``common``, ``config.launch``, and ``depots`` blocks to infer Linux vs
    Windows/Proton runtime support, primary Linux launch binary, approximate install
    size in GiB, and anonymous download eligibility.

    Args:
        app_id: Numeric Steam App ID (string or int).
        raw_payload: Decoded JSON object from ``api.steamcmd.net``.
        port_hint: Optional game port fallback (defaults to ``7777`` when falsy).
        protocol_hint: Optional transport protocol hint (defaults to ``"UDP"``).
        notes_hint: Optional caller-supplied note overriding the auto-generated type label.

    Returns:
        Hydrated catalog template dict from :func:`_build_template_fields` with
        ``source="steamcmd_live"``, or ``None`` if the payload is malformed or lacks a name.
    """
    clean_id = str(app_id or "").strip()
    if not clean_id.isdigit() or not isinstance(raw_payload, dict):
        return None
    data_map = raw_payload.get("data")
    if not isinstance(data_map, dict):
        return None
    app_obj = data_map.get(clean_id)
    if not isinstance(app_obj, dict):
        return None

    common = app_obj.get("common") if isinstance(app_obj.get("common"), dict) else {}
    config = app_obj.get("config") if isinstance(app_obj.get("config"), dict) else {}
    depots = app_obj.get("depots") if isinstance(app_obj.get("depots"), dict) else {}

    raw_name = str(common.get("name") or "").strip()
    if not raw_name:
        return None

    oslist = str(common.get("oslist") or "").lower()
    has_linux = "linux" in oslist
    has_windows = "windows" in oslist

    # Inspect launch entries for a Linux executable and depots for install footprint.
    linux_exe = ""
    launch = config.get("launch")
    if isinstance(launch, dict):
        for entry in launch.values():
            if not isinstance(entry, dict):
                continue
            lcfg = entry.get("config") if isinstance(entry.get("config"), dict) else {}
            los = str(lcfg.get("oslist") or "").lower()
            exe = str(entry.get("executable") or "").strip()
            if "linux" in los and exe:
                has_linux = True
                linux_exe = exe
                break

    # Sum public-branch depot byte sizes to estimate disk footprint in GiB.
    size_bytes = 0
    for dep_k, dep_v in depots.items():
        if not str(dep_k).isdigit() or not isinstance(dep_v, dict):
            continue
        dcfg = dep_v.get("config") if isinstance(dep_v.get("config"), dict) else {}
        dos = str(dcfg.get("oslist") or "").lower()
        # Avoid double-counting Windows-only depots when estimating Linux install size.
        if has_linux and dos and "linux" not in dos:
            continue
        manifests = dep_v.get("manifests")
        pub = manifests.get("public") if isinstance(manifests, dict) else None
        if isinstance(pub, dict):
            try:
                size_bytes += int(pub.get("size") or 0)
            except (TypeError, ValueError):
                pass
    size_gb = round(size_bytes / float(1024 ** 3), 1) if size_bytes > 0 else None

    # Strip redundant trailing "Dedicated Server" suffix for cleaner UI card titles.
    name_parts = raw_name.rsplit(None, 2)
    if len(name_parts) == 3 and name_parts[1].lower() == "dedicated" and name_parts[2].lower() == "server":
        display_name = name_parts[0] or raw_name
    else:
        display_name = raw_name
    slug = sanitize_game_id(display_name) or f"app-{clean_id}"
    platform = "Linux Native" if has_linux else ("Proton / Wine" if has_windows else "SteamCMD")
    free_dl = str(common.get("freetodownload") or "") == "1"
    app_type = str(common.get("type") or "").strip()

    # Compose concise metadata summary shown on live-lookup catalog cards.
    auto_note_parts: list[str] = []
    if notes_hint:
        auto_note_parts.append(notes_hint)
    elif app_type:
        auto_note_parts.append(f"Steam {app_type}: {raw_name}")
    if size_gb:
        auto_note_parts.append(f"~{size_gb} GB install")
    if linux_exe:
        auto_note_parts.append(f"Exec: {linux_exe}")

    return _build_template_fields({
        "id": slug,
        "name": display_name,
        "icon": "🎮",
        "category": "SteamCMD",
        "steam_app_id": clean_id,
        "port": int(port_hint or 7777),
        "protocol": str(protocol_hint or "UDP").upper(),
        "show_connect": True,
        "platform": platform,
        "anonymous": free_dl,
        "min_ram_gb": 4,
        "notes": " · ".join(auto_note_parts),
        "source": "steamcmd_live",
        "verified": True,
        "install_size_gb": size_gb,
        "linux_executable": linux_exe,
    })

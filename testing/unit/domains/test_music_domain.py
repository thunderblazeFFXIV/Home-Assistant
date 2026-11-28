"""Unit tests for the native Music Assistant orchestrator in home_hub.music.

Verifies Spotify/YouTube Music search with explicit-content filtering, native
playback/queue/shuffle/seek/stop routing with HA service fallbacks, live Cast
multizone topology discovery and mDNS group wake-up, queue transfers (native
and multi-speaker subsets), favorites storage with legacy migration, and input
validation error codes.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
import tempfile
import types
import unittest
from unittest.mock import AsyncMock, patch

from home_hub import music
from home_hub.shared import DOMAIN
from unit.fixtures.ha_stubs import (
    FakeEntityEntry,
    FakeEntityRegistry,
    FakeHomeAssistant,
    FakeRequest,
    FakeState,
)


# --- Mock Music Assistant RPC Client ---


def _fake_mass_client(state_box: dict | None = None):
    """Build a stateful fake Music Assistant client supporting search, queues, players, and fault injection."""
    box = state_box if state_box is not None else {"idx": 0, "calls": [], "fail_cmd": set()}
    queue_tracks = [
        {
            "name": "Cruel Summer",
            "duration": 178,
            "media_item": {
                "name": "Cruel Summer",
                "artists": [{"name": "Taylor Swift"}],
                "duration": 178,
                "metadata": {"images": [{"path": "https://img.example/cs.jpg"}]},
            },
        },
        {
            "name": "Anti-Hero",
            "duration": 200,
            "media_item": {
                "name": "Anti-Hero",
                "artists": [{"name": "Taylor Swift"}],
                "duration": 200,
                "metadata": {"images": [{"path": "https://img.example/ah.jpg"}]},
            },
        },
    ]

    async def send_command(cmd: str, **kw):
        box["calls"].append((cmd, kw))
        if cmd in box.get("fail_cmd", set()):
            raise RuntimeError(f"Simulated error on {cmd}")
        if cmd == "music/playlists/library_items":
            return [
                {
                    "item_id": "pl_1",
                    "name": "Liked Songs",
                    "owner": "Alex",
                    "provider": "spotify--1",
                    "uri": "spotify://playlist/liked1",
                    "metadata": {"images": [{"path": "https://img.example/pl1.jpg"}]},
                    "provider_mappings": [{"provider_domain": "spotify", "provider_instance": "spotify--1", "item_id": "pl_1"}],
                },
                {
                    "item_id": "pl_skip",
                    "name": "Infinite Mix",
                    "provider": "builtin",
                },
            ]
        if cmd == "music/search":
            return {
                "playlists": [
                    {
                        "item_id": "pl_s1",
                        "name": "Disney Hits",
                        "owner": "Spotify",
                        "provider": "spotify--1",
                        "uri": "spotify://playlist/disney1",
                        "metadata": {"explicit": False, "images": [{"path": "https://img.example/dis.jpg"}]},
                        "provider_mappings": [{"provider_domain": "spotify", "item_id": "pl_s1"}],
                    },
                    {
                        "item_id": "pl_exp",
                        "name": "Explicit Party",
                        "provider": "spotify--1",
                        "uri": "spotify://playlist/exp1",
                        "metadata": {"explicit": True},
                        "provider_mappings": [{"provider_domain": "spotify", "item_id": "pl_exp"}],
                    },
                ],
                "tracks": [
                    {
                        "item_id": "tr_1",
                        "name": "Cruel Summer",
                        "artists": [{"name": "Taylor Swift"}],
                        "album": {"name": "Lover", "metadata": {"images": [{"path": "https://img.example/lover.jpg"}]}},
                        "duration": 178,
                        "provider": "spotify--1",
                        "uri": "spotify://track/cs1",
                        "metadata": {"explicit": False},
                        "provider_mappings": [{"provider_domain": "spotify", "item_id": "sp1"}],
                    },
                    {
                        "item_id": "dQw4w9WgXcQ",
                        "name": "Cruel Summer",
                        "artists": [{"name": "Taylor Swift"}],
                        "duration": 178,
                        "provider": "ytmusic--1",
                        "uri": "ytmusic://track/dQw4w9WgXcQ",
                        "metadata": {"explicit": False},
                        "provider_mappings": [{"provider_domain": "ytmusic", "item_id": "dQw4w9WgXcQ"}],
                    },
                    {
                        "item_id": "tr_2",
                        "name": "Anti-Hero",
                        "artists": [{"name": "Taylor Swift"}],
                        "duration": 200,
                        "provider": "spotify--1",
                        "uri": "spotify://track/ah1",
                        "metadata": {"explicit": False},
                        "provider_mappings": [{"provider_domain": "spotify", "item_id": "sp2"}],
                    },
                    {
                        "item_id": "tr_3",
                        "name": "Style",
                        "artists": [{"name": "Taylor Swift"}],
                        "duration": 231,
                        "provider": "spotify--1",
                        "uri": "spotify://track/st1",
                        "metadata": {"explicit": False},
                        "provider_mappings": [{"provider_domain": "spotify", "item_id": "sp3"}],
                    },
                    {
                        "item_id": "tr_4",
                        "name": "Blank Space",
                        "artists": [{"name": "Taylor Swift"}],
                        "duration": 231,
                        "provider": "spotify--1",
                        "uri": "spotify://track/bs1",
                        "metadata": {"explicit": False},
                        "provider_mappings": [{"provider_domain": "spotify", "item_id": "sp4"}],
                    },
                    {
                        "item_id": "tr_exp",
                        "name": "Bad Explicit Song",
                        "artists": [{"name": "Taylor Swift"}],
                        "duration": 180,
                        "provider": "spotify--1",
                        "uri": "spotify://track/exp1",
                        "metadata": {"explicit": True},
                    },
                ],
            }
        if cmd == "players/all":
            return [
                {
                    "player_id": "uuid-grp-upstairs",
                    "display_name": "Upstairs",
                    "group_childs": ["uuid-spk-guest", "uuid-spk-1"],
                },
                {
                    "player_id": "uuid-spk-guest",
                    "display_name": "Guest Room speaker",
                    "group_childs": [],
                },
                {
                    "player_id": "uuid-grp-1",
                    "display_name": "Downstairs",
                    "group_childs": ["uuid-spk-1"],
                },
            ]
        if cmd == "player_queues/next":
            box["idx"] = 1
            return None
        if cmd == "player_queues/previous":
            box["idx"] = 0
            return None
        if cmd == "player_queues/get_active_queue":
            return {
                "state": "playing",
                "elapsed_time": 6.0,
                "current_item": queue_tracks[box["idx"]],
            }
        return None

    return types.SimpleNamespace(send_command=AsyncMock(side_effect=send_command))


class TestMusicDomain(unittest.IsolatedAsyncioTestCase):
    # --- Search & Native Playback Controls ---

    async def test_music_search_spotify_youtube_and_unavailable(self) -> None:
        mass = _fake_mass_client()
        hass = FakeHomeAssistant(
            config_entries={"music_assistant": [types.SimpleNamespace(entry_id="ma1", runtime_data=types.SimpleNamespace(mass=mass))]},
        )

        # Empty query
        r_empty = await music.handle_music_action(hass, FakeRequest({"q": ""}), "music_search")
        self.assertEqual(r_empty.json()["results"], [])

        # Spotify search filters explicit & includes playlist
        r_sp = await music.handle_music_action(hass, FakeRequest({"service": "spotify", "q": "Cruel Summer", "hide_explicit": "1"}), "music_search")
        body = r_sp.json()
        self.assertEqual(body["source"], "music_assistant")
        self.assertEqual(body["results"][0]["uri"], "spotify://track/cs1")
        self.assertFalse(any(x["title"] == "Bad Explicit Song" for x in body["results"]))

        # YouTube Music search returns ytmusic URI
        r_yt = await music.handle_music_action(hass, FakeRequest({"service": "youtube", "q": "Cruel Summer", "hide_explicit": "0"}), "music_search")
        self.assertEqual(r_yt.json()["source"], "music_assistant")
        self.assertEqual(r_yt.json()["results"][0]["uri"], "ytmusic://track/dQw4w9WgXcQ")

        # Unavailable Music Assistant returns 503
        hass_no_ma = FakeHomeAssistant()
        r_503 = await music.handle_music_action(hass_no_ma, FakeRequest({"q": "Taylor"}), "music_search")
        self.assertEqual(r_503.status, 503)

        for t in hass.created_tasks + hass_no_ma.created_tasks:
            t.cancel()
        await asyncio.sleep(0)

    async def test_native_music_assistant_playback_controls_topology_and_favorites(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            box = {"idx": 0, "calls": [], "fail_cmd": set()}
            mass = _fake_mass_client(box)

            mp_ent = types.SimpleNamespace(
                unique_id="uuid-grp-1",
                _chromecast=types.SimpleNamespace(uuid="uuid-grp-1", status=types.SimpleNamespace(volume_level=0.45)),
                _mz_mgr=types.SimpleNamespace(_groups={"uuid-grp-1": {"members": ["uuid-spk-1"]}}),
            )
            spk_ent = types.SimpleNamespace(unique_id="uuid-spk-1", _chromecast=types.SimpleNamespace(uuid="uuid-spk-1", status=types.SimpleNamespace(volume_level=0.5)))
            up_ent = types.SimpleNamespace(unique_id="uuid-grp-upstairs", _chromecast=types.SimpleNamespace(uuid="uuid-grp-upstairs", status=types.SimpleNamespace(volume_level=0.4)))
            guest_ent = types.SimpleNamespace(unique_id="uuid-spk-guest", _chromecast=types.SimpleNamespace(uuid="uuid-spk-guest", status=types.SimpleNamespace(volume_level=0.35)))
            ent_map = {
                "media_player.downstairs": mp_ent,
                "media_player.kitchen_display": spk_ent,
                "media_player.upstairs": up_ent,
                "media_player.guest_room_speaker": guest_ent,
            }
            mp_comp = types.SimpleNamespace(get_entity=lambda eid: ent_map.get(eid))

            hass = FakeHomeAssistant(
                config_dir=td,
                states=[
                    FakeState("media_player.downstairs", "idle", {"friendly_name": "Downstairs", "volume_level": 0.45}),
                    FakeState("media_player.kitchen_display", "idle", {"friendly_name": "Kitchen Display", "volume_level": 0.5}),
                    FakeState("media_player.upstairs", "idle", {"friendly_name": "Upstairs", "volume_level": 0.4}),
                    FakeState("media_player.guest_room_speaker", "playing", {"friendly_name": "Guest Room speaker", "volume_level": 0.35}),
                    FakeState("media_player.guest_room_speaker_2", "playing", {
                        "media_title": "Anti-Hero",
                        "media_artist": "Taylor Swift",
                        "media_duration": 200,
                        "media_position": 12,
                        "media_position_updated_at": "2026-11-25T19:00:00Z",
                    }),
                ],
                config_entries={"music_assistant": [types.SimpleNamespace(entry_id="ma1", runtime_data=types.SimpleNamespace(mass=mass))]},
            )
            hass.data["entity_components"] = {"media_player": mp_comp}
            hass.data.setdefault(DOMAIN, {})["cast_to_ma_eid"] = {"media_player.guest_room_speaker": "media_player.guest_room_speaker_2"}

            _real_sleep = asyncio.sleep

            async def _instant_sleep(*_a, **_kw):
                await _real_sleep(0)

            with patch("home_hub.music.asyncio.sleep", AsyncMock(side_effect=_instant_sleep)):
                # 1. Play library playlist matched by title (no uri passed)
                r_pl = await music.handle_music_action(
                    hass,
                    FakeRequest({"entity_id": "media_player.guest_room_speaker", "is_playlist": "1", "title": "Liked Songs", "shuffle": "1"}),
                    "play_cast",
                )
                self.assertTrue(r_pl.json()["ok"])
                self.assertEqual(r_pl.json()["engine"], "music_assistant")
                self.assertEqual(r_pl.json()["title"], "Cruel Summer")

                # 2. Play Quick Vibe playlist (clean filter queues clean Spotify track URIs)
                r_qv = await music.handle_music_action(
                    hass,
                    FakeRequest({"entity_id": "media_player.guest_room_speaker", "service": "spotify", "is_playlist": "1", "title": "Taylor Swift", "q": "Taylor Swift", "hide_explicit": "1"}),
                    "play_cast",
                )
                self.assertTrue(r_qv.json()["ok"])

                # 3. Play Quick Vibe playlist with hide_explicit=0 (uses playlist URI directly)
                r_qv2 = await music.handle_music_action(
                    hass,
                    FakeRequest({"entity_id": "media_player.guest_room_speaker", "service": "spotify", "is_playlist": "1", "title": "Disney Hits", "q": "Disney Hits", "hide_explicit": "0"}),
                    "play_cast",
                )
                self.assertTrue(r_qv2.json()["ok"])

                # 4. Play single track via YouTube Music search (radio_mode=True)
                r_yt = await music.handle_music_action(
                    hass,
                    FakeRequest({"entity_id": "media_player.guest_room_speaker", "service": "youtube", "is_playlist": "0", "title": "Cruel Summer", "artist": "Taylor Swift", "duration": "2:58"}),
                    "play_cast",
                )
                self.assertTrue(r_yt.json()["ok"])

                # 5. Play direct URI with player_queues/play_media failing -> falls back to HA music_assistant.play_media service
                box["fail_cmd"].add("player_queues/play_media")
                r_fb = await music.handle_music_action(
                    hass,
                    FakeRequest({"entity_id": "media_player.guest_room_speaker", "uri": "spotify://track/cs1", "title": "Cruel Summer"}),
                    "play_cast",
                )
                self.assertTrue(r_fb.json()["ok"])
                box["fail_cmd"].discard("player_queues/play_media")

                # 6. queue_step next & prev
                r_nxt = await music.handle_music_action(hass, FakeRequest({"entity_id": "media_player.guest_room_speaker", "dir": "next"}), "queue_step")
                self.assertEqual(r_nxt.json()["title"], "Anti-Hero")
                r_prv = await music.handle_music_action(hass, FakeRequest({"entity_id": "media_player.guest_room_speaker", "dir": "prev"}), "queue_step")
                self.assertEqual(r_prv.json()["title"], "Cruel Summer")

                # 7. shuffle_queue & seek_cast (including HA fallback)
                r_sh = await music.handle_music_action(hass, FakeRequest({"entity_id": "media_player.guest_room_speaker", "shuffle": "0"}), "shuffle_queue")
                self.assertFalse(r_sh.json()["shuffle"])
                r_sk = await music.handle_music_action(hass, FakeRequest({"entity_id": "media_player.guest_room_speaker", "position": "45"}), "seek_cast")
                self.assertTrue(r_sk.json()["native_seek"])
                box["fail_cmd"].add("player_queues/seek")
                r_sk_fb = await music.handle_music_action(hass, FakeRequest({"entity_id": "media_player.guest_room_speaker", "position": "60"}), "seek_cast")
                self.assertTrue(r_sk_fb.json()["ok"])
                box["fail_cmd"].discard("player_queues/seek")

                # 8. now_playing (bump_v, live volumes, multizone + MA group members, live MA active track sync)
                ll_res = types.SimpleNamespace(
                    async_items=lambda: [{"id": "r1", "url": "/local/hub/dashboards/unified-music-hub.js?v=1"}],
                    async_update_item=AsyncMock(),
                )
                hass.data["lovelace"] = {"resources": ll_res}
                r_np = await music.handle_music_action(hass, FakeRequest({"bump_v": "50", "debug": "1"}), "now_playing")
                np_body = r_np.json()
                self.assertTrue(np_body["bumped"])
                self.assertIn("ma_players", np_body["debug"])
                self.assertEqual(np_body["device_volumes"]["media_player.downstairs"], 45)
                self.assertEqual(np_body["device_volumes"]["media_player.guest_room_speaker"], 35)
                self.assertEqual(np_body["group_members_live"]["media_player.downstairs"], ["media_player.kitchen_display"])
                self.assertEqual(
                    np_body["group_members_live"]["media_player.upstairs"],
                    ["media_player.guest_room_speaker", "media_player.kitchen_display"],
                )
                self.assertEqual(np_body["active_tracks"]["media_player.guest_room_speaker"]["title"], "Anti-Hero")
                self.assertEqual(np_body["audio_engine"]["engine"], "music_assistant")

                # 9. stop_cast
                r_stop = await music.handle_music_action(hass, FakeRequest({"entity_id": "media_player.guest_room_speaker"}), "stop_cast")
                self.assertTrue(r_stop.json()["ok"])
                self.assertTrue(any(c == "player_queues/stop" for c, _ in box["calls"]))

                # 10. Favorites CRUD (get, toggle add w/ uri -> .storage/home_hub.music_favorites.json, toggle remove)
                r_f1 = await music.handle_music_action(hass, FakeRequest({"op": "get"}), "favorites")
                self.assertEqual(len(r_f1.json()["favorites"]), 3)
                r_f2 = await music.handle_music_action(
                    hass,
                    FakeRequest({"op": "toggle", "title": "Kids Party", "artist": "Mix", "is_playlist": "1", "uri": "spotify://playlist/kp1", "ma_item_id": "kp1"}),
                    "favorites",
                )
                self.assertEqual(len(r_f2.json()["favorites"]), 4)
                self.assertEqual(r_f2.json()["favorites"][0]["uri"], "spotify://playlist/kp1")
                self.assertTrue((Path(td) / ".storage" / "home_hub.music_favorites.json").is_file())
                self.assertFalse((Path(td) / "music_favorites.json").exists())
                r_f3 = await music.handle_music_action(hass, FakeRequest({"op": "toggle", "title": "Kids Party", "artist": "Mix"}), "favorites")
                self.assertEqual(len(r_f3.json()["favorites"]), 3)

                # Legacy /config/music_favorites.json fallback migration into .storage/home_hub.music_favorites.json
                with tempfile.TemporaryDirectory() as td_mig:
                    legacy_favs = [{"id": "fav_legacy", "title": "Legacy Mix", "artist": "Classic", "query": "Legacy Mix"}]
                    (Path(td_mig) / "music_favorites.json").write_text(json.dumps(legacy_favs), encoding="utf-8")
                    hass_mig = FakeHomeAssistant(config_dir=td_mig)
                    r_mig_get = await music.handle_music_action(hass_mig, FakeRequest({"op": "get"}), "favorites")
                    self.assertEqual(r_mig_get.json()["favorites"], legacy_favs)
                    r_mig_add = await music.handle_music_action(
                        hass_mig,
                        FakeRequest({"op": "toggle", "title": "New Jam", "artist": "Band"}),
                        "favorites",
                    )
                    self.assertEqual(len(r_mig_add.json()["favorites"]), 2)
                    self.assertTrue((Path(td_mig) / ".storage" / "home_hub.music_favorites.json").is_file())

                # 11. Validation & error branches
                self.assertEqual((await music.handle_music_action(hass, FakeRequest({}), "play_cast")).status, 400)
                self.assertEqual((await music.handle_music_action(hass, FakeRequest({}), "stop_cast")).status, 400)
                self.assertEqual((await music.handle_music_action(hass, FakeRequest({}), "seek_cast")).status, 400)
                self.assertEqual((await music.handle_music_action(hass, FakeRequest({"entity_id": "media_player.unknown_room"}), "play_cast")).status, 404)
                self.assertEqual((await music.handle_music_action(hass, FakeRequest({}), "not_a_music_action")).status, 400)

            for t in hass.created_tasks:
                t.cancel()
            await asyncio.sleep(0)

    # --- Cast Registry Discovery, mDNS Wake & Multizone Topology ---

    async def test_cast_registry_discovery_mdns_wake_and_multizone_by_member(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            box = {"idx": 0, "calls": [], "fail_cmd": set()}
            mass = _fake_mass_client(box)

            dev_map = {
                "dev_ma_grp": types.SimpleNamespace(
                    model="Google Cast Group",
                    name="Downstairs",
                    name_by_user=None,
                    identifiers={("music_assistant", "uuid-grp-1")},
                ),
                "dev_ma_disp": types.SimpleNamespace(
                    model="Google Nest Hub",
                    name="Kitchen Display",
                    name_by_user=None,
                    identifiers=set(),
                ),
                "dev_ma_dash": types.SimpleNamespace(
                    model="Dashboard display",
                    name="Wall Tablet",
                    name_by_user=None,
                    identifiers={("music_assistant", "wall-1")},
                ),
                "dev_cast_grp": types.SimpleNamespace(
                    model="Google Cast Group",
                    name="Downstairs",
                    name_by_user=None,
                    identifiers={("cast", "uuid-grp-1")},
                ),
                "dev_cast_disp": types.SimpleNamespace(
                    model="Google Nest Hub",
                    name="Kitchen Display",
                    name_by_user=None,
                    identifiers={("cast", "uuid-disp-1")},
                ),
                "dev_cast_spk": types.SimpleNamespace(
                    model="Google Home Mini",
                    name="Office Speaker",
                    name_by_user=None,
                    identifiers={("cast", "uuid-spk-off")},
                ),
            }
            ent_reg = FakeEntityRegistry([
                FakeEntityEntry("media_player.ma_disabled", disabled_by="user", platform="music_assistant", device_id="dev_ma_grp"),
                FakeEntityEntry("media_player.ma_dash", platform="music_assistant", device_id="dev_ma_dash"),
                FakeEntityEntry("media_player.downstairs_ma", platform="music_assistant", unique_id="uuid-grp-1", device_id="dev_ma_grp", name="Downstairs"),
                FakeEntityEntry("media_player.kitchen_display_ma", platform="music_assistant", unique_id="ma-kitchen-uid", device_id="dev_ma_disp", original_name="Kitchen Display"),
                FakeEntityEntry("media_player.downstairs", platform="cast", unique_id="uuid-grp-1", device_id="dev_cast_grp", name="Downstairs"),
                FakeEntityEntry("media_player.kitchen_display", platform="cast", unique_id="uuid-disp-1", device_id="dev_cast_disp", original_name="Kitchen Display"),
                FakeEntityEntry("media_player.office_speaker", platform="cast", unique_id="uuid-spk-off", device_id="dev_cast_spk", name="Office Speaker"),
            ])

            hass = FakeHomeAssistant(
                config_dir=td,
                states=[
                    FakeState("media_player.downstairs", "unavailable", {"friendly_name": "Downstairs"}),
                    FakeState("media_player.kitchen_display", "idle", {"friendly_name": "Kitchen Display"}),
                    FakeState("media_player.office_speaker", "idle", {"friendly_name": "Office Speaker"}),
                ],
                config_entries={"music_assistant": [types.SimpleNamespace(entry_id="ma1", runtime_data=types.SimpleNamespace(mass=mass))]},
                entity_registry=ent_reg,
            )
            hass._device_registry = types.SimpleNamespace(async_get=lambda did: dev_map.get(did))
            unsub_called = []
            hass.data.setdefault(DOMAIN, {})["auto_advance_unsub"] = lambda: unsub_called.append(True)
            hass.data["cast"] = {
                "multizone_manager": types.SimpleNamespace(
                    _groups={},
                    _groups_by_member={"uuid-spk-off": ["uuid-grp-1"]},
                )
            }

            class _FakeUdpSock:
                def __init__(self, *_a, **_kw):
                    self._calls = 0

                def setsockopt(self, *_a):
                    return None

                def settimeout(self, *_a):
                    return None

                def bind(self, *_a):
                    return None

                def sendto(self, *_a):
                    return 12

                def recvfrom(self, *_a):
                    self._calls += 1
                    if self._calls == 1:
                        hass.states.async_set("media_player.downstairs", "idle", {"friendly_name": "Downstairs"})
                        return (b"0" * 24, ("192.168.1.77", 5353))
                    raise music.socket.timeout()

                def close(self):
                    return None

            _real_sleep = asyncio.sleep

            async def _instant_sleep(*_a, **_kw):
                await _real_sleep(0)

            with (
                patch("home_hub.music.asyncio.sleep", AsyncMock(side_effect=_instant_sleep)),
                patch("home_hub.music.socket.socket", _FakeUdpSock),
            ):
                r_np = await music.handle_music_action(hass, FakeRequest({}), "now_playing")
                body = r_np.json()
                self.assertIn("media_player.downstairs", body["group_members_live"])
                self.assertIn("media_player.office_speaker", body["group_members_live"]["media_player.downstairs"])
                self.assertEqual(hass.data[DOMAIN]["cast_to_ma_pid"]["media_player.downstairs"], "uuid-grp-1")
                self.assertEqual(hass.data[DOMAIN]["cast_to_ma_eid"]["media_player.kitchen_display"], "media_player.kitchen_display_ma")
                self.assertTrue(unsub_called)

                # Trigger play_cast against initially unavailable Cast group -> exercises _ensure_cast_group_online + mDNS wake
                hass.states.async_set("media_player.downstairs", "unavailable", {"friendly_name": "Downstairs"})
                r_play = await music.handle_music_action(
                    hass,
                    FakeRequest({"entity_id": "media_player.downstairs", "uri": "spotify://track/cs1", "title": "Cruel Summer"}),
                    "play_cast",
                )
                self.assertTrue(r_play.json()["ok"])

            for t in hass.created_tasks:
                t.cancel()
            await asyncio.sleep(0)

    # --- Queue Transfers & Multi-Speaker Selection ---

    async def test_transfer_cast_and_multi_speaker_selection(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            box = {"idx": 0, "calls": [], "fail_cmd": set()}
            base_mass = _fake_mass_client(box)

            async def _send_ext(cmd: str, **kw):
                if cmd == "player_queues/items":
                    box["calls"].append((cmd, kw))
                    return [{"media_item": {"uri": "spotify://track/cs1"}}, {"media_item": {"uri": "spotify://track/ah1"}}]
                if cmd == "music/playlists/playlist_tracks":
                    box["calls"].append((cmd, kw))
                    return [{"uri": "spotify://track/cs1"}, {"uri": "spotify://track/ah1"}]
                if cmd == "player_queues/get_active_queue":
                    box["calls"].append((cmd, kw))
                    return {
                        "state": "playing",
                        "elapsed_time": 42.0,
                        "current_index": 0,
                        "current_item": {
                            "name": "Cruel Summer",
                            "duration": 178,
                            "media_item": {
                                "name": "Cruel Summer",
                                "uri": "spotify://track/cs1",
                                "artists": [{"name": "Taylor Swift"}],
                                "duration": 178,
                                "metadata": {"images": [{"path": "https://img.example/cs.jpg"}]},
                            },
                        },
                    }
                return await base_mass.send_command(cmd, **kw)

            mass = types.SimpleNamespace(send_command=AsyncMock(side_effect=_send_ext))

            hass = FakeHomeAssistant(
                config_dir=td,
                states=[
                    FakeState("media_player.downstairs", "playing", {"friendly_name": "Downstairs", "volume_level": 0.5}),
                    FakeState("media_player.upstairs", "off", {"friendly_name": "Upstairs", "volume_level": 0.5}),
                    FakeState("media_player.kitchen_display", "off", {"friendly_name": "Kitchen Display", "volume_level": 0.5}),
                    FakeState("media_player.guest_room_speaker", "off", {"friendly_name": "Guest Room speaker", "volume_level": 0.5}),
                    FakeState("media_player.master_bathroom_speaker", "off", {"friendly_name": "Master Bathroom speaker", "volume_level": 0.5}),
                ],
                config_entries={"music_assistant": [types.SimpleNamespace(entry_id="ma1", runtime_data=types.SimpleNamespace(mass=mass))]},
            )
            domain_data = hass.data.setdefault(DOMAIN, {})
            domain_data["cast_to_ma_pid"] = {
                "media_player.downstairs": "uuid-grp-down",
                "media_player.upstairs": "uuid-grp-up",
                "media_player.kitchen_display": "uuid-spk-kitchen",
                "media_player.guest_room_speaker": "uuid-spk-guest",
                "media_player.master_bathroom_speaker": "uuid-spk-mbath",
            }
            domain_data["cast_to_ma_eid"] = {
                "media_player.downstairs": "media_player.downstairs_2",
                "media_player.upstairs": "media_player.upstairs_2",
                "media_player.kitchen_display": "media_player.kitchen_display_3",
                "media_player.guest_room_speaker": "media_player.guest_room_speaker_2",
                "media_player.master_bathroom_speaker": "media_player.master_bathroom_speaker_2",
            }
            domain_data["group_members_live"] = {
                "media_player.upstairs": ["media_player.guest_room_speaker", "media_player.master_bathroom_speaker"],
            }

            _real_sleep = asyncio.sleep

            async def _instant_sleep(*_a, **_kw):
                await _real_sleep(0)

            with patch("home_hub.music.asyncio.sleep", AsyncMock(side_effect=_instant_sleep)):
                # 1. Native group-to-group transfer (Downstairs -> Upstairs)
                r_tr = await music.handle_music_action(
                    hass,
                    FakeRequest({"source_entity_id": "media_player.downstairs", "entity_id": "media_player.upstairs"}),
                    "transfer_cast",
                )
                tr_body = r_tr.json()
                self.assertTrue(tr_body["ok"])
                self.assertTrue(tr_body["transferred"])
                self.assertTrue(tr_body["native_transfer"])
                self.assertEqual(tr_body["entity_id"], "media_player.upstairs")
                self.assertEqual(tr_body["title"], "Cruel Summer")
                self.assertTrue(any(c == "player_queues/transfer" for c, _ in box["calls"]))

                # 2. Native transfer RPC fails -> falls back to HA music_assistant.transfer_queue service
                box["fail_cmd"].add("player_queues/transfer")
                hass.states.async_set("media_player.upstairs", "playing", {"friendly_name": "Upstairs"})
                hass.states.async_set("media_player.downstairs", "off", {"friendly_name": "Downstairs"})
                r_tr_ha = await music.handle_music_action(
                    hass,
                    FakeRequest({"source_entity_id": "media_player.upstairs", "entity_id": "media_player.downstairs"}),
                    "transfer_cast",
                )
                self.assertTrue(r_tr_ha.json()["ok"])
                self.assertTrue(r_tr_ha.json()["native_transfer"])
                box["fail_cmd"].discard("player_queues/transfer")

                # 3. Transfer to custom multi-speaker subset (Kitchen + Master Bath) -> stops source, plays on both & seeks
                hass.states.async_set("media_player.downstairs", "playing", {"friendly_name": "Downstairs"})
                r_tr_multi = await music.handle_music_action(
                    hass,
                    FakeRequest({
                        "source_entity_id": "media_player.downstairs",
                        "entity_ids": "media_player.kitchen_display,media_player.master_bathroom_speaker",
                    }),
                    "transfer_cast",
                )
                m_body = r_tr_multi.json()
                self.assertTrue(m_body["ok"])
                self.assertFalse(m_body["native_transfer"])
                self.assertEqual(m_body["entity_ids"], ["media_player.kitchen_display", "media_player.master_bathroom_speaker"])
                self.assertTrue(any(c == "player_queues/seek" and kw.get("position") == 42 for c, kw in box["calls"]))

                # 4. Multi-speaker exact match snaps to native Cast group (Guest + Master Bath == Upstairs)
                r_snap = await music.handle_music_action(
                    hass,
                    FakeRequest({
                        "entity_ids": "media_player.guest_room_speaker,media_player.master_bathroom_speaker",
                        "uri": "spotify://track/cs1",
                        "title": "Cruel Summer",
                    }),
                    "play_cast",
                )
                self.assertEqual(r_snap.json()["entity_id"], "media_player.upstairs")

                # 5. Custom multi-speaker play playlist, queue_step, shuffle, seek, stop
                r_mp = await music.handle_music_action(
                    hass,
                    FakeRequest({
                        "entity_ids": "media_player.kitchen_display,media_player.master_bathroom_speaker",
                        "is_playlist": "1",
                        "uri": "spotify://playlist/liked1",
                        "title": "Liked Songs",
                        "shuffle": "1",
                    }),
                    "play_cast",
                )
                self.assertTrue(r_mp.json()["ok"])
                r_step = await music.handle_music_action(
                    hass,
                    FakeRequest({"entity_ids": "media_player.kitchen_display,media_player.master_bathroom_speaker", "dir": "next"}),
                    "queue_step",
                )
                self.assertTrue(r_step.json()["ok"])
                r_seek = await music.handle_music_action(
                    hass,
                    FakeRequest({"entity_ids": "media_player.kitchen_display,media_player.master_bathroom_speaker", "position": "30"}),
                    "seek_cast",
                )
                self.assertTrue(r_seek.json()["ok"])
                r_stop = await music.handle_music_action(
                    hass,
                    FakeRequest({"entity_ids": "media_player.kitchen_display,media_player.master_bathroom_speaker"}),
                    "stop_cast",
                )
                self.assertTrue(r_stop.json()["ok"])
                self.assertEqual(len(r_stop.json()["stopped_ids"]), 2)

                # 6. Validation: missing target entity_id returns 400
                self.assertEqual((await music.handle_music_action(hass, FakeRequest({}), "transfer_cast")).status, 400)

            for t in hass.created_tasks:
                t.cancel()
            await asyncio.sleep(0)


if __name__ == "__main__":
    unittest.main()

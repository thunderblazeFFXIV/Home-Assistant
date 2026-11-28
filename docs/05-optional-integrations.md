# 05 — Optional Smart Home Integrations

Every integration below is optional. Configure only the hardware and services you own; dashboards without matching hardware stay clean or can be disabled via `DISABLED_DASHBOARDS` in `/config/.env`.

---

## Weather (`weather_hub`)
- Uses **Open-Meteo** globally (no API key required) using `HOME_LAT` and `HOME_LON` in `/config/.env`.
- **US Users:** Optionally set `WEATHER_STATION` (4-letter ICAO airport code, e.g., `KJFK`, `KORD`) and `WEATHER_STATION_LABEL` for official NWS hourly observations alongside Open-Meteo.

## Google Gemini AI (Assist, Shopping Scanner, AI Meal Planner)
- Add the official **Google Generative AI** integration in Home Assistant (API key is discovered automatically from HA's config entry).
- Home Hub's `HubAssist` dialog automatically excludes `lock.*`, `camera.*`, and security covers from AI exposure.

## Cameras (Nest WebRTC / Any HA `camera.*`)
- Configure the native **Nest** (or Frigate/RTSP/UniFi) integration in Home Assistant.
- `<hub-camera-view>` streams via native `<ha-camera-stream>` WebRTC with automatic snapshot fallback, battery-camera on-demand standby, and rate-limit protection.

## Roborock Vacuums (`/dashboard-cleaning`)
- Add the native **Roborock** integration in Home Assistant.
- Cleaning Hub renders auto-cropped interactive room polygons, multi-zone selection, favorite zones, and Roborock + Home Hub cleaning schedules in `/config/.storage/home_hub.cleaning_hub.json`.

## Music Assistant & Google Cast (`/dashboard-music`)
- Install **Music Assistant** (Spotify / YouTube Music / local library) and the native **Google Cast** integration.
- Speakers and speaker groups auto-discover live; favorites persist in `/config/.storage/home_hub.music_favorites.json`.

## Media Remote (Roku, Vizio SmartCast, LG webOS, Apple Watch)
- Configure room IP/MACs in `config/.env` (`ROKU_*_IP`, `WEBOS_*`) and `config/home_hub_profile.json` (`remote_rooms`).
- Store Vizio pairing tokens in `/config/secrets.yaml` (`vizio_*_token`).
- Supports Roku ECP-2 Private Listening audio streaming over WebSocket (`/api/home_hub/ws`) and standalone Apple Watch D-pad at `/local/hub/assets/watch-remote.html`.

## EV / Tesla Fleet (`/dashboard-vehicles`)
- Add the native **Tesla Fleet** (or Tessie/Teslemetry) integration and list your vehicles in `config/home_hub_profile.json`.
- Map routing uses keyless **Esri ArcGIS** tiles + **OSRM**; sleeping car telemetry caches to `/config/.storage/home_hub.tesla_vehicle_snapshots.json`.

## Network Hardware (ASUS Router & Netgear Managed Switch)
- **ASUS Routers:** Install the native `asuswrt` integration; set `MAIN_ROUTER_HOST`, `MAIN_ROUTER_HTTPS_PORT`, `MAIN_ROUTER_SSH_PORTS`, `GUEST_WIFI_SSID`, and optional `AIMESH_NODE_HOST` in `/config/.env`.
- **Netgear SNMP Switch:** Set `NETGEAR_SWITCH_HOST` in `/config/.env` and `netgear_snmp_community` in `/config/secrets.yaml`.

## Moen Smart Water Faucet
- Add `moen_email` and `moen_password` to `/config/secrets.yaml`; OAuth tokens cache atomically in `/config/.storage/home_hub.moen_hub_tokens.json` with zero external add-ons.

## Tyler My Ride K-12 School Bus Tracker (`/dashboard-school`)
- Add `myride_email` and `myride_password` to `/config/secrets.yaml` (and optional school coordinates in `/config/.env`) for live SignalR bus tracking and calendar-aware no-school suppression.

## ESPHome Bermuda BLE Room Presence Proxies
1. Copy `config/esphome/secrets.yaml.example` -> `config/esphome/secrets.yaml` (gitignored).
2. Run the assembly-line flasher for M5Stack AtomS3U USB sticks:
   ```powershell
   powershell -ExecutionPolicy Bypass -File ".\scripts\flash_bermuda_proxies.ps1"
   ```
   *(Automatically reads your room roster from `config/home_hub_profile.json` or falls back to a generic starter roster.)*

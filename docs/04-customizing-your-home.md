# 04 — Customizing Your Home, Themes & Users

## 1. Household Profile (`config/home_hub_profile.json`)

Copy [config/home_hub_profile.example.json](../config/home_hub_profile.example.json) to `config/home_hub_profile.json` (gitignored). Home Hub serves a sanitized public view of this file to all dashboards via `GET /api/home_hub/status?action=hub_profile` (`window.HubProfile`), automatically stripping sensitive fields (`vin`, `device_id`).

### Key Sections
- **`household`:** Display label, calendar entities, morning briefing audience/keywords, and `birthdays` (`MM-DD` dates that auto-activate the Birthday theme).
- **`house`:** Floors, rooms, devices, and `people` roster (`id`, `name`, `entity_id`, `role`, `color`) consumed by Overview and the 3D House Map.
- **`vehicles`:** Any number of vehicles with `key`, `name`, `model`, `entity_prefix`, optional `image` (place local photos under `frontend/assets/vehicle_*.jpg` — gitignored automatically), and optional `vin`/`device_id`.
- **`remote_rooms`:** Room-to-Roku/Vizio/LG webOS/soundbar mapping for Media Remote and Apple Watch controls.
- **`school`:** School name, district, coordinates, and bus runs (or leave empty and configure in-app via School Settings).
- **`shopping`:** Starter grocery stores and weekly staples (editable in Shopping Hub -> Settings).

After editing `config/home_hub_profile.json`, deploy via `./deploy.ps1` (or `./deploy.sh`) to hot-reload live.

---

## 2. 27 Per-User Seasonal Themes (`HubTheme`)

Click the floating gear button in the top-right corner of any Home Assistant page -> **Themes**:
- **Auto mode** automatically switches across Seasons, 14 Holidays, and configured household birthdays (`MM-DD`).
- **Per-user persistence:** Each HA user's chosen theme, garland toggle, and falling particles/Matrix rain preference is stored independently in `/config/.storage/home_hub.seasonal_theme.json`.

---

## 3. Privacy & Screenshot Mode (`HubPrivacy`)

Toggle **Hide IPs, Names & Areas** inside the floating Settings modal to safely capture screenshots or demos:
- Redacts IPv4/IPv6/CIDR addresses, MAC addresses, emails, local OS paths, GPS coordinates, street addresses, weather station codes, HA UUIDs, and dynamically discovered HA user/person names across Shadow DOM roots.
- Add custom local town/school/street keywords to `PRIVACY_AREA_PLACES` in `/config/.env` (comma-separated) for extra redaction.

---

## 4. User & Access Admin Hub (`/dashboard-admin`)

Admin-only console (`require_admin: true`) for managing household accounts without editing JSON or YAML:
- Create native HA users (with optional linked `person.*` entity) and remove non-owner users.
- Apply 1-click **Full Access**, **Kid Mode**, or **Guest** presets — or customize per-user dashboard allowlists, default landing page, flat simplified sidebar, Shopping **Kids Requests Mode**, Gemini Chat/Voice access, and Security/Game admin controls.
- Persists cleanly to `/config/.storage/home_hub.user_access_hub.json` and enforces visibility across Lovelace views, per-user `frontend.user_data_<uid>`, and live `HubAccess` routing.

Next: **[05 — Optional Smart Home Integrations](05-optional-integrations.md)**

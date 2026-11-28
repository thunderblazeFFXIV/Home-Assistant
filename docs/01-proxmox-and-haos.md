# 01 — Proxmox VE & Home Assistant OS Setup

This guide walks through setting up a clean **Proxmox VE** homelab host and deploying **Home Assistant OS (HAOS)** as a dedicated VM. *(If you already run Home Assistant OS on a Raspberry Pi, Mini PC, or HA Green/Yellow, skip directly to [02 — Installing Home Hub](02-install-home-hub.md).)*

---

## 1. Recommended Hardware Sizing

| Profile | CPU | RAM | Storage | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **Core HAOS Only** | 2+ cores (N100 / RPi 4-5) | 4 GB | 32+ GB SSD | Runs Home Assistant OS + Home Hub smoothly |
| **HAOS + Core Homelab** | 4+ cores (Intel N100 / i5 Mini PC) | 16 GB | 256+ GB NVMe | Proxmox VE + HAOS + Pi-hole + Tailscale + Mealie |
| **Full Stack (+ SonarQube / Games)** | 6–8+ cores | 32 GB | 512+ GB NVMe (+ secondary backup disk) | Adds SonarQube, Air-Gapped Security Scanner, and Dedicated Game Server VM |

---

## 2. Official Download Links

- **Proxmox VE ISO:** https://www.proxmox.com/en/downloads/proxmox-virtual-environment/iso
- **USB Flashers:**
  - [Rufus (Windows)](https://rufus.ie/)
  - [BalenaEtcher (Windows / macOS / Linux)](https://etcher.balena.io/)
  - [Ventoy (Multi-ISO USB)](https://www.ventoy.net/)
- **Home Assistant OS Official Images:** https://www.home-assistant.io/installation/alternative
- **Proxmox VE Helper Scripts (HAOS VM One-Liner):** https://community-scripts.github.io/ProxmoxVE/scripts?id=haos-vm

---

## 3. Install Proxmox VE

1. Flash the official Proxmox VE ISO to a USB drive using Rufus (DD mode), BalenaEtcher, or Ventoy.
2. Boot your target server/mini-PC from USB (enable **Virtualization / Intel VT-x / AMD-V** in BIOS first).
3. Follow the installer, assign a **static LAN IP** (e.g., `192.168.1.31/24`), and note the web console URL: `https://<PROXMOX_IP>:8006`.
4. After first boot, optionally run the Proxmox Post-Install script (disables enterprise nag banner and enables the no-subscription community repo).

---

## 4. Create the Home Assistant OS VM

### Option A — Automated Proxmox Community Script (Fastest)
Open the **Proxmox Node Shell** and run:
```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/community-scripts/ProxmoxVE/main/vm/haos-vm.sh)"
```
Recommended VM allocation: **2–4 vCPU**, **4–8 GB RAM**, **32–64 GB disk**, **QEMU Guest Agent enabled**.

### Option B — Manual `.qcow2` Import
1. Download the latest `haos_ova-*.qcow2.xz` from the Home Assistant releases page, extract it, and import into Proxmox:
   ```bash
   qm create 100 --name HomeAssistant --memory 4096 --cores 2 --net0 virtio,bridge=vmbr0 --bios ovmf --machine q35 --agent enabled=1
   qm importdisk 100 haos_ova-*.qcow2 local-lvm
   qm set 100 --scsihw virtio-scsi-pci --scsi0 local-lvm:vm-100-disk-0 --boot order=scsi0
   qm start 100
   ```
2. Wait 2–3 minutes and open `http://<HA_IP>:8123` to complete Home Assistant onboarding.
3. Reserve a **static DHCP lease** for Home Assistant on your router.

---

## 5. Enable Samba Share (Windows) or SSH (Linux/macOS)

To deploy Home Hub from your workstation using `deploy.ps1` or `deploy.sh`:

- **Windows (`deploy.ps1`):** Install the official **Samba share** add-on in Home Assistant (**Settings -> Add-ons -> Add-on Store -> Samba share**), set a username/password, start it, and map `\\<HA_IP>\config` to `Z:\`.
- **Linux / macOS (`deploy.sh`):** Install the **Advanced SSH & Web Terminal** add-on (or mount SMB to `/mnt/ha-config`) and configure `HA_SSH_TARGET=root@<HA_IP>:/config` in `.deploy.env`.

Next: **[02 — Installing & Deploying Home Hub](02-install-home-hub.md)**

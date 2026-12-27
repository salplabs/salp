#!/usr/bin/env bash
# One-time guest provisioning, run by cloud-init on the first boot.
# Installs what the x86-64 server needs and the boot-time runner service.
set -euxo pipefail

share=/mnt/salp-share
export DEBIAN_FRONTEND=noninteractive

if [[ $(uname -m) == aarch64 ]]; then
  # Rosetta executes the x86-64 server; its shared libraries come from amd64 packages.
  dpkg --add-architecture amd64
  sed -i 's|^deb http://ports.ubuntu.com/ubuntu-ports|deb [arch=arm64] http://ports.ubuntu.com/ubuntu-ports|' /etc/apt/sources.list
  cat >/etc/apt/sources.list.d/salp-amd64.list <<'APT'
deb [arch=amd64] http://archive.ubuntu.com/ubuntu jammy main restricted universe
deb [arch=amd64] http://archive.ubuntu.com/ubuntu jammy-updates main restricted universe
deb [arch=amd64] http://security.ubuntu.com/ubuntu jammy-security main restricted universe
APT
  apt-get update
  apt-get install -y --no-install-recommends libc6:amd64 libstdc++6:amd64 libatomic1:amd64 libcurl4:amd64 libssl3:amd64 unzip
else
  apt-get update
  apt-get install -y --no-install-recommends libcurl4 libssl3 unzip
fi

install -m 0755 "$share/runner.sh" /usr/local/sbin/salp-bds-runner
cat >/etc/systemd/system/salp-bds-runner.service <<'UNIT'
[Unit]
Description=Salp Bedrock Dedicated Server runner
After=network-online.target local-fs.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/local/sbin/salp-bds-runner
KillSignal=SIGINT
TimeoutStopSec=60

[Install]
WantedBy=multi-user.target
UNIT
systemctl enable salp-bds-runner.service

# Virtualization.framework may hand out a new MAC address on each boot; match
# the interface by name instead of the MAC cloud-init recorded.
rm -f /etc/netplan/50-cloud-init.yaml
cat >/etc/netplan/60-salp.yaml <<'NETPLAN'
network:
  version: 2
  ethernets:
    salp:
      match:
        name: "en*"
      dhcp4: true
NETPLAN
chmod 600 /etc/netplan/60-salp.yaml
echo 'network: {config: disabled}' >/etc/cloud/cloud.cfg.d/99-salp-network.cfg

# Keep later boots fast and quiet: no datasource probing, no background upgrades.
systemctl disable --now snapd.service snapd.socket unattended-upgrades.service apt-daily.timer apt-daily-upgrade.timer 2>/dev/null || true
systemctl mask serial-getty@hvc0.service systemd-networkd-wait-online.service 2>/dev/null || true
touch /etc/cloud/cloud-init.disabled
apt-get clean

touch "$share/ready"
sync
systemctl poweroff

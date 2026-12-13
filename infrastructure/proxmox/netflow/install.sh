#!/bin/bash
# Installs the INRENT abuse monitoring collector on the Proxmox host. Run as root on pve from a
# checkout of this repository:   bash infrastructure/proxmox/netflow/install.sh
# Safe to run again: it replaces the programs and the unit, and never touches an existing
# /etc/inrent/netflow.env. The service is started only once that file holds a real key.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
ENV=/etc/inrent/netflow.env
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }

install -m 0755 -o root -g root "$HERE/inrent-netflow" /usr/local/sbin/inrent-netflow
install -m 0755 -o root -g root "$HERE/inrent-connlog" /usr/local/sbin/inrent-connlog
sed -i 's/\r$//' /usr/local/sbin/inrent-netflow /usr/local/sbin/inrent-connlog
install -m 0644 -o root -g root "$HERE/inrent-netflow.service" /etc/systemd/system/inrent-netflow.service
sed -i 's/\r$//' /etc/systemd/system/inrent-netflow.service

install -d -m 0755 -o root -g root /etc/inrent
install -d -m 0750 -o root -g adm /var/log/inrent
install -d -m 0750 -o root -g adm /var/log/inrent/conn
install -d -m 0700 -o root -g root /var/lib/inrent /var/lib/inrent/netflow /var/lib/inrent/netflow/spool

if [ ! -e "$ENV" ]; then
  (umask 077; cat >"$ENV" <<'E'
# INRENT abuse monitoring collector. Replace both values, then run install.sh again.
NETFLOW_URL=CHANGE_ME
NETFLOW_KEY=CHANGE_ME
E
  )
  echo "created $ENV with placeholder values"
fi
chown root:root "$ENV"
chmod 0600 "$ENV"

systemctl daemon-reload
key="$(sed -n 's/^[[:space:]]*NETFLOW_KEY[[:space:]]*=[[:space:]]*//p' "$ENV" | tail -n 1 | tr -d '\r"'"'")"
if [ -n "$key" ] && [ "$key" != CHANGE_ME ]; then
  systemctl enable --now inrent-netflow.service
  systemctl restart inrent-netflow.service
  echo "inrent-netflow is running"
else
  echo "NETFLOW_KEY in $ENV is still a placeholder: service installed but not started"
fi

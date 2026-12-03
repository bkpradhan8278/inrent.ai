#!/usr/bin/env bash
# Refresh (run by hand, e.g. monthly): rebuilds every INRENT template from the vendors' current
# cloud images, keeping each VMID, so nothing changes in INRENT admin. Run as root on the Proxmox
# node, off-peak.
#
#   bash refresh-templates.sh [image ...]      default: the offered images (ORDER below)
#
# Logs go to /var/log/inrent-templates/<date>.log and the script carries on after a failed image.
# A failure before the swap, or a template that stays locked by running clones, leaves the old
# template in place. If the copy fails after the old template was destroyed, the staging VMID
# (VMID + 1000) holds the new template and the script prints an ALERT: creates of that image fail
# until the staging template is mapped in Admin or cloned to the VMID.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
# image → template VMID (docs/cloud-vps.md, "Images and templates")
declare -A VMIDS=(
  [ubuntu-22.04]=9002
  [ubuntu-24.04]=9003
  [debian-12]=9004
  [debian-13]=9005
  [almalinux-9]=9006
  [rocky-9]=9007
)
# almalinux-9 and rocky-9 were retired on 3 Dec 2026 (templates destroyed, images off in INRENT), so
# a monthly refresh does not rebuild them; name them explicitly to build them again.
ORDER=(ubuntu-24.04 ubuntu-22.04 debian-13 debian-12)
[ $# -gt 0 ] && ORDER=("$@")

LOG_DIR="${INRENT_TEMPLATE_LOG_DIR:-/var/log/inrent-templates}"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/$(date -u +%Y%m%d-%H%M).log"
failed=()
for image in "${ORDER[@]}"; do
  vmid="${VMIDS[$image]:-}"
  [ -n "$vmid" ] || { echo "unknown image $image" | tee -a "$LOG"; failed+=("$image"); continue; }
  echo "=== $image → $vmid" | tee -a "$LOG"
  if qm config "$vmid" >/dev/null 2>&1; then mode=(--replace); else mode=(); fi
  if ! bash "$HERE/build-template.sh" "$image" "$vmid" "${mode[@]}" >>"$LOG" 2>&1; then
    echo "FAILED $image (see $LOG)" | tee -a "$LOG"
    failed+=("$image")
    if [ ${#mode[@]} -gt 0 ] && ! qm config "$vmid" >/dev/null 2>&1; then
      echo "ALERT: template $vmid ($image) no longer exists; creates of $image fail until it is restored (see $LOG)" | tee -a "$LOG"
    fi
  fi
done
grep '^RESULT' "$LOG" || true
if [ ${#failed[@]} -gt 0 ]; then
  echo "Failed: ${failed[*]}"
  exit 1
fi
echo "All templates refreshed. Log: $LOG"

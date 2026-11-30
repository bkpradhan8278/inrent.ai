#!/usr/bin/env bash
# Builds INRENT's Windows Server 2022 template on a Proxmox VE node, unattended, from Microsoft's
# official evaluation ISO.
#
# LICENSING: the evaluation media are licensed by Microsoft for internal evaluation and testing
# only (180 days). A template built by this script is an EVALUATION template: map it in INRENT as
# "Evaluation" (staff test servers only). It must never serve customers; customers get Windows
# only from a template built from SPLA-licensed media (docs/cloud-vps.md, "Windows Server").
#
# Run as root on the Proxmox node (pvesh, qm, genisoimage; no API token, no credentials read).
#
#   build-windows-template.sh <vmid> --ip <address/prefix> --gw <gateway> [options]
#
#   vmid                 VMID of the template, e.g. 9010 (docs/cloud-vps.md, "Images and templates")
#   --ip, --gw           static IPv4 address for the build VM (it needs the internet for Windows
#                        Update); use a free address that INRENT does not hand out at the same time
#   --dhcp               use DHCP instead of --ip/--gw
#   --dns "<a b>"        resolvers for the build VM                (default "1.1.1.1 8.8.8.8")
#   --name <name>        template name                             (default tpl-windows-2022-eval)
#   --storage <id>       VM disk storage                           (default local-lvm)
#   --iso-storage <id>   storage with "iso" content                (default local)
#   --bridge <name>      network bridge                            (default vmbr0)
#   --disk-gb <n>        template disk size; servers grow it       (default 40)
#   --update-minutes <n> time budget for Windows Update            (default 150; 0 = no updates)
#   --replace            rebuild an existing INRENT template under the same VMID (refresh)
#   --staging-vmid <id>  VMID used while replacing                 (default vmid + 1000)
#   --win-sha256 <hex>   expected SHA-256 of the Windows ISO (Microsoft publishes none; the
#                        default is the hash of SERVER_EVAL_x64FRE_en-us.iso, build 20348.169)
#   --resume             continue a build that was interrupted (the node rebooted or lost power):
#                        starts the stopped build VM again and waits for it as usual. Give the same
#                        options as the original run. Never use it after "Sysprep finished".
#   --keep-build-iso     keep the generated answer-file ISO
#   --build-cores <n>    vCPUs of the build VM                     (default 2)
#   --build-mbps <n>     disk read/write limit of the build VM in MB/s, 0 = none (default 80);
#                        keeps a long build gentle on a node that also runs production VMs.
#                        The template itself carries no limit (INRENT applies each plan's).
#
# What it does:
#   1. Downloads (once; later runs reuse them) Microsoft's Windows Server 2022 evaluation ISO
#      (en-US, from the Evaluation Center link) and the stable virtio-win ISO (Fedora) into
#      <iso-storage> with the Proxmox download-url API, and checks the Windows ISO's SHA-256.
#      Downloads Cloudbase-Init (the official MSI); the guest refuses it unless its Authenticode
#      signature is valid and from Cloudbase Solutions. The virtio-win MSIs are not Authenticode-signed
#      (the drivers inside are): the guest logs their signer and SHA-256 and refuses a tampered one.
#   2. Builds a small ISO with autounattend.xml and the files in windows/ (setup.ps1,
#      Cloudbase-Init configuration, sysprep answer file) and a random build-only Administrator
#      password that is never stored (the guest replaces it with another random one at the end).
#   3. Creates the VM: q35, SeaBIOS, host CPU, VirtIO SCSI single, VirtIO network, balloon,
#      standard VGA (for INRENT's Screen console), QEMU guest agent on, no serial port, and boots
#      Windows Setup. Standard edition with Desktop Experience, en-US, India Standard Time.
#   4. Inside (windows/setup.ps1): VirtIO drivers + guest agent, RDP with Network Level
#      Authentication + its firewall rules, ping allowed, high-performance power plan,
#      Cloudbase-Init (ConfigDrive: network, password, extend volumes, hostname), Windows Update
#      within the time budget, component cleanup, then sysprep /generalize /oobe /shutdown.
#   5. Detaches the install media, adds the cloud-init drive (citype configdrive2, user
#      Administrator) and converts the VM to a template.
#
# Progress is printed as the guest reports it (through the guest agent). A typical build takes
# 1.5 to 3 hours, most of it Windows Update.
set -euo pipefail

die() { echo "ERROR: $*" >&2; exit 1; }
log() { echo "[$(date -u +%H:%M:%S)] $*"; }

[ "$(id -u)" = 0 ] || die "run as root on the Proxmox node"
for tool in pvesh qm pvesm curl genisoimage sha256sum openssl; do
  command -v "$tool" >/dev/null || die "$tool not found (apt install genisoimage curl openssl)"
done

HERE="$(cd "$(dirname "$0")" && pwd)"
FILES="$HERE/windows"
[ -f "$FILES/autounattend.xml" ] && [ -f "$FILES/setup.ps1" ] || die "$FILES/ is incomplete (autounattend.xml, setup.ps1, ...)"

VMID="${1:-}"
[ -n "$VMID" ] || { sed -n '2,30p' "$0"; exit 2; }
shift
NAME=tpl-windows-2022-eval; STORAGE=local-lvm; ISO_STORAGE=local; BRIDGE=vmbr0; DISK_GB=40
BUILD_CORES=2; BUILD_MBPS=80; UPDATE_MINUTES=150; REPLACE=0; RESUME=0; STAGING=""; KEEP_ISO=0; IP=""; GW=""; DHCP=0; DNS="1.1.1.1 8.8.8.8"
WIN_SHA256=3e4fa6d8507b554856fc9ca6079cc402df11a8b79344871669f0251535255325
while [ $# -gt 0 ]; do
  case "$1" in
    --ip) IP="$2"; shift 2 ;;
    --gw) GW="$2"; shift 2 ;;
    --dhcp) DHCP=1; shift ;;
    --dns) DNS="$2"; shift 2 ;;
    --name) NAME="$2"; shift 2 ;;
    --storage) STORAGE="$2"; shift 2 ;;
    --iso-storage) ISO_STORAGE="$2"; shift 2 ;;
    --bridge) BRIDGE="$2"; shift 2 ;;
    --disk-gb) DISK_GB="$2"; shift 2 ;;
    --update-minutes) UPDATE_MINUTES="$2"; shift 2 ;;
    --replace) REPLACE=1; shift ;;
    --resume) RESUME=1; shift ;;
    --staging-vmid) STAGING="$2"; shift 2 ;;
    --win-sha256) WIN_SHA256="$2"; shift 2 ;;
    --keep-build-iso) KEEP_ISO=1; shift ;;
    --build-cores) BUILD_CORES="$2"; shift 2 ;;
    --build-mbps) BUILD_MBPS="$2"; shift 2 ;;
    *) die "unknown option $1" ;;
  esac
done
[[ "$VMID" =~ ^[1-9][0-9]{2,8}$ ]] || die "vmid must be a number such as 9010"
[[ "$DISK_GB" =~ ^[0-9]+$ ]] && [ "$DISK_GB" -ge 32 ] || die "--disk-gb must be at least 32"
[[ "$UPDATE_MINUTES" =~ ^[0-9]+$ ]] || die "--update-minutes must be a number"
[[ "$BUILD_CORES" =~ ^[1-9][0-9]?$ ]] && [[ "$BUILD_MBPS" =~ ^[0-9]+$ ]] || die "--build-cores and --build-mbps must be numbers"
if [ "$DHCP" = 0 ]; then
  [[ "$IP" =~ ^[0-9.]+/[0-9]+$ ]] && [[ "$GW" =~ ^[0-9.]+$ ]] || die "give --ip <address/prefix> and --gw <gateway>, or --dhcp"
fi
STAGING="${STAGING:-$((VMID + 1000))}"
NODE="$(hostname)"

# ── Sources ───────────────────────────────────────────────────────────────────────────────────
# Microsoft Evaluation Center: Windows Server 2022, ISO, English (United States), 64-bit.
WIN_LINK='https://go.microsoft.com/fwlink/p/?LinkID=2195280&clcid=0x409&culture=en-us&country=US'
WIN_ISO=SERVER_EVAL_x64FRE_en-us_2022.iso
WIN_IMAGE_NAME='Windows Server 2022 SERVERSTANDARD'   # Standard, Desktop Experience (install.wim)
# virtio-win, stable channel (Fedora / Red Hat).
VIRTIO_LINK=https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/stable-virtio/virtio-win.iso
# Cloudbase-Init, stable release (Cloudbase Solutions).
CLOUDBASE_LINK=https://cloudbase.it/downloads/CloudbaseInitSetup_Stable_x64.msi

# ── Proxmox helpers (as in build-template.sh) ─────────────────────────────────────────────────
vm_exists() { qm config "$1" >/dev/null 2>&1; }
is_inrent_template() {
  local cfg; cfg="$(qm config "$1" 2>/dev/null)" || return 1
  grep -q '^template: 1' <<<"$cfg" && grep -q 'INRENT template' <<<"$cfg"
}
wait_task() {
  local upid="$1" status
  while :; do
    status="$(pvesh get "/nodes/$NODE/tasks/$upid/status" --output-format json)"
    if grep -q '"status":"stopped"' <<<"$status"; then
      grep -q '"exitstatus":"OK"' <<<"$status" && return 0
      die "task $upid failed: $(sed -n 's/.*"exitstatus":"\([^"]*\)".*/\1/p' <<<"$status")"
    fi
    sleep 3
  done
}
# Resolves a redirecting link (fwlink, "stable" alias) to the final HTTPS URL.
final_url() {
  local u
  u="$(curl -fsSIL --proto '=https,http' -o /dev/null -w '%{url_effective}' "$1")" || die "cannot resolve $1"
  echo "${u/#http:/https:}"
}
download_iso() {   # <filename> <url>
  local path; path="$(pvesm path "$ISO_STORAGE:iso/$1")"
  if [ -f "$path" ]; then log "Reusing $ISO_STORAGE:iso/$1"; return; fi
  log "Downloading $2 to $ISO_STORAGE:iso/$1"
  local out upid
  out="$(pvesh create "/nodes/$NODE/storage/$ISO_STORAGE/download-url" --content iso \
    --filename "$1" --url "$2" --verify-certificates 1 --output-format json)" || die "download-url failed"
  upid="$(grep -o 'UPID:[^"]*' <<<"$out" | tail -n1 || true)"
  [ -n "$upid" ] || die "download-url returned no task id"
  wait_task "$upid"
}
agent_read() {    # <guest path>: prints the file's content, or nothing
  pvesh get "/nodes/$NODE/qemu/$BUILD_VMID/agent/file-read" --file "$1" --output-format json 2>/dev/null \
    | perl -MJSON::PP -0777 -ne 'exit unless /\S/; my $c = (decode_json($_)->{content} // ""); $c =~ s/[\r\n]+/ /g; $c =~ s/^\s+|\s+$//g; print $c'
}

if [ "$REPLACE" = 1 ]; then
  is_inrent_template "$VMID" || die "VM $VMID is not an INRENT template; refusing to replace it"
  BUILD_VMID="$STAGING"
else
  BUILD_VMID="$VMID"
fi
if [ "$RESUME" = 1 ]; then
  vm_exists "$BUILD_VMID" || die "--resume: build VM $BUILD_VMID does not exist"
  qm config "$BUILD_VMID" | grep -q 'build in progress' || die "--resume: VM $BUILD_VMID is not an unfinished INRENT template build"
elif [ "$REPLACE" = 1 ]; then
  vm_exists "$STAGING" && die "staging VMID $STAGING is in use; pass --staging-vmid"
else
  vm_exists "$VMID" && die "VM $VMID already exists (use --replace to rebuild an INRENT template)"
fi

# ── 1. Media ──────────────────────────────────────────────────────────────────────────────────
START=$(date +%s)
download_iso "$WIN_ISO" "$(final_url "$WIN_LINK")"
WIN_PATH="$(pvesm path "$ISO_STORAGE:iso/$WIN_ISO")"
log "Checking SHA-256 of $WIN_ISO"
echo "$WIN_SHA256  $WIN_PATH" | sha256sum --check --quiet || die "$WIN_ISO does not match --win-sha256 $WIN_SHA256"
VIRTIO_URL="$(final_url "$VIRTIO_LINK")"
VIRTIO_ISO="$(basename "$VIRTIO_URL")"   # e.g. virtio-win-0.1.302.iso
download_iso "$VIRTIO_ISO" "$VIRTIO_URL"
VIRTIO_SHA="$(sha256sum "$(pvesm path "$ISO_STORAGE:iso/$VIRTIO_ISO")" | cut -d' ' -f1)"
log "sha256 $WIN_SHA256  $WIN_ISO"
log "sha256 $VIRTIO_SHA  $VIRTIO_ISO"

WORK="$(mktemp -d)"
STAMP="$(date -u +%Y%m%d%H%M)"
BUILD_ISO="inrent-win-build-$BUILD_VMID-$STAMP.iso"
BUILD_ISO_PATH="$(pvesm path "$ISO_STORAGE:iso/$BUILD_ISO")"
CREATED_VM=""; SWAPPED=0; DONE=0
cleanup() {
  rm -rf "$WORK"
  # The answer-file ISO stays while an unfinished VM is kept (a --resume needs it).
  if [ "$KEEP_ISO" != 1 ] && { [ "$DONE" = 1 ] || [ "${KEEP_FAILED:-0}" = 0 ]; }; then rm -f "$BUILD_ISO_PATH"; fi
  if [ -n "$CREATED_VM" ] && [ "$SWAPPED" = 0 ] && [ "$DONE" = 0 ] && [ "${KEEP_FAILED:-0}" = 0 ]; then
    echo "Removing unfinished VM $CREATED_VM (set KEEP_FAILED=1 to keep it for inspection)" >&2
    qm stop "$CREATED_VM" >/dev/null 2>&1 || true
    qm destroy "$CREATED_VM" --purge 1 || echo "WARN: could not remove VM $CREATED_VM; remove it with: qm destroy $CREATED_VM --purge 1" >&2
  fi
}
trap cleanup EXIT

if [ "$RESUME" = 1 ]; then
  # The answer-file ISO of the interrupted run is still attached to the VM (and removed at the end).
  BUILD_ISO="$(qm config "$BUILD_VMID" | sed -n 's/^ide3: [^:]*:iso\/\([^,]*\),.*/\1/p')"
  [ -n "$BUILD_ISO" ] || die "--resume: VM $BUILD_VMID has no build ISO attached"
  BUILD_ISO_PATH="$(pvesm path "$ISO_STORAGE:iso/$BUILD_ISO")"
  KEEP_FAILED=1; CREATED_VM="$BUILD_VMID"
  CB_URL=""; CB_SHA=""
  log "Resuming build VM $BUILD_VMID ($BUILD_ISO)"
else
CB_URL="$(final_url "$CLOUDBASE_LINK")"
log "Downloading Cloudbase-Init $CB_URL"
mkdir -p "$WORK/iso/inrent/LocalScripts"
curl -fsSL --proto '=https' -o "$WORK/iso/inrent/CloudbaseInitSetup_x64.msi" "$CB_URL"
CB_SHA="$(sha256sum "$WORK/iso/inrent/CloudbaseInitSetup_x64.msi" | cut -d' ' -f1)"
log "sha256 $CB_SHA  $(basename "$CB_URL") (the guest checks its Authenticode signature)"

# ── 2. Answer-file ISO ────────────────────────────────────────────────────────────────────────
# Build-only Administrator password: letters and digits (no XML escaping), never stored.
BUILD_PW="Ib$(openssl rand -hex 12)Z9"
sed -e "s|@IMAGE_NAME@|$WIN_IMAGE_NAME|" -e "s|@ADMIN_PASSWORD@|$BUILD_PW|" \
  "$FILES/autounattend.xml" >"$WORK/iso/autounattend.xml"
unset BUILD_PW
cp "$FILES/setup.ps1" "$FILES/SetupComplete.cmd" "$FILES/cloudbase-init.conf" \
  "$FILES/cloudbase-init-unattend.conf" "$FILES/Unattend.xml" "$WORK/iso/inrent/"
cp "$FILES"/LocalScripts/*.ps1 "$WORK/iso/inrent/LocalScripts/"
if [ "$DHCP" = 1 ]; then NETJSON='"ip": null, "gateway": null'; else NETJSON="\"ip\": \"$IP\", \"gateway\": \"$GW\""; fi
cat >"$WORK/iso/inrent/build.json" <<EOF
{ $NETJSON, "dns": "$DNS", "updates": $([ "$UPDATE_MINUTES" -gt 0 ] && echo true || echo false),
  "updateMinutes": $UPDATE_MINUTES, "cloudbaseSha256": "$CB_SHA" }
EOF
echo "$WIN_ISO sha256 $WIN_SHA256; $VIRTIO_ISO sha256 $VIRTIO_SHA; $(basename "$CB_URL") sha256 $CB_SHA" >"$WORK/iso/inrent/iso.txt"
genisoimage -quiet -J -r -V INRENT_BUILD -o "$BUILD_ISO_PATH" "$WORK/iso"
log "Built $ISO_STORAGE:iso/$BUILD_ISO"

# ── 3. VM ─────────────────────────────────────────────────────────────────────────────────────
THROTTLE=""
[ "$BUILD_MBPS" -gt 0 ] && THROTTLE=",mbps_rd=$BUILD_MBPS,mbps_wr=$BUILD_MBPS"
log "Creating VM $BUILD_VMID ($NAME)"
qm create "$BUILD_VMID" --name "$NAME" --tags inrent-template \
  --description "INRENT template build in progress (build-windows-template.sh). Do not start or clone." \
  --ostype win11 --machine q35 --bios seabios --cpu host --cores "$BUILD_CORES" --memory 4096 --balloon 2048 \
  --scsihw virtio-scsi-single --scsi0 "$STORAGE:$DISK_GB,discard=on,ssd=1,iothread=1$THROTTLE" \
  --ide0 "$ISO_STORAGE:iso/$WIN_ISO,media=cdrom" --ide1 "$ISO_STORAGE:iso/$VIRTIO_ISO,media=cdrom" \
  --ide3 "$ISO_STORAGE:iso/$BUILD_ISO,media=cdrom" --boot 'order=scsi0;ide0' \
  --net0 "virtio,bridge=$BRIDGE,firewall=0" --vga std --agent enabled=1,fstrim_cloned_disks=1
CREATED_VM="$BUILD_VMID"
qm start "$BUILD_VMID"
log "Windows Setup is running (unattended)"
fi
if [ "$RESUME" = 1 ]; then
  if [ "$(qm status "$BUILD_VMID" | awk '{print $2}')" = stopped ]; then qm start "$BUILD_VMID"; log "Build VM $BUILD_VMID started again"; fi
  # Provenance of Cloudbase-Init, from the build files inside the guest (once the agent answers).
  for _ in $(seq 1 40); do CB_NOTE="$(agent_read 'C:\inrent-build\iso.txt' || true)"; [ -n "$CB_NOTE" ] && break; sleep 15; done
  CB_SHA="$(sed -n 's/.*CloudbaseInitSetup[^ ]* sha256 \([0-9a-f]*\).*/\1/p' <<<"${CB_NOTE:-}")"
  CB_URL="https://cloudbase.it/downloads/$(sed -n 's/.*\(CloudbaseInitSetup[^ ]*\.msi\) sha256.*/\1/p' <<<"${CB_NOTE:-}")"
fi

# ── 4. Wait: the guest shuts itself down after sysprep ────────────────────────────────────────
DEADLINE=$(( $(date +%s) + (UPDATE_MINUTES + 150) * 60 ))
LAST=""; SAW_SYSPREP=0
while :; do
  state="$(qm status "$BUILD_VMID" | awk '{print $2}')"
  if [ "$state" = stopped ]; then
    [ "$SAW_SYSPREP" = 1 ] || die "the VM stopped before the build finished (last status: ${LAST:-none})"
    break
  fi
  status="$(agent_read 'C:\ProgramData\INRENT\build-status.txt' || true)"
  if [ -n "$status" ] && [ "$status" != "$LAST" ]; then
    log "guest: $status"; LAST="$status"
    case "$status" in
      FAILED*) KEEP_FAILED=1; die "the build failed inside Windows (VM $BUILD_VMID kept running for inspection; log C:\\inrent-build\\build.log)" ;;
      SYSPREP*) SAW_SYSPREP=1 ;;
    esac
  fi
  [ "$(date +%s)" -lt "$DEADLINE" ] || { KEEP_FAILED=1; die "timed out (last status: ${LAST:-none}); VM $BUILD_VMID kept for inspection"; }
  sleep 30
done
log "Sysprep finished and the VM shut down after $(( ($(date +%s) - START) / 60 )) minutes"

# ── 5. Template ───────────────────────────────────────────────────────────────────────────────
MAC="$(qm config "$BUILD_VMID" | sed -n 's/^net0: virtio=\([0-9A-Fa-f:]*\),.*/\1/p')"
DESC="INRENT template: Windows Server 2022 Standard EVALUATION (Desktop Experience), built $(date -u +%Y-%m-%d) by build-windows-template.sh from $WIN_ISO (sha256 $WIN_SHA256), $VIRTIO_ISO (sha256 $VIRTIO_SHA), Cloudbase-Init $(basename "$CB_URL") (sha256 $CB_SHA). Microsoft evaluation licence: internal testing only, staff test servers only, never customers. Do not start; INRENT clones it."
qm set "$BUILD_VMID" --delete ide0,ide1,ide3 >/dev/null
# The same disk without the build's throttle (INRENT sets each plan's limits).
DISK_VOL="$(qm config "$BUILD_VMID" | sed -n 's/^scsi0: \([^,]*\),.*/\1/p')"
qm set "$BUILD_VMID" --scsi0 "$DISK_VOL,discard=on,ssd=1,iothread=1" >/dev/null
qm set "$BUILD_VMID" --ide2 "$STORAGE:cloudinit,media=cdrom" --citype configdrive2 --ciuser Administrator \
  --ipconfig0 ip=dhcp --boot order=scsi0 --cores 2 --memory 2048 --delete balloon \
  --net0 "virtio=$MAC,bridge=$BRIDGE,firewall=1" --description "$DESC" --tags inrent-template >/dev/null

if [ "$REPLACE" = 1 ]; then
  # Same swap as build-template.sh: wait for running clones, destroy the old template, full-clone
  # the staging VM to the VMID; if that copy fails the staging VM becomes the template.
  log "Replacing template $VMID"
  waited=0
  while pvesh get "/nodes/$NODE/tasks" --source active --typefilter qmclone --vmid "$VMID" --output-format json | grep -q '"upid"'; do
    [ "$waited" -lt 1800 ] || die "a clone of template $VMID is still running after 30 minutes; the old template stays"
    sleep 10; waited=$((waited + 10))
  done
  destroyed=0
  for attempt in 1 2 3 4 5; do
    if qm destroy "$VMID" --purge 1; then destroyed=1; break; fi
    log "Could not destroy $VMID (attempt $attempt); retrying"; sleep 15
  done
  [ "$destroyed" = 1 ] || die "could not destroy template $VMID; the old template stays"
  SWAPPED=1
  keep_staging() {
    qm template "$BUILD_VMID" || true
    die "template $VMID was removed but $1 failed; VM $BUILD_VMID is now the template: map it in Admin -> Cloud VPS -> Images"
  }
  qm clone "$BUILD_VMID" "$VMID" --name "$NAME" --full 1 --storage "$STORAGE" || keep_staging "the clone"
  qm set "$VMID" --description "$DESC" --tags inrent-template || keep_staging "qm set on $VMID"
  qm template "$VMID" || keep_staging "qm template on $VMID"
  qm destroy "$BUILD_VMID" --purge 1 || echo "WARN: could not remove staging VM $BUILD_VMID" >&2
  DONE=1
else
  qm template "$VMID"
  DONE=1
fi
log "Done in $(( ($(date +%s) - START) / 60 )) minutes"
echo "RESULT vmid=$VMID name=$NAME license=evaluation win_iso=$WIN_ISO win_sha256=$WIN_SHA256 virtio_iso=$VIRTIO_ISO virtio_sha256=$VIRTIO_SHA cloudbase_sha256=$CB_SHA"

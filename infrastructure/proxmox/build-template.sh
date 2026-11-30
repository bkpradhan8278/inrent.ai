#!/usr/bin/env bash
# Builds an INRENT cloud-init template on a Proxmox VE node from a vendor's official cloud image.
#
# Run as root on the Proxmox node (it uses pvesh, qm and libguestfs, so it needs no API token and
# reads no credentials). Every step is logged; nothing is started, so the build needs no IP address.
#
#   build-template.sh <image> <vmid> [options]
#
#   image     ubuntu-22.04 | ubuntu-24.04 | debian-12 | debian-13 | almalinux-9 | rocky-9
#   vmid      VMID of the template, e.g. 9002 (docs/cloud-vps.md, "Images and templates")
#
#   --storage <id>         VM disk storage                       (default local-lvm)
#   --import-storage <id>  storage with "import" content for the download (default local)
#   --bridge <name>        network bridge                        (default vmbr0)
#   --replace              rebuild an existing INRENT template under the same VMID (refresh)
#   --staging-vmid <id>    VMID used while replacing             (default vmid + 1000)
#   --keep-files           keep the downloaded and customized images in the import storage
#
# What it does:
#   1. Reads the vendor's checksum file over HTTPS and downloads the image with the Proxmox
#      download-url API, which verifies that checksum (and the script checks it again).
#   2. Customizes a copy offline with virt-customize: all updates applied, qemu-guest-agent,
#      unattended security upgrades, root login (password shown once by INRENT, or SSH keys),
#      then cleaned so every clone is unique (cloud-init state, machine-id, SSH host keys,
#      shell history, package caches, logs).
#   3. Creates the VM with the same hardware as INRENT's other templates (virtio-scsi-single,
#      serial0 socket for the Text console, default VGA for the Screen console, cloud-init drive,
#      guest agent on, no first-boot package upgrade) and converts it to a template.
#
# Requires: libguestfs-tools (apt install libguestfs-tools), curl.
set -euo pipefail

die() { echo "ERROR: $*" >&2; exit 1; }
log() { echo "[$(date -u +%H:%M:%S)] $*"; }

[ "$(id -u)" = 0 ] || die "run as root on the Proxmox node"
for tool in pvesh qm pvesm curl virt-customize virt-sparsify virt-cat qemu-img; do
  command -v "$tool" >/dev/null || die "$tool not found (apt install libguestfs-tools curl)"
done

IMAGE="${1:-}"; VMID="${2:-}"
[ -n "$IMAGE" ] && [ -n "$VMID" ] || { sed -n '2,20p' "$0"; exit 2; }
shift 2
STORAGE=local-lvm; IMPORT_STORAGE=local; BRIDGE=vmbr0; REPLACE=0; STAGING=""; KEEP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --storage) STORAGE="$2"; shift 2 ;;
    --import-storage) IMPORT_STORAGE="$2"; shift 2 ;;
    --bridge) BRIDGE="$2"; shift 2 ;;
    --replace) REPLACE=1; shift ;;
    --staging-vmid) STAGING="$2"; shift 2 ;;
    --keep-files) KEEP=1; shift ;;
    *) die "unknown option $1" ;;
  esac
done
[[ "$VMID" =~ ^[1-9][0-9]{2,8}$ ]] || die "vmid must be a number such as 9002"
STAGING="${STAGING:-$((VMID + 1000))}"
NODE="$(hostname)"

# ── Image catalog: official generic cloud images and their checksum files ─────────────────────
case "$IMAGE" in
  ubuntu-22.04)
    NAME="Ubuntu 22.04 LTS"; FAMILY=debian; ALGO=sha256
    URL=https://cloud-images.ubuntu.com/jammy/current/jammy-server-cloudimg-amd64.img
    SUMS=https://cloud-images.ubuntu.com/jammy/current/SHA256SUMS ;;
  ubuntu-24.04)
    NAME="Ubuntu 24.04 LTS"; FAMILY=debian; ALGO=sha256
    URL=https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img
    SUMS=https://cloud-images.ubuntu.com/noble/current/SHA256SUMS ;;
  debian-12)
    NAME="Debian 12"; FAMILY=debian; ALGO=sha512
    URL=https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-genericcloud-amd64.qcow2
    SUMS=https://cloud.debian.org/images/cloud/bookworm/latest/SHA512SUMS ;;
  debian-13)
    NAME="Debian 13"; FAMILY=debian; ALGO=sha512
    URL=https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-amd64.qcow2
    SUMS=https://cloud.debian.org/images/cloud/trixie/latest/SHA512SUMS ;;
  almalinux-9)
    NAME="AlmaLinux 9"; FAMILY=rhel; ALGO=sha256
    URL=https://repo.almalinux.org/almalinux/9/cloud/x86_64/images/AlmaLinux-9-GenericCloud-latest.x86_64.qcow2
    SUMS=https://repo.almalinux.org/almalinux/9/cloud/x86_64/images/CHECKSUM ;;
  rocky-9)
    NAME="Rocky Linux 9"; FAMILY=rhel; ALGO=sha256
    URL=https://dl.rockylinux.org/pub/rocky/9/images/x86_64/Rocky-9-GenericCloud-Base.latest.x86_64.qcow2
    SUMS=https://dl.rockylinux.org/pub/rocky/9/images/x86_64/Rocky-9-GenericCloud-Base.latest.x86_64.qcow2.CHECKSUM ;;
  *) die "unknown image $IMAGE (ubuntu-22.04 ubuntu-24.04 debian-12 debian-13 almalinux-9 rocky-9)" ;;
esac

# ── Proxmox helpers ───────────────────────────────────────────────────────────────────────────
vm_exists() { qm config "$1" >/dev/null 2>&1; }
is_inrent_template() {
  local cfg; cfg="$(qm config "$1" 2>/dev/null)" || return 1
  grep -q '^template: 1' <<<"$cfg" && grep -q 'INRENT template' <<<"$cfg"
}
# Waits for a Proxmox task (UPID) and fails when it did not end OK.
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

if [ "$REPLACE" = 1 ]; then
  is_inrent_template "$VMID" || die "VM $VMID is not an INRENT template; refusing to replace it"
  vm_exists "$STAGING" && die "staging VMID $STAGING is in use; pass --staging-vmid"
  BUILD_VMID="$STAGING"
else
  vm_exists "$VMID" && die "VM $VMID already exists (use --replace to rebuild an INRENT template)"
  BUILD_VMID="$VMID"
fi
vm_exists "$BUILD_VMID" && die "VM $BUILD_VMID already exists"

# ── 1. Download and verify ────────────────────────────────────────────────────────────────────
FILE="$(basename "$URL")"
log "Reading $SUMS"
EXPECTED="$(curl -fsSL --proto '=https' "$SUMS" | awk -v f="$FILE" '
  ($1 == "SHA256" || $1 == "SHA512") && $2 == "(" f ")" { print $4; exit }
  $2 == f || $2 == "*" f { print $1; exit }')"
case "$ALGO:${#EXPECTED}" in
  sha256:64 | sha512:128) ;;
  *) die "no $ALGO checksum for $FILE in $SUMS" ;;
esac
log "$ALGO $EXPECTED  $FILE"

STAMP="$(date -u +%Y%m%d%H%M)"
DL="inrent-src-$IMAGE-$STAMP.qcow2"     # the vendor image as downloaded (cloud images are qcow2)
WORK="inrent-tpl-$IMAGE-$STAMP.qcow2"   # the customized copy the template is created from
# pvesm path only resolves the volume name; the file does not need to exist yet.
IMPORT_DIR="$(dirname "$(pvesm path "$IMPORT_STORAGE:import/$DL")")"
DL_PATH="$IMPORT_DIR/$DL"
WORK_PATH="$IMPORT_DIR/$WORK"

# On any exit: remove the image files and the temp dir, and a VM this run created that is not
# needed (see the swap below for when the staging VM is kept).
CREATED_VM=""; SWAPPED=0; DONE=0; FILES=""
cleanup() {
  if [ "$KEEP" = 0 ]; then rm -f "$DL_PATH" "$WORK_PATH"; fi
  if [ -n "$FILES" ]; then rm -rf "$FILES"; fi
  if [ -n "$CREATED_VM" ] && [ "$SWAPPED" = 0 ] && [ "$DONE" = 0 ]; then
    echo "Removing unfinished VM $CREATED_VM" >&2
    qm destroy "$CREATED_VM" --purge 1 || echo "WARN: could not remove VM $CREATED_VM; remove it with: qm destroy $CREATED_VM --purge 1" >&2
  fi
}
trap cleanup EXIT

log "Downloading $URL to $IMPORT_STORAGE:import/$DL (Proxmox verifies the checksum)"
# pvesh runs the task in the foreground and prints its log, then the task id (UPID) last. It exits
# 0 even when the task failed, so the task's own exit status is checked afterwards.
OUT="$(pvesh create "/nodes/$NODE/storage/$IMPORT_STORAGE/download-url" \
  --content import --filename "$DL" --url "$URL" \
  --checksum "$EXPECTED" --checksum-algorithm "$ALGO" --verify-certificates 1 \
  --output-format json | tee /dev/stderr)" || die "download-url failed"
UPID="$(grep -o 'UPID:[^"]*' <<<"$OUT" | tail -n1 || true)"
[ -n "$UPID" ] || die "download-url returned no task id"
wait_task "$UPID"   # the task has already stopped: this reads its exit status

echo "$EXPECTED  $DL_PATH" | "${ALGO}sum" --check --quiet || die "checksum mismatch after download"
log "Checksum verified"
cp --sparse=always "$DL_PATH" "$WORK_PATH"

# ── 2. Customize ──────────────────────────────────────────────────────────────────────────────
FILES="$(mktemp -d)"
# Root logs in with the password INRENT shows once at creation, or with the SSH keys the customer
# picked. Proxmox's cloud-init user-data sets both for root; these make every image accept them.
cat >"$FILES/99-inrent.cfg" <<'EOF'
# INRENT: customers log in as root, with the password shown at creation or their SSH keys.
disable_root: false
ssh_pwauth: true
# Updates are baked into the template and installed daily by unattended upgrades; a full
# upgrade at first boot would only delay the server.
package_update: false
package_upgrade: false
EOF
# The first matching sshd setting wins and sshd_config.d is read first, so 05- comes before the
# distribution's own drop-ins (Ubuntu's 60-cloudimg-settings.conf turns passwords off).
cat >"$FILES/05-inrent.conf" <<'EOF'
# INRENT: root may log in with its password or an SSH key.
PermitRootLogin yes
PasswordAuthentication yes
EOF

CUSTOMIZE=(virt-customize -a "$WORK_PATH" --memsize 2048 --smp 2)
if [ "$FAMILY" = debian ]; then
  cat >"$FILES/20auto-upgrades" <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
  CUSTOMIZE+=(
    --run-command 'export DEBIAN_FRONTEND=noninteractive; apt-get -q update && apt-get -q -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold dist-upgrade && apt-get -q -y install qemu-guest-agent unattended-upgrades && apt-get -q -y autoremove --purge'
    --upload "$FILES/20auto-upgrades:/etc/apt/apt.conf.d/20auto-upgrades"
    --run-command 'systemctl enable qemu-guest-agent unattended-upgrades 2>/dev/null || true'
    --run-command 'apt-get clean; rm -rf /var/lib/apt/lists/*'
  )
else
  CUSTOMIZE+=(
    --run-command 'dnf -y -q upgrade && dnf -y -q install qemu-guest-agent dnf-automatic && (dnf -y -q remove --oldinstallonly || true)'
    # dnf-automatic: security updates only, installed without a reboot.
    --run-command 'sed -i -e "s/^upgrade_type *=.*/upgrade_type = security/" -e "s/^apply_updates *=.*/apply_updates = yes/" /etc/dnf/automatic.conf && systemctl enable dnf-automatic.timer qemu-guest-agent'
    # RHEL's agent only answers an allow-list of commands; "Reset root password" needs
    # guest-set-user-password.
    --run-command 'f=/etc/sysconfig/qemu-ga; if [ -f $f ] && grep -q -- "--allow-rpcs=" $f && ! grep -q "guest-set-user-password" $f; then sed -i "s/--allow-rpcs=/--allow-rpcs=guest-set-user-password,/" $f; fi; if [ -f $f ]; then sed -i -E "s/(--block-rpcs=|BLACKLIST_RPC=)([^\"]*)guest-set-user-password,?/\1\2/" $f; fi'
    --run-command 'dnf clean all; rm -rf /var/cache/dnf/*'
  )
fi
CUSTOMIZE+=(
  --mkdir /etc/cloud/cloud.cfg.d
  --upload "$FILES/99-inrent.cfg:/etc/cloud/cloud.cfg.d/99-inrent.cfg"
  --mkdir /etc/ssh/sshd_config.d
  --upload "$FILES/05-inrent.conf:/etc/ssh/sshd_config.d/05-inrent.conf"
  --run-command 'chmod 644 /etc/cloud/cloud.cfg.d/99-inrent.cfg; chmod 600 /etc/ssh/sshd_config.d/05-inrent.conf; grep -q "^Include /etc/ssh/sshd_config.d/" /etc/ssh/sshd_config || sed -i "1i Include /etc/ssh/sshd_config.d/*.conf" /etc/ssh/sshd_config'
  # Unique clones: cloud-init runs again, a new machine-id and new SSH host keys at first boot.
  # (virt-customize itself writes a random machine-id first, so this comes last.)
  --run-command 'cloud-init clean --logs --machine-id 2>/dev/null || cloud-init clean --logs; rm -f /etc/machine-id /var/lib/systemd/random-seed; : > /etc/machine-id; chmod 444 /etc/machine-id'
  --run-command 'rm -f /etc/ssh/ssh_host_* /root/.bash_history /home/*/.bash_history; rm -rf /tmp/* /var/tmp/* /var/log/journal/*; find /var/log -type f \( -name "*.log" -o -name "*.gz" -o -name "*.[0-9]" \) -delete; find /var/log -type f -exec truncate -s 0 {} +'
)
[ "$FAMILY" = rhel ] && CUSTOMIZE+=(--selinux-relabel)

log "Customizing (updates, guest agent, unattended upgrades, cleanup). This takes several minutes."
"${CUSTOMIZE[@]}"
log "Shrinking the image"
virt-sparsify --in-place "$WORK_PATH"
OS="$(virt-cat -a "$WORK_PATH" /etc/os-release | sed -n 's/^PRETTY_NAME="\(.*\)"$/\1/p')"
log "Built: ${OS:-unknown OS}"

# ── 3. Create the template ────────────────────────────────────────────────────────────────────
DESC="INRENT template: $NAME ($IMAGE, ${OS:-?}), built $(date -u +%Y-%m-%d) from $URL ($ALGO $EXPECTED). Updates baked in, qemu-guest-agent, unattended security upgrades, root login by password or SSH key. Do not start; INRENT clones it."
log "Creating VM $BUILD_VMID"
qm create "$BUILD_VMID" --name "tpl-$IMAGE" --description "$DESC" --tags inrent-template \
  --ostype l26 --cores 1 --memory 1024 --cpu host --scsihw virtio-scsi-single \
  --scsi0 "$STORAGE:0,import-from=$IMPORT_STORAGE:import/$WORK,discard=on,ssd=1" \
  --ide2 "$STORAGE:cloudinit" --boot order=scsi0 \
  --net0 "virtio,bridge=$BRIDGE,firewall=1" --serial0 socket \
  --agent enabled=1,fstrim_cloned_disks=1 \
  --ciuser root --ipconfig0 ip=dhcp --ciupgrade 0
CREATED_VM="$BUILD_VMID"

if [ "$REPLACE" = 1 ]; then
  # Swap: the old template goes, a full copy of the new one takes its VMID. Servers are full
  # clones, so no server depends on the old template. A create that reaches Proxmox in the
  # minute between is retried by INRENT's job queue.
  #
  # A running clone (a customer create) locks the old template, so the script first waits for
  # clones to finish and retries the destroy. If the destroy still fails, or anything fails
  # before it, the old template stays and the staging VM is removed: running the script again
  # works. Once the old template is destroyed the staging VM is never removed automatically: if
  # the copy to $VMID then fails, the staging VM is made a template and holds the new image.
  log "Replacing template $VMID"
  waited=0
  active_clones() {
    local tasks
    tasks="$(pvesh get "/nodes/$NODE/tasks" --source active --typefilter qmclone --vmid "$VMID" \
      --output-format json)" || return 1
    grep -q '"upid"' <<<"$tasks"
  }
  while active_clones; do
    [ "$waited" -lt 1800 ] || die "a clone of template $VMID is still running after 30 minutes; the old template stays"
    [ "$waited" = 0 ] && log "Waiting for running clones of $VMID to finish"
    sleep 10; waited=$((waited + 10))
  done
  destroyed=0
  for attempt in 1 2 3 4 5; do
    if qm destroy "$VMID" --purge 1; then destroyed=1; break; fi
    log "Could not destroy $VMID (attempt $attempt; a clone may have started); retrying"
    sleep 15
  done
  [ "$destroyed" = 1 ] || die "could not destroy template $VMID; the old template stays"
  SWAPPED=1
  keep_staging() {
    qm template "$BUILD_VMID" || true
    die "template $VMID was removed but $1 failed; VM $BUILD_VMID is now the template: map it in Admin -> Cloud VPS -> Images, or free space and clone it to $VMID"
  }
  qm clone "$BUILD_VMID" "$VMID" --name "tpl-$IMAGE" --full 1 --storage "$STORAGE" || keep_staging "the clone"
  qm set "$VMID" --description "$DESC" --tags inrent-template || keep_staging "qm set on $VMID"
  qm template "$VMID" || keep_staging "qm template on $VMID"
  qm destroy "$BUILD_VMID" --purge 1 || echo "WARN: could not remove staging VM $BUILD_VMID; remove it with: qm destroy $BUILD_VMID --purge 1" >&2
  DONE=1
else
  qm template "$VMID"
  DONE=1
fi

log "Done"
echo "RESULT vmid=$VMID image=$IMAGE name=tpl-$IMAGE $ALGO=$EXPECTED source=$URL"

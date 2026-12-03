#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2034 # check() evals single-quoted conditions, which use rc, hash and friends
# Tests for the Cloud VPS template builder (infrastructure/proxmox/build-template.sh) and the
# refresh script (refresh-templates.sh). They run against fake qm, pvesh, pvesm, curl,
# qemu-img and virt-* commands (test/fakes) in a temporary directory: no Proxmox, no network and
# no root needed.
#
#   bash infrastructure/proxmox/test/build-template.test.sh
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
BUILDER="$HERE/../build-template.sh"
REFRESH="$HERE/../refresh-templates.sh"
ORIG_PATH="$PATH"
PASS=0
FAIL=0

ok() { PASS=$((PASS + 1)); printf 'ok    %s\n' "$1"; }
not_ok() {
  FAIL=$((FAIL + 1))
  printf 'FAIL  %s\n' "$1"
  [ -f "$T/out" ] && sed 's/^/      | /' "$T/out" | tail -n 30
}
check() { # check <name> <shell condition>
  if eval "$2"; then ok "$1"; else not_ok "$1"; fi
}

# A fresh fake node. The "vendor image" is a few bytes; its checksum goes into the checksum file
# in the vendor's own format (see sums_for).
setup() {
  T="$(mktemp -d "${TMPDIR:-/tmp}/inrent-tpl-test.XXXXXX")"
  export FAKE_STATE="$T/state"
  mkdir -p "$FAKE_STATE/vm" "$FAKE_STATE/import" "$T/bin"
  for f in "$HERE"/fakes/*; do
    b="$(basename "$f")"
    tr -d '\r' <"$f" >"$T/bin/$b"
    chmod +x "$T/bin/$b"
  done
  printf 'fake cloud image\n' >"$FAKE_STATE/image"
  echo $((10 * 1024 * 1024 * 1024)) >"$FAKE_STATE/size"
  : >"$FAKE_STATE/calls"
  export INRENT_TEMPLATE_LOCK="$T/lock"
  export PATH="$T/bin:$ORIG_PATH"
}
teardown() { PATH="$ORIG_PATH"; rm -rf "$T"; }

# Writes the checksum file for <image> as its vendor publishes it.
sums_for() {
  local image="$1" file sha256 sha512
  sha256="$(sha256sum "$FAKE_STATE/image" | cut -d' ' -f1)"
  sha512="$(sha512sum "$FAKE_STATE/image" | cut -d' ' -f1)"
  case "$image" in
    ubuntu-22.04) file=jammy-server-cloudimg-amd64.img ;;
    ubuntu-24.04) file=noble-server-cloudimg-amd64.img ;;
    debian-12) file=debian-12-genericcloud-amd64.qcow2 ;;
    debian-13) file=debian-13-genericcloud-amd64.qcow2 ;;
    almalinux-9) file=AlmaLinux-9-GenericCloud-latest.x86_64.qcow2 ;;
    rocky-9) file=Rocky-9-GenericCloud-Base.latest.x86_64.qcow2 ;;
  esac
  case "$image" in
    ubuntu-*) # SHA256SUMS: "<hash> *<file>", among other files
      printf '%s *other.img\n%s *%s\n' "$(printf 'x' | sha256sum | cut -d' ' -f1)" "$sha256" "$file" ;;
    debian-*) # SHA512SUMS: "<hash>  <file>"
      printf '%s  other.qcow2\n%s  %s\n' "$(printf 'x' | sha512sum | cut -d' ' -f1)" "$sha512" "$file" ;;
    *) # AlmaLinux CHECKSUM and Rocky .CHECKSUM: BSD style, with comments
      printf '# %s: 600 bytes\nSHA256 (other.qcow2) = %s\nSHA256 (%s) = %s\n' "$file" \
        "$(printf 'x' | sha256sum | cut -d' ' -f1)" "$file" "$sha256" ;;
  esac >"$FAKE_STATE/sums"
  case "$image" in debian-*) echo "$sha512" ;; *) echo "$sha256" ;; esac
}

build() { bash "$BUILDER" "$@" >"$T/out" 2>&1; }
vm_exists() { [ -f "$FAKE_STATE/vm/$1" ]; }
is_template() { grep -q '^template: 1' "$FAKE_STATE/vm/$1" 2>/dev/null; }
import_files() { find "$FAKE_STATE/import" -type f | wc -l | tr -d ' '; }
customized() { grep -qxF -- "$1" "$FAKE_STATE/customize-args"; }

# ── Every image: checksum from the vendor's file, verified, template created ──────────────────
for image in ubuntu-22.04 ubuntu-24.04 debian-12 debian-13 almalinux-9 rocky-9; do
  setup
  hash="$(sums_for "$image")"
  build "$image" 9002
  rc=$?
  check "$image: builds" '[ "$rc" = 0 ]'
  check "$image: the vendor checksum is passed to download-url" \
    'grep -q -- "--checksum $hash" "$FAKE_STATE/calls"'
  check "$image: RESULT line names the checksum" 'grep -q "^RESULT vmid=9002 image=$image .*=$hash" "$T/out"'
  check "$image: VM 9002 is a template named tpl-$image" \
    'is_template 9002 && grep -q "^name: tpl-$image" "$FAKE_STATE/vm/9002"'
  check "$image: the downloaded and customized images are removed" '[ "$(import_files)" = 0 ]'
  check "$image: no first-boot upgrade, serial console, guest agent, cloud-init drive" \
    'grep "^qm create 9002" "$FAKE_STATE/calls" | grep -q -- "--ciupgrade 0" &&
     grep "^qm create 9002" "$FAKE_STATE/calls" | grep -q -- "--serial0 socket" &&
     grep "^qm create 9002" "$FAKE_STATE/calls" | grep -q -- "--agent enabled=1" &&
     grep "^qm create 9002" "$FAKE_STATE/calls" | grep -q -- "--ide2 local-lvm:cloudinit"'
  check "$image: root login and no cloud-init upgrade are baked in" \
    'customized "--upload" && grep -q "99-inrent.cfg:/etc/cloud/cloud.cfg.d/99-inrent.cfg" "$FAKE_STATE/customize-args" &&
     grep -q "05-inrent.conf:/etc/ssh/sshd_config.d/05-inrent.conf" "$FAKE_STATE/customize-args"'
  check "$image: clones are made unique (cloud-init clean, machine-id, SSH host keys)" \
    'grep -q "cloud-init clean --logs --machine-id" "$FAKE_STATE/customize-args" &&
     grep -q "rm -f /etc/ssh/ssh_host_\*" "$FAKE_STATE/customize-args"'
  check "$image: boot configuration checked for the build appliance command line" \
    'grep -q "guestfs_network=" "$FAKE_STATE/customize-args"'
  case "$image" in
    almalinux-9 | rocky-9)
      check "$image: dnf upgrade with the image's kernel command line pinned" \
        'grep -q "^timeout 45m dnf -y -q upgrade" "$FAKE_STATE/run-rhel-update.sh" &&
         grep -q "grubby --info=DEFAULT" "$FAKE_STATE/run-rhel-update.sh" &&
         grep -q "/etc/kernel/cmdline" "$FAKE_STATE/run-rhel-update.sh"'
      check "$image: dnf-automatic security-only" 'grep -q "upgrade_type = security" "$FAKE_STATE/customize-args"'
      check "$image: guest agent allow-list script runs" 'customized "--run" && [ -f "$FAKE_STATE/run-qemu-ga-rpcs.sh" ]'
      check "$image: SELinux labels set by the image's setfiles, last; no relabel at first boot" \
        'customized --no-selinux-relabel &&
         tail -n1 "$FAKE_STATE/customize-args" | grep -q "setfiles -F .* && rm -f /.autorelabel"'
      ;;
    *)
      check "$image: no SELinux relabel" '! grep -q setfiles "$FAKE_STATE/customize-args"'
      check "$image: apt dist-upgrade and unattended-upgrades" \
        'grep -q "NEEDRESTART_SUSPEND=1 .*timeout 45m apt-get .* dist-upgrade" "$FAKE_STATE/customize-args" &&
         grep -q "20auto-upgrades:/etc/apt/apt.conf.d/20auto-upgrades" "$FAKE_STATE/customize-args"'
      ;;
  esac
  teardown
done

# ── RHEL guest agent allow-list (qemu-ga-rpcs.sh, run inside the image) ──────────────────────
# The package's file (verbatim copy of CentOS Stream 9's qemu-ga.sysconfig) carries a commented
# block-list example naming guest-file-open, -read and -close: only the active lines count.
setup
sums_for almalinux-9 >/dev/null
build almalinux-9 9002
QGA="$FAKE_STATE/run-qemu-ga-rpcs.sh"
FIXTURE="$HERE/fixtures/qemu-ga.c9s.sysconfig"
tr -d '\r' <"$FIXTURE" >"$T/qemu-ga"
COMMENT="$(grep -m1 '^# FILTER_RPC_ARGS="--block-rpcs=' "$T/qemu-ga")"
allowed() { grep -E '^FILTER_RPC_ARGS=' "$T/qemu-ga" | grep -o -- '--allow-rpcs=[^"]*' | sed 's/^--allow-rpcs=//' | tr ',' '\n'; }
allows_all() { for r in "$@"; do allowed | grep -qx -- "$r" || return 1; done; }
ORIG_N="$(allowed | wc -l)"
sh "$QGA" "$T/qemu-ga" >"$T/out" 2>&1
rc=$?
check "qemu-ga: the script runs" '[ "$rc" = 0 ] && [ -n "$COMMENT" ]'
check "qemu-ga: guest-file-open, -read and -close allowed" \
  'allows_all guest-file-open guest-file-read guest-file-close guest-set-user-password'
check "qemu-ga: each command allowed once, the rest of the list kept" \
  '[ "$(allowed | grep -cx guest-set-user-password)" = 1 ] && allowed | grep -qx guest-get-load &&
   [ "$(allowed | wc -l)" = "$((ORIG_N + 3))" ]'
check "qemu-ga: the commented example is unchanged" 'grep -qxF -- "$COMMENT" "$T/qemu-ga"'
check "qemu-ga: only the allow-list line changed" \
  '[ "$(tr -d "\r" <"$FIXTURE" | diff - "$T/qemu-ga" | grep -c "^[<>]")" = 2 ]'
cp "$T/qemu-ga" "$T/qemu-ga.once"
sh "$QGA" "$T/qemu-ga" >"$T/out" 2>&1
check "qemu-ga: running it again changes nothing" 'cmp -s "$T/qemu-ga.once" "$T/qemu-ga"'
# An older layout: an active block list, with the commands first, inside and last.
printf '%s\n' '# BLACKLIST_RPC=guest-file-open,guest-file-read' \
  'BLACKLIST_RPC="guest-file-open,guest-exec,guest-file-read,guest-file-write,guest-file-close"' >"$T/qemu-ga"
sh "$QGA" "$T/qemu-ga" >"$T/out" 2>&1
check "qemu-ga: removed from an active block list, the comment kept" \
  '[ "$(sed -n 2p "$T/qemu-ga")" = "BLACKLIST_RPC=\"guest-exec,guest-file-write\"" ] &&
   [ "$(sed -n 1p "$T/qemu-ga")" = "# BLACKLIST_RPC=guest-file-open,guest-file-read" ]'
printf '%s\n' 'FILTER_RPC_ARGS="--block-rpcs=guest-file-close,guest-exec,guest-file-open"' >"$T/qemu-ga"
sh "$QGA" "$T/qemu-ga" >"$T/out" 2>&1
check "qemu-ga: removed from an active --block-rpcs list" \
  '[ "$(cat "$T/qemu-ga")" = "FILTER_RPC_ARGS=\"--block-rpcs=guest-exec\"" ]'
rm -f "$T/qemu-ga"
sh "$QGA" "$T/qemu-ga" >"$T/out" 2>&1
rc=$?
check "qemu-ga: no file, nothing to do" '[ "$rc" = 0 ] && [ ! -e "$T/qemu-ga" ]'
teardown

# ── Disk growth ───────────────────────────────────────────────────────────────────────────────
setup
sums_for ubuntu-22.04 >/dev/null
echo $((2252 * 1024 * 1024)) >"$FAKE_STATE/size" # 2.2 GB, like Ubuntu 22.04's image
build ubuntu-22.04 9002
check "small image: grown to 4 GiB before customizing"   '[ "$(cat "$FAKE_STATE/resized-to" 2>/dev/null)" = 4G ] && grep -q "Growing the image from 2252 MiB to 4 GiB" "$T/out"'
check "small image: root partition and filesystem grown by the first customize step (growpart)"   '[ "$(grep -m1 -A1 -x -- --run-command "$FAKE_STATE/customize-args" | tail -n1 | grep -c "growpart \"\$disk\" \"\$part\"")" = 1 ] &&
   grep -q "xfs_growfs /; else resize2fs" "$FAKE_STATE/customize-args"'
teardown

setup
sums_for rocky-9 >/dev/null # 10 GiB, as the size file says by default
build rocky-9 9007
check "large image: never resized (the size comes from the image, not its child node)"   '[ ! -f "$FAKE_STATE/resized-to" ] && ! grep -q growpart "$FAKE_STATE/customize-args" && ! grep -q Growing "$T/out"'
teardown

# ── Failures leave nothing behind ─────────────────────────────────────────────────────────────
setup
sums_for debian-12 >/dev/null
touch "$FAKE_STATE/corrupt-download"
build debian-12 9004
rc=$?
check "corrupt download: fails" '[ "$rc" != 0 ] && grep -q "checksum mismatch after download" "$T/out"'
check "corrupt download: no VM, no files" '! vm_exists 9004 && [ "$(import_files)" = 0 ]'
teardown

setup
sums_for debian-12 >/dev/null
touch "$FAKE_STATE/download-task-fails"
build debian-12 9004
rc=$?
check "failed download task: fails with its status" '[ "$rc" != 0 ] && grep -q "failed: checksum mismatch" "$T/out"'
teardown

setup
sums_for debian-12 >/dev/null
printf 'abc  something-else.qcow2\n' >"$FAKE_STATE/sums"
build debian-12 9004
rc=$?
check "no checksum for the file: refuses to download" \
  '[ "$rc" != 0 ] && grep -q "no sha512 checksum" "$T/out" && ! grep -q download-url "$FAKE_STATE/calls"'
teardown

setup
sums_for ubuntu-24.04 >/dev/null
touch "$FAKE_STATE/fail-customize"
build ubuntu-24.04 9003
rc=$?
check "customize fails: no VM, files removed" '[ "$rc" != 0 ] && ! vm_exists 9003 && [ "$(import_files)" = 0 ]'
teardown

setup
sums_for ubuntu-24.04 >/dev/null
touch "$FAKE_STATE/fail-create"
build ubuntu-24.04 9003
rc=$?
check "qm create fails: the half-made VM is removed" \
  '[ "$rc" != 0 ] && ! vm_exists 9003 && grep -q "Removing unfinished VM 9003" "$T/out"'
teardown

# ── Overlapping runs never remove another run's VM ────────────────────────────────────────────
# Another run's finished template, or its staging VM: same name as this build's VM.
other_run_vm() { # other_run_vm <dir> <vmid> [template]
  mkdir -p "$FAKE_STATE/$1"
  printf 'name: tpl-ubuntu-24.04\ndescription: INRENT template%%3A other run. Build 20261130000000-1.\n' >"$FAKE_STATE/$1/$2"
  [ -z "${3:-}" ] || echo "template: 1" >>"$FAKE_STATE/$1/$2"
}

setup
sums_for ubuntu-24.04 >/dev/null
touch "$FAKE_STATE/locked"
build ubuntu-24.04 9003
rc=$?
check "another build holds the node's lock: refused before anything is done" \
  '[ "$rc" != 0 ] && grep -q "another build-template.sh is running" "$T/out" &&
   grep -q "^flock -n 9" "$FAKE_STATE/calls" && ! grep -q "download-url" "$FAKE_STATE/calls"'
teardown

setup
sums_for ubuntu-24.04 >/dev/null
other_run_vm appear-customize 9003 template
build ubuntu-24.04 9003
rc=$?
check "VMID taken during the build: fails, the other run's template survives" \
  '[ "$rc" != 0 ] && is_template 9003 && grep -q "other run" "$FAKE_STATE/vm/9003" &&
   ! grep -q "^qm destroy" "$FAKE_STATE/calls" && [ "$(import_files)" = 0 ]'
teardown

setup
sums_for ubuntu-24.04 >/dev/null
other_run_vm appear-create 9003 template
build ubuntu-24.04 9003
rc=$?
check "qm create refused (VMID taken just before): fails, the other run's template survives" \
  '[ "$rc" != 0 ] && grep -q "unable to create VM 9003" "$T/out" && is_template 9003 &&
   grep -q "other run" "$FAKE_STATE/vm/9003" && ! grep -q "^qm destroy" "$FAKE_STATE/calls"'
teardown

setup
sums_for ubuntu-24.04 >/dev/null
printf 'name: tpl-ubuntu-24.04\ndescription: INRENT template%%3A old build\ntemplate: 1\n' >"$FAKE_STATE/vm/9003"
other_run_vm appear-create 10003
build ubuntu-24.04 9003 --replace
rc=$?
check "--replace, staging VMID taken by another run: fails, its staging VM and the old template survive" \
  '[ "$rc" != 0 ] && grep -q "unable to create VM 10003" "$T/out" && grep -q "other run" "$FAKE_STATE/vm/10003" &&
   is_template 9003 && grep -q "old build" "$FAKE_STATE/vm/9003" && ! grep -q "^qm destroy" "$FAKE_STATE/calls"'
teardown

# ── Refusals ──────────────────────────────────────────────────────────────────────────────────
setup
sums_for ubuntu-24.04 >/dev/null
printf 'name: something\ntemplate: 1\n' >"$FAKE_STATE/vm/9003"
build ubuntu-24.04 9003
rc=$?
check "existing VMID without --replace: refused, untouched" \
  '[ "$rc" != 0 ] && grep -q "already exists" "$T/out" && grep -q "^name: something" "$FAKE_STATE/vm/9003"'
build ubuntu-24.04 9003 --replace
rc=$?
check "--replace of a VM that is not an INRENT template: refused, untouched" \
  '[ "$rc" != 0 ] && grep -q "not an INRENT template" "$T/out" && grep -q "^name: something" "$FAKE_STATE/vm/9003" &&
   ! grep -q "download-url" "$FAKE_STATE/calls"'
build ubuntu-24.04 abc
rc=$?
check "VMID must be a number" '[ "$rc" != 0 ] && grep -q "vmid must be a number" "$T/out"'
build fedora-40 9008
rc=$?
check "unknown image: refused" '[ "$rc" != 0 ] && grep -q "unknown image fedora-40" "$T/out"'
teardown

# ── Replace (refresh) ─────────────────────────────────────────────────────────────────────────
setup
sums_for ubuntu-24.04 >/dev/null
printf 'name: tpl-ubuntu-24.04\ndescription: INRENT template%%3A old build\ntemplate: 1\n' >"$FAKE_STATE/vm/9003"
echo 1 >"$FAKE_STATE/active-clones"
echo 1 >"$FAKE_STATE/destroy-fails"
build ubuntu-24.04 9003 --replace
rc=$?
check "--replace: succeeds" '[ "$rc" = 0 ]'
check "--replace: waits for a running clone of the old template" 'grep -q "Waiting for running clones of 9003" "$T/out"'
check "--replace: retries a locked destroy" 'grep -q "Could not destroy 9003 (attempt 1" "$T/out"'
check "--replace: new build at the staging VMID, copied to 9003, staging removed" \
  'grep -q "^qm create 10003" "$FAKE_STATE/calls" && grep -q "^qm clone 10003 9003" "$FAKE_STATE/calls" &&
   is_template 9003 && ! vm_exists 10003 && grep -q "built" "$FAKE_STATE/vm/9003"'
teardown

setup
sums_for ubuntu-24.04 >/dev/null
printf 'name: tpl-ubuntu-24.04\ndescription: INRENT template%%3A old build\ntemplate: 1\n' >"$FAKE_STATE/vm/9003"
touch "$FAKE_STATE/fail-customize"
build ubuntu-24.04 9003 --replace
rc=$?
check "--replace fails before the swap: old template kept" \
  '[ "$rc" != 0 ] && is_template 9003 && grep -q "old build" "$FAKE_STATE/vm/9003" && ! vm_exists 10003'
teardown

setup
sums_for ubuntu-24.04 >/dev/null
printf 'name: tpl-ubuntu-24.04\ndescription: INRENT template%%3A old build\ntemplate: 1\n' >"$FAKE_STATE/vm/9003"
touch "$FAKE_STATE/fail-clone"
build ubuntu-24.04 9003 --replace
rc=$?
check "--replace: copy fails after the destroy: the staging VM stays as the template" \
  '[ "$rc" != 0 ] && ! vm_exists 9003 && is_template 10003 && grep -q "VM 10003 is now the template" "$T/out"'
teardown

# ── refresh-templates.sh ──────────────────────────────────────────────────────────────────────
setup
mkdir -p "$T/r"
cp "$REFRESH" "$T/r/refresh-templates.sh"
# A builder that records its arguments, fails for debian-13, and for rocky-9 fails after having
# removed the template (the case that needs an ALERT).
cat >"$T/r/build-template.sh" <<'EOF'
echo "build $*" >>"$FAKE_STATE/builds"
case "$1" in
  debian-13) exit 1 ;;
  rocky-9) rm -f "$FAKE_STATE/vm/$2"; exit 1 ;;
esac
echo "RESULT vmid=$2 image=$1"
EOF
printf 'name: tpl-ubuntu-24.04\ntemplate: 1\n' >"$FAKE_STATE/vm/9003"
printf 'name: tpl-rocky-9\ntemplate: 1\n' >"$FAKE_STATE/vm/9007"
INRENT_TEMPLATE_LOG_DIR="$T/logs" bash "$T/r/refresh-templates.sh" ubuntu-24.04 ubuntu-22.04 debian-13 debian-12 almalinux-9 rocky-9 >"$T/out" 2>&1
rc=$?
check "refresh: every image named, in order, carrying on after a failure" \
  '[ "$(cut -d" " -f2 "$FAKE_STATE/builds" | tr "\n" " ")" = "ubuntu-24.04 ubuntu-22.04 debian-13 debian-12 almalinux-9 rocky-9 " ]'
check "refresh: --replace only where the template exists" \
  'grep -qx "build ubuntu-24.04 9003 --replace" "$FAKE_STATE/builds" && grep -qx "build ubuntu-22.04 9002" "$FAKE_STATE/builds"'
check "refresh: fails and names the failed images" '[ "$rc" = 1 ] && grep -q "^Failed: debian-13 rocky-9" "$T/out"'
check "refresh: ALERT when a failed refresh removed the template" \
  'grep -q "ALERT: template 9007 (rocky-9) no longer exists" "$T/out" && ! grep -q "ALERT: template 9005" "$T/out"'
check "refresh: results logged" '[ "$(grep -c "^RESULT" "$T/logs"/*.log)" = 4 ]'
: >"$FAKE_STATE/builds"
INRENT_TEMPLATE_LOG_DIR="$T/logs" bash "$T/r/refresh-templates.sh" debian-12 >"$T/out" 2>&1
rc=$?
check "refresh: only the images named" '[ "$rc" = 0 ] && [ "$(cat "$FAKE_STATE/builds")" = "build debian-12 9004" ]'
: >"$FAKE_STATE/builds"
rm -rf "$T/logs"
INRENT_TEMPLATE_LOG_DIR="$T/logs" bash "$T/r/refresh-templates.sh" >"$T/out" 2>&1
check "refresh: by default only the offered images (AlmaLinux and Rocky retired)"   '[ "$(cut -d" " -f2 "$FAKE_STATE/builds" | tr "
" " ")" = "ubuntu-24.04 ubuntu-22.04 debian-13 debian-12 " ]'
teardown

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" = 0 ]

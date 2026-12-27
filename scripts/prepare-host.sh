#!/usr/bin/env bash
# Prepare existing native runtimes; never download, build images or start the
# receiver. .env.local (declarative environment assignments) is the retained host
# configuration. Exported installer values must agree with that file. Direct
# shell/Node process overrides are separate from this installer contract.
# Different existing host configuration is refused, never adopted.
set -euo pipefail
umask 077
SOURCE_ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
mode=${1:---plan}
[[ $# -le 1 && ( $mode == --plan || $mode == --apply ) ]] || { echo 'usage: prepare-host.sh [--plan|--apply]' >&2; exit 2; }
die() { printf 'prepare-host: %s\n' "$*" >&2; exit 1; }

# Isolate file values from inherited settings: an export must not silently
# supply a missing file field that systemd will not retain after installation.
keys=(OCR_DOCKER_BUNDLE OCR_NODE_BINARY OCR_INSTALL_PREFIX OCR_DATA_ROOT OCR_RUNNER)
declare -A inherited=() canonical=()
for key in "${keys[@]}"; do
  if [[ -v $key ]]; then inherited[$key]=${!key}; fi
  unset "$key"
done
[[ -f $SOURCE_ROOT/.env.local ]] || die 'canonical .env.local is required'
command -v python3 >/dev/null || die 'missing native tool: python3'
# Read only bootstrap fields as data. The same file contains App secrets;
# sourcing it would execute shell substitutions in otherwise literal values.
bootstrap=$(python3 - "$SOURCE_ROOT/.env.local" <<'PY'
import pathlib, re, sys
keys = {'OCR_DOCKER_BUNDLE', 'OCR_NODE_BINARY', 'OCR_INSTALL_PREFIX', 'OCR_DATA_ROOT', 'OCR_RUNNER'}
values = {}
for line in pathlib.Path(sys.argv[1]).read_text().splitlines():
    match = re.match(r'^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$', line)
    if not match:
        continue
    key, value = match[1], match[2].strip()
    # Validate all assignments before selecting bootstrap fields: a quoted
    # secret must never turn its following lines into apparent configuration.
    if value.startswith(("'", '"', '`')):
        quote = value[0]
        escaped = False
        closed = False
        for char in value[1:]:
            if escaped:
                escaped = False
            elif char == '\\' and quote != "'":
                escaped = True
            elif char == quote:
                closed = True
                break
        if not closed:
            sys.exit('prepare-host: multiline settings are not supported')
    if (len(value) - len(value.rstrip('\\'))) % 2:
        sys.exit('prepare-host: multiline settings are not supported')
    if key not in keys:
        continue
    if key in values:
        sys.exit('prepare-host: duplicate bootstrap setting')
    if value.startswith(("'", '"')):
        quote = value[0]
        end = value.find(quote, 1)
        if end < 0 or value[end + 1:].strip():
            sys.exit('prepare-host: invalid bootstrap setting')
        value = value[1:end]
    # Inline comments differ between Node and systemd: admit only their
    # strict common literal grammar rather than normalizing a different value.
    if not re.fullmatch(r'[A-Za-z0-9_./-]*', value):
        sys.exit('prepare-host: invalid bootstrap setting')
    values[key] = value
for key, value in values.items():
    print(f'{key}={value}')
PY
) || exit 1
while IFS='=' read -r key value; do
  [[ -n $key ]] || continue
  canonical[$key]=$value
  printf -v "$key" '%s' "$value"
done <<< "$bootstrap"
for key in "${!inherited[@]}"; do
  [[ -v canonical[$key] && ${inherited[$key]} == "${canonical[$key]}" ]] || die "conflicting inherited $key; set it in .env.local or unset the override"
done
for key in OCR_DOCKER_BUNDLE OCR_NODE_BINARY OCR_DATA_ROOT; do
  [[ -v canonical[$key] && -n ${canonical[$key]} ]] || die "missing $key in .env.local"
done
OCR_INSTALL_PREFIX=${OCR_INSTALL_PREFIX:-/opt/ocr-bridge}
[[ ${OCR_RUNNER:-docker} == docker ]] || die 'local service requires OCR_RUNNER=docker in private configuration'
for value in "$SOURCE_ROOT" "$OCR_DOCKER_BUNDLE" "$OCR_NODE_BINARY" "$OCR_INSTALL_PREFIX" "$OCR_DATA_ROOT"; do
  [[ $value =~ ^/[A-Za-z0-9_./-]+$ && $value != *'/../'* && $value != */.. && $value != / ]] || die 'absolute paths without whitespace or traversal required'
done
[[ $mode != --apply || $EUID == 0 ]] || die '--apply requires root'
for cmd in python3 findmnt systemctl sha256sum cmp install getent ps; do command -v "$cmd" >/dev/null || die "missing native tool: $cmd"; done
for file in docker dockerd containerd containerd-shim-runc-v2 runc; do
  [[ -x $OCR_DOCKER_BUNDLE/bin/$file ]] || die "missing bundled executable: $file"
done
for file in docker.service containerd.service docker.socket; do
  [[ -s $OCR_DOCKER_BUNDLE/units/$file ]] || die "missing bundled unit: $file"
done
[[ -x $OCR_NODE_BINARY && -f $SOURCE_ROOT/src/receiver.mjs && -f $SOURCE_ROOT/.env.local ]] || die 'Node, receiver or private environment missing'
[[ ! -L $OCR_INSTALL_PREFIX ]] || die 'install prefix must not be a symlink'
[[ ! -e /etc/docker/daemon.json && ! -e /etc/containerd/config.toml ]] || die 'existing unrelated daemon configuration requires operator reconciliation'
[[ $(findmnt -no FSTYPE --target "$SOURCE_ROOT") =~ ^nfs4?$ ]] || die 'source must be on live NFS'
[[ -d $OCR_DATA_ROOT && $(findmnt -no FSTYPE --target "$OCR_DATA_ROOT") =~ ^nfs4?$ ]] || die 'data root must already exist on live NFS'
[[ $(findmnt -no SOURCE --target "$SOURCE_ROOT") == "$(findmnt -no SOURCE --target "$OCR_DATA_ROOT")" ]] || die 'source and data NFS identity mismatch'
mount_options=$(findmnt -no OPTIONS --target "$OCR_DATA_ROOT")
[[ ,$mount_options, != *,nolock,* && ,$mount_options, != *,local_lock=all,* && ,$mount_options, != *,local_lock=flock,* ]] || die 'NFS remote locking is required'
[[ -e /sys/fs/cgroup/cgroup.controllers ]] || die 'unified cgroups required'
for controller in cpu memory pids; do
  [[ " $(cat /sys/fs/cgroup/cgroup.controllers) " == *" $controller "* ]] || die "missing cgroup controller: $controller"
done

# Inspect the nearest existing parent without creating a directory. Btrfs has
# dynamically allocated inodes (zero reported total), so only finite inode
# pools are checked. /run has a measured preparation budget below 128 MiB.
python3 - "$SOURCE_ROOT" "$OCR_DATA_ROOT" "$OCR_INSTALL_PREFIX" <<'PY'
import os, pathlib, subprocess, sys
for value in sys.argv[1:]:
    path = pathlib.Path(value)
    while not path.exists():
        path = path.parent
    stat = os.statvfs(path)
    free = stat.f_bavail * stat.f_frsize
    if free < 10 * 1024**3 or stat.f_bavail < stat.f_blocks * .05:
        sys.exit('prepare-host: insufficient capacity before writes')
    if stat.f_files and (stat.f_favail < 1024 or stat.f_favail < stat.f_files * .05):
        sys.exit('prepare-host: insufficient free inodes')
prefix = pathlib.Path(sys.argv[3])
while not prefix.exists():
    prefix = prefix.parent
kind = subprocess.check_output(['findmnt', '-no', 'FSTYPE', '--target', str(prefix)], text=True).strip()
if kind in ('nfs', 'nfs4', 'overlay', 'tmpfs'):
    sys.exit('prepare-host: runtime/image storage requires a local persistent filesystem')
stat = os.statvfs('/run')
if stat.f_bavail * stat.f_frsize < 256 * 1024**2:
    sys.exit('prepare-host: insufficient bounded runtime scratch space')
PY
node_version=$("$OCR_NODE_BINARY" --version)
[[ $node_version =~ ^v(2[4-9]|[3-9][0-9])\. ]] || die 'qualified Node 24 or newer required'
"$OCR_DOCKER_BUNDLE/bin/docker" --version
"$OCR_DOCKER_BUNDLE/bin/containerd" --version
printf 'Qualified existing Node %s; NFS, capacity and cgroup preflight passed.\n' "$node_version"

# Plan and apply share rendering and conflict checks; plan writes no host files.
export PREP_SOURCE_ROOT=$SOURCE_ROOT PREP_DOCKER_BUNDLE=$OCR_DOCKER_BUNDLE
export PREP_INSTALL_PREFIX=$OCR_INSTALL_PREFIX PREP_DATA_ROOT=$OCR_DATA_ROOT
render() {
  python3 - "$1" <<'PY'
import os, pathlib, sys
name = sys.argv[1]
if name == 'daemon.json':
    import json
    print(json.dumps({'data-root': os.environ['PREP_INSTALL_PREFIX'] + '/docker',
        'log-driver': 'none', 'bridge': 'none', 'iptables': False, 'ip6tables': False,
        'ip-forward': False, 'ip-masq': False}, indent=2))
else:
    text = (pathlib.Path(os.environ['PREP_SOURCE_ROOT']) / 'deploy/systemd' / name).read_text()
    for key in ('SOURCE_ROOT', 'DOCKER_BUNDLE', 'INSTALL_PREFIX', 'DATA_ROOT'):
        text = text.replace('@' + key + '@', os.environ['PREP_' + key])
    if '@' in text:
        sys.exit('prepare-host: unresolved systemd template')
    print(text, end='')
PY
}
declare -A files=(
  [docker.service]="$OCR_DOCKER_BUNDLE/units/docker.service"
  [containerd.service]="$OCR_DOCKER_BUNDLE/units/containerd.service"
  [docker.socket]="$OCR_DOCKER_BUNDLE/units/docker.socket"
)
previous_receiver=''
for unit in docker.service containerd.service docker.socket gitreview.service; do
  fragment=$(systemctl show "$unit" -p FragmentPath --value 2>/dev/null || true)
  [[ ! $fragment || $fragment == /etc/systemd/system/"$unit" ]] || die "unmanaged installed unit: $unit"
  if [[ $unit == gitreview.service ]]; then
    desired=$(render "$unit")
  else desired=$(cat "${files[$unit]}"); fi
  if [[ -e /etc/systemd/system/$unit ]]; then
    [[ ! -L /etc/systemd/system/$unit ]] || die "symlinked unit: $unit"
    actual=$(cat "/etc/systemd/system/$unit")
    if [[ $actual != "$desired" ]]; then
      previous=${desired//$'\nKillMode=mixed'/}
      legacy=${previous//$'\nEnvironment=OCR_RUNNER=docker'/}
      [[ $unit == gitreview.service && ( $actual == "$previous" || $actual == "$legacy" ) ]] || die "different existing unit: $unit"
      previous_receiver=$actual
    fi
  fi
  drops=$(systemctl show "$unit" -p DropInPaths --value 2>/dev/null || true)
  if [[ $unit == docker.service || $unit == containerd.service ]]; then
    [[ ! $drops || $drops == /etc/systemd/system/"$unit".d/ocr-runtime.conf ]] || die "unmanaged unit overrides: $unit"
  else [[ ! $drops ]] || die "unmanaged unit overrides: $unit"; fi
done
targets=(/etc/systemd/system/docker.service.d/ocr-runtime.conf /etc/systemd/system/containerd.service.d/ocr-runtime.conf "$OCR_INSTALL_PREFIX/daemon.json")
templates=(docker-runtime.conf containerd-runtime.conf daemon.json)
for i in "${!targets[@]}"; do
  if [[ -e ${targets[$i]} ]]; then
    [[ ! -L ${targets[$i]} && $(cat "${targets[$i]}") == "$(render "${templates[$i]}")" ]] || die 'different existing runtime configuration'
  fi
done
if [[ -e $OCR_INSTALL_PREFIX/node ]]; then
  [[ ! -L $OCR_INSTALL_PREFIX/node ]] && cmp -s "$OCR_NODE_BINARY" "$OCR_INSTALL_PREFIX/node" || die 'different existing owned Node binary'
fi
for daemon in dockerd containerd; do
  unit=$daemon; [[ $daemon != dockerd ]] || unit=docker
  if [[ $(ps -C "$daemon" -o pid=) && ! $(systemctl show "$unit" -p FragmentPath --value 2>/dev/null) ]]; then die 'unmanaged running container daemon'; fi
done
[[ $mode == --apply ]] || { echo 'Plan passed: install existing runtimes and canonical units; leave GitReview disabled.'; exit 0; }

# Only the two exact predecessor receiver templates may be upgraded.
# Recheck the admitted preimage and back it up before replacement.
put() {
  local target=$1 mode=$2
  local value
  value=$(cat)
  if [[ -e $target ]]; then
    [[ ! -L $target ]] || die 'installed target became a symlink'
    if [[ $(cat "$target") == "$value" ]]; then return; fi
    [[ $target == /etc/systemd/system/gitreview.service && -n $previous_receiver && $(cat "$target") == "$previous_receiver" ]] || die 'installed target changed after preflight'
    local backup="$OCR_INSTALL_PREFIX/backups/$(date -u +%Y%m%dT%H%M%SZ)-$$"
    install -d -m 0700 "$backup"
    cp -p "$target" "$backup/gitreview.service"
    cmp -s "$target" "$backup/gitreview.service" || die 'receiver preimage verification failed'
  fi
  install -d -m 0755 "$(dirname "$target")"
  local temp
  temp=$(mktemp "$target.XXXXXX")
  printf '%s\n' "$value" > "$temp"
  chmod "$mode" "$temp"
  mv -T "$temp" "$target"
  [[ -s $target ]] || die 'installed file is empty'
}
install -d -m 0755 "$OCR_INSTALL_PREFIX"
if [[ ! -e $OCR_INSTALL_PREFIX/node ]]; then
  install -m 0755 "$OCR_NODE_BINARY" "$OCR_INSTALL_PREFIX/node.new"
  cmp -s "$OCR_NODE_BINARY" "$OCR_INSTALL_PREFIX/node.new" || die 'Node copy byte verification failed'
  mv -T "$OCR_INSTALL_PREFIX/node.new" "$OCR_INSTALL_PREFIX/node"
fi
cmp -s "$OCR_NODE_BINARY" "$OCR_INSTALL_PREFIX/node" || die 'owned Node changed'
sha256sum "$OCR_INSTALL_PREFIX/node"
for unit in "${!files[@]}"; do put /etc/systemd/system/"$unit" 0644 < "${files[$unit]}"; done
for i in "${!targets[@]}"; do render "${templates[$i]}" | put "${targets[$i]}" 0644; done
render gitreview.service | put /etc/systemd/system/gitreview.service 0644
getent group docker >/dev/null || groupadd --system docker
systemctl daemon-reload
systemctl disable gitreview.service
for unit in containerd.service docker.socket docker.service; do
  if ! systemctl is-active --quiet "$unit"; then
    systemctl enable "$unit"
    systemctl start "$unit"
  fi
done
systemctl is-active containerd.service docker.socket docker.service
"$OCR_DOCKER_BUNDLE/bin/docker" info --format 'Server={{.ServerVersion}} Containers={{.Containers}} Running={{.ContainersRunning}} Root={{.DockerRootDir}} Log={{.LoggingDriver}} Cgroup={{.CgroupDriver}}/{{.CgroupVersion}} MemoryLimit={{.MemoryLimit}} PidsLimit={{.PidsLimit}}'
"$OCR_INSTALL_PREFIX/node" --version
echo 'Runtime prepared. GitReview remains disabled; application/image qualification is separate.'

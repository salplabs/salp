#!/usr/bin/env bash
# Salp BDS runner: executes bedrock_server from the instance directory the
# host shares as `salp-share`. Console input arrives by appending to
# .salp/stdin; output is appended to .salp/server.log. Two console lines end
# the server: `stop` powers the guest off, `salp-restart` starts it again.
set -u

share=/mnt/salp-share
state="$share/.salp"
mkdir -p "$share" /mnt/salp-rosetta
mountpoint -q "$share" || mount -t virtiofs salp-share "$share"
mkdir -p "$state"
exec >>"$state/runner.log" 2>&1
echo "runner: started $(date --iso-8601=seconds) on $(uname -m)"

if [[ $(uname -m) == aarch64 ]]; then
  mountpoint -q /mnt/salp-rosetta || mount -t virtiofs rosetta /mnt/salp-rosetta
  mountpoint -q /proc/sys/fs/binfmt_misc || mount -t binfmt_misc binfmt_misc /proc/sys/fs/binfmt_misc
  if [[ ! -e /proc/sys/fs/binfmt_misc/rosetta ]]; then
    printf '%s' ':rosetta:M::\x7fELF\x02\x01\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x02\x00\x3e\x00:\xff\xff\xff\xff\xff\xfe\xfe\x00\xff\xff\xff\xff\xff\xff\xff\xff\xfe\xff\xff\xff:/mnt/salp-rosetta/rosetta:CF' \
      >/proc/sys/fs/binfmt_misc/register
  fi
fi

for _ in $(seq 1 60); do
  address=$(hostname -I | awk '{print $1}')
  [[ -n $address ]] && break
  sleep 0.5
done
printf '%s\n' "${address:-}" >"$state/guest-ip.tmp" && mv -f "$state/guest-ip.tmp" "$state/guest-ip"
echo "runner: guest address ${address:-unknown}"

cd "$share" || exit 1
touch "$state/stdin"
restart=salp-restart
console_dir=$(mktemp -d /run/salp-stdin.XXXXXXXX)
mkfifo "$console_dir/console" "$console_dir/server"
# One reader from the start, so a line sent while no server runs waits for the
# next one, and `stop` and restart requests stay in order.
tail -n +1 -F "$state/stdin" >"$console_dir/console" 2>/dev/null &
tail_pid=$!
exec 3<"$console_dir/console"

queue=()
partial=
# Queue the next console line; fails when none comes within a second.
read_line() {
  local part=
  if IFS= read -r -t 1 -u 3 part; then
    queue+=("$partial$part")
    partial=
  else
    partial+=$part
    return 1
  fi
}

while true; do
  echo "runner: starting bedrock_server"
  # Open for both ways, so neither side waits for the other or ends with it.
  exec 4<>"$console_dir/server"
  LD_LIBRARY_PATH=. ./bedrock_server <"$console_dir/server" >>"$state/server.log" 2>&1 3<&- 4>&- &
  server=$!
  request=
  while [[ -z $request ]] && kill -0 "$server" 2>/dev/null; do
    if ((${#queue[@]} == 0)); then
      read_line || true
      continue
    fi
    line=${queue[0]}
    queue=(${queue[@]+"${queue[@]:1}"})
    if [[ $line == stop || $line == "$restart" ]]; then
      request=$line
      line=stop
    fi
    printf '%s\n' "$line" >&4
  done
  wait "$server"
  status=$?
  exec 4>&-
  echo "runner: bedrock_server exited with $status"
  printf '%s\n' "$status" >"$state/exit-code"
  [[ $request == stop ]] && break
  # The host may have asked for more meanwhile. Stopping wins over restarting,
  # and other commands wait for the next server.
  while read_line; do :; done
  waiting=(${queue[@]+"${queue[@]}"})
  queue=()
  for line in ${waiting[@]+"${waiting[@]}"}; do
    case $line in
      stop) request=stop ;;
      "$restart") request=${request:-$restart} ;;
      *) queue+=("$line") ;;
    esac
  done
  [[ $request == "$restart" ]] || break
done
kill "$tail_pid" 2>/dev/null || true
rm -rf "$console_dir"
sync
systemctl poweroff

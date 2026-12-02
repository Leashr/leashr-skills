# Leashr statusline, sourced by the statusLine command in POSIX sh (sh on macOS and Linux, Git Bash on Windows).
# When the session's cost has not changed since the last run and no cap, kill switch or other session changed, the
# last line is printed again without starting Node: the cache file is only rewritten, and its time is the heartbeat
# the spending cap reads (cap.js readStates). Anything else, or anything unexpected, runs cap.js statusline.
lsh_dir="$CLAUDE_PROJECT_DIR/.leashr"
lsh_in=
while IFS= read -r lsh_l; do lsh_in="$lsh_in$lsh_l"; done
lsh_in="$lsh_in$lsh_l"
lsh_node() { printf '%s\n' "$lsh_in" | node "$lsh_dir/bin/cap.js" statusline; }
if ! command -v node >/dev/null 2>&1; then
  printf 'leashr inactive: Node.js not found'
  exit 0
fi
lsh_s=${lsh_in#*\"session_id\":}
lsh_c=${lsh_in#*\"total_cost_usd\":}
if [ "$lsh_s" = "$lsh_in" ] || [ "$lsh_c" = "$lsh_in" ] || [ -f "$lsh_dir/statusline-chain.json" ]; then
  lsh_node
  exit
fi
lsh_s=${lsh_s#*\"}
lsh_s=${lsh_s%%\"*}
lsh_c=${lsh_c#"${lsh_c%%[! ]*}"}
lsh_c=${lsh_c%%[ ,\}]*}
case $lsh_s in
  '' | *[!A-Za-z0-9_-]*) lsh_node; exit ;;
esac
lsh_cache="$lsh_dir/state/sessions/$lsh_s.line"
lsh_key=
lsh_line=
if [ -f "$lsh_cache" ]; then
  { IFS= read -r lsh_key; IFS= read -r lsh_line; } < "$lsh_cache"
fi
if [ -z "$lsh_line" ] || [ "$lsh_key" != "$lsh_s $lsh_c" ]; then
  lsh_node
  exit
fi
# Some shells compare times to the second (Git Bash): a cap or kill switch file from the same second as the cache
# counts as newer, so its change is never missed. Another session's state counts only when strictly newer.
for lsh_f in "$lsh_dir/cap.json" "$lsh_dir/kill.json"; do
  if [ -f "$lsh_f" ] && ! [ "$lsh_cache" -nt "$lsh_f" ]; then
    lsh_node
    exit
  fi
done
for lsh_f in "$lsh_dir"/state/sessions/*.json; do
  if [ "$lsh_f" != "$lsh_dir/state/sessions/$lsh_s.json" ] && [ "$lsh_f" -nt "$lsh_cache" ]; then
    lsh_node
    exit
  fi
done
printf '%s\n%s\n' "$lsh_key" "$lsh_line" > "$lsh_cache"
printf '%s' "$lsh_line"

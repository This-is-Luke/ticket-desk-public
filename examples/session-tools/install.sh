#!/bin/sh
# Installs session tools for one project. Safe to run again: it replaces what it installed.
#
#   examples/session-tools/install.sh PROJECT TOOL [TOOL...]      TOOL is linear, jira or fetch
#
# It copies the programs into the desk's config folder (which no session may read), writes one
# two-line launcher per tool into a neutral folder, and prints what to add to projects.json and
# to the project's CLAUDE.md. It changes neither of those files: that part is yours.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
home=$(cd "$HOME" && pwd)
impl="$home/.config/ticket-desk/tools/_impl"
launchers="$home/.local/share/ticket-desk-tools"

[ $# -ge 2 ] || { echo "usage: $0 PROJECT TOOL [TOOL...]   (TOOL: linear, jira, fetch)" >&2; exit 2; }
project=$1; shift
case $project in
  [a-z]*) ;;
  *) echo "refused: a project id starts with a lower-case letter" >&2; exit 2;;
esac
case $project in
  *[!a-z0-9-]*) echo "refused: a project id is lower-case letters, digits and hyphens" >&2; exit 2;;
esac
for tool in "$@"; do
  case $tool in
    linear|jira|fetch) ;;
    *) echo "refused: no tool called $tool (there is linear, jira and fetch)" >&2; exit 2;;
  esac
done

mkdir -p "$impl" "$launchers/$project"
chmod 700 "$home/.config/ticket-desk/tools" "$impl" "$launchers/$project"
for file in common linear jira fetch; do
  install -m 600 "$here/_impl/$file.py" "$impl/$file.py"
done

for tool in "$@"; do
  target="$launchers/$project/$tool"
  rm -f "$target"
  printf '#!/bin/sh\nexec /usr/bin/python3 -I %s/%s.py %s "$@"\n' "$impl" "$tool" "$project" > "$target"
  chmod 500 "$target"
  if [ "$tool" = fetch ]; then
    hosts="$home/.config/ticket-desk/tools/fetch-hosts.json"
    [ -f "$hosts" ] || { printf '{}\n' > "$hosts"; chmod 600 "$hosts"; }
    /usr/bin/python3 -I - "$hosts" "$project" <<'PY'
import json, sys
path, project = sys.argv[1], sys.argv[2]
with open(path) as handle:
    data = json.load(handle)
if project not in data:
    data[project] = {'maxMegabytes': 500, 'hosts': []}
    with open(path, 'w') as handle:
        json.dump(data, handle, indent=2)
        handle.write('\n')
    print(f'fetch: {project} has no approved sites yet; add them to {path}')
PY
  fi
done

echo
echo "Installed for $project: $*"
echo
echo "1. Add to the project in ~/.config/ticket-desk/projects.json, then restart the desk:"
echo
echo '   "allow": ['
sep=''
for tool in "$@"; do
  printf '%s     "Bash(%s/%s/%s:*)"' "$sep" "$launchers" "$project" "$tool"
  sep=',
'
done
echo
echo '   ]'
echo
echo "2. Tell the sessions. Add to the project's CLAUDE.md (the project needs \"trustInstructions\": true):"
echo
for tool in "$@"; do
  echo "   - \`$launchers/$project/$tool\` (run it with --help)"
done

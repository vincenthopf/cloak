#!/usr/bin/env bash
set -euo pipefail

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
unit_dir="${HOME}/.config/systemd/user"
bin_dir="${HOME}/.local/bin"
node_bin="$(command -v node)"

mkdir -p "${unit_dir}" "${bin_dir}"

sed \
  -e "s|^WorkingDirectory=.*|WorkingDirectory=${repo_dir}|" \
  -e "s|^ExecStart=.*|ExecStart=${node_bin} packages/server/src/main.ts|" \
  "${repo_dir}/deploy/cloakd.service" > "${unit_dir}/cloakd.service"

if [ -x "${repo_dir}/packages/cli/dist/cloak" ]; then
  ln -sfn "${repo_dir}/packages/cli/dist/cloak" "${bin_dir}/cloak"
fi

systemctl --user daemon-reload
systemctl --user enable --now cloakd.service
systemctl --user status --no-pager cloakd.service

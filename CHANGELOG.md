# Changelog

Format based on [Keep a Changelog](https://keepachangelog.com/), versions follow [Semantic Versioning](https://semver.org/).

## [0.1.0] - unreleased

First npm package.

### Added
- `leashr` command: `leashr init`, `leashr uninstall`, `--help`, `--version`. `leashr init` installs Leashr in the current directory (or `--target`), `--dry-run` writes nothing. `leashr uninstall` removes only what `init` added (same `--target`, `--dry-run`, `--purge-audit` and exit codes as `skills/lsh-init/scripts/uninstall.js`; exit 3 on CONFLICT) and keeps the audit journal unless `--purge-audit`.
- The eighteen public skills (`lsh-advisor`, `lsh-agents`, `lsh-audit`, `lsh-cap`, `lsh-context`, `lsh-cost`, `lsh-init`, `lsh-learn`, `lsh-mission`, `lsh-pr`, `lsh-prd`, `lsh-prove`, `lsh-quota`, `lsh-review`, `lsh-rules`, `lsh-ship`, `lsh-status`, `lsh-sync`). Private skills and the `lsh-rules` diagnostic tools (`tools/capture-payload.js`, `tools/mcp-probe-server.js`) are not shipped.
- Release workflow on `v*` tags (tests, then `npm publish --provenance`), shipped in the public repository only.

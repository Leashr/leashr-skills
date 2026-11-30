# Update an installed project: `--update-runtime`

Detail of the update shown in `SKILL.md`.

By default an installed runtime file that differs from this skill version is a CONFLICT and is never overwritten. `--update-runtime --target <project root>` brings `.leashr/bin/` up to date instead, with `--dry-run` showing the diff of every file first:

- a file identical to this skill version: `unchanged`;
- a file that is a version Leashr shipped earlier (its SHA-256, line endings ignored, is listed in `scripts/runtime-hashes.json`): `update`, replaced;
- a missing file: `write`;
- any other file (modified by the user, or from an unknown version): CONFLICT, not replaced. `--force` replaces it anyway and keeps the old content next to it as `<file>.user-backup`.

It only touches the six files of `.leashr/bin/` (and their `.user-backup`), never settings, hooks, `rules.json`, `cap.json` or `.mission/`; project scope only; a `bin` folder that is a link leaving the target stops the run. Idempotent. Exit codes as above (3 on CONFLICT). It then compares `.leashr/rules.json` (yours, never edited here) with the bundled defaults and prints one line per default rule that is `missing`, `outdated` (an older Leashr version of that rule) or `modified` (differs from every Leashr version: yours), followed by the `lsh-rules` command to preview the merge (`rules.js merge-defaults --rules <file> --dry-run`) and to apply it (`--write`, which keeps your own and modified rules and writes a backup). Update the runtime first: the merge refuses rules that the installed hook cannot read. Run the normal init afterwards to add hooks a newer version needs.

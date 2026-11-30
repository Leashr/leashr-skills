# User scope

Detail of `--scope user` shown in `SKILL.md`.

Merges into `<target>/settings.json` `env`: `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `OTEL_METRICS_EXPORTER=otlp`, `OTEL_LOGS_EXPORTER=otlp`, `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`, `OTEL_EXPORTER_OTLP_ENDPOINT=<endpoint>`, `OTEL_METRIC_EXPORT_INTERVAL=10000`, `OTEL_LOGS_EXPORT_INTERVAL=5000`. A key already set to another value is a CONFLICT and is kept. `OTEL_RESOURCE_ATTRIBUTES` is never written here (missions belong to `lsh-mission`).

Why a separate scope: Claude Code ignores the telemetry switches in project settings (observed on 2.1.310: no export at all), so they must live in user settings or in the shell. The real user config (`~/.claude`) is the user's: ask before targeting it, and show the dry run.

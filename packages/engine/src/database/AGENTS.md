# PostgreSQL

- Scope pools to the caller's lifecycle and accept explicit redacted connection settings.
- Fold router schema changes into the baseline and change its identity when the stored shape changes. Reject superseded baselines without migration or backfill.
- Verify fresh installation, repeat startup, and rejection of incompatible databases. Document rollout requirements in release notes.
- Finish baseline installation before pg-boss initialization and readiness. Keep pg-boss tables and migration history under queue ownership. Never initialize the database at module import.

# Evidence and timeline hotfix source sync

This change records the verified hotfix deployed on 2026-11-29 at 20:41
Asia/Shanghai. It does not deploy or restart the service.

## Changes

- Preserve reported signed IOB values and distinguish contact/upload time from
  field sampling time.
- Preserve original operation timestamps and requested parameters; receipt
  queries do not renew commands or prove current delivery.
- Summarize available Nightscout treatment records by event type, excluding
  conflicting identities and separating calculator records from boluses.
- Expose nominal temporary-basal intervals without asserting current pump state.
- Identify pending forecast horizons and shared observations, and expose the
  actual scheduler state after merged extra checks.
- Document NS/AAPS field semantics and captured simulation-input provenance.

## Source and deployment boundaries

The six changed JavaScript modules and two scheduled-goal Skill files match
the deployed hotfix manifest byte for byte. The rebuilt shared bundle matches
the deployed bundle after normalizing dependency path labels and excluding an
unused `createNativeHarnessActions` export. Generated bundles are not tracked.

The existing unresolved-bolus guard remains enabled. Local drafts for disabling
that guard and cloning agents in the console are not part of this change.
Existing repository console fixes and fail-closed relay configuration defaults
are retained instead of replacing them with older deployment files.

Private configuration, credentials, patient observations, command-level
monitoring records and model transcripts are not included. The compact current
deployment guide is `CURRENT-SERVER-HANDOFF-20261129.md`; detailed monitoring
records remain in restricted local and server storage.

## Verification

- `npm --prefix harness test`: 51 tests passed, zero failures or skips.
- Eight source/Skill hashes matched the deployed manifest.
- Shared bundle comparison passed with only the differences described above.
- `git diff --check` passed.

Tests use synthetic fixtures and mocked/local services, not production
credentials or hardware.

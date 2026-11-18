# Repository Guidelines

## Project Structure

`harness/src/goal-service.mjs` owns scheduling and decision execution. The
console API and real-time stream live in `harness/src/goal-console*.mjs`;
static UI assets are in `harness/goal-console/`. Keep the reusable TypeScript
workflow in `harness/src/shared/` and the Node platform adapter separate.
`harness/skill-source/` is a Git submodule: update it explicitly rather than
copying its generated runtime. User-level systemd units live in `harness/deploy/`.

## Build and Test

Run `git submodule update --init --recursive`, `npm --prefix harness ci`,
and `npm --prefix harness run setup:skill` before the first test run. Use
`npm --prefix harness test` to build the shared bundle and run all Node tests,
or `npm --prefix harness run build:goal` to rebuild only that bundle. After
setting up the private access key, `npm --prefix harness run start:console`
serves the loopback console on port 18449.

## Coding and Review

Use ESM for server modules, two-space indentation, and descriptive camelCase
identifiers. Name test files `*.test.mjs` and use Node's built-in test runner.
Add focused cases for scheduler changes, credential transitions, and console
controls. Use synthetic fixtures or local mock services; tests must not use
production credentials or real hardware. Write a short imperative commit
subject. In a pull request, describe behavior changes, list the checks run,
and include screenshots for visible UI changes.

## Safety and Configuration

Keep `private/`, secrets, transcripts, patient data, and generated assets out
of Git. Deploy with `systemctl --user`, not system-wide units. Relay writes
must fail closed unless an exact URL/device binding has been independently
verified as record-only and registered by the operator. Never equate a relay
acknowledgment with device execution or retry an operation with an uncertain
outcome.

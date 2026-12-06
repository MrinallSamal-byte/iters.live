# Android app — troubleshooting guide

> December 2026 documentation note #043 for **ITERs.live**, dated 2026-12-06.
> Part of the December 2026 documentation improvement series (docs-only; no code changes).

## Overview

This note collects the practical troubleshooting guide for the android app area of
ITERs.live. The primary file for this area is `android-app/app/src/main/java/edu/iter/eduhub/MainActivity.kt`; start there, then follow
its imports/exports to the surrounding modules listed under "Related files".

Keeping this information in the repository (rather than in chat or a ticket)
means a new contributor can work through it without asking for tribal knowledge.

## What to check

- List the most common failure symptom seen for this area.
- Give the first diagnostic check to run before changing any code.
- Separate configuration problems from code problems in the steps below.
- Record a known-good state to compare against when debugging.
- End with the escalation path if the first checks do not resolve it.

## Related files

- `android-app/app/src/main/java/edu/iter/eduhub/MainActivity.kt` — primary implementation for this area
- `README.md` — project overview, setup, and scripts
- `CHANGELOG.md` — what changed, per release/PR series
- `docs/dec-2026-notes/` — the rest of this December 2026 documentation series

## Suggested follow-ups

- If any step above no longer matches the code, open a small docs PR to correct it.
- If a check fails repeatedly, convert it into an automated test or CI check.
- Link this note from any runbook or issue that touches this area.

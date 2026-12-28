# 2. A company is a folder of data files

Date: 2026-12-28. Plan approved by Anas.

## Context

Acme was 347 lines of code. A consultant, trainer or developer who wanted another company had to change `src/`.

## Decision

- A company is a folder with `pack.json`, `people.csv` and, when needed, `sources.json`, `access.json`, `lifecycle.json` and `objects/`. `--company` picks one, and a reset returns to it.
- Files refer to other things by name, never by ID. The emulator makes the IDs from the names, so they are the same on every start.
- `objects/` takes any API collection that the emulator can store, in SailPoint's own form. That covers policies, workflows, transforms and the rest without a format of our own.
- `pack.json` has a format number. A change that breaks existing folders needs a new one.
- The emulator refuses a folder with a mistake, unknown fields and file names included. A company that loads halfway would look like a bug in the emulator.
- A data file remembers its company and does not open with another.
- One company runs at a time. Combining packs waits for incident packs, the first real case.

## Consequences

- Harbor Clinic, the second company, was added without changing `src/`.
- `--empty` no longer has three transforms that belonged to Acme. The two built-in ones stay.
- The administrator, the default token and the tenant settings are the same for every company.

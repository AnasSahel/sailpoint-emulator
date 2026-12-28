# 3. An incident is one data file with three kinds of effects

Date: 2026-12-28. Plan approved by Anas.

## Context

The emulator always worked, so developers and AI agents could not test retries and timeouts, and trainers could not show a broken source.

## Decision

- An incident is a JSON file with a list of effects: `request` (429, 5xx, delay), `connection` (bad credentials) and `aggregation` (fail, stall, stop). A new incident combines them and needs no code.
- `--incident` or `/_emulator/incidents` turns it on. A reset returns to the ones chosen at start.
- Nothing is random. "Fail 3 times, then recover" gives the same result on every run.
- Incidents combine: the last one turned on wins, and errors and delays add up. This is the first case of packs that are combined. Companies still run one at a time.
- What is on lives in the tenant state, so it is saved and restored with it.
- A request can name an incident, but never a file path. Otherwise anyone who reaches the port could make the emulator read files.
- Testing a source connection now answers from the simulated state of the source, where it used to be a 501 (decision 1).
- A stalled aggregation never ends. One that ends after some time needs the controllable clock, which comes next. Since [decision 4](0004-controllable-clock.md) it can.

## Consequences

- The "Maintenance" incident was added without changing `src/`.
- Access changes still succeed on a source that cannot be reached, because the documentation does not say what SailPoint does. See [known gaps](../known-gaps.md).
- The status of an account aggregation is now the real one. It was stored, but clients got the spec's example.

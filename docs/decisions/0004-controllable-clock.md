# 4. Jobs are done when someone asks, on a clock that can be moved

Date: 2026-12-28. Plan approved by Anas.

## Context

Every job finished at once, or never when an incident stalled it. Developers and AI agents could not test the code that waits for a job, and trainers could not show one halfway.

## Decision

- The tenant has a clock: real time plus an offset, or frozen. `/_emulator/clock` moves it, forward only. Each emulator has its own, because a library can run several in one process.
- `--job-seconds` sets how long account and entitlement aggregations and config exports and imports take. The default stays 0, so nothing changes for who does not ask.
- There are no background timers. Before each request the emulator does all that is due, in order, and dates it at the time when it was due. The same calls give the same result on every run.
- The clock and the jobs are part of the tenant state. They are saved, restored and reset with it.
- A stall in an incident can have `seconds`. Then the aggregation loads the rest and succeeds.
- Incidents decide how an aggregation goes when it starts, not while it runs.
- Tokens, the rate limit and incident delays stay on real time. SDKs count the life of a token on the clock of the machine, and a delay is there to cause real timeouts.

## Consequences

- With `--data`, time also passes while the emulator is off, unless the clock is frozen.
- A new kind of job that takes time is one entry in `jobKinds`.
- Access end dates and campaign deadlines do not act yet. They can use the same jobs.
- What SailPoint shows while a job runs is not documented. See [known gaps](../known-gaps.md).

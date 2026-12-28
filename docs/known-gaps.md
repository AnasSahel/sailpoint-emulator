# Known gaps

What SailPoint's public documentation does not say, and what the emulator does meanwhile. Checked on 2026-12-28.

| Question | What the emulator does |
|---|---|
| What does a 502, 503 or 504 look like? The specs describe the body of a 500 and a 429 only | Uses the same error format as for a 500, with the standard name of the status |
| Which status does a source with bad credentials get? The specs list `SOURCE_STATE_ERROR_SOURCE` and `SOURCE_STATE_FAILURE_SOURCE` without saying how they differ | `SOURCE_STATE_ERROR_SOURCE` |
| What do the `details` of a failed connection test hold? The specs show a success only | `{ "error": "<message of the incident>" }` |
| What happens to access changes on a source that cannot be reached? | They still succeed, as if the source were well. Do not test provisioning failures here |
| What does peeking at a source's objects answer when it cannot be reached? | 501, "Not supported by the emulator" |
| Does testing the connection of a source that is loaded from files work? | 501, "Not supported by the emulator" |
| What do `progress` and `percentComplete` say for a task that failed or was terminated? | `Completed`, and how far it got. A stalled task says `Started` |
| What does an aggregation's status say when it failed for another reason than the virtual appliance? The specs have no value for it | `TERMINATED`, the only one that the specs describe as failed. One that stops partway says `CANCELLED` |
| What is visible halfway through a job? | Nothing until it ends. A stalled aggregation shows the part before the stall, and an aggregation that stops partway shows its part when it stops |
| What does the status of an aggregation say while it runs? | `STARTED` until it ends, or `ACCOUNTS_COLLECTED` once it stalled |
| What does downloading an export or import answer before the job is done? The specs list a 404 without a reason | 404 |
| What happens to an aggregation whose source is deleted meanwhile? | Its task says `TERMINATED` when it was due, with the message "The source was deleted." |
| What happens when two aggregations of one source overlap? | Both run, and end in the order in which they are due |
| Does an entitlement aggregation that ends early keep what it loaded? The documentation says so of terminated aggregations in general | Keeps it |

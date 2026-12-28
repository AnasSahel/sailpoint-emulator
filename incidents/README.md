# Incidents

Each file here is something that goes wrong. Your own can be anywhere.

| Turn on | How |
|---|---|
| At start | `--incident api-down`, or `--incident ./my-incident.json`. Repeat it for several |
| While running | `POST /_emulator/incidents/api-down`. `DELETE` turns it off |
| Your own, while running | `POST /_emulator/incidents` with the file as the JSON body. The answer has its `id`, which `DELETE` needs |

These come with the emulator: `rate-limited`, `api-down`, `slow-api`, `expired-credentials`, `aggregation-fails`, `aggregation-stalls`, `aggregation-slow`, `aggregation-stops`, `maintenance`.

## The file

```json
{
  "format": 1,
  "name": "Bad Monday",
  "version": "1.0.0",
  "effects": [
    { "type": "request", "method": "GET", "path": "/accounts", "status": 429, "retryAfter": 2, "times": 3 },
    { "type": "connection", "source": "Active Directory", "message": "Invalid credentials" },
    { "type": "aggregation", "source": "HR System", "outcome": "stop", "atPercent": 40 }
  ]
}
```

`format` is the version of this file format, and `version` is that of your incident. You can add a `description`. An unknown field, path or source is refused with a message.

### request

API calls fail, or answer late. A call that fails changes nothing. A call that is only late does its work first.

| Field | Meaning |
|---|---|
| `method`, `path` | Which calls. Without them, all. Write the path without the API version and with `{id}` for an ID: `/accounts/{id}`. It covers all versions, but not the paths below it |
| `status` | 429, or 500 to 599 except 501 |
| `retryAfter` | Seconds in the `Retry-After` header of a 429. Without it, 10 |
| `delayMs` | Answer this much later, up to 10 minutes |
| `times` | Stop after this many calls. Without it, go on until the incident is turned off |

It needs a `status`, a `delayMs` or both. Logging in (`/oauth/token`) and `/_emulator` always work.

### connection

A direct source no longer accepts its credentials. It turns unhealthy, its connection test answers `FAILURE` with your `message`, and its aggregations fail. Sources that are loaded from files have no credentials, so they stay well. Without `source`, it breaks all direct sources.

### aggregation

| `outcome` | How the aggregation ends |
|---|---|
| `fail` | With an error. Nothing changes |
| `stop` | Terminated at `atPercent`. That part of the CSV rows stays loaded |
| `stall` | It stays at `atPercent` for `seconds`, then loads the rest and succeeds. Without `seconds` it never ends. Turning the incident off changes the next aggregation, not this one |

`seconds` is time on the tenant's clock, up to a year. `POST /_emulator/clock` skips it. With `--job-seconds`, getting to `atPercent` takes its share of that time.

It covers accounts and entitlements. Without `source`, it covers all sources. `message` is what the task says. Without a CSV there is nothing new to load, so only the numbers show how far it got.

## Several at once

The incident turned on last wins, and within a file the first effect that fits. An error and a delay add up, also from different incidents. When the last one has used up its `times`, the one before it takes over.

The `X-Emulator-Incident` header names the incidents that changed an answer.

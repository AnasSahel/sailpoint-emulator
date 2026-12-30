# SailPoint emulator

A fake SailPoint **Identity Security Cloud** tenant that runs on your machine. The official SDKs and the `sail` CLI talk to it as if it were the real thing, so you can build and test without a tenant, without waiting, and without firing anyone by accident.

This is an unofficial project, not made or supported by SailPoint. It holds made-up people only.

```mermaid
flowchart LR
  subgraph clients [Your tools, unchanged]
    CLI[sail CLI]
    SDK[TypeScript, Python and Go SDKs]
    HTTP[curl, Postman, your app]
  end
  CLI & SDK & HTTP -->|SAIL_BASE_URL| API
  subgraph emulator [Emulator on localhost:8080]
    API[OAuth + 911 API operations] --> Rules[Identity rules<br>access, approvals, campaigns, transforms]
    Rules --> State[(Tenant state)]
    Pack[Company folder<br>people, sources, access] -->|start, reset| State
    Incident[Incident files<br>errors, delays, broken sources] -.->|on, off| API
  end
```

## Start

You need Node.js 22.18 or later. There is nothing to install.

```sh
node src/cli.ts
```

Or with Docker:

```sh
docker build -t sailpoint-emulator .
docker run --rm -p 127.0.0.1:8080:8080 sailpoint-emulator
```

Keep the `127.0.0.1:` part. Without it, Docker opens the port to your whole network, and the emulator's credentials are public.

It prints the settings your tools need:

```sh
export SAIL_BASE_URL=http://localhost:8080
export SAIL_CLIENT_ID=sailpoint-emulator-client-000001
export SAIL_CLIENT_SECRET=sailpoint-emulator-secret-00000000000000000000000000000000000000
```

## Use

**sail CLI**

```sh
export SAIL_AUTHTYPE=pat
sail transform list
sail search query "attributes.department:Engineering" --indices identities
sail spconfig export -i SOURCE -i ROLE --wait
```

Use the variables above. `sail environment create` accepts only `https` addresses.

**TypeScript**

```ts
import { Configuration, RolesApi } from "sailpoint-api-client";

const url = "http://localhost:8080";
const config = new Configuration({ baseurl: url, tokenUrl: `${url}/oauth/token`, clientId: "...", clientSecret: "..." });
const roles = await new RolesApi(config).listRolesV1({ limit: 10 });
```

**Python**: `Configuration()` reads the variables above. **Go**: so does `sailpoint.NewDefaultConfiguration()`.

## Companies

A company is a folder of data files. Two come with the emulator:

| Company | What it is good for |
|---|---|
| `acme` (default) | 20 people, one HR source. A general demo |
| `harbor-clinic` | A hospital with 12 people. Contractors in a second HR source, roles by ward, and one person who can both prescribe and dispense medication |

```sh
node src/cli.ts --company harbor-clinic
node src/cli.ts --company ./my-company    # your own folder
docker run --rm -p 127.0.0.1:8080:8080 -v ./my-company:/company sailpoint-emulator --company /company
```

To make your own, copy `packs/acme` and change the files. No code is needed, and a mistake stops the start with the file and the reason. [packs/README.md](packs/README.md) explains every file. Use made-up people only.

## Incidents

Does your code survive a bad day? An incident breaks the tenant on purpose, so you can test retries and timeouts, or show a class how to find a broken source.

| Incident | What happens |
|---|---|
| `rate-limited` | The first 3 API calls get a 429, then all is well again |
| `api-down` | Every API call gets a 503 |
| `slow-api` | Every answer takes 3 seconds longer |
| `expired-credentials` | Direct sources turn unhealthy, their connection test and their aggregations fail |
| `aggregation-fails` | Aggregations end in an error and change nothing |
| `aggregation-stalls` | Aggregations get stuck at 40% and never end |
| `aggregation-slow` | Aggregations get stuck at 40% for 30 minutes, then finish. The [clock](#time) skips the wait |
| `aggregation-stops` | Aggregations are terminated at 40%. What they loaded stays |
| `maintenance` | Reads work, writes get a 503. Searches too, because they are a `POST` |

```sh
node src/cli.ts --incident rate-limited --incident ./my-incident.json     # from the start
curl -X POST localhost:8080/_emulator/incidents/api-down                  # on
curl -X DELETE localhost:8080/_emulator/incidents/api-down                # off
```

Your own is one JSON file, no code needed. [incidents/README.md](incidents/README.md) explains it.

## Time

Does your code wait for a job in the right way? Let jobs take time, then move the clock instead of waiting.

```sh
node src/cli.ts --job-seconds 600        # aggregations, config exports and imports take 10 minutes
curl -X POST localhost:8080/_emulator/clock -H 'Content-Type: application/json' -d '{"advanceSeconds": 240}'
```

```
09:00  start an aggregation   ->  STARTED     0%
       move the clock 4 minutes
09:04  ask for its status     ->  STARTED    40%
       move the clock 6 minutes
09:10  ask for its status     ->  COMPLETED 100%, the accounts are there
```

- `{"frozen": true}` stops the time and `{"frozen": false}` starts it again. Both work together with `advanceSeconds`.
- Time only moves forward. A reset returns to real time and removes the running jobs.
- All dates of the tenant follow the clock, and so does `now-7d` in a search or a transform.
- Tokens, the rate limit and the delays of incidents stay on real time, because your code counts those on its own clock. The expiry date of a personal access token follows the tenant's.

## In your tests

Start a tenant from your own code. It listens on a free port, so several can run at the same time.

```sh
npm install --save-dev github:AnasSahel/sailpoint-emulator    # not on npm yet
```

```ts
import { badRequest, startEmulator } from "sailpoint-emulator";

const tenant = await startEmulator({
  company: "acme",
  handlers: {
    // Not supported by the emulator: now it does what your project needs.
    "POST /set-password": (ctx) => {
      ctx.require("/accounts", ctx.body.accountId);    // a 404 when there is no such account
      return { requestId: "1", state: "IN_PROGRESS" };
    },
    // Supported: add a rule, then let the emulator do the rest.
    "POST /roles": (ctx, next) => {
      if (!ctx.body.description) throw badRequest("A description is required.");
      return next();
    },
  },
});

tenant.url; tenant.clientId; tenant.clientSecret;   // for the SDK
tenant.advance(600);                                // move the clock 10 minutes
tenant.incidents.turnOn("api-down");
tenant.reset();                                     // between tests, takes a few milliseconds
await tenant.close();
```

`startEmulator` takes the [options](#options) below in another spelling: `company`, `org`, `dataFile`, `empty`, `incidents`, `jobSeconds`, `rateLimit`, `enforceExperimental`, `port`, `host` and `tls`. Your editor lists them.

**Your own handlers**

```
request -> login -> incidents -> permissions -> required fields
        -> your handler -- next() --> what the emulator does by itself
        -> answer in the shape of SailPoint's schema
```

- The name is the operation without its API version. One handler serves `/v3`, `/v2025` and the rest.
- A name that SailPoint's specs do not have stops the start, so a typo cannot go unnoticed.
- `ctx` holds the request (`body`, `params`, `query`, `caller`) and the tenant (`collection("/roles")`, `now()`). What you store there, a reset removes.
- Return the body, or a `Reply` to set the status and headers too. Fields that SailPoint's schema does not have are dropped.
- To fail, throw `badRequest`, `notFound`, `forbidden` or `conflict`. Changes made before that stay.
- Handlers answer at once. One that is `async` fails with that reason.

## What is real and what is fake

SailPoint's specs describe **1,108 distinct operations**. Most exist in several API versions, which makes 4,419 in total. They are not all equally real:

| How it is served | Reads | Writes | Total | What it does |
|---|--:|--:|--:|---|
| Real rules | 61 | 90 | 151 | Changes have consequences: an approved request creates the account, a leaver loses access, a signed-off campaign revokes |
| Plain storage | 353 | 304 | 657 | Create, read, update and delete work and are remembered. Nothing else happens. A settings page starts with the spec's example |
| Sample | 103 | 0 | 103 | A fixed answer, usually the spec's example |
| Not supported | 0 | 197 | 197 | Fails with status 501 and "Not supported by the emulator". Nothing changes |

- **Real rules:** identities, accounts, sources, roles, access profiles, entitlements, access requests and approvals, certifications, lifecycle states, search, transforms, workflows, SOD checks, config export and import, tokens.
- **Sample:** reports and AI insights, for example.
- **Not supported:** password changes, machine account actions and running reports, for example. `npm run coverage` lists them all.

The `X-Emulator-Fidelity` header says which kind an answer is: `stateful` for the first two rows, then `sample` and `unsupported`. `custom` is an answer from [your own handler](#in-your-tests). "Writes" are all calls that are not `GET`, so they include a few searches.

All API versions work and share the same data: `/v3`, `/beta`, `/v2024`, `/v2025`, `/v2026` and the newer `/roles/v1` style.

**Not emulated**

- Real connectors. An aggregation reads the CSV you upload, or finds nothing new. A connection test succeeds unless an incident breaks the source, whatever its settings.
- Rules (BeanShell) and the actions inside workflows. A workflow follows its branches, but sends no email.
- Dates that pass. Access is not removed on its end date, and a campaign does not close at its deadline, also when you move the clock.
- Waiting, for most jobs. Only aggregations and config exports and imports [can take time](#time). The rest finish at once.
- `sail connectors invoke`, UI plugins, Non-Employee Risk Management and IdentityIQ.

[docs/known-gaps.md](docs/known-gaps.md) lists what the public documentation leaves open. The emulator answers like SailPoint's published specs say. A real tenant can differ, so run a final check there.

## Options

| Option | Meaning |
|---|---|
| `-p, --port 8080` | Port. `0` picks a free one |
| `--host 127.0.0.1` | Address. Inside its container, the Docker image uses `0.0.0.0` |
| `--company acme` | Company to load: a name from `packs/`, or the path of a folder |
| `--incident api-down` | Start with something broken: a name from `incidents/`, or the path of a file. Repeat it for several |
| `--org acme` | Tenant name. Without it, the company sets the name |
| `--data state.json` | Remember changes between runs. The file belongs to one company |
| `--empty` | Start without a company: no people, no access |
| `--job-seconds 600` | How long aggregations, config exports and imports take. Without it, they finish at once |
| `--rate-limit 100` | Answer 429 after this many requests in 10 seconds, like SailPoint |
| `--enforce-experimental` | Require the `X-SailPoint-Experimental` header |
| `--tls-key`, `--tls-cert` | Serve HTTPS |

For tests:

| Request | Effect |
|---|---|
| `POST /_emulator/reset` | Back to the company and the incidents chosen at start, with their files as they were then, and to real time |
| `GET /_emulator/health` | Tells which company is running |
| `GET /_emulator/incidents` | Lists the incidents that are on, with the number of calls each effect has hit, and those available |
| `POST` or `DELETE /_emulator/incidents/{name}` | Turns one on or off |
| `POST /_emulator/incidents` | Turns on your own, sent as the JSON body |
| `GET /_emulator/clock` | Tells the tenant's time, and whether it is frozen |
| `POST /_emulator/clock` | Moves the time with `advanceSeconds`, stops or starts it with `frozen` |
| `GET /_emulator/state`, `PUT /_emulator/state` | Save and restore everything |

These need no login and the credentials are public, so do not put the emulator on an open network or real data in it.

## Develop

```sh
npm install
npm test              # all API operations against the spec, the business rules, the TypeScript SDK
npm run test:sail     # needs sail on the PATH, or SAIL=/path/to/sail
npm run test:python   # needs pip install sailpoint
npm run test:go       # needs Go
npm run test:library  # installs the emulator in an empty project and uses it there
npm run coverage      # how many operations are real, stored, samples or not supported
npm run update-spec   # fetch SailPoint's latest API specs
```

One API works like this: `src/handlers/` has a function per operation, such as `"GET /roles/{}"`, for the ones that need rules. `src/generic.ts` serves all the others from the spec.

The API specs in `spec/` are from [sailpoint-oss/api-specs](https://github.com/sailpoint-oss/api-specs) (MIT, see `spec/LICENSE`).

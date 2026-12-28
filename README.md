# SailPoint emulator

A fake SailPoint **Identity Security Cloud** tenant that runs on your machine. The official SDKs and the `sail` CLI talk to it as if it were the real thing, so you can build and test without a tenant, without waiting, and without firing anyone by accident.

```mermaid
flowchart LR
  subgraph clients [Your tools, unchanged]
    CLI[sail CLI]
    SDK[TypeScript, Python and Go SDKs]
    HTTP[curl, Postman, your app]
  end
  CLI & SDK & HTTP -->|SAIL_BASE_URL| API
  subgraph emulator [Emulator on localhost:8080]
    API[OAuth + 4,419 API operations] --> Rules[Identity rules<br>access, approvals, campaigns, transforms]
    Rules --> State[(Demo tenant<br>20 people, 4 sources)]
  end
```

## Start

You need Node.js 22.18 or later. There is nothing to install.

```sh
node src/cli.ts
```

Or with Docker: `docker build -t sailpoint-emulator . && docker run -p 8080:8080 sailpoint-emulator`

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

## What is real and what is fake

Every response has an `X-Emulator-Fidelity` header that tells you which kind it is.

| Kind | What it does | Where |
|---|---|---|
| `stateful`, with rules | Changes have consequences: an approved request creates the account, a leaver loses access, a signed-off campaign revokes. | Identities, accounts, sources, roles, access profiles, entitlements, access requests and approvals, certifications, lifecycle states, search, transforms, workflows, SOD checks, config export and import, tokens |
| `stateful`, plain | Create, read, update and delete work and are remembered. Nothing else happens. | Other APIs that look like a list or a settings page |
| `sample` | A fixed example from SailPoint's API spec. | Reports, AI insights, one-off actions |

All API versions work and share the same data: `/v3`, `/beta`, `/v2024`, `/v2025`, `/v2026` and the newer `/roles/v1` style.

**Not emulated**

- Real connectors. An aggregation reads the CSV you upload, or finds nothing new.
- Rules (BeanShell) and the actions inside workflows. A workflow follows its branches, but sends no email.
- Waiting. Background jobs finish at once.
- `sail connectors invoke`, UI plugins, Non-Employee Risk Management and IdentityIQ.

It answers like SailPoint's published specs say. A real tenant can differ, so run a final check there.

## Options

| Option | Meaning |
|---|---|
| `-p, --port 8080` | Port. `0` picks a free one |
| `--host 127.0.0.1` | Address. The Docker image uses `0.0.0.0` |
| `--org acme` | Tenant name |
| `--data state.json` | Remember changes between runs |
| `--empty` | Start without the demo people |
| `--rate-limit 100` | Answer 429 after this many requests in 10 seconds, like SailPoint |
| `--enforce-experimental` | Require the `X-SailPoint-Experimental` header |
| `--tls-key`, `--tls-cert` | Serve HTTPS |

For tests:

| Request | Effect |
|---|---|
| `POST /_emulator/reset` | Back to the demo data |
| `GET /_emulator/state`, `PUT /_emulator/state` | Save and restore everything |

These need no login and the credentials are public, so do not put the emulator on an open network or real data in it.

## Develop

```sh
npm install
npm test              # all API operations against the spec, the business rules, the TypeScript SDK
npm run test:sail     # needs sail on the PATH, or SAIL=/path/to/sail
npm run test:python   # needs pip install sailpoint
npm run test:go       # needs Go
npm run update-spec   # fetch SailPoint's latest API specs
```

One API works like this: `src/handlers/` has a function per operation, such as `"GET /roles/{}"`, for the ones that need rules. `src/generic.ts` serves all the others from the spec.

Not affiliated with SailPoint. The API specs in `spec/` are from [sailpoint-oss/api-specs](https://github.com/sailpoint-oss/api-specs) (MIT, see `spec/LICENSE`).

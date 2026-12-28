# SailPoint emulator

An unofficial local emulator of SailPoint's human identity product (Human Fabric, formerly Identity Security Cloud). The official SDKs and the `sail` CLI use it instead of a tenant. Not IdentityIQ.

## Commands

```sh
npm install
npm start                   # http://127.0.0.1:8080, options with: node src/cli.ts --help
npm run typecheck
npm test                    # under 5 seconds
node --test --test-name-pattern="leaver" test/tenant.test.ts   # one test
npm run build               # to dist/
npm run coverage            # operations with real rules, plain storage, samples or no support
npm run test:sail           # real sail CLI. SAIL=/path/to/sail if it is not on the PATH
npm run test:python         # real Python SDK. PYTHON=/path/to/python for a virtualenv
npm run test:go             # real Go SDK
npm run test:library        # packs the emulator, installs it in an empty project and uses it there
npm run update-spec         # rebuild spec/catalog.json.gz from sailpoint-oss/api-specs
```

There is no lint command yet.

## Structure

A request goes through `server.ts` (HTTP), `emulator.ts` (login, routing, checks), then a handler or the generic engine, and `schema.ts` shapes the answer.

| Path | Holds |
|---|---|
| `spec/catalog.json.gz` | Every operation and schema in SailPoint's public specs. Generated, do not edit |
| `src/index.ts` | What programs that import the emulator can use. Everything else is private |
| `src/start.ts` | Starts a tenant with its HTTP server. The library, the command line and the tests all use it |
| `src/custom.ts` | Handlers from outside: checks their names, and runs them around the built-in ones |
| `src/router.ts` | Maps all API versions to one route: `/v3/roles/{id}` and `/roles/v1/{id}` are both `/roles/{}` |
| `src/handlers/` | Operations with rules, one function per `"METHOD /route"`. `index.ts` also lists the ones with fixed answers |
| `src/generic.ts` | All other operations, served from the spec alone. `kind()` decides between storage, sample and not supported |
| `src/model.ts` | Identity rules that handlers share: who has which access, grant, revoke, lifecycle |
| `src/search.ts`, `src/transforms.ts`, `src/filter.ts` | SailPoint's query, transform and filter languages |
| `packs/` | The companies, as data files. `packs/README.md` explains the format. `--company` picks one |
| `incidents/` | What can go wrong, one data file each. `incidents/README.md` explains the format. `--incident` or `/_emulator/incidents` turns them on |
| `src/incidents.ts` | Reads and checks incidents, and tells the rest of the emulator what goes wrong now |
| `src/pack.ts`, `src/seed.ts` | Reads and checks a company folder, and turns it into tenant state |
| `src/store.ts` | State |
| `src/clock.ts` | The tenant's time |
| `src/jobs.ts` | Work that is due later. `jobKinds` in `src/handlers/index.ts` lists what can take time |
| `test/pack.test.ts` | Company folders. Acme must equal `test/fixtures/acme-state.json` |
| `test/incidents.test.ts` | Every kind of incident, on, off and reset |
| `test/clock.test.ts` | The clock, and jobs that take time |
| `test/contract.test.ts` | Calls every operation and checks each successful answer against its schema |
| `test/tenant.test.ts` | The business rules |
| `test/library.test.ts` | The library and custom handlers |
| `test/clients/` | The real CLI and SDKs, and a project of its own that installs the emulator |

Good to know:

- Node runs the TypeScript directly. Use only erasable syntax (no enums or parameter properties) and `.ts` in imports.
- Stored fields that start with `_` are internal and never reach a client.
- What a client sees is dated with `ctx.now()` or `store.now()`, never `Date.now()`. Only tokens, the rate limit and incident delays use real time.
- Nothing runs in the background. `jobs.settle()` does what is due before each request.
- A handler returns one object for all versions. Shaping drops what a version does not know, so a field missing from an answer is often a wrong name.

## Working rules

**Design**
- Aim for a small core (state, clock, events, reset) that knows nothing about endpoints, companies or incidents. The rest becomes versioned packs that can be combined. Companies and incidents are packs, the rest is not yet, so move it that way and not further off.
- Prefer configuration to code. A new company or incident should need no code.
- Do not build an extension point until two real cases need it.
- Choose fidelity per capability: static, stateful or simulated. Unsupported calls must fail clearly and never fake success. In practice: a write with no real effect answers 501 (`unsupported()` in `src/errors.ts`), and only reads may answer with a sample.

**Sources**
- Use SailPoint's public specs and developer documentation, or the source code of its own clients. Never invent behaviour: record unknowns in `docs/known-gaps.md`.
- Do not use AnasSahel/emulators as a model unless Anas asks.

**Work**
- Show Anas a short plan first. Then one capability per draft pull request, with tests.
- Name the user and the situation that each feature serves.
- Record major choices in `docs/decisions/`, numbered like `0001-unsupported-writes-fail.md`.
- Done means that build, lint and tests pass, with the output shown. Run the client tests too when an API answer changes.
- When the coverage changes, update the table in the README. A test compares them.

**Limits**
- The repository is public: synthetic data only, no secrets and no client names.
- Never call a real tenant.
- Bind to 127.0.0.1 by default, and publish Docker ports on 127.0.0.1. A hosted mode needs real access control first.
- Ask Anas before merging, publishing or adding a dependency.

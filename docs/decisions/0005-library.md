# 5. The emulator is a library, and handlers can come from outside

Date: 2026-12-29. Plan approved by Anas.

## Context

A test had to start the emulator as a separate program. Developers and AI agents want a fresh tenant inside their own test run. Consultants and product teams need some calls that the emulator does not support, or an extra rule, and had to change `src/` for it.

## Decision

- `startEmulator()` starts a tenant and its server, on a free port of 127.0.0.1. The command line and our own tests use it too.
- `src/index.ts` is all that a program can import. The rest stays free to change.
- A custom handler replaces an operation, or adds to it by calling `next()`. The two cases that asked for it: `POST /set-password`, which is not supported, and a rule on top of `POST /roles`.
- Handlers belong to one tenant and come after login, incidents, permissions and required fields. The answer still gets the shape of SailPoint's schema.
- A name that is not in the specs stops the start. A handler that is never called would look like a bug in the emulator.
- The answer says `X-Emulator-Fidelity: custom`, because the emulator cannot vouch for it.
- Handlers are synchronous, like the built-in ones, so that one request is done before the next begins.

## Consequences

- `test/clients/library/` is a project that knows only the package. It adds both handlers without changing `src/`.
- Installing from GitHub builds the package with `prepare`. It is not published to npm: that is for Anas to decide.
- Not there until someone needs it: endpoints that SailPoint's specs do not have, handlers from the command line, and custom kinds of jobs.

# 1. Writes that the emulator cannot carry out fail

Date: 2026-12-28. Decided by Anas.

## Context

198 of the 1,108 distinct operations in SailPoint's specs are writes that the emulator neither has rules for nor can store, such as testing a source connection. They used to answer with the spec's example of a success, and changed nothing. A script could pass here and break on a real tenant.

## Decision

- They answer `501 Not Implemented`, in SailPoint's error format, with the text "Not supported by the emulator" and the header `X-Emulator-Fidelity: unsupported`.
- The status is 501 because it means exactly this, and SailPoint's specs use it for only one operation (approving suggested entitlement descriptions). The text and the header tell the emulator's answer apart there.
- Reads may still answer with an example, labelled `sample`. They do not claim to have changed anything.

## Consequences

- Some SDK and `sail` calls that seemed to work now fail, for example uploading a connector customizer.
- To support one of these operations, add a handler for it in `src/handlers/`.
- Update: testing a source connection, the example above, has a handler since [decision 3](0003-incident-packs.md).

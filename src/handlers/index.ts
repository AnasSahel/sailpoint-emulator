import type { Handlers } from "../context.ts";
import type { JobKind } from "../jobs.ts";
import { accessHandlers } from "./access.ts";
import { certificationHandlers } from "./certifications.ts";
import { configHandlers, configJob } from "./config.ts";
import { connectorHandlers, connectorOperations } from "./connectors.ts";
import { identityHandlers } from "./identities.ts";
import { searchHandlers } from "./search.ts";
import { aggregationJob, sourceHandlers } from "./sources.ts";
import { workflowHandlers } from "./workflows.ts";

export const handlers: Handlers = {
  ...accessHandlers, ...certificationHandlers, ...configHandlers, ...connectorHandlers, ...identityHandlers, ...searchHandlers, ...sourceHandlers, ...workflowHandlers,
};

/** What can take time. Jobs name their kind, also in a saved state. */
export const jobKinds: Record<string, JobKind> = { aggregation: aggregationJob, config: configJob };

/** Endpoints that clients use although SailPoint's public API specs do not list them. */
export const extraOperations = connectorOperations;

/**
 * Handlers that only read and answer the same whatever the tenant holds. They count and are labelled as samples.
 * Do not add writes here: a write that cannot be served must fail, see docs/decisions/0001-unsupported-writes-fail.md.
 */
export const fixedAnswers = new Set([
  "GET /entitlements/{}/parents", "GET /entitlements/{}/children", "GET /work-items/completed", "GET /work-items/completed/count", "GET /sp-config/config-objects",
  "GET /workflow-library", "GET /workflow-library/actions", "GET /workflow-library/triggers", "GET /workflow-library/operators", "POST /platform-logs/query", "GET /platform-logs/stats",
]);

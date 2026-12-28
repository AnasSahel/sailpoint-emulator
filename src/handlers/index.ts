import type { Handlers } from "../context.ts";
import { accessHandlers } from "./access.ts";
import { certificationHandlers } from "./certifications.ts";
import { configHandlers } from "./config.ts";
import { connectorHandlers, connectorOperations } from "./connectors.ts";
import { identityHandlers } from "./identities.ts";
import { searchHandlers } from "./search.ts";
import { sourceHandlers } from "./sources.ts";
import { workflowHandlers } from "./workflows.ts";

export const handlers: Handlers = {
  ...accessHandlers, ...certificationHandlers, ...configHandlers, ...connectorHandlers, ...identityHandlers, ...searchHandlers, ...sourceHandlers, ...workflowHandlers,
};

/** Endpoints that clients use although SailPoint's public API specs do not list them. */
export const extraOperations = connectorOperations;

/**
 * Handlers that check their input but answer the same whatever the tenant holds, and change nothing in it.
 * They count and are labelled as samples, so that nobody takes "connection OK" for a real check.
 */
export const fixedAnswers = new Set([
  "POST /sources/{}/connector/check-connection", "POST /sources/{}/connector/test-configuration", "POST /sources/{}/connector/ping-cluster", "POST /accounts/{}/reload", "POST /identities/{}/synchronize-attributes",
  "GET /entitlements/{}/parents", "GET /entitlements/{}/children", "GET /work-items/completed", "GET /work-items/completed/count", "GET /sp-config/config-objects",
  "GET /workflow-library", "GET /workflow-library/actions", "GET /workflow-library/triggers", "GET /workflow-library/operators", "POST /platform-logs/query", "GET /platform-logs/stats",
]);

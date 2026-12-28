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

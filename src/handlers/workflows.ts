import { randomBytes } from "node:crypto";
import type { Context, Handler, Handlers } from "../context.ts";
import { badRequest } from "../errors.ts";
import { ref, identityOf } from "../model.ts";
import type { Json } from "../schema.ts";
import { type Obj, hexId, uuid } from "../store.ts";

const workflow = (ctx: Context) => ctx.item("/workflows");
const MAX_STEPS = 200;

/** Reads a simple JSONPath such as `$.trigger.identity.id`. */
function jsonPath(path: string, data: Obj): Json {
  let value: Json = data;
  for (const [, name, index] of path.replace(/^\$/, "").matchAll(/\.?([^.[\]]+)|\[(\d+)\]/g)) value = value?.[index ?? name!.trim()];
  return value;
}

/** Evaluates one branch of a "compare" step: `{ comparator, "variableA.$", variableB }`. */
function holds(choice: Obj, data: Obj): boolean {
  const read = (name: string) => (choice[`${name}.$`] === undefined ? choice[name] : jsonPath(choice[`${name}.$`], data));
  const [a, b] = [read("variableA"), read("variableB")];
  switch (String(choice.comparator).replace(/^(String|Numeric|Boolean|Timestamp)/, "")) {
    case "Equals":
      return String(a) === String(b);
    case "Contains":
      return String(a ?? "").includes(String(b));
    case "StartsWith":
      return String(a ?? "").startsWith(String(b));
    case "EndsWith":
      return String(a ?? "").endsWith(String(b));
    case "LessThan":
      return a < b;
    case "LessThanEquals":
      return a <= b;
    case "GreaterThan":
      return a > b;
    case "GreaterThanEquals":
      return a >= b;
    case "IsPresent":
      return (a !== undefined) === (b ?? true);
    case "IsNull":
      return (a == null) === (b ?? true);
    default:
      return false;
  }
}

/**
 * Walks the steps of a workflow. Branches are followed, but actions have no side effects: they only
 * show up in the history, so a test never sends an email.
 */
function run(ctx: Context, w: Obj, input: Json): Obj {
  const history: Obj[] = [];
  const add = (type: string, attributes: Obj = {}) => history.push({ type, timestamp: ctx.now(), attributes });
  const data: Obj = { trigger: input ?? {} };
  const { start, steps = {} } = w.definition ?? {};
  const startTime = ctx.now();
  add("WorkflowExecutionScheduled", {});
  add("WorkflowExecutionStarted", { input: input ?? {} });

  let status = "Completed";
  let problem = start ? undefined : "The workflow has no start step.";
  for (let name = start, i = 0; name && !problem; i++) {
    const step = steps[name];
    if (!step) problem = `The step "${name}" does not exist.`;
    else if (i >= MAX_STEPS) problem = "The workflow does not end.";
    else if (step.type === "success") break;
    else if (step.type === "failure") problem = step.failureDetails ?? step.failureName ?? "The workflow reached a failure step.";
    else {
      add("ActivityTaskScheduled", { displayName: name, stepName: name, actionId: step.actionId, input: step.attributes ?? {} });
      add("ActivityTaskStarted", { displayName: name, stepName: name });
      const choice = step.type === "choice" || step.choiceList ? (step.choiceList ?? []).find((c: Obj) => holds(c, data)) : undefined;
      add("ActivityTaskCompleted", { displayName: name, stepName: name, result: {} });
      name = choice?.nextStep ?? step.nextStep ?? step.defaultStep;
    }
  }
  if (problem) status = "Failed";
  add(problem ? "WorkflowExecutionFailed" : "WorkflowExecutionCompleted", problem ? { failure: problem } : {});

  const execution = ctx.collection("/workflow-executions").put({ id: uuid(), workflowId: w.id, requestId: hexId(), startTime, closeTime: ctx.now(), status, _history: history });
  ctx.collection("/workflows").update(w, { executionCount: (w.executionCount ?? 0) + 1, failureCount: (w.failureCount ?? 0) + (problem ? 1 : 0) });
  return execution;
}

function checkDefinition(definition: Obj | undefined): void {
  if (!definition?.start && !definition?.steps) return;
  if (!definition.steps?.[definition.start]) throw badRequest(`The start step "${definition.start}" is not in the workflow's steps.`);
}

const execution = (ctx: Context) => ctx.item("/workflow-executions");
const external: Handler = (ctx) => {
  const w = workflow(ctx);
  if (w.trigger?.type !== "EXTERNAL") throw badRequest("The workflow does not have an external trigger.");
  return { workflowExecutionId: run(ctx, w, ctx.body?.input).id, message: "" };
};

const item = (id: string, name: string, type: string, description: string, extra: Obj = {}) => ({ id, name, type, description, deprecated: false, isSimulationEnabled: true, isDynamicSchema: false, outputSchema: {}, formFields: [], ...extra });
const ACTIONS = [
  item("sp:send-email", "Send Email", "ACTION", "Sends an email", { versionNumber: 2 }),
  item("sp:http", "HTTP Request", "ACTION", "Calls an HTTP endpoint", { versionNumber: 2 }),
  item("sp:get-identity", "Get Identity", "ACTION", "Reads one identity", { versionNumber: 2 }),
  item("sp:access:manage", "Manage Access", "ACTION", "Requests or revokes access", { versionNumber: 1 }),
  item("sp:manage-account", "Manage Accounts", "ACTION", "Enables, disables or unlocks accounts", { versionNumber: 1 }),
];
const trigger = (id: string, name: string, type: string, inputExample: Obj) => item(id, name, type, name, { inputExample, inputSchema: {}, outputExample: {}, outputTranslationRules: {}, requiredActions: [], filterMode: ["advanced"] });
const TRIGGERS = [
  trigger("idn:identity-created", "Identity Created", "EVENT", { identity: { id: "ee769173319b41d19ccec6cea52f237b", name: "john.doe", type: "IDENTITY" }, attributes: {} }),
  trigger("idn:identity-attributes-changed", "Identity Attributes Changed", "EVENT", { identity: { id: "ee769173319b41d19ccec6cea52f237b", name: "john.doe", type: "IDENTITY" }, changes: [] }),
  trigger("idn:account-aggregation-completed", "Account Aggregation Completed", "EVENT", { source: { id: "4e4d982dddff4267ab12f0f1e72b5a6d", name: "HR System", type: "SOURCE" }, status: "Success" }),
  trigger("sp:external", "External Trigger", "EXTERNAL", {}),
  trigger("sp:scheduled", "Scheduled Trigger", "SCHEDULED", {}),
];
const OPERATORS = ["sp:compare-strings", "sp:compare-numbers", "sp:compare-boolean", "sp:operator-success", "sp:operator-failure", "sp:loop:iterator"].map((id) => item(id, id.replace(/^sp:(operator-)?/, "").replace(/[-:]/g, " "), "OPERATOR", "Workflow operator"));

export const workflowHandlers: Handlers = {
  "POST /workflows": (ctx) => {
    if (!ctx.body.name) throw badRequest("name is required.");
    checkDefinition(ctx.body.definition);
    const me = ref(identityOf(ctx.store, ctx.me), "IDENTITY");
    const owner = ctx.body.owner?.id ? ref(identityOf(ctx.store, ctx.body.owner.id), "IDENTITY") : me;
    return ctx.emulator.generic.create(ctx, "/workflows", { owner, creator: me, modifiedBy: me, enabled: ctx.body.enabled ?? false, executionCount: 0, failureCount: 0 });
  },
  "DELETE /workflows/{}": (ctx) => {
    const w = workflow(ctx);
    if (w.enabled) throw badRequest("An enabled workflow cannot be deleted. Disable it first.");
    ctx.collection("/workflows").delete(w);
  },
  "POST /workflows/{}/test": (ctx) => ({ workflowExecutionId: run(ctx, workflow(ctx), ctx.body?.input).id }),
  "GET /workflows/{}/executions": (ctx) => {
    const w = workflow(ctx);
    return ctx.page(ctx.collection("/workflow-executions").all().filter((e) => e.workflowId === w.id), { fields: { start_time: "startTime" } });
  },
  "POST /workflows/{}/external/oauth-clients": (ctx) => {
    const w = workflow(ctx);
    const client = ctx.collection("/oauth-clients").put({
      id: hexId(), name: `Workflow ${w.name}`, businessName: null, homepageUrl: null, description: `External trigger of ${w.name}`, accessTokenValiditySeconds: 749, refreshTokenValiditySeconds: 86_400, redirectUris: null, grantTypes: ["CLIENT_CREDENTIALS"],
      accessType: "OFFLINE", type: "CONFIDENTIAL", internal: false, enabled: true, strongAuthSupported: false, claimsSupported: false, created: ctx.now(), modified: ctx.now(), scope: ["sp:workflow-execute:external"], _secret: randomBytes(32).toString("hex"),
    });
    return { id: client.id, secret: client._secret, url: `/workflows/execute/external/${w.id}` };
  },
  "POST /workflows/execute/external/{}": external,
  "POST /workflows/execute/external/{}/test": external,
  "GET /workflow-executions/{}": execution,
  "GET /workflow-executions/{}/history": (ctx) => ctx.slice(execution(ctx)._history),
  "POST /workflow-executions/{}/cancel": (ctx) => {
    if (execution(ctx).status !== "Running") throw badRequest("The workflow execution is already finished.");
  },
  "GET /workflow-library": (ctx) => ctx.slice([...ACTIONS, ...TRIGGERS, ...OPERATORS]),
  "GET /workflow-library/actions": (ctx) => ctx.page(ACTIONS),
  "GET /workflow-library/triggers": (ctx) => ctx.page(TRIGGERS),
  "GET /workflow-library/operators": (ctx) => ctx.slice(OPERATORS),
};

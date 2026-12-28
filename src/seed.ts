import { DEFAULT_CLIENT_ID, DEFAULT_CLIENT_SECRET } from "./auth.ts";
import type { Emulator } from "./emulator.ts";
import { event, grant, newAccount, processIdentity, ref } from "./model.ts";
import type { Json } from "./schema.ts";
import { type Obj, type Store, stableId, stableUuid } from "./store.ts";

/**
 * The demo tenant: "Acme", 20 people, 4 sources, and access that hangs together.
 * IDs come from names, so they are the same on every start.
 */
const T0 = "2026-01-05T09:00:00.000Z";
const stamps = { created: T0, modified: T0 };

// alias, first, last, department, title, manager, city, country, lifecycle state
const PEOPLE: [string, string, string, string, string, string, string, string, string][] = [
  ["grace.kim", "Grace", "Kim", "Executive", "Chief Executive Officer", "", "Austin", "US", "active"],
  ["omar.haddad", "Omar", "Haddad", "Engineering", "VP Engineering", "grace.kim", "Austin", "US", "active"],
  ["lena.fischer", "Lena", "Fischer", "Finance", "Chief Financial Officer", "grace.kim", "Berlin", "DE", "active"],
  ["marcus.reid", "Marcus", "Reid", "Sales", "VP Sales", "grace.kim", "London", "GB", "active"],
  ["priya.nair", "Priya", "Nair", "Human Resources", "HR Director", "grace.kim", "Austin", "US", "active"],
  ["tomas.silva", "Tomás", "Silva", "IT", "IT Director", "grace.kim", "Lisbon", "PT", "active"],
  ["amelie.durand", "Amélie", "Durand", "Engineering", "Engineering Manager", "omar.haddad", "Paris", "FR", "active"],
  ["noah.bennett", "Noah", "Bennett", "Engineering", "Senior Software Engineer", "amelie.durand", "Austin", "US", "active"],
  ["yuki.tanaka", "Yuki", "Tanaka", "Engineering", "Software Engineer", "amelie.durand", "Tokyo", "JP", "active"],
  ["ines.moreau", "Inès", "Moreau", "Engineering", "Software Engineer", "amelie.durand", "Paris", "FR", "active"],
  ["david.okafor", "David", "Okafor", "Engineering", "Site Reliability Engineer", "omar.haddad", "London", "GB", "active"],
  ["clara.jensen", "Clara", "Jensen", "Finance", "Accounts Payable Lead", "lena.fischer", "Berlin", "DE", "active"],
  ["samir.patel", "Samir", "Patel", "Finance", "Financial Analyst", "lena.fischer", "London", "GB", "active"],
  ["olivia.martin", "Olivia", "Martin", "Sales", "Account Executive", "marcus.reid", "London", "GB", "active"],
  ["jack.turner", "Jack", "Turner", "Sales", "Account Executive", "marcus.reid", "Austin", "US", "active"],
  ["sofia.rossi", "Sofia", "Rossi", "Sales", "Sales Operations Analyst", "marcus.reid", "Milan", "IT", "active"],
  ["ethan.clark", "Ethan", "Clark", "Human Resources", "HR Generalist", "priya.nair", "Austin", "US", "active"],
  ["hannah.wolf", "Hannah", "Wolf", "IT", "Systems Administrator", "tomas.silva", "Berlin", "DE", "active"],
  ["ben.carter", "Ben", "Carter", "Sales", "Account Executive", "marcus.reid", "Austin", "US", "leaveOfAbsence"],
  ["nina.kovac", "Nina", "Kovac", "Engineering", "Software Engineer", "amelie.durand", "Berlin", "DE", "terminated"],
];

const STATES: [string, string, string, Json[], boolean][] = [
  ["Active", "active", "ACTIVE", [{ action: "ENABLE", sourceIds: null, excludeSourceIds: null, allSources: true }], false],
  ["Leave of Absence", "leaveOfAbsence", "INACTIVE_SHORT_TERM", [{ action: "DISABLE", sourceIds: null, excludeSourceIds: null, allSources: true }], false],
  ["Terminated", "terminated", "INACTIVE_LONG_TERM", [{ action: "DISABLE", sourceIds: null, excludeSourceIds: null, allSources: true }], true],
];

interface SourceSpec {
  name: string;
  connector: string;
  type: string;
  connectionType: "file" | "direct";
  owner: string;
  key: string;
  display: string;
  attributes: string[];
  group?: { attribute: string; type: string; values: [name: string, value: string, description: string, privileged?: boolean][] };
}

const group = (cn: string) => `CN=${cn},OU=Groups,DC=acme,DC=example`;
const SOURCES: SourceSpec[] = [
  {
    name: "HR System", connector: "delimited-file-angularsc", type: "DelimitedFile", connectionType: "file", owner: "priya.nair", key: "employeeId", display: "displayName",
    attributes: ["employeeId", "firstName", "lastName", "displayName", "email", "department", "title", "managerId", "city", "country", "startDate", "status"],
  },
  {
    name: "Active Directory", connector: "active-directory-angularsc", type: "Active Directory - Direct", connectionType: "direct", owner: "tomas.silva", key: "distinguishedName", display: "sAMAccountName",
    attributes: ["distinguishedName", "sAMAccountName", "givenName", "sn", "displayName", "mail", "department", "title"],
    group: {
      attribute: "memberOf", type: "group",
      values: [
        ["All Employees", group("All Employees"), "Every employee"],
        ["VPN Users", group("VPN Users"), "Remote access to the corporate network"],
        ["Engineering", group("Engineering"), "Engineering file shares and tools"],
        ["Production Admins", group("Production Admins"), "Administrator rights on production servers", true],
        ["Finance Shares", group("Finance Shares"), "Finance file shares"],
        ["HR Confidential", group("HR Confidential"), "Employee records", true],
        ["Domain Admins", group("Domain Admins"), "Full control of the domain", true],
      ],
    },
  },
  {
    name: "Salesforce", connector: "salesforce-angularsc", type: "Salesforce", connectionType: "direct", owner: "marcus.reid", key: "username", display: "name",
    attributes: ["username", "email", "firstName", "lastName", "name"],
    group: {
      attribute: "profiles", type: "profile",
      values: [
        ["Sales User", "SalesUser", "Create and edit opportunities"],
        ["Sales Reports", "SalesReports", "Read sales dashboards"],
        ["System Administrator", "SystemAdministrator", "Full control of Salesforce", true],
      ],
    },
  },
  {
    name: "Finance ERP", connector: "jdbc-angularsc", type: "JDBC", connectionType: "direct", owner: "lena.fischer", key: "login", display: "name",
    attributes: ["login", "name", "email"],
    group: {
      attribute: "groups", type: "group",
      values: [
        ["Create Vendors", "AP_VENDOR_CREATE", "Add new vendors"],
        ["Approve Payments", "AP_PAYMENT_APPROVE", "Release payments to vendors", true],
        ["View Ledger", "GL_VIEW", "Read the general ledger"],
      ],
    },
  },
];

const PROFILES: [name: string, description: string, source: string, entitlements: string[], owner: string][] = [
  ["Employee Basics", "Standard access for everyone", "Active Directory", ["All Employees", "VPN Users"], "tomas.silva"],
  ["Engineering Tools", "Shares and tools for engineers", "Active Directory", ["Engineering"], "omar.haddad"],
  ["Production Access", "Administrator rights on production", "Active Directory", ["Production Admins"], "omar.haddad"],
  ["CRM User", "Daily work in Salesforce", "Salesforce", ["Sales User", "Sales Reports"], "marcus.reid"],
  ["Vendor Management", "Create and maintain vendors", "Finance ERP", ["Create Vendors", "View Ledger"], "lena.fischer"],
  ["Payment Approval", "Approve outgoing payments", "Finance ERP", ["Approve Payments", "View Ledger"], "lena.fischer"],
];

const ROLES: [name: string, description: string, profiles: string[], owner: string, department?: string][] = [
  ["Employee", "Access that every employee gets", ["Employee Basics"], "priya.nair", "*"],
  ["Engineer", "Access for the engineering department", ["Engineering Tools"], "omar.haddad", "Engineering"],
  ["Sales Representative", "Access for the sales department", ["CRM User"], "marcus.reid", "Sales"],
  ["Finance Analyst", "Access for finance, on request", ["Vendor Management"], "lena.fischer"],
];

export function seed(emulator: Emulator): void {
  const { store, config, adminId } = emulator;
  const put = (path: string, item: Obj) => store.collection(path).put(item);

  const admin = identity("slpt.admin", "SailPoint", "Admin", { department: "IT", title: "Tenant Administrator", email: `slpt.admin@${config.org}.example` }, "active");
  put("/identities", admin);
  put("/personal-access-tokens", {
    id: DEFAULT_CLIENT_ID, name: "Emulator default token", scope: ["sp:scopes:all"], owner: ref(admin, "IDENTITY"), created: T0, lastUsed: null, managed: false,
    accessTokenValiditySeconds: 43_200, expirationDate: null, userAwareTokenNeverExpires: true, _secret: DEFAULT_CLIENT_SECRET,
  });
  store.setValue("/org-config", {
    orgName: config.org, timeZone: "America/Chicago", lcsChangeHonorsSourceEnableFeature: false, armCustomerId: null, armSapSystemIdMappings: null, armAuth: null, armDb: null, armSsoUrl: null,
    iaiEnableCertificationRecommendations: false, iaiEnableAccessRequestRecommendations: false, segmentationEnabled: true,
  });
  store.setValue("/access-request-config", {
    approvalsMustBeExternal: false, autoApprovalEnabled: false, reauthorizationEnabled: false,
    requestOnBehalfOfConfig: { allowRequestOnBehalfOfAnyoneByAnyone: true, allowRequestOnBehalfOfEmployeeByManager: true },
    entitlementRequestConfig: { allowEntitlementRequest: true, requestCommentsRequired: false, deniedCommentsRequired: false, grantRequestApprovalSchemes: "sourceOwner" },
  });
  for (const [name, displayName] of [["uid", "User Name"], ["firstname", "First Name"], ["lastname", "Last Name"], ["displayName", "Display Name"], ["email", "Work Email"], ["department", "Department"], ["title", "Job Title"], ["city", "City"], ["country", "Country"], ["startDate", "Start Date"], ["identificationNumber", "Employee Number"], ["cloudLifecycleState", "Lifecycle State"]]) {
    put("/identity-attributes", { name, displayName, standard: name !== "city" && name !== "title", type: "string", multi: false, searchable: true, system: name === "uid", sources: [] });
  }
  transforms(store);
  if (config.empty) return;

  const byAlias = new Map<string, Obj>([["slpt.admin", admin]]);
  PEOPLE.forEach(([alias, first, last, department, title, , city, country, state], i) => {
    const person = identity(alias, first, last, { department, title, city, country, email: `${alias}@${config.org}.example`, identificationNumber: String(1001 + i), startDate: `${2015 + (i % 10)}-${String((i % 12) + 1).padStart(2, "0")}-01` }, state);
    byAlias.set(alias, put("/identities", person));
  });
  const who = (alias: string) => byAlias.get(alias)!;
  for (const [alias, , , , , manager] of PEOPLE) {
    if (!manager) continue;
    who(alias).managerRef = ref(who(manager), "IDENTITY");
    who(manager).isManager = true;
  }

  const cluster = put("/managed-clusters", {
    id: stableId("cluster"), name: "Acme VA Cluster", pod: config.pod, org: config.org, type: "idn", configuration: { gmtOffset: "-6" }, description: "Virtual appliances in the Austin data center",
    clientType: "VA", ccgVersion: "v01", pinnedConfig: false, operational: true, status: "NORMAL", clientIds: [stableId("va")], serviceCount: SOURCES.length, ccId: "1001",
    logConfiguration: { clientId: stableId("va"), durationMinutes: 60, expiration: T0, rootLevel: "INFO", logLevels: {} }, createdAt: T0, updatedAt: T0,
  });
  put("/managed-clients", {
    id: stableId("va"), clientId: stableUuid("va"), clusterId: cluster.id, description: "Virtual appliance 1", name: "acme-va-01", type: "VA", clusterType: "idn", ipAddress: "10.0.0.11", status: "NORMAL",
    ccId: 1001, alertKey: null, lastSeen: T0, sinceLastSeen: "0", vaVersion: "va-emulator-1", createdAt: T0, updatedAt: T0, provisionStatus: "PROVISIONED", cpos: false,
  });

  const sources = new Map<string, Obj>();
  const entitlements = new Map<string, Obj>();
  for (const spec of SOURCES) {
    const id = stableId(`source:${spec.name}`);
    const schemas: Obj[] = [schema(spec, id, "account")];
    if (spec.group) schemas.push(schema(spec, id, spec.group.type));
    for (const s of schemas) put(`/sources/${id}/schemas`, s);
    const source = put("/sources", {
      id, name: spec.name, description: `${spec.name} of Acme`, owner: ref(who(spec.owner), "IDENTITY"), cluster: spec.connectionType === "file" ? null : ref(cluster, "CLUSTER"),
      accountCorrelationConfig: { type: "ACCOUNT_CORRELATION_CONFIG", id: stableId(`correlation:${spec.name}`), name: `${spec.name} Account Correlation` },
      accountCorrelationRule: null, managerCorrelationMapping: null, managerCorrelationRule: null, beforeProvisioningRule: null,
      schemas: schemas.map((s) => ref(s, "CONNECTOR_SCHEMA")), passwordPolicies: null, features: spec.connectionType === "file" ? ["NO_RANDOM_ACCESS", "DIRECT_PERMISSIONS"] : ["AUTHENTICATE", "ENABLE", "UNLOCK", "SEARCH"],
      type: spec.type, connector: spec.connector, connectorClass: `emulator.${spec.type.replace(/\W/g, "")}Connector`, connectorAttributes: { cloudDisplayName: spec.name, healthy: true }, deleteThreshold: 10,
      authoritative: spec.name === "HR System", managementWorkgroup: null, healthy: true, status: "SOURCE_STATE_HEALTHY", since: T0, connectorId: spec.connector, connectorName: spec.type,
      connectionType: spec.connectionType, connectorImplementationId: spec.connector, ...stamps, credentialProviderEnabled: false, category: null,
    });
    store.setValue(`/sources/${id}/correlation-config`, {
      id: stableId(`correlation:${spec.name}`), name: `${spec.name} Account Correlation`,
      attributeAssignments: [{ property: "email", value: spec.attributes.find((a) => /mail/.test(a)) ?? "email", operation: "EQ", complex: false, ignoreCase: true, matchMode: null, filterString: null }],
    });
    sources.set(spec.name, source);
    for (const [name, value, description, privileged = false] of spec.group?.values ?? []) {
      entitlements.set(name, put("/entitlements", {
        id: stableId(`entitlement:${spec.name}:${name}`), name, attribute: spec.group!.attribute, value, sourceSchemaObjectType: spec.group!.type, description,
        privileged, privilegeLevel: { direct: privileged ? "HIGH" : "LOW", setBy: "emulator", setByType: null, inherited: null, effective: privileged ? "HIGH" : "LOW" }, tags: null, cloudGoverned: false, requestable: !privileged,
        owner: ref(who(spec.owner), "IDENTITY"), additionalOwners: null, manuallyUpdatedFields: null, accessModelMetadata: { attributes: [] }, ...stamps, source: ref(source, "SOURCE"), attributes: { [spec.group!.attribute]: value }, segments: [], directPermissions: [],
      }));
    }
  }

  const profiles = new Map<string, Obj>();
  for (const [name, description, source, names, owner] of PROFILES) {
    profiles.set(name, put("/access-profiles", {
      id: stableId(`access-profile:${name}`), name, description, ...stamps, enabled: true, owner: ref(who(owner), "IDENTITY"), source: ref(sources.get(source), "SOURCE"), entitlements: names.map((n) => ref(entitlements.get(n), "ENTITLEMENT")),
      requestable: true, accessRequestConfig: requestConfig("MANAGER"), revocationRequestConfig: { approvalSchemes: [] }, segments: [], accessModelMetadata: { attributes: [] }, provisioningCriteria: null, additionalOwners: null, privilegeLevel: null,
    }));
  }
  for (const [name, description, names, owner, department] of ROLES) {
    const criteria = !department ? null : {
      operation: department === "*" ? "NOT_EQUALS" : "EQUALS", key: { type: "IDENTITY", property: "attribute.department", sourceId: null }, stringValue: department === "*" ? "None" : department, children: [],
    };
    put("/roles", {
      id: stableId(`role:${name}`), name, description, ...stamps, owner: ref(who(owner), "IDENTITY"), additionalOwners: null, accessProfiles: names.map((n) => ref(profiles.get(n), "ACCESS_PROFILE")), entitlements: [],
      membership: criteria ? { type: "STANDARD", criteria: wrap(criteria), identities: null } : null, legacyMembershipInfo: null, enabled: true, requestable: !criteria, accessRequestConfig: requestConfig("OWNER"),
      revocationRequestConfig: { commentsRequired: false, denialCommentsRequired: false, approvalSchemes: [] }, segments: [], dimensional: false, dimensionRefs: null, accessModelMetadata: { attributes: [] }, privilegeLevel: null,
    });
  }

  accounts(store, sources, who);
  for (const [alias] of PEOPLE) processIdentity(store, who(alias));
  grant(store, who("clara.jensen"), "ROLE", stableId("role:Finance Analyst"));
  // Samir can both create vendors and approve payments, which the SOD policy below forbids.
  grant(store, who("samir.patel"), "ROLE", stableId("role:Finance Analyst"));
  grant(store, who("samir.patel"), "ACCESS_PROFILE", stableId("access-profile:Payment Approval"));
  grant(store, who("david.okafor"), "ACCESS_PROFILE", stableId("access-profile:Production Access"));
  grant(store, who("hannah.wolf"), "ENTITLEMENT", entitlements.get("Domain Admins")!.id);
  for (const alias of ["ben.carter", "nina.kovac"]) {
    for (const account of store.collection("/accounts").all()) if (account.identityId === who(alias).id) account.disabled = true;
  }
  stableAccounts(store);

  profile(store, sources.get("HR System")!, who("priya.nair"));
  governance(store, who, entitlements);
  event(emulator, { type: "AUTH", action: "AUTHENTICATION-103", operation: "REQUEST", name: "Request Authentication Passed", actor: admin, target: admin });

  function identity(alias: string, first: string, last: string, attributes: Obj, state: string): Obj {
    const name = `${first} ${last}`;
    const active = state === "active";
    return {
      id: alias === "slpt.admin" ? adminId : stableId(`identity:${alias}`), name, ...stamps, alias, emailAddress: attributes.email, processingState: null, identityStatus: active ? "ACTIVE" : "DISABLED", managerRef: null, isManager: false, lastRefresh: T0,
      attributes: { uid: alias, firstname: first, lastname: last, displayName: name, ...attributes, cloudLifecycleState: state }, lifecycleState: { stateName: state, manuallyUpdated: false }, isProtected: alias === "slpt.admin", processingDetails: null,
      _state: STATES.find((s) => s[1] === state)![2], _grants: {},
    };
  }
}

const wrap = (criteria: Obj) => ({ operation: "OR", key: null, stringValue: null, children: [{ operation: "AND", key: null, stringValue: null, children: [criteria] }] });
const requestConfig = (approverType: string) => ({ commentsRequired: false, denialCommentsRequired: false, reauthorizationRequired: false, requireEndDate: false, approvalSchemes: [{ approverType, approverId: null }] });

function schema(spec: SourceSpec, sourceId: string, name: string): Obj {
  const isAccount = name === "account";
  const attribute = (a: string, extra: Obj = {}) => ({ name: a, nativeName: null, type: "STRING", schema: null, description: "", isMulti: false, isEntitlement: false, isGroup: false, isManaged: false, ...extra });
  const groupId = stableId(`schema:${sourceId}:${spec.group?.type}`);
  return {
    id: stableId(`schema:${sourceId}:${name}`), name, nativeObjectType: isAccount ? "User" : name, identityAttribute: isAccount ? spec.key : "value", displayAttribute: isAccount ? spec.display : "name", hierarchyAttribute: null, includePermissions: false, features: [], configuration: {},
    attributes: isAccount
      ? [...spec.attributes.map((a) => attribute(a)), ...(spec.group ? [attribute(spec.group.attribute, { isMulti: true, isEntitlement: true, isGroup: true, isManaged: true, schema: { type: "CONNECTOR_SCHEMA", id: groupId, name: spec.group.type } })] : [])]
      : ["value", "name", "description"].map((a) => attribute(a)),
    ...stamps,
  };
}

function accounts(store: Store, sources: Map<string, Obj>, who: (alias: string) => Obj): void {
  const add = (source: Obj, identity: Obj | undefined, native: string, attributes: Obj, name: string) =>
    store.collection("/accounts").put({ ...newAccount(store, source, identity, native, attributes, "AGGREGATED"), id: stableId(`account:${source.name}:${native}`), name, ...stamps });
  const [hr, ad] = [sources.get("HR System")!, sources.get("Active Directory")!];
  for (const [alias, first, last, department, title, manager, city, country, state] of PEOPLE) {
    const identity = who(alias);
    const a = identity.attributes;
    add(hr, identity, a.identificationNumber, {
      employeeId: a.identificationNumber, firstName: first, lastName: last, displayName: identity.name, email: a.email, department, title, managerId: manager ? who(manager).attributes.identificationNumber : "", city, country, startDate: a.startDate, status: state,
    }, identity.name);
    const dn = `CN=${identity.name},OU=${department},DC=acme,DC=example`;
    add(ad, identity, dn, { distinguishedName: dn, sAMAccountName: alias, givenName: first, sn: last, displayName: identity.name, mail: a.email, department, title, memberOf: [] }, alias);
  }
  const orphan = "CN=svc-backup,OU=Service Accounts,DC=acme,DC=example";
  add(ad, undefined, orphan, { distinguishedName: orphan, sAMAccountName: "svc-backup", displayName: "Backup service", memberOf: [group("Domain Admins")] }, "svc-backup");
}

/** Provisioning during the seed made accounts with random IDs. Gives them stable ones. */
function stableAccounts(store: Store): void {
  const accounts = store.collection("/accounts");
  for (const account of accounts.all()) {
    const id = stableId(`account:${account.sourceName}:${account.nativeIdentity}`);
    accounts.delete(account);
    accounts.put({ ...account, id, ...stamps });
  }
}

function profile(store: Store, source: Obj, owner: Obj): void {
  const id = stableId("identity-profile:Employees");
  const map = (name: string, attributeName: string, from = source) => ({ identityAttributeName: name, transformDefinition: { type: "accountAttribute", attributes: { sourceName: from.name, sourceId: from.id, attributeName } } });
  const directory = store.collection("/sources").get("Active Directory")!;
  store.collection("/identity-profiles").put({
    id, name: "Employees", ...stamps, description: "Everyone in the HR system", owner: ref(owner, "IDENTITY"), priority: 10, authoritativeSource: ref(source, "SOURCE"), identityRefreshRequired: false, identityCount: PEOPLE.length,
    identityAttributeConfig: {
      enabled: true,
      attributeTransforms: [map("uid", "sAMAccountName", directory), map("firstname", "firstName"), map("lastname", "lastName"), map("displayName", "displayName"), map("email", "email"), map("department", "department"), map("title", "title"), map("city", "city"), map("country", "country")],
    },
    identityExceptionReportReference: null, hasTimeBasedAttr: false,
  });
  STATES.forEach(([name, technicalName, identityState, accountActions, removeAll], i) => {
    store.collection(`/identity-profiles/${id}/lifecycle-states`).put({
      id: stableId(`lifecycle-state:${technicalName}`), name, ...stamps, enabled: true, technicalName, description: null, identityCount: PEOPLE.filter((p) => p[8] === technicalName).length,
      emailNotificationOption: { notifyManagers: false, notifyAllAdmins: false, notifySpecificUsers: false, emailAddressList: [] }, accountActions, accessProfileIds: [], identityState,
      accessActionConfiguration: { removeAllAccessEnabled: removeAll }, priority: (i + 1) * 10,
    });
  });
}

function transforms(store: Store): void {
  const add = (name: string, type: string, attributes: Json, internal: boolean) => store.collection("/transforms").put({ id: stableUuid(`transform:${name}`), name, type, attributes, internal });
  add("ToUpper", "upper", { requiresPeriodicRefresh: false }, true);
  add("ToLower", "lower", { requiresPeriodicRefresh: false }, true);
  add("Remove Diacritical Marks", "decomposeDiacriticalMarks", {}, false);
  add("Country Name to Code", "iso3166", { format: "alpha2" }, false);
  add("Department Code", "lookup", { table: { Engineering: "ENG", Finance: "FIN", Sales: "SAL", "Human Resources": "HR", IT: "IT", default: "GEN" }, input: { type: "identityAttribute", attributes: { name: "department" } } }, false);
}

function governance(store: Store, who: (alias: string) => Obj, entitlements: Map<string, Obj>): void {
  const put = (path: string, item: Obj) => store.collection(path).put(item);
  const members = ["tomas.silva", "hannah.wolf", "omar.haddad"].map(who);
  const groupId = stableId("workgroup:Access Reviewers");
  const owner = who("tomas.silva");
  put("/workgroups", { id: groupId, name: "Access Reviewers", description: "Reviews requests for privileged access", owner: { ...ref(owner, "IDENTITY"), displayName: owner.name, emailAddress: owner.emailAddress }, memberCount: members.length, connectionCount: 0, ...stamps });
  for (const m of members) put(`/workgroups/${groupId}/members`, { ...ref(m, "IDENTITY"), email: m.emailAddress });

  const criteria = (name: string, names: string[]) => ({ name, criteriaList: names.map((n) => ref(entitlements.get(n), "ENTITLEMENT")) });
  const finance = who("lena.fischer");
  put("/sod-policies", {
    id: stableUuid("sod:vendors-payments"), name: "Vendors and payments", ...stamps, description: "Nobody may both create vendors and approve payments", ownerRef: ref(finance, "IDENTITY"), creatorRef: null, secondaryOwnerRefs: [], allowedControls: [], level: "HIGH", externalPolicyReference: null,
    policyQuery: `@access(id:${entitlements.get("Create Vendors")!.id}) AND @access(id:${entitlements.get("Approve Payments")!.id})`, compensatingControls: null, correctionAdvice: "Remove one of the two", state: "ENFORCED", tags: [], creatorId: finance.id, modifierId: null,
    violationOwnerAssignmentConfig: { assignmentRule: "MANAGER", ownerRef: null }, scheduled: false, type: "CONFLICTING_ACCESS_BASED", conflictingAccessCriteria: { leftCriteria: criteria("Create vendors", ["Create Vendors"]), rightCriteria: criteria("Approve payments", ["Approve Payments"]) },
  });
  put("/tags", { id: stableUuid("tag:PCI"), name: "PCI", ...stamps, tagCategoryRefs: [] });

  const workflowOwner = ref(who("tomas.silva"), "IDENTITY");
  put("/workflows", {
    id: stableUuid("workflow:New joiner email"), name: "New joiner email", description: "Sends a welcome email when an identity is created", owner: workflowOwner, creator: workflowOwner, modifiedBy: workflowOwner, ...stamps, enabled: true, executionCount: 0, failureCount: 0,
    definition: {
      start: "Send Email",
      steps: {
        "Send Email": { actionId: "sp:send-email", attributes: { body: "Welcome to Acme", from: "no-reply@acme.example", "recipientId.$": "$.identity.id", subject: "Welcome" }, nextStep: "success", type: "ACTION", versionNumber: 2 },
        success: { type: "success" },
      },
    },
    trigger: { type: "EVENT", displayName: "", attributes: { id: "idn:identity-created", "filter.$": "$.attributes[?(@.cloudLifecycleState == 'active')]" } },
  });
  put("/rules", { id: stableId("rule:Generate Username"), name: "Generate Username", type: "AttributeGenerator", description: "Cloud rule placeholder", ...stamps, sourceCode: { version: "1.0", script: "return identity.getName();" } });
  put("/connector-rules", { id: stableId("connector-rule:Trim HR values"), name: "Trim HR values", description: "Trims every value of an HR record", type: "BuildMap", signature: null, sourceCode: { version: "1.0", script: "return map;" }, attributes: {}, ...stamps });
}

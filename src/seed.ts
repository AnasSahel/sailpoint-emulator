import { DEFAULT_CLIENT_ID, DEFAULT_CLIENT_SECRET } from "./auth.ts";
import type { Emulator } from "./emulator.ts";
import { type AccessType, event, grant, newAccount, processIdentity, ref } from "./model.ts";
import { type Pack, PackError, type Person, type SourceSpec } from "./pack.ts";
import type { Json } from "./schema.ts";
import { type Obj, type Store, stableId, stableUuid } from "./store.ts";

/**
 * Fills a tenant: first what every tenant has, then the people, sources and access of a company.
 * IDs come from names, so they are the same on every start.
 */
const T0 = "2026-01-05T09:00:00.000Z";
const stamps = { created: T0, modified: T0 };
const ADMIN = "slpt.admin";

const IDENTITY_ATTRIBUTES = [["uid", "User Name"], ["firstname", "First Name"], ["lastname", "Last Name"], ["displayName", "Display Name"], ["email", "Work Email"], ["department", "Department"], ["title", "Job Title"], ["city", "City"], ["country", "Country"], ["startDate", "Start Date"], ["identificationNumber", "Employee Number"], ["cloudLifecycleState", "Lifecycle State"]] as const;

/** Things that files refer to by name. */
class Names {
  readonly #kind: string;
  readonly #items = new Map<string, Obj>();

  constructor(kind: string) {
    this.#kind = kind;
  }

  add(name: string, item: Obj, at: string): Obj {
    if (this.#items.has(name)) throw new PackError(`${at}: there are two ${this.#kind}s called "${name}".`);
    this.#items.set(name, item);
    return item;
  }

  get(name: string, at: string): Obj {
    const found = this.#items.get(name);
    if (!found) throw new PackError(`${at}: there is no ${this.#kind} "${name}".`);
    return found;
  }

  values(): Obj[] {
    return [...this.#items.values()];
  }
}

/** Entitlements of different sources can share a name. `Source/Name` tells them apart. */
class Entitlements extends Names {
  constructor() {
    super("entitlement");
  }

  override get(name: string, at: string): Obj {
    const same = this.values().filter((e) => e.name === name);
    if (same.length > 1) throw new PackError(`${at}: several sources have an entitlement "${name}". Write "${same[0]!.source.name}/${name}", for example.`);
    return same[0] ?? super.get(name, at);
  }
}

interface Company {
  emulator: Emulator;
  store: Store;
  pack: Pack;
  put: (path: string, item: Obj) => Obj;
  people: Names;
  sources: Names;
  entitlements: Entitlements;
  profiles: Names;
  roles: Names;
}

/** Without a pack, the tenant has only its administrator. */
export function seed(emulator: Emulator, pack?: Pack): void {
  const { store } = emulator;
  const put = (path: string, item: Obj) => store.collection(path).put(item);
  const admin = put("/identities", identity(emulator, { alias: ADMIN, firstName: "SailPoint", lastName: "Admin", state: "active", attributes: { department: "IT", title: "Tenant Administrator" } }, "ACTIVE"));
  basics(emulator, admin);
  if (!pack) return;

  const company: Company = { emulator, store, pack, put, people: new Names("person"), sources: new Names("source"), entitlements: new Entitlements(), profiles: new Names("access profile"), roles: new Names("role") };
  store.setValue("/_company", { name: pack.name, version: pack.version });
  company.people.add(ADMIN, admin, "people.csv");
  people(company);
  sources(company);
  access(company);
  accounts(company);
  grants(company);
  identityProfiles(company);
  objects(company);
  event(emulator, { type: "AUTH", action: "AUTHENTICATION-103", operation: "REQUEST", name: "Request Authentication Passed", actor: admin, target: admin });
}

/** What every tenant has. */
function basics({ store, config }: Emulator, admin: Obj): void {
  const put = (path: string, item: Obj) => store.collection(path).put(item);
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
  for (const [name, displayName] of IDENTITY_ATTRIBUTES) put("/identity-attributes", identityAttribute(name, displayName, name !== "city" && name !== "title"));
  for (const [name, type] of [["ToUpper", "upper"], ["ToLower", "lower"]]) put("/transforms", { id: stableUuid(`transform:${name}`), name, type, attributes: { requiresPeriodicRefresh: false }, internal: true });
}

const identityAttribute = (name: string, displayName: string, standard: boolean): Obj => ({ name, displayName, standard, type: "string", multi: false, searchable: true, system: name === "uid", sources: [] });

function identity(emulator: Emulator, person: Pick<Person, "alias" | "firstName" | "lastName" | "state" | "attributes">, state: string, employeeNumber?: string): Obj {
  const { alias, firstName, lastName } = person;
  const name = `${firstName} ${lastName}`;
  const attributes = { email: `${alias}@${emulator.config.org}.example`, ...person.attributes, ...(employeeNumber && { identificationNumber: employeeNumber }) };
  return {
    id: alias === ADMIN ? emulator.adminId : stableId(`identity:${alias}`), name, ...stamps, alias, emailAddress: attributes.email, processingState: null, identityStatus: state === "ACTIVE" ? "ACTIVE" : "DISABLED", managerRef: null, isManager: false, lastRefresh: T0,
    attributes: { uid: alias, firstname: firstName, lastname: lastName, displayName: name, ...attributes, cloudLifecycleState: person.state }, lifecycleState: { stateName: person.state, manuallyUpdated: false }, isProtected: alias === ADMIN, processingDetails: null,
    _state: state, _grants: {},
  };
}

const stateOf = (pack: Pack, person: Person) => pack.states.find((s) => s.technicalName === person.state)!;

function people({ emulator, pack, put, people }: Company): void {
  for (const column of pack.columns) {
    if (["alias", "firstName", "lastName", "manager", "state", "employeeNumber"].includes(column) || IDENTITY_ATTRIBUTES.some(([name]) => name === column)) continue;
    put("/identity-attributes", identityAttribute(column, column.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase()), false));
  }
  for (const person of pack.people) people.add(person.alias, put("/identities", identity(emulator, person, stateOf(pack, person).identityState, person.employeeNumber)), person.at);
  for (const { alias, manager, at } of pack.people) {
    if (!manager) continue;
    people.get(alias, at).managerRef = ref(people.get(manager, at), "IDENTITY");
    people.get(manager, at).isManager = true;
  }
}

function sources({ emulator, store, pack, put, people, sources, entitlements }: Company): void {
  if (!pack.sources.length) return;
  const { config } = emulator;
  const cluster = put("/managed-clusters", {
    id: stableId("cluster"), name: pack.cluster.name, pod: config.pod, org: config.org, type: "idn", configuration: { gmtOffset: "-6" }, description: pack.cluster.description,
    clientType: "VA", ccgVersion: "v01", pinnedConfig: false, operational: true, status: "NORMAL", clientIds: [stableId("va")], serviceCount: pack.sources.length, ccId: "1001",
    logConfiguration: { clientId: stableId("va"), durationMinutes: 60, expiration: T0, rootLevel: "INFO", logLevels: {} }, createdAt: T0, updatedAt: T0,
  });
  put("/managed-clients", {
    id: stableId("va"), clientId: stableUuid("va"), clusterId: cluster.id, description: "Virtual appliance 1", name: pack.cluster.appliance, type: "VA", clusterType: "idn", ipAddress: "10.0.0.11", status: "NORMAL",
    ccId: 1001, alertKey: null, lastSeen: T0, sinceLastSeen: "0", vaVersion: "va-emulator-1", createdAt: T0, updatedAt: T0, provisionStatus: "PROVISIONED", cpos: false,
  });

  for (const spec of pack.sources) {
    const at = `sources.json, source "${spec.name}"`;
    const { attributes, identityAttribute, displayAttribute } = spec.accountSchema;
    for (const a of [identityAttribute, displayAttribute]) if (!attributes.includes(a)) throw new PackError(`${at}: "${a}" is not in the attributes of accountSchema.`);
    const owner = ref(people.get(spec.owner, at), "IDENTITY");
    const id = stableId(`source:${spec.name}`);
    const schemas: Obj[] = [schema(spec, id, "account")];
    if (spec.entitlements) schemas.push(schema(spec, id, spec.entitlements.type));
    const correlation = { id: stableId(`correlation:${spec.name}`), name: `${spec.name} Account Correlation` };
    const source = put("/sources", {
      id, name: spec.name, description: spec.description ?? `${spec.name} of ${pack.name}`, owner, cluster: spec.connectionType === "file" ? null : ref(cluster, "CLUSTER"),
      accountCorrelationConfig: { type: "ACCOUNT_CORRELATION_CONFIG", ...correlation },
      accountCorrelationRule: null, managerCorrelationMapping: null, managerCorrelationRule: null, beforeProvisioningRule: null,
      schemas: schemas.map((s) => ref(s, "CONNECTOR_SCHEMA")), passwordPolicies: null, features: spec.connectionType === "file" ? ["NO_RANDOM_ACCESS", "DIRECT_PERMISSIONS"] : ["AUTHENTICATE", "ENABLE", "UNLOCK", "SEARCH"],
      type: spec.type, connector: spec.connector, connectorClass: `emulator.${spec.type.replace(/\W/g, "")}Connector`, connectorAttributes: { cloudDisplayName: spec.name, healthy: true }, deleteThreshold: 10,
      authoritative: pack.identityProfiles.some((p) => p.source === spec.name), managementWorkgroup: null, healthy: true, status: "SOURCE_STATE_HEALTHY", since: T0, connectorId: spec.connector, connectorName: spec.type,
      connectionType: spec.connectionType, connectorImplementationId: spec.connector, ...stamps, credentialProviderEnabled: false, category: null,
    });
    sources.add(spec.name, source, "sources.json");
    for (const s of schemas) put(`/sources/${id}/schemas`, s);
    store.setValue(`/sources/${id}/correlation-config`, {
      ...correlation, attributeAssignments: [{ property: "email", value: attributes.find((a) => /mail/.test(a)) ?? "email", operation: "EQ", complex: false, ignoreCase: true, matchMode: null, filterString: null }],
    });
    if (!spec.entitlements) continue;
    const { attribute, type, values } = spec.entitlements;
    for (const { name, value, description, privileged = false } of values) {
      const item: Obj = {
        id: stableId(`entitlement:${spec.name}:${name}`), name, attribute, value, sourceSchemaObjectType: type, description,
        privileged, privilegeLevel: { direct: privileged ? "HIGH" : "LOW", setBy: "emulator", setByType: null, inherited: null, effective: privileged ? "HIGH" : "LOW" }, tags: null, cloudGoverned: false, requestable: !privileged,
        owner, additionalOwners: null, manuallyUpdatedFields: null, accessModelMetadata: { attributes: [] }, ...stamps, source: ref(source, "SOURCE"), attributes: { [attribute]: value }, segments: [], directPermissions: [],
      };
      put("/entitlements", entitlements.add(`${spec.name}/${name}`, item, at));
    }
  }
}

function schema(spec: SourceSpec, sourceId: string, name: string): Obj {
  const isAccount = name === "account";
  const { accountSchema, entitlements } = spec;
  const attribute = (a: string, extra: Obj = {}) => ({ name: a, nativeName: null, type: "STRING", schema: null, description: "", isMulti: false, isEntitlement: false, isGroup: false, isManaged: false, ...extra });
  const groupId = stableId(`schema:${sourceId}:${entitlements?.type}`);
  return {
    id: stableId(`schema:${sourceId}:${name}`), name, nativeObjectType: isAccount ? "User" : name, identityAttribute: isAccount ? accountSchema.identityAttribute : "value", displayAttribute: isAccount ? accountSchema.displayAttribute : "name", hierarchyAttribute: null, includePermissions: false, features: [], configuration: {},
    attributes: isAccount
      ? [...accountSchema.attributes.map((a) => attribute(a)), ...(entitlements ? [attribute(entitlements.attribute, { isMulti: true, isEntitlement: true, isGroup: true, isManaged: true, schema: { type: "CONNECTOR_SCHEMA", id: groupId, name: entitlements.type } })] : [])]
      : ["value", "name", "description"].map((a) => attribute(a)),
    ...stamps,
  };
}

const requestConfig = (approverType: string) => ({ commentsRequired: false, denialCommentsRequired: false, reauthorizationRequired: false, requireEndDate: false, approvalSchemes: [{ approverType, approverId: null }] });

function access({ pack, put, people, sources, entitlements, profiles, roles }: Company): void {
  for (const { name, description, source, entitlements: names, owner, requestable = true } of pack.accessProfiles) {
    const at = `access.json, access profile "${name}"`;
    const from = sources.get(source, at);
    profiles.add(name, put("/access-profiles", {
      id: stableId(`access-profile:${name}`), name, description, ...stamps, enabled: true, owner: ref(people.get(owner, at), "IDENTITY"), source: ref(from, "SOURCE"), entitlements: names.map((n) => ref(entitlements.get(`${from.name}/${n}`, at), "ENTITLEMENT")),
      requestable, accessRequestConfig: requestConfig("MANAGER"), revocationRequestConfig: { approvalSchemes: [] }, segments: [], accessModelMetadata: { attributes: [] }, provisioningCriteria: null, additionalOwners: null, privilegeLevel: null,
    }), "access.json");
  }
  for (const { name, description, accessProfiles, owner, membership, requestable = !membership } of pack.roles) {
    const at = `access.json, role "${name}"`;
    const known = [...IDENTITY_ATTRIBUTES.map(([a]) => a as string), ...pack.columns];
    for (const { attribute } of membership ?? []) if (!known.includes(attribute)) throw new PackError(`${at}: there is no identity attribute "${attribute}".`);
    const children = membership?.map(({ attribute, operation, value }) => ({ operation, key: { type: "IDENTITY", property: `attribute.${attribute}`, sourceId: null }, stringValue: value, children: [] }));
    const criteria = children && { operation: "OR", key: null, stringValue: null, children: [{ operation: "AND", key: null, stringValue: null, children }] };
    roles.add(name, put("/roles", {
      id: stableId(`role:${name}`), name, description, ...stamps, owner: ref(people.get(owner, at), "IDENTITY"), additionalOwners: null, accessProfiles: accessProfiles.map((n) => ref(profiles.get(n, at), "ACCESS_PROFILE")), entitlements: [],
      membership: criteria ? { type: "STANDARD", criteria, identities: null } : null, legacyMembershipInfo: null, enabled: true, requestable, accessRequestConfig: requestConfig("OWNER"),
      revocationRequestConfig: { commentsRequired: false, denialCommentsRequired: false, approvalSchemes: [] }, segments: [], dimensional: false, dimensionRefs: null, accessModelMetadata: { attributes: [] }, privilegeLevel: null,
    }), "access.json");
  }
}

/** What `{name}` and the like stand for in an account attribute. */
function valuesOf({ emulator, people }: Company, person: Person): Record<string, string> {
  const { name, emailAddress } = people.get(person.alias, person.at);
  const { alias, firstName, lastName, state, employeeNumber } = person;
  return { ...person.attributes, alias, firstName, lastName, manager: person.manager, state, employeeNumber, name, email: emailAddress, org: emulator.config.org };
}

const hasAccount = (company: Company, spec: SourceSpec, person: Person): boolean => {
  if (!spec.accounts) return false;
  const values = valuesOf(company, person);
  return Object.entries(spec.accounts.where ?? {}).every(([column, value]) => (values[column] ?? "") === value);
};

function accounts(company: Company): void {
  const { store, pack, people, sources, entitlements } = company;
  const known = new Set([...pack.columns, "name", "email", "org"]);
  const byAlias = new Map(pack.people.map((p) => [p.alias, valuesOf(company, p)]));

  const perSource = pack.sources.map((spec) => {
    const at = `sources.json, source "${spec.name}"`;
    const { attributes: names, identityAttribute, displayAttribute } = spec.accountSchema;
    for (const a of [spec.accounts, ...(spec.uncorrelatedAccounts ?? [])].flatMap((x) => Object.keys(x?.attributes ?? {}))) if (!names.includes(a)) throw new PackError(`${at}: an account has "${a}", which is not in the attributes of accountSchema.`);
    for (const column of Object.keys(spec.accounts?.where ?? {})) if (!known.has(column)) throw new PackError(`${at}: people.csv has no column "${column}".`);
    const seen = new Set<string>();
    const add = (identity: Obj | undefined, attributes: Obj, groups: string[]) => {
      const native = attributes[identityAttribute];
      if (!native) throw new PackError(`${at}: an account${identity ? ` of ${identity.alias}` : ""} has no ${identityAttribute}.`);
      if (seen.has(native)) throw new PackError(`${at}: two accounts have the ${identityAttribute} "${native}".`);
      seen.add(native);
      if (spec.entitlements) attributes[spec.entitlements.attribute] = groups;
      store.collection("/accounts").put({ ...newAccount(store, sources.get(spec.name, at), identity, native, attributes, "AGGREGATED"), id: accountId(spec.name, native), name: attributes[displayAttribute] || native, ...stamps });
    };
    const fill = (template: string, person: Person) => template.replace(/\{(manager\.)?([^{}]*)\}/g, (all, ofManager, column) => {
      if (!known.has(column)) throw new PackError(`${at}: ${all} does not stand for anything. Known: ${[...known].join(", ")}, and the same after "manager.".`);
      return byAlias.get(ofManager ? person.manager : person.alias)?.[column] ?? "";
    });
    return { spec, at, add, fill };
  });

  for (const person of pack.people) {
    for (const { spec, at, add, fill } of perSource) {
      if (hasAccount(company, spec, person)) add(people.get(person.alias, at), Object.fromEntries(Object.entries(spec.accounts!.attributes).map(([a, template]) => [a, fill(template, person)])), []);
    }
  }
  for (const { spec, at, add } of perSource) {
    for (const { attributes, entitlements: groups = [] } of spec.uncorrelatedAccounts ?? []) add(undefined, { ...attributes }, groups.map((g) => entitlements.get(`${spec.name}/${g}`, at).value));
  }
}

const accountId = (source: string, native: string) => stableId(`account:${source}:${native}`);

function grants({ store, pack, people, entitlements, profiles, roles }: Company): void {
  for (const { alias, at } of pack.people) processIdentity(store, people.get(alias, at));
  pack.grants.forEach(({ person, role, accessProfile, entitlement }, i) => {
    const at = `access.json, grants[${i}]`;
    const wanted: [AccessType, Names, string | undefined][] = [["ROLE", roles, role], ["ACCESS_PROFILE", profiles, accessProfile], ["ENTITLEMENT", entitlements, entitlement]];
    const given = wanted.filter(([, , name]) => name !== undefined);
    if (given.length !== 1) throw new PackError(`${at} needs exactly one of: role, accessProfile, entitlement.`);
    const [type, names, name] = given[0]!;
    grant(store, people.get(person, at), type, names.get(name!, at).id);
  });

  const accounts = store.collection("/accounts");
  const disabled = new Set(pack.people.filter((p) => stateOf(pack, p).accounts === "DISABLE").map((p) => people.get(p.alias, p.at).id));
  for (const account of accounts.all()) {
    if (disabled.has(account.identityId)) account.disabled = true;
    // Provisioning made accounts with random IDs. This gives them stable ones.
    accounts.delete(account);
    accounts.put({ ...account, id: accountId(account.sourceName, account.nativeIdentity), ...stamps });
  }
}

function identityProfiles(company: Company): void {
  const { pack, put, people, sources } = company;
  const taken = new Names("identity profile");
  pack.identityProfiles.forEach(({ name, description, owner, source, priority, attributes }, index) => {
    const at = `lifecycle.json, identity profile "${name}"`;
    const id = stableId(`identity-profile:${name}`);
    const map = (identityAttributeName: string, mapping: Json) => {
      const { source: from, attribute: attributeName } = typeof mapping === "string" ? { source, attribute: mapping } : (mapping ?? {});
      const { id: sourceId, name: sourceName } = sources.get(from, at);
      if (!pack.sources.find((s) => s.name === from)!.accountSchema.attributes.includes(attributeName)) throw new PackError(`${at}: accounts on "${from}" have no attribute "${attributeName}".`);
      return { identityAttributeName, transformDefinition: { type: "accountAttribute", attributes: { sourceName, sourceId, attributeName } } };
    };
    const members = pack.people.filter((p) => hasAccount(company, pack.sources.find((s) => s.name === source)!, p));
    const authoritativeSource = ref(sources.get(source, at), "SOURCE");
    taken.add(name, put("/identity-profiles", {
      id, name, ...stamps, description, owner: ref(people.get(owner, at), "IDENTITY"), priority: priority ?? (index + 1) * 10, authoritativeSource, identityRefreshRequired: false, identityCount: members.length,
      identityAttributeConfig: { enabled: true, attributeTransforms: Object.entries(attributes ?? {}).map(([a, mapping]) => map(a, mapping)) },
      identityExceptionReportReference: null, hasTimeBasedAttr: false,
    }), "lifecycle.json");
    pack.states.forEach((state, i) => {
      put(`/identity-profiles/${id}/lifecycle-states`, {
        // The first profile's states keep the short key, so that Acme's IDs stay what they always were.
        id: stableId(`lifecycle-state:${index ? `${name}:` : ""}${state.technicalName}`), name: state.name, ...stamps, enabled: true, technicalName: state.technicalName, description: null, identityCount: members.filter((p) => p.state === state.technicalName).length,
        emailNotificationOption: { notifyManagers: false, notifyAllAdmins: false, notifySpecificUsers: false, emailAddressList: [] }, accountActions: [{ action: state.accounts, sourceIds: null, excludeSourceIds: null, allSources: true }], accessProfileIds: [], identityState: state.identityState,
        accessActionConfiguration: { removeAllAccessEnabled: state.removeAllAccess ?? false }, priority: (i + 1) * 10,
      });
    });
  });
}

/** Collections that other files fill, because their items depend on each other. */
const OWN_FILE: Record<string, string> = { identities: "people.csv", accounts: "sources.json", sources: "sources.json", entitlements: "sources.json", "access-profiles": "access.json", roles: "access.json", "identity-profiles": "lifecycle.json" };

/** Everything in objects/: API objects as SailPoint describes them, with names where the API has IDs. */
function objects(company: Company): void {
  const { emulator, store, pack, put } = company;
  const { generic, router, schemas } = emulator;
  // Rules have no list of their own in the public API, only a type in the configuration export.
  const isCollection = (route: string) => route === "/rules" || generic.isCollection(route);

  for (const [collection, items] of Object.entries(pack.objects)) {
    const file = `objects/${collection}.json`;
    if (OWN_FILE[collection]) throw new PackError(`${file}: these belong in ${OWN_FILE[collection]}.`);
    if (!isCollection(`/${collection}`)) throw new PackError(`${file}: the API has no collection "/${collection}" that the emulator can fill.`);
    const answer = (router.routes.get(`GET /${collection}/{}`) ?? router.routes.get(`POST /${collection}`))?.response?.schema;
    const node = answer === undefined ? undefined : schemas.get(answer);
    const has = (field: string) => node?.properties === undefined || node.properties[field] !== undefined;
    const usesUuid = node?.properties?.id !== undefined && String(schemas.get(node.properties.id).example ?? "").includes("-");
    const singular = collection.replace(/ies$/, "y").replace(/s$/, "");

    items.forEach((raw, i) => {
      const at = `${file}, ${raw.name ? `"${raw.name}"` : `[${i}]`}`;
      const { $nested = {}, ...item } = resolveNames(company, raw, at);
      if (!item.id && !item.name) throw new PackError(`${at} needs a name.`);
      const key = `${singular}:${item.name}`;
      const id = item.id ?? (usesUuid ? stableUuid(key) : stableId(key));
      if (store.collection(`/${collection}`).all().some((x) => x.id === id || (x.name && x.name === item.name))) throw new PackError(`${at}: this name or ID is taken.`);
      const full = { id, ...(has("created") && { created: T0 }), ...(has("modified") && { modified: T0 }), ...item };
      const problems = schemas.check(answer, schemas.shape(answer, full));
      if (problems.length) throw new PackError(`${at} does not fit SailPoint's API: ${problems.slice(0, 3).join("; ")}.`);
      put(`/${collection}`, full);
      for (const [name, children] of Object.entries<Json>($nested)) {
        if (!isCollection(`/${collection}/{}/${name}`)) throw new PackError(`${at}: the API has no collection "/${collection}/{id}/${name}".`);
        if (!Array.isArray(children)) throw new PackError(`${at}: $nested.${name} must be a list.`);
        for (const child of children) put(`/${collection}/${id}/${name}`, child);
      }
    });
  }
}

/**
 * Turns names into IDs. `{ "type": "IDENTITY", "name": "omar.haddad" }` gets its ID and display name.
 * In a text, `${SOURCE:HR System}` is an ID and `${IDENTITY:omar.haddad|emailAddress}` another field.
 */
function resolveNames({ people, sources, entitlements, profiles, roles }: Company, value: Obj, at: string): Obj {
  const types: Record<string, Names> = { IDENTITY: people, SOURCE: sources, ENTITLEMENT: entitlements, ACCESS_PROFILE: profiles, ROLE: roles };
  const walk = (v: Json): Json => {
    if (typeof v === "string") {
      return v.replace(/\$\{([A-Z_]+):([^}|]+)(?:\|(\w+))?\}/g, (all, type, name, field = "id") => {
        const found = types[type]?.get(name, at)[field];
        if (typeof found !== "string") throw new PackError(`${at}: ${all} does not stand for anything. Known types: ${Object.keys(types).join(", ")}.`);
        return found;
      });
    }
    if (Array.isArray(v)) return v.map(walk);
    if (typeof v !== "object" || v === null) return v;
    const out = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    const names = types[v.type];
    return names && typeof v.name === "string" && v.id === undefined ? { ...out, ...ref(names.get(v.name, at), v.type) } : out;
  };
  return walk(value);
}

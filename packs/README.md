# Companies

Each folder here is a company. Start one with `--company <name>`, or your own with `--company ./path/to/folder`. Made-up people only.

```
my-company/
  pack.json         required
  people.csv        required
  sources.json      sources, account fields, entitlements
  access.json       access profiles, roles, who was granted what
  lifecycle.json    identity profiles and lifecycle states
  objects/          anything else, one file per API collection
```

Files refer to things by name: people by `alias`, the rest by `name`. The administrator `slpt.admin` always exists. An unknown field, file or name stops the start with a message.

## pack.json

```json
{ "format": 1, "name": "My Company", "version": "1.0.0", "org": "my-company" }
```

`format` is the version of this file format, and `version` is that of your company. `org` is the tenant name and the domain of the email addresses: `ana.lopez@my-company.example`. You can add a `description`.

## people.csv

| Column | Meaning |
|---|---|
| `alias`, `firstName`, `lastName` | Required |
| `manager` | The manager's alias |
| `state` | A `technicalName` from `lifecycle.json`. Empty means `active` |
| `employeeNumber` | Empty means a number from 1001 up |
| `email` | Empty means `alias@org.example` |
| `startDate` | Like `2026-01-31` |
| any other | Becomes an identity attribute, such as `department` or `costCenter` |

## sources.json

```json
{
  "sources": [
    {
      "name": "Payroll", "type": "JDBC", "connector": "jdbc-angularsc", "connectionType": "direct", "owner": "ana.lopez",
      "accountSchema": { "identityAttribute": "login", "displayAttribute": "name", "attributes": ["login", "name", "boss"] },
      "entitlements": { "attribute": "groups", "type": "group", "values": [{ "name": "Approver", "value": "PAY_OK", "description": "Approve payroll", "privileged": true }] },
      "accounts": { "where": { "department": "Finance" }, "attributes": { "login": "{alias}", "name": "{name}", "boss": "{manager.email}" } }
    }
  ]
}
```

- `connectionType` is `direct`, or `file` for a CSV source.
- `accounts` gives people an account from the start: everyone, or those who match `where`. Leave it out when accounts should come from access only.
- Between braces goes any column of `people.csv`, `name`, `email` or `org`. `{manager.email}` and the like take it from the manager.
- `uncorrelatedAccounts` lists accounts that belong to nobody: `[{ "attributes": { … }, "entitlements": ["Approver"] }]`.
- `cluster`, next to `sources`, names the virtual appliances: `{ "name": …, "description": …, "appliance": … }`.

## access.json

```json
{
  "accessProfiles": [{ "name": "Payroll Approval", "description": "Approve payroll", "owner": "ana.lopez", "source": "Payroll", "entitlements": ["Approver"] }],
  "roles": [{ "name": "Finance", "description": "For finance", "owner": "ana.lopez", "accessProfiles": ["Payroll Approval"], "membership": [{ "attribute": "department", "operation": "EQUALS", "value": "Finance" }] }],
  "grants": [{ "person": "bo.lind", "accessProfile": "Payroll Approval" }]
}
```

- With `membership`, people who meet all criteria get the role by themselves. Without it, they request it. Operations: `EQUALS`, `NOT_EQUALS`, `CONTAINS`, `STARTS_WITH`, `ENDS_WITH`.
- A grant is access that someone already has. It names one `role`, `accessProfile` or `entitlement`.
- When two sources have an entitlement of the same name, write `Payroll/Approver`.

## lifecycle.json

```json
{
  "identityProfiles": [{ "name": "Employees", "description": "Everyone", "owner": "ana.lopez", "source": "HR", "attributes": { "email": "mail", "uid": { "source": "Payroll", "attribute": "login" } } }],
  "states": [
    { "name": "Active", "technicalName": "active", "identityState": "ACTIVE", "accounts": "ENABLE" },
    { "name": "Left", "technicalName": "left", "identityState": "INACTIVE_LONG_TERM", "accounts": "DISABLE", "removeAllAccess": true }
  ]
}
```

- The `source` of an identity profile becomes an authoritative source. Several profiles are possible.
- `attributes` maps identity attributes to account attributes of that source, or of another one.
- Without this file, `active` is the only state.

## objects/

`objects/tags.json` fills `/tags`, `objects/workflows.json` fills `/workflows`, and so on. Each file is a list of objects as SailPoint's API describes them. The ID and dates are added when you leave them out.

- `{ "type": "IDENTITY", "name": "ana.lopez" }` gets its ID. This works for `IDENTITY`, `SOURCE`, `ENTITLEMENT`, `ACCESS_PROFILE` and `ROLE`.
- In a text, `${ENTITLEMENT:Approver}` becomes the ID, and `${IDENTITY:ana.lopez|emailAddress}` another field.
- `"$nested": { "members": [ … ] }` fills the collection below an object, such as `/workgroups/{id}/members`.

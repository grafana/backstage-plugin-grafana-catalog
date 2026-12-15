## Getting started for local dev testing

Following the getting started directions in [Getting Started | Backstage Software Catalog and Developer Platform](https://backstage.io/docs/getting-started/)

```sh
$ npx @backstage/create-app@latest
```

Pick a name for your testing, `backstage` might be a good start.

Install the plugin:

```bash
cd backstage # or whatever name you picked
yarn --cwd packages/backend add @grafana/catalog-backend-module-grafana-servicemodel
```

Follow the [Grafana cloud access token](grafana-cloud-access-token.md) instructions to create your GrafanaCloud access Token. You will need this for the next section.

Make changes similar to this to `packages/backend/src/index.ts`:

```js
backend.add(import('@grafana/catalog-backend-module-grafana-servicemodel'));
```

Go get some test catalog data. I suggest the example data from Backstage: [backstage/packages/catalog-model/examples at master · backstage/backstage](https://github.com/backstage/backstage/tree/master/packages/catalog-model/examples). Place the contents of the Backstage `examples` dir in the `catalog` dir at the top-level of this directory.

Create an `app-config.local.yaml` that looks like this.

The `allow` selectors follow the same query pattern as the [Backstage API](https://backstage.io/docs/features/software-catalog/software-catalog-api/#filtering). The elements in the list will the OR'd together.

```yaml
# Backstage override configuration for your local development environment
grafanaCloudCatalogInfo:
  enable: true
  stack_slug: <YOUR STACK SLUG>
  grafana_endpoint: https://grafana.com
  token: <YOUR TOKEN>
  allow: # These will be ORed together. Services and Teams are the only thing that Grafana will do something interesting with.
    - kind=Component,spec.type=service
    - kind=Group,spec.type=team
  # Optional: the most ServiceModel API requests kept in flight at once (default 10).
  # Lower it if the API rate limits you, raise it if you have headroom and a large catalog.
  # max_concurrent_requests: 10
  # Optional: extra identifiers added to every Component's `spec.identifiers`, which Grafana uses
  # to match signals (alerts, SLOs...) to a service by labels other than `service_name`. Placeholders are written {{...}} because
  # Backstage expands ${...} in config as environment variables. See "Matching signals to services".
  # additional_identifiers:
  #   - key: entity_ref
  #     value: '{{entityRef}}'

# Setup a Catalog in the local directory
catalog:
  rules:
    - allow:
        [
          Component,
          API,
          Resource,
          Location,
          Template,
          User,
          Group,
          System,
          Domain,
          Library,
        ]
  locations:
    - type: file
      target: ../../catalog/all.yaml
      rules:
        - allow:
            [
              Component,
              Resource,
              Location,
              Template,
              User,
              Group,
              System,
              Domain,
              Library,
            ]
```

Change `package.json` to tell `yarn dev` to use this config:

```diff
  "scripts": {
    "dev": "concurrently \"yarn start\" \"yarn start-backend\"",
    "start": "yarn workspace app start",
-   "start-backend": "yarn workspace backend start",
+   "start-backend": "yarn workspace backend start --config ../../app-config.yaml --config ../../app-config.local.yaml",
    "build:backend": "yarn workspace backend build",
    "build:all": "backstage-cli repo build --all",

```

To start Backstage, run:

```
$ yarn dev
# or if you want debugging
$ LOG_LEVEL=debug yarn dev

```

## Matching signals to services

By default Grafana matches signals such as SLOs and incidents to a service by the `service_name` label, using the entity's `metadata.name`. A service can also carry `spec.identifiers`, a list of `key`/`value` pairs that Grafana uses to match on other labels. If your signals carry a different label, set `additional_identifiers`: each entry adds a `key`/`value` pair to the `spec.identifiers` of every Component sent to Grafana. Other kinds are unchanged, because Component is the only kind with `spec.identifiers`.

```yaml
grafanaCloudCatalogInfo:
  additional_identifiers:
    - key: entity_ref # the label on your alerts and SLOs
      value: '{{entityRef}}' # component:default/my-service
```

`value` is a template. These placeholders are available:

| Placeholder            | Value                                                     |
| ---------------------- | --------------------------------------------------------- |
| `{{entityRef}}`        | The entity reference, e.g. `component:default/my-service` |
| `{{kind}}`             | The lower-cased kind, e.g. `component`                    |
| `{{namespace}}`        | The lower-cased namespace, `default` when unset           |
| `{{name}}`             | `metadata.name`                                           |
| `{{annotation:<key>}}` | The value of an annotation                                |
| `{{label:<key>}}`      | The value of a label                                      |

Literal text can be mixed in, e.g. `svc-{{name}}`. An identifier whose template has a placeholder that resolves to nothing, such as an annotation the entity does not have, is left out for that entity. Identifiers an entity already declares in `spec.identifiers` are kept, and duplicates are dropped. Adding or changing this setting updates the entities already in Grafana on their next processing cycle. Removing it does not by itself clear identifiers already in Grafana: they are cleared when the entity next changes.

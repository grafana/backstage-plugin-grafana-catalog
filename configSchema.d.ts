export interface Config {
  grafanaCloudCatalogInfo?: {
    /**
     * @visibility backend
     *
     * @description Whether to enable the Grafana Cloud Catalog Plugin.
     */
    enable: boolean;

    /**
     * @visibility backend
     *
     * @description A list of Backstage Kinds + types to send to Grafana Cloud.
     * Note: User, System, and Domain do not have 'type' attributes
     *  e.g.
     *   allow: # These will be OR'd together
     *     - 'kind=Component,spec.type=service'
     *     - 'kind=Group,spec.type=team'
     */
    allow: string[];

    /**
     * @visibility backend
     *
     * @description The slug (string) of the stack to use for the Grafana service.
     */
    stack_slug: string;

    /**
     * @visibility backend
     *
     * @description The grafana.com server name. This will usually be https://grafana.com
     */
    grafana_endpoint: string;

    /**
     * @visibility backend
     *
     * @description The Cloud Access token you created in Grafana Cloud.
     */
    token: string;

    /**
     * @visibility backend
     *
     * @description The most ServiceModel API requests the plugin keeps in flight
     * at once. Lower it if the API rate limits you, raise it if you have headroom
     * and a large catalog. Must be a positive integer. Defaults to 10.
     */
    max_concurrent_requests?: number;

    /**
     * @visibility backend
     *
     * @description Extra identifiers added to `spec.identifiers` of every
     * Component sent to Grafana (no other kind has `spec.identifiers`). Grafana matches alerts, SLOs and other signals to
     * a service by `service_name`, or by any of its identifiers, so use this
     * when your signals carry a different label. `value` is a template:
     * `{{entityRef}}`, `{{kind}}`, `{{namespace}}`, `{{name}}`,
     * `{{annotation:<key>}}` or `{{label:<key>}}`. Written `{{...}}` because
     * Backstage expands `${...}` in config as environment variables. An
     * identifier that resolves to an empty value is left out for that entity.
     *  e.g.
     *   additional_identifiers:
     *     - key: entity_ref
     *       value: '{{entityRef}}'
     */
    additional_identifiers?: Array<{
      key: string;
      value: string;
    }>;
  };
}

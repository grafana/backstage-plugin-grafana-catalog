import { createHash } from 'crypto';
import { Entity, stringifyEntityRef } from '@backstage/catalog-model';
import { Config } from '@backstage/config';

/**
 * An extra identifier to attach to every uploaded entity.
 *
 * Grafana matches alerts, SLOs and other signals to a service by its
 * `spec.identifiers`, a list of key/value pairs. When the labels on those
 * signals are not the default `service_name`, an identifier tells Grafana
 * which label (key) and value to look for.
 *
 * `value` is a template. Placeholders are written `{{name}}`, not `${name}`,
 * because Backstage expands `${...}` in config files as environment variables.
 */
export interface AdditionalIdentifier {
  key: string;
  value: string;
}

/** The Grafana ServiceModel identifier shape: a label name and its value. */
export interface ServiceModelIdentifier {
  key: string;
  value: string;
}

const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;
const SIMPLE_PLACEHOLDERS = ['entityRef', 'kind', 'namespace', 'name'];
const PREFIXED_PLACEHOLDERS = ['annotation', 'label'];
const CONFIG_KEY = 'grafanaCloudCatalogInfo.additional_identifiers';

function validatePlaceholder(placeholder: string, where: string): void {
  if (SIMPLE_PLACEHOLDERS.includes(placeholder)) {
    return;
  }
  const colon = placeholder.indexOf(':');
  if (
    colon > 0 &&
    colon < placeholder.length - 1 &&
    PREFIXED_PLACEHOLDERS.includes(placeholder.slice(0, colon))
  ) {
    return;
  }
  throw new Error(
    `GrafanaServiceModelProcessor: ${where} has unknown placeholder '{{${placeholder}}}'. ` +
      `Use one of ${SIMPLE_PLACEHOLDERS.map(p => `{{${p}}}`).join(', ')}, ` +
      `{{annotation:<key>}} or {{label:<key>}}`,
  );
}

/**
 * readAdditionalIdentifiers reads and validates the extra identifiers from
 * config. Checked at startup so a mistake fails there, naming the config key,
 * rather than on the first upload.
 * @param config - The config service
 * @returns - The configured identifier templates, or an empty list when none are set
 */
export function readAdditionalIdentifiers(
  config: Config,
): AdditionalIdentifier[] {
  if (!config.has('grafanaCloudCatalogInfo')) {
    return [];
  }
  const entries = config.getOptionalConfigArray(CONFIG_KEY) ?? [];
  return entries.map((entry, index) => {
    const where = `${CONFIG_KEY}[${index}]`;
    const key = entry.getString('key').trim();
    const value = entry.getString('value').trim();
    if (!key) {
      throw new Error(`GrafanaServiceModelProcessor: ${where}.key is empty`);
    }
    if (!value) {
      throw new Error(`GrafanaServiceModelProcessor: ${where}.value is empty`);
    }
    for (const match of value.matchAll(PLACEHOLDER)) {
      validatePlaceholder(match[1], `${where}.value`);
    }
    if (/[{}]/.test(value.replace(PLACEHOLDER, ''))) {
      throw new Error(
        `GrafanaServiceModelProcessor: ${where}.value has a stray '{' or '}'. ` +
          `Placeholders are written {{name}}`,
      );
    }
    return { key, value };
  });
}

function resolvePlaceholder(entity: Entity, placeholder: string): string {
  switch (placeholder) {
    case 'entityRef':
      return stringifyEntityRef(entity);
    case 'kind':
      return entity.kind.toLocaleLowerCase('en-US');
    case 'namespace':
      return (entity.metadata.namespace ?? 'default').toLocaleLowerCase(
        'en-US',
      );
    case 'name':
      return entity.metadata.name;
    default: {
      const colon = placeholder.indexOf(':');
      const source = placeholder.slice(0, colon);
      const name = placeholder.slice(colon + 1);
      const values =
        source === 'annotation'
          ? entity.metadata.annotations
          : entity.metadata.labels;
      if (!values || !Object.prototype.hasOwnProperty.call(values, name)) {
        return '';
      }
      const found: unknown = values[name];
      return typeof found === 'string' ? found : '';
    }
  }
}

/**
 * resolveIdentifiers turns the configured templates into identifiers for one
 * entity. Only Components get any: no other kind has spec.identifiers. A template with a placeholder that resolves to nothing, such as an
 * annotation the entity does not have, is left out rather than sent partly
 * filled in.
 * @param entity - The entity to resolve against
 * @param templates - The configured identifier templates
 * @returns - The identifiers for this entity
 */
export function resolveIdentifiers(
  entity: Entity,
  templates: AdditionalIdentifier[],
): ServiceModelIdentifier[] {
  const resolved: ServiceModelIdentifier[] = [];
  // Component is the only ServiceModel kind that has spec.identifiers
  if (entity.kind !== 'Component') {
    return resolved;
  }
  for (const template of templates) {
    let missing = false;
    const value = template.value
      .replace(PLACEHOLDER, (_m, placeholder) => {
        const found = resolvePlaceholder(entity, placeholder);
        if (!found) {
          missing = true;
        }
        return found;
      })
      .trim();
    if (value && !missing) {
      resolved.push({ key: template.key, value });
    }
  }
  return resolved;
}

/**
 * identifiersFingerprint identifies the configured templates, so the upload
 * cache can tell that the config changed. Without it, an entity the cache
 * holds as unchanged would never be re-uploaded with the new identifiers.
 * Empty when none are configured, so a deployment that does not use the
 * option keeps its existing cache keys.
 * @param templates - The configured identifier templates
 * @returns - A short stable hash, or an empty string
 */
export function identifiersFingerprint(
  templates: AdditionalIdentifier[],
): string {
  if (templates.length === 0) {
    return '';
  }
  return createHash('sha256')
    .update(JSON.stringify(templates))
    .digest('hex')
    .slice(0, 12);
}

import type { KubernetesObjectWithSpec } from './processor';

// Kubernetes label values: at most 63 characters, empty or beginning and ending
// with an alphanumeric, with only '-', '_', '.' and alphanumerics between.
const MAX_LABEL_VALUE_LENGTH = 63;
const LABEL_VALUE = /^(([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9])?$/;

// The shape the ServiceModel CRD accepts for a reference to another entity,
// copied from its 422 responses: [kind:][namespace/]name, where each part must
// start with a letter or underscore. A name such as '1e2' or a doubled
// 'resource:resource:' prefix does not match.
const ENTITY_REF_FIELD =
  /^([a-zA-Z_][a-zA-Z0-9_-]*:)?([a-zA-Z_][a-zA-Z0-9_-]*\/)?([a-zA-Z_][.a-zA-Z0-9_-]*)$/;

// Spec fields the ServiceModel API validates against ENTITY_REF_FIELD. Only
// fields seen rejected in practice are listed; extend as others are observed.
const SINGLE_REF_FIELDS = ['system'];
const LIST_REF_FIELDS = ['dependsOn'];

/**
 * validateServiceModel finds the values in a model that the ServiceModel API
 * would reject with a 422, so the entity can be skipped with one clear warning
 * instead of sending a request that is known to fail.
 *
 * It only checks what the API has been seen to reject, so a model that passes
 * can still be rejected for another reason.
 * @param model - The model built by entityToServiceModel
 * @returns - One message per problem found; empty if none
 */
export function validateServiceModel(model: KubernetesObjectWithSpec): string[] {
  const problems: string[] = [];

  for (const [key, value] of Object.entries(model.metadata?.labels ?? {})) {
    // Entity fields such as spec.type are copied into labels without a check
    if (typeof value !== 'string') {
      problems.push(
        `label '${key}' value must be a string, got ${typeof value}: '${String(
          value,
        )}'`,
      );
    } else if (value.length > MAX_LABEL_VALUE_LENGTH) {
      problems.push(
        `label '${key}' value is ${value.length} characters, the limit is ${MAX_LABEL_VALUE_LENGTH}: '${value}'`,
      );
    } else if (!LABEL_VALUE.test(value)) {
      problems.push(
        `label '${key}' value '${value}' may only contain letters, digits, '-', '_' and '.', and must start and end with a letter or digit`,
      );
    }
  }

  const spec = model.spec ?? {};
  for (const field of SINGLE_REF_FIELDS) {
    const value = spec[field];
    if (typeof value === 'string' && !ENTITY_REF_FIELD.test(value)) {
      problems.push(`spec.${field} '${value}' is not a valid entity reference`);
    }
  }
  for (const field of LIST_REF_FIELDS) {
    const values = spec[field];
    if (!Array.isArray(values)) {
      continue;
    }
    values.forEach((value, index) => {
      if (typeof value === 'string' && !ENTITY_REF_FIELD.test(value)) {
        problems.push(
          `spec.${field}[${index}] '${value}' is not a valid entity reference`,
        );
      }
    });
  }

  return problems;
}

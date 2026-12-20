import { Entity } from '@backstage/catalog-model';
import { entityToServiceModel } from './processor';
import { validateServiceModel } from './validate';

const component = (spec: Record<string, unknown>): Entity => ({
  apiVersion: 'backstage.io/v1alpha1',
  kind: 'Component',
  metadata: { name: 'svc' },
  spec: { type: 'service', ...spec },
});

const problemsFor = (entity: Entity) =>
  validateServiceModel(entityToServiceModel(entity, 'ns', 'v1alpha1'));

describe('validateServiceModel', () => {
  it('accepts a normal component', () => {
    expect(
      problemsFor(
        component({
          system: 'payments',
          owner: 'group:default/team-a',
          dependsOn: ['resource:default/db', 'component:other'],
        }),
      ),
    ).toEqual([]);
  });

  it('accepts an entity with no spec fields to check', () => {
    expect(problemsFor(component({}))).toEqual([]);
  });

  // The cases below are values Grafana rejected with a 422 on stage.
  it("rejects a spec.system of '1e2'", () => {
    const problems = problemsFor(component({ system: '1e2' }));
    expect(problems).toEqual([
      "spec.system '1e2' is not a valid entity reference",
    ]);
  });

  it('rejects a label value containing a space', () => {
    const problems = problemsFor(
      component({ owner: 'Service Mesh Test Systems' }),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('/owner');
    expect(problems[0]).toContain("'Service Mesh Test Systems'");
  });

  it('rejects a label value containing @', () => {
    const problems = problemsFor(component({ owner: 'john@example.com' }));
    expect(problems.some(p => p.includes("'john@example.com'"))).toBe(true);
  });

  it('rejects a label value over 63 characters', () => {
    const problems = problemsFor(
      component({
        system: 'system:default/internal_taxonomy_sys_01jvz06v7jf94bc2wak4h4r7t2',
      }),
    );
    expect(problems.some(p => p.includes('characters, the limit is 63'))).toBe(
      true,
    );
  });

  it('rejects a doubled kind prefix in dependsOn, naming the index', () => {
    const problems = problemsFor(
      component({
        dependsOn: [
          'component:default/ok',
          'resource:resource:identity/terraform',
        ],
      }),
    );
    expect(problems).toEqual([
      "spec.dependsOn[1] 'resource:resource:identity/terraform' is not a valid entity reference",
    ]);
  });

  it('rejects a spec.type label value containing a space', () => {
    const problems = problemsFor(component({ type: 'Web Service' }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('/type');
  });

  it('rejects a non-string spec.type rather than throwing', () => {
    const problems = problemsFor(component({ type: 5 }));
    expect(problems).toEqual([
      "label 'servicemodel.ext.grafana.com/type' value must be a string, got number: '5'",
    ]);
  });

  it('reports every problem, not just the first', () => {
    const problems = problemsFor(
      component({ system: '1e2', dependsOn: ['a:b:c'] }),
    );
    expect(problems.length).toBeGreaterThanOrEqual(2);
  });

  it('ignores a non-string or non-list value rather than throwing', () => {
    expect(
      validateServiceModel({
        metadata: {},
        spec: { system: 5, dependsOn: 'not-a-list' },
      }),
    ).toEqual([]);
  });
});

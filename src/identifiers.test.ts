import { Entity } from '@backstage/catalog-model';
import { Config, ConfigReader } from '@backstage/config';
import { LoggerService } from '@backstage/backend-plugin-api';
import { LocationSpec } from '@backstage/plugin-catalog-common';
import {
  CatalogProcessorCache,
  CatalogProcessorEmit,
} from '@backstage/plugin-catalog-node';
import {
  identifiersFingerprint,
  readAdditionalIdentifiers,
  resolveIdentifiers,
} from './identifiers';
import {
  entityToServiceModel,
  GrafanaServiceModelProcessor,
} from './processor';

const entity: Entity = {
  apiVersion: 'backstage.io/v1alpha1',
  kind: 'Component',
  metadata: {
    name: 'my-service',
    namespace: 'default',
    annotations: { 'example.com/alert-label': 'my-svc' },
    labels: { tier: 'gold' },
  },
  spec: { type: 'service', owner: 'team-a' },
};

function configWith(additional?: unknown): Config {
  return new ConfigReader({
    grafanaCloudCatalogInfo: {
      enable: true,
      stack_slug: 'dev',
      grafana_endpoint: 'https://grafana-dev.com',
      token: 'token',
      allow: ['kind=Component,spec.type=service'],
      ...(additional === undefined
        ? {}
        : { additional_identifiers: additional }),
    },
  }) as Config;
}

describe('readAdditionalIdentifiers', () => {
  it('returns nothing when the option is not set', () => {
    expect(readAdditionalIdentifiers(configWith())).toEqual([]);
  });

  it('returns nothing when the plugin has no config block', () => {
    expect(readAdditionalIdentifiers(new ConfigReader({}) as Config)).toEqual(
      [],
    );
  });

  it('reads key and value templates', () => {
    expect(
      readAdditionalIdentifiers(
        configWith([{ key: 'entity_ref', value: '{{entityRef}}' }]),
      ),
    ).toEqual([{ key: 'entity_ref', value: '{{entityRef}}' }]);
  });

  it('rejects an entry with no key or value', () => {
    expect(() =>
      readAdditionalIdentifiers(configWith([{ value: '{{name}}' }])),
    ).toThrow(/key/);
    expect(() => readAdditionalIdentifiers(configWith([{ key: 'k' }]))).toThrow(
      /value/,
    );
  });

  it('rejects an empty key or value', () => {
    expect(() =>
      readAdditionalIdentifiers(configWith([{ key: ' ', value: 'x' }])),
    ).toThrow(/additional_identifiers\[0\]\.key is empty/);
    expect(() =>
      readAdditionalIdentifiers(configWith([{ key: 'k', value: ' ' }])),
    ).toThrow(/additional_identifiers\[0\]\.value is empty/);
  });

  it('rejects an unknown placeholder, naming the entry', () => {
    expect(() =>
      readAdditionalIdentifiers(
        configWith([
          { key: 'a', value: '{{name}}' },
          { key: 'b', value: '{{entityref}}' },
        ]),
      ),
    ).toThrow(/additional_identifiers\[1\]\.value.*\{\{entityref\}\}/);
  });

  it('rejects a prefixed placeholder with no name', () => {
    expect(() =>
      readAdditionalIdentifiers(
        configWith([{ key: 'k', value: '{{annotation:}}' }]),
      ),
    ).toThrow(/unknown placeholder/);
    expect(() =>
      readAdditionalIdentifiers(
        configWith([{ key: 'k', value: '{{foo:bar}}' }]),
      ),
    ).toThrow(/unknown placeholder/);
  });

  it('rejects stray braces', () => {
    for (const value of ['{name}}', '{{name}', '{{{name}}}', '{{name}}}']) {
      expect(() =>
        readAdditionalIdentifiers(configWith([{ key: 'k', value }])),
      ).toThrow(/stray/);
    }
  });

  it('fails the processor at startup on a bad entry', () => {
    expect(() =>
      GrafanaServiceModelProcessor.fromConfig({
        logger: { info: jest.fn() } as unknown as LoggerService,
        config: configWith([{ key: 'k', value: '{{nope}}' }]),
      }),
    ).toThrow(/unknown placeholder/);
  });
});

describe('resolveIdentifiers', () => {
  it('resolves the entity placeholders', () => {
    expect(
      resolveIdentifiers(entity, [
        { key: 'entity_ref', value: '{{entityRef}}' },
        { key: 'name', value: '{{name}}' },
        { key: 'kind', value: '{{kind}}' },
        { key: 'ns', value: '{{ namespace }}' },
      ]),
    ).toEqual([
      { key: 'entity_ref', value: 'component:default/my-service' },
      { key: 'name', value: 'my-service' },
      { key: 'kind', value: 'component' },
      { key: 'ns', value: 'default' },
    ]);
  });

  it('defaults the namespace and lower-cases the entity ref', () => {
    const noNamespace: Entity = {
      ...entity,
      kind: 'Component',
      metadata: { name: 'my-service' },
    };
    expect(
      resolveIdentifiers(noNamespace, [
        { key: 'entity_ref', value: '{{entityRef}}' },
        { key: 'ns', value: '{{namespace}}' },
      ]),
    ).toEqual([
      { key: 'entity_ref', value: 'component:default/my-service' },
      { key: 'ns', value: 'default' },
    ]);
  });

  it('resolves annotations and labels', () => {
    expect(
      resolveIdentifiers(entity, [
        { key: 'svc', value: '{{annotation:example.com/alert-label}}' },
        { key: 'tier', value: '{{label:tier}}' },
      ]),
    ).toEqual([
      { key: 'svc', value: 'my-svc' },
      { key: 'tier', value: 'gold' },
    ]);
  });

  it('mixes literal text with placeholders', () => {
    expect(
      resolveIdentifiers(entity, [{ key: 'id', value: 'svc-{{name}}-prod' }]),
    ).toEqual([{ key: 'id', value: 'svc-my-service-prod' }]);
  });

  it('adds nothing to kinds other than Component', () => {
    for (const kind of [
      'Group',
      'System',
      'User',
      'Resource',
      'API',
      'Domain',
    ]) {
      expect(
        resolveIdentifiers({ ...entity, kind }, [
          { key: 'entity_ref', value: '{{entityRef}}' },
        ]),
      ).toEqual([]);
    }
  });

  it('leaves out an identifier whose template is only partly filled in', () => {
    expect(
      resolveIdentifiers(entity, [
        { key: 'a', value: 'svc-{{annotation:example.com/absent}}' },
        { key: 'b', value: '{{name}}-{{label:absent}}' },
      ]),
    ).toEqual([]);
  });

  it('does not resolve names inherited from Object.prototype', () => {
    expect(
      resolveIdentifiers(entity, [
        { key: 'a', value: '{{annotation:toString}}' },
        { key: 'b', value: '{{label:constructor}}' },
        { key: 'c', value: '{{label:__proto__}}' },
      ]),
    ).toEqual([]);
  });

  it('leaves out an identifier that resolves to nothing', () => {
    expect(
      resolveIdentifiers(entity, [
        { key: 'missing', value: '{{annotation:example.com/absent}}' },
        { key: 'also', value: '{{label:absent}}' },
        { key: 'kept', value: '{{name}}' },
      ]),
    ).toEqual([{ key: 'kept', value: 'my-service' }]);
  });
});

describe('entityToServiceModel with additional identifiers', () => {
  it('adds no identifiers when none are configured', () => {
    const model = entityToServiceModel(entity, 'stacks-1', 'v1alpha1');
    expect(model.spec).not.toHaveProperty('identifiers');
  });

  it('adds the resolved identifiers to spec.identifiers', () => {
    const model = entityToServiceModel(entity, 'stacks-1', 'v1alpha1', [
      { key: 'entity_ref', value: '{{entityRef}}' },
    ]);
    expect(model.spec.identifiers).toEqual([
      { key: 'entity_ref', value: 'component:default/my-service' },
    ]);
  });

  it('keeps identifiers the entity already declares and drops duplicates', () => {
    const declared: Entity = {
      ...entity,
      spec: {
        ...entity.spec,
        identifiers: [
          { key: 'service_name', value: 'legacy' },
          { key: 'entity_ref', value: 'component:default/my-service' },
        ],
      },
    };
    const model = entityToServiceModel(declared, 'stacks-1', 'v1alpha1', [
      { key: 'entity_ref', value: '{{entityRef}}' },
      { key: 'team', value: 'team-a' },
    ]);
    expect(model.spec.identifiers).toEqual([
      { key: 'service_name', value: 'legacy' },
      { key: 'entity_ref', value: 'component:default/my-service' },
      { key: 'team', value: 'team-a' },
    ]);
  });

  it('leaves a non-Component entity without identifiers', () => {
    const group: Entity = { ...entity, kind: 'Group', spec: { type: 'team' } };
    const model = entityToServiceModel(group, 'stacks-1', 'v1alpha1', [
      { key: 'entity_ref', value: '{{entityRef}}' },
    ]);
    expect(model.spec).not.toHaveProperty('identifiers');
  });

  it('does not change the entity it was given', () => {
    const before = JSON.parse(JSON.stringify(entity));
    entityToServiceModel(entity, 'stacks-1', 'v1alpha1', [
      { key: 'entity_ref', value: '{{entityRef}}' },
    ]);
    expect(entity).toEqual(before);
  });

  it('compares equal across calls, so an unchanged entity is not re-uploaded', () => {
    const templates = [{ key: 'entity_ref', value: '{{entityRef}}' }];
    expect(
      entityToServiceModel(entity, 'stacks-1', 'v1alpha1', templates).spec,
    ).toEqual(
      entityToServiceModel(entity, 'stacks-1', 'v1alpha1', templates).spec,
    );
  });
});

describe('identifiersFingerprint', () => {
  it('is empty with no identifiers, so existing cache keys do not change', () => {
    expect(identifiersFingerprint([])).toBe('');
  });

  it('is stable for the same config and differs when it changes', () => {
    const a = [{ key: 'entity_ref', value: '{{entityRef}}' }];
    const b = [{ key: 'entity_ref', value: '{{name}}' }];
    expect(identifiersFingerprint(a)).toBe(identifiersFingerprint([...a]));
    expect(identifiersFingerprint(a)).not.toBe(identifiersFingerprint(b));
  });
});

describe('upload cache with additional identifiers', () => {
  function build(additional?: unknown) {
    jest
      .spyOn(GrafanaServiceModelProcessor.prototype as any, 'connect')
      .mockResolvedValue(true);
    const processor = GrafanaServiceModelProcessor.fromConfig({
      logger: {
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
      } as unknown as LoggerService,
      config: configWith(additional),
    });
    processor.grafanaAvailable = true;
    const upload = jest
      .spyOn(processor, 'createOrUpdateModel')
      .mockResolvedValue(true);
    return { processor, upload };
  }

  // A cache that keeps whatever was written, keyed like the real one
  function memoryCache(store: Map<string, unknown>) {
    return {
      get: jest.fn(async (key: string) => store.get(key)),
      set: jest.fn(async (key: string, value: unknown) => {
        store.set(key, value);
      }),
    } as unknown as CatalogProcessorCache;
  }

  const run = (processor: GrafanaServiceModelProcessor, cache: any) =>
    processor.postProcessEntity!(
      entity,
      {} as LocationSpec,
      jest.fn() as CatalogProcessorEmit,
      cache,
    );

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps the plain cache key and value when no identifiers are configured', async () => {
    const store = new Map<string, unknown>();
    const { processor } = build();
    await run(processor, memoryCache(store));
    expect([...store.entries()]).toEqual([
      ['component:default/my-service', entity],
    ]);
  });

  it('stores the entity with the identifier config under one key', async () => {
    const store = new Map<string, unknown>();
    const { processor } = build([
      { key: 'entity_ref', value: '{{entityRef}}' },
    ]);
    await run(processor, memoryCache(store));
    expect([...store.keys()]).toEqual([
      'component:default/my-service|identifiers',
    ]);
    expect(store.get('component:default/my-service|identifiers')).toEqual({
      entity,
      identifiers: expect.any(String),
    });
  });

  it('skips an unchanged entity while the identifier config is unchanged', async () => {
    const store = new Map<string, unknown>();
    const cfg = [{ key: 'entity_ref', value: '{{entityRef}}' }];
    const first = build(cfg);
    await run(first.processor, memoryCache(store));
    expect(first.upload).toHaveBeenCalledTimes(1);
    jest.restoreAllMocks();

    const second = build(cfg);
    await run(second.processor, memoryCache(store));
    expect(second.upload).not.toHaveBeenCalled();
  });

  it('uploads an unchanged entity again when identifiers are first configured', async () => {
    const store = new Map<string, unknown>();
    const first = build();
    await run(first.processor, memoryCache(store));
    jest.restoreAllMocks();

    const second = build([{ key: 'entity_ref', value: '{{entityRef}}' }]);
    await run(second.processor, memoryCache(store));
    expect(second.upload).toHaveBeenCalledTimes(1);
  });

  it('uploads again when the config changes, and again when it changes back', async () => {
    const store = new Map<string, unknown>();
    const a = [{ key: 'entity_ref', value: '{{entityRef}}' }];
    const b = [{ key: 'entity_ref', value: '{{name}}' }];
    const uploads: number[] = [];
    for (const cfg of [a, b, a]) {
      const { processor, upload } = build(cfg);
      await run(processor, memoryCache(store));
      uploads.push(upload.mock.calls.length);
      jest.restoreAllMocks();
    }
    expect(uploads).toEqual([1, 1, 1]);
    // One entry per entity, however many times the config changed
    expect(store.size).toBe(1);
  });
});

describe('sending the identifiers to the ServiceModel API', () => {
  const cfg = [{ key: 'entity_ref', value: '{{entityRef}}' }];
  const wanted = [{ key: 'entity_ref', value: 'component:default/my-service' }];

  function build(additional: unknown) {
    jest
      .spyOn(GrafanaServiceModelProcessor.prototype as any, 'connect')
      .mockResolvedValue(true);
    const processor = GrafanaServiceModelProcessor.fromConfig({
      logger: {
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
      } as unknown as LoggerService,
      config: configWith(additional),
    });
    const client = {
      getNamespacedCustomObject: jest.fn(),
      replaceNamespacedCustomObject: jest.fn().mockResolvedValue({}),
      createNamespacedCustomObject: jest.fn().mockResolvedValue({}),
    };
    processor.client = client as never;
    processor.requestOptions = { middleware: [] } as never;
    processor.grafanaAvailable = true;
    processor.serviceModelVersion = 'v1alpha1';
    processor.k8sNamespace = 'stacks-1';
    return { processor, client };
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('creates a new object with the identifiers', async () => {
    const { processor, client } = build(cfg);
    client.getNamespacedCustomObject.mockRejectedValue({ code: 404 });
    await processor.createOrUpdateModel(entity);
    expect(client.createNamespacedCustomObject).toHaveBeenCalledTimes(1);
    expect(
      client.createNamespacedCustomObject.mock.calls[0][0].body.spec
        .identifiers,
    ).toEqual(wanted);
  });

  it('does not update an object that already has the identifiers', async () => {
    const { processor, client } = build(cfg);
    const stored = entityToServiceModel(entity, 'stacks-1', 'v1alpha1', cfg);
    client.getNamespacedCustomObject.mockResolvedValue(stored);
    await expect(processor.createOrUpdateModel(entity)).resolves.toBe(true);
    expect(client.replaceNamespacedCustomObject).not.toHaveBeenCalled();
  });

  it('updates an object that does not have the identifiers yet', async () => {
    const { processor, client } = build(cfg);
    const stored = entityToServiceModel(entity, 'stacks-1', 'v1alpha1');
    client.getNamespacedCustomObject.mockResolvedValue(stored);
    await processor.createOrUpdateModel(entity);
    expect(client.replaceNamespacedCustomObject).toHaveBeenCalledTimes(1);
    expect(
      client.replaceNamespacedCustomObject.mock.calls[0][0].body.spec
        .identifiers,
    ).toEqual(wanted);
  });
});

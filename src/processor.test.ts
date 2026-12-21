import http from 'http';
import { AddressInfo } from 'net';
// node-fetch is what the Kubernetes client sends every request with, which is the
// point of the timeout test below. It is declared as a devDependency, in the range
// the client uses, so the test exercises the same copy.
import nodeFetch from 'node-fetch';
import { Entity } from '@backstage/catalog-model';
import { Config, ConfigReader } from '@backstage/config';
import { LoggerService } from '@backstage/backend-plugin-api';
import { LocationSpec } from '@backstage/plugin-catalog-common';
import {
  CatalogProcessorCache,
  CatalogProcessorEmit,
} from '@backstage/plugin-catalog-node';
import { makeValidator } from '@backstage/catalog-model';
import type { KubeConfig } from '@kubernetes/client-node';
import { metrics as otelMetrics } from '@opentelemetry/api';
import {
  GrafanaServiceModelProcessor,
  entityToServiceModel,
  isValidK8sObjectName,
  requestTimeout,
  KubernetesObjectWithSpec,
} from './processor';

describe('catalog-backend-module-grafana-service-model', () => {
  it('should export plugin', () => {
    expect(GrafanaServiceModelProcessor).toBeDefined();
  });
});

it('should convert Component entity to service model', () => {
  const entity: Entity = {
    apiVersion: 'vSomeBackstageVersion',
    metadata: {
      name: 'test-entity',
      labels: {
        app: 'test-app',
      },
    },
    kind: 'Component',
    relations: [
      {
        type: 'test-relation',
        targetRef: 'other:test-target/foo',
      },
    ],
    spec: {
      owner: 'test-owner',
      system: 'test-system',
      subcomponentOf: 'test-subcomponent',
      parent: 'test-parent',
      type: 'test-type',
    },
  };

  const namespace = 'test-namespace';
  const serviceModelVersion = 'v1alpha1';
  const result: KubernetesObjectWithSpec = entityToServiceModel(
    entity,
    namespace,
    serviceModelVersion,
  );

  expect(result.apiVersion).toBe('servicemodel.ext.grafana.com/v1alpha1');
  expect(result.kind).toBe(entity.kind);
  expect(result.metadata?.name).toBe(entity.metadata.name);
  expect(result.metadata?.namespace).toBe(namespace);
  expect(
    result.metadata?.labels?.['servicemodel.ext.grafana.com/test-relation'],
  ).toBe('other..test-target__foo');
  expect(result.metadata?.labels?.['servicemodel.ext.grafana.com/owner']).toBe(
    'test-owner',
  );
  expect(result.metadata?.labels?.['servicemodel.ext.grafana.com/system']).toBe(
    'test-system',
  );
  expect(
    result.metadata?.labels?.['servicemodel.ext.grafana.com/subcomponentOf'],
  ).toBe('test-subcomponent');
  expect(result.metadata?.labels?.['servicemodel.ext.grafana.com/type']).toBe(
    'test-type',
  );

  // spec.metadata is a special case, it should be copied to spec.backstageMetadata
  expect((result.spec as { backstageMetadata: any }).backstageMetadata).toEqual(
    entity.metadata,
  );
});

it('should convert Group entity to service model', () => {
  const entity: Entity = {
    apiVersion: 'vSomeBackstageVersion',
    metadata: {
      name: 'test-entity',
      labels: {
        app: 'test-app',
      },
    },
    kind: 'Component',
    relations: [
      {
        type: 'test-relation',
        targetRef: 'other:test-target/foo',
      },
    ],
    spec: {
      owner: 'test-owner',
      system: 'test-system',
      subcomponentOf: 'test-subcomponent',
      parent: 'test-parent',
      type: 'test-type',
    },
  };

  const namespace = 'test-namespace';
  const serviceModelVersion = 'v1alpha1';
  const result: KubernetesObjectWithSpec = entityToServiceModel(
    entity,
    namespace,
    serviceModelVersion,
  );

  expect(result.apiVersion).toBe('servicemodel.ext.grafana.com/v1alpha1');
  expect(result.kind).toBe(entity.kind);
  expect(result.metadata?.name).toBe(entity.metadata.name);
  expect(result.metadata?.namespace).toBe(namespace);
  expect(
    result.metadata?.labels?.['servicemodel.ext.grafana.com/test-relation'],
  ).toBe('other..test-target__foo');
  expect(result.metadata?.labels?.['servicemodel.ext.grafana.com/owner']).toBe(
    'test-owner',
  );
  expect(result.metadata?.labels?.['servicemodel.ext.grafana.com/system']).toBe(
    'test-system',
  );
  expect(result.metadata?.labels?.['servicemodel.ext.grafana.com/type']).toBe(
    'test-type',
  );

  // spec.metadata is a special case, it should be copied to spec.backstageMetadata
  expect((result.spec as { backstageMetadata: any }).backstageMetadata).toEqual(
    entity.metadata,
  );
});

describe('config absent', () => {
  it('should not throw when grafanaCloudCatalogInfo config is missing', () => {
    const mockConfig = {
      has: (_key: string) => false,
      getString: () => {
        throw new Error('not found');
      },
      getStringArray: () => {
        throw new Error('not found');
      },
      getBoolean: () => {
        throw new Error('not found');
      },
    } as unknown as Config;

    const mockLogger = {
      info: jest.fn(),
      debug: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    } as unknown as LoggerService;

    expect(() => {
      GrafanaServiceModelProcessor.fromConfig({
        config: mockConfig,
        logger: mockLogger,
      });
    }).not.toThrow();
  });

  it('should log that it is disabled when config is absent', () => {
    const mockConfig = {
      has: (_key: string) => false,
      getString: () => {
        throw new Error('not found');
      },
      getStringArray: () => {
        throw new Error('not found');
      },
      getBoolean: () => {
        throw new Error('not found');
      },
    } as unknown as Config;

    const mockLogger = {
      info: jest.fn(),
      debug: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    } as unknown as LoggerService;

    GrafanaServiceModelProcessor.fromConfig({
      config: mockConfig,
      logger: mockLogger,
    });
    expect(mockLogger.info).toHaveBeenCalledWith(
      expect.stringContaining('No grafanaCloudCatalogInfo config found'),
    );
  });
});

describe('isValidK8sObjectName', () => {
  it.each([
    ['an ordinary name', 'my-service'],
    ['dot-separated labels', 'service.name.with.dots'],
    ['two characters', 'a1'],
    ['a single character', 'a'],
    ['a single digit', '7'],
    ['a label at its 63 char limit', 'a'.repeat(63)],
    ['several labels at their limit', `${'a'.repeat(63)}.${'b'.repeat(63)}`],
    // 63 chars, a dot, three times over, then 61 more: 253 exactly
    [
      'exactly the 253 char total limit',
      `${'a'.repeat(63)}.`.repeat(3) + 'a'.repeat(61),
    ],
  ])('accepts %s', (_description, name) => {
    expect(name.length).toBeLessThanOrEqual(253);
    expect(isValidK8sObjectName(name)).toBe(true);
  });

  it.each([
    ['an empty name', ''],
    ['a leading dash', '-starts-with-dash'],
    ['a trailing dash', 'ends-with-dash-'],
    ['a leading dot', '.starts-with-dot'],
    ['a trailing dot', 'ends-with-dot.'],
    ['an empty label between dots', 'a..b'],
    ['a label starting with a dash', 'a.-b'],
    ['a space', 'has spaces'],
    ['a path separator', 'foo/bar'],
    ['path traversal', '../../admin'],
    ['one char over the 253 char total', 'a'.repeat(254)],
    // Under the 253 total, but the first label is over its own 63 char limit
    ['a label one char over its 63 char limit', `${'a'.repeat(64)}.b`],
  ])('rejects %s', (_description, name) => {
    expect(isValidK8sObjectName(name)).toBe(false);
  });

  // Backstage validates entity names with the Kubernetes *label value* rules,
  // which are looser than the object name rules the ServiceModel API applies.
  // These names are legal in Backstage and illegal as object names, which is
  // the entire reason this check exists.
  it.each([
    ['HAS-UPPERCASE', 'uppercase letters'],
    ['My-Service', 'mixed case'],
    ['has_underscore', 'an underscore'],
  ])('rejects %j, which Backstage allows (%s)', name => {
    expect(isValidK8sObjectName(name)).toBe(false);
  });

  // Asserted against Backstage's own validator rather than a copy of its regex,
  // so that if Backstage ever tightens entity names to match Kubernetes object
  // names, this fails and the check above can be dropped.
  it('disagrees with Backstage only where Kubernetes is stricter', () => {
    const { isValidEntityName } = makeValidator();

    for (const name of [
      'HAS-UPPERCASE',
      'My-Service',
      'has_underscore',
      'a..b',
    ]) {
      expect(isValidEntityName(name)).toBe(true);
      expect(isValidK8sObjectName(name)).toBe(false);
    }

    // And agrees everywhere else, single characters included
    for (const name of ['a', '7', 'my-service', 'service.name.with.dots']) {
      expect(isValidEntityName(name)).toBe(true);
      expect(isValidK8sObjectName(name)).toBe(true);
    }
  });
});

describe('connection backoff', () => {
  const CONFIG = {
    grafanaCloudCatalogInfo: {
      enable: true,
      stack_slug: 'dev',
      grafana_endpoint: 'https://grafana-dev.com',
      token: 'token',
      allow: ['kind=Component,spec.type=service'],
    },
  };

  const entity: Entity = {
    apiVersion: 'backstage.io/v1alpha1',
    kind: 'Component',
    metadata: { name: 'test-entity' },
    spec: { type: 'service' },
  };

  let logger: jest.Mocked<LoggerService>;
  let connect: jest.SpyInstance;

  beforeEach(() => {
    logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      child: jest.fn(),
    } as unknown as jest.Mocked<LoggerService>;

    connect = jest
      .spyOn(GrafanaServiceModelProcessor.prototype as any, 'connect')
      .mockResolvedValue(false);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // The constructor kicks off a connection attempt we cannot await, so drain the
  // microtask queue to let it settle before asserting.
  async function newProcessor() {
    const processor = GrafanaServiceModelProcessor.fromConfig({
      logger,
      config: new ConfigReader(CONFIG) as Config,
    });
    await Promise.resolve();
    await Promise.resolve();
    return processor;
  }

  function process(processor: GrafanaServiceModelProcessor) {
    return processor.postProcessEntity!(
      entity,
      {} as LocationSpec,
      jest.fn() as CatalogProcessorEmit,
      {
        get: jest.fn().mockResolvedValue(undefined),
        set: jest.fn().mockResolvedValue(undefined),
      } as unknown as CatalogProcessorCache,
    );
  }

  // Pretend the last attempt happened long enough ago to leave any backoff window
  function expireBackoff(processor: GrafanaServiceModelProcessor) {
    processor.lastConnectionAttempt = new Date(Date.now() - 3_600_001);
  }

  // The "Next retry in Ns." value from the most recent failure warning
  function lastRetrySeconds(): number {
    const calls = logger.warn.mock.calls;
    const message = String(calls[calls.length - 1][0]);
    return Number(/Next retry in (\d+)s\./.exec(message)![1]);
  }

  it('attempts the connection once at startup and reports the first backoff', async () => {
    await newProcessor();

    expect(connect).toHaveBeenCalledTimes(1);
    expect(lastRetrySeconds()).toBe(60);
  });

  it('does not retry while inside the backoff window', async () => {
    const processor = await newProcessor();
    expect(connect).toHaveBeenCalledTimes(1);

    // Every entity in the cycle passes through, but none of them reconnect
    for (let i = 0; i < 100; i++) {
      await expect(process(processor)).resolves.toBe(entity);
    }

    expect(connect).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('doubles the backoff on each consecutive failure, capped at one hour', async () => {
    const processor = await newProcessor();
    const observed = [lastRetrySeconds()];

    for (let i = 0; i < 8; i++) {
      expireBackoff(processor);
      await process(processor);
      observed.push(lastRetrySeconds());
    }

    expect(observed).toEqual([60, 120, 240, 480, 960, 1920, 3600, 3600, 3600]);
    expect(connect).toHaveBeenCalledTimes(9);
  });

  it('resets the backoff and logs recovery once the connection comes back', async () => {
    const processor = await newProcessor();

    connect.mockResolvedValue(true);
    expireBackoff(processor);
    await process(processor);

    expect(processor.grafanaAvailable).toBe(true);
    expect(logger.info).toHaveBeenCalledWith(
      'GrafanaServiceModelProcessor: Connection restored.',
    );

    // A later outage starts counting from one again
    connect.mockResolvedValue(false);
    processor.grafanaAvailable = false;
    expireBackoff(processor);
    await process(processor);

    expect(lastRetrySeconds()).toBe(60);
  });

  it('stays quiet when the very first connection succeeds', async () => {
    connect.mockResolvedValue(true);
    await newProcessor();

    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalledWith(
      'GrafanaServiceModelProcessor: Connection restored.',
    );
  });

  it('logs and stays disabled when the startup connection throws', async () => {
    // A constructor cannot await, so an uncaught rejection here would surface as
    // an unhandled rejection and take the backend down.
    connect.mockRejectedValue(new Error('TLS handshake failed'));

    const processor = await newProcessor();

    expect(processor.grafanaAvailable).toBe(false);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('TLS handshake failed'),
    );
    // and it still counts as a failure, so the backoff starts where it should
    expect(lastRetrySeconds()).toBe(60);
  });

  it('keeps processing entities after the startup connection throws', async () => {
    connect.mockRejectedValue(new Error('TLS handshake failed'));
    const processor = await newProcessor();

    await expect(process(processor)).resolves.toBe(entity);
  });
});

describe('connection lost mid-run', () => {
  const CONFIG = {
    grafanaCloudCatalogInfo: {
      enable: true,
      stack_slug: 'dev',
      grafana_endpoint: 'https://grafana-dev.com',
      token: 'token',
      allow: ['kind=Component,spec.type=service'],
    },
  };

  let logger: jest.Mocked<LoggerService>;
  let processor: GrafanaServiceModelProcessor;
  let connect: jest.SpyInstance;
  let client: {
    getNamespacedCustomObject: jest.Mock;
    replaceNamespacedCustomObject: jest.Mock;
    createNamespacedCustomObject: jest.Mock;
  };
  // The processor spaces counted failures on performance.now(), so the tests drive
  // that clock. Each process() moves it on, like requests made a moment apart.
  let clock = 0;
  const SPACING = 1_100;

  const refused = () =>
    Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  const status = (code: number) =>
    Object.assign(new Error(`HTTP ${code}`), { code });

  beforeEach(async () => {
    clock = 0;
    jest.spyOn(performance, 'now').mockImplementation(() => clock);
    logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      child: jest.fn(),
    } as unknown as jest.Mocked<LoggerService>;

    connect = jest
      .spyOn(GrafanaServiceModelProcessor.prototype as any, 'connect')
      .mockResolvedValue(true);

    processor = GrafanaServiceModelProcessor.fromConfig({
      logger,
      config: new ConfigReader(CONFIG) as Config,
    });
    // Let the connection attempt the constructor starts settle, so it cannot
    // overwrite the state the tests set up.
    await new Promise(resolve => setImmediate(resolve));

    client = {
      getNamespacedCustomObject: jest.fn().mockResolvedValue({}),
      replaceNamespacedCustomObject: jest.fn().mockResolvedValue({}),
      createNamespacedCustomObject: jest.fn().mockResolvedValue({}),
    };
    processor.client = client as never;
    processor.requestOptions = { middleware: [] } as never;
    // A 429 is retried after a wait, which these tests must not sit through
    processor.rateLimitSleep = jest.fn().mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // Each call is a different entity, like the entities of one catalog cycle
  let n = 0;
  function process(advanceMs: number = SPACING) {
    clock += advanceMs;
    const entity: Entity = {
      apiVersion: 'backstage.io/v1alpha1',
      kind: 'Component',
      metadata: { name: `service-${n++}` },
      spec: { type: 'service' },
    };
    return processor.postProcessEntity!(
      entity,
      {} as LocationSpec,
      jest.fn() as CatalogProcessorEmit,
      {
        get: jest.fn().mockResolvedValue(undefined),
        set: jest.fn().mockResolvedValue(undefined),
      } as unknown as CatalogProcessorCache,
    );
  }

  // Pretend the last attempt happened long enough ago to leave any backoff window
  function expireBackoff() {
    processor.lastConnectionAttempt = new Date(Date.now() - 3_600_001);
  }

  it('marks the connection lost after three consecutive connection failures', async () => {
    expect(processor.grafanaAvailable).toBe(true);
    client.getNamespacedCustomObject.mockRejectedValue(refused());

    await process();
    await process();
    expect(processor.grafanaAvailable).toBe(true);

    await process();
    expect(processor.grafanaAvailable).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Lost the connection to Grafana Cloud'),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Next retry in 60s.'),
    );
  });

  it('stops sending requests and logging once the connection is lost', async () => {
    client.getNamespacedCustomObject.mockRejectedValue(refused());
    for (let i = 0; i < 3; i++) {
      await process();
    }
    const requests = client.getNamespacedCustomObject.mock.calls.length;
    const errors = logger.error.mock.calls.length;

    // The rest of the cycle: a large catalog, all inside the backoff window
    for (let i = 0; i < 500; i++) {
      await process();
    }

    expect(client.getNamespacedCustomObject).toHaveBeenCalledTimes(requests);
    expect(logger.error).toHaveBeenCalledTimes(errors);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('does not send uploads that were queued when the connection was lost', async () => {
    // A persistent outage: every request fails a moment after the one before
    client.getNamespacedCustomObject.mockImplementation(async () => {
      await new Promise(resolve => setImmediate(resolve));
      clock += SPACING;
      throw refused();
    });

    // A whole cycle starting at once: ten uploads get a slot, the other forty queue
    await Promise.all(Array.from({ length: 50 }, () => process(0)));

    expect(processor.grafanaAvailable).toBe(false);
    // The ten in flight, plus the two that took the slots freed by the first two
    // failures before the third was counted. The other thirty-eight never go out.
    expect(
      client.getNamespacedCustomObject.mock.calls.length,
    ).toBeLessThanOrEqual(12);
  });

  it('does not treat a burst of simultaneous failures as a lost connection', async () => {
    // A short blip, such as a 503 burst during an API upgrade, hits every request
    // in flight at the same instant. That is one moment, not three failures.
    client.getNamespacedCustomObject.mockRejectedValue(status(503));

    await Promise.all(Array.from({ length: 10 }, () => process(0)));

    expect(processor.grafanaAvailable).toBe(true);
  });

  it('marks the connection lost when the failures persist beyond the burst', async () => {
    client.getNamespacedCustomObject.mockRejectedValue(status(503));

    await Promise.all(Array.from({ length: 10 }, () => process(0)));
    expect(processor.grafanaAvailable).toBe(true);

    await process();
    await process();
    expect(processor.grafanaAvailable).toBe(false);
  });

  it('ignores a failure from a client that has since been replaced', async () => {
    let failOldRequest!: () => void;
    const oldClient = {
      ...client,
      getNamespacedCustomObject: jest.fn(
        () =>
          new Promise((_resolve, reject) => {
            failOldRequest = () => reject(refused());
          }),
      ),
    };
    processor.client = oldClient as never;
    const inFlight = process();
    await new Promise(resolve => setImmediate(resolve));

    // Two failures on the old client, then a reconnect swaps the client
    processor['consecutiveRequestFailures' as never] = 2 as never;
    processor.client = client as never;

    clock += SPACING;
    failOldRequest();
    await inFlight;

    // The failure belonged to the connection that was replaced, so the new one
    // is not one step from being marked lost.
    expect(processor['consecutiveRequestFailures' as never]).toBe(2);
    expect(processor.grafanaAvailable).toBe(true);
  });

  it('reconnects once the backoff window has passed, and logs the recovery', async () => {
    client.getNamespacedCustomObject.mockRejectedValue(refused());
    for (let i = 0; i < 3; i++) {
      await process();
    }
    expect(processor.grafanaAvailable).toBe(false);

    expireBackoff();
    await process();

    expect(connect).toHaveBeenCalledTimes(2);
    expect(processor.grafanaAvailable).toBe(true);
    expect(logger.info).toHaveBeenCalledWith(
      'GrafanaServiceModelProcessor: Connection restored.',
    );
  });

  it('keeps backing off while reconnecting keeps failing', async () => {
    client.getNamespacedCustomObject.mockRejectedValue(refused());
    for (let i = 0; i < 3; i++) {
      await process();
    }

    connect.mockResolvedValue(false);
    expireBackoff();
    await process();

    const last = String(logger.warn.mock.calls.slice(-1)[0][0]);
    expect(last).toContain('Next retry in 120s.');
    expect(processor.grafanaAvailable).toBe(false);
  });

  it('does not count a failure that is not about the connection', async () => {
    // The API answered each of these, so the connection is fine
    for (const code of [409, 422, 429, 500]) {
      client.getNamespacedCustomObject.mockRejectedValue(status(code));
      for (let i = 0; i < 10; i++) {
        await process();
      }
    }

    expect(processor.grafanaAvailable).toBe(true);
  });

  it('does not count a missing object, which is the normal first sync', async () => {
    client.getNamespacedCustomObject.mockRejectedValue(status(404));

    for (let i = 0; i < 10; i++) {
      await process();
    }

    expect(processor.grafanaAvailable).toBe(true);
    expect(client.createNamespacedCustomObject).toHaveBeenCalledTimes(10);
  });

  it('counts a 401 and a 403, which mean the credentials stopped working', async () => {
    client.getNamespacedCustomObject
      .mockRejectedValueOnce(status(401))
      .mockRejectedValueOnce(status(403))
      .mockRejectedValueOnce(status(401));

    await process();
    await process();
    await process();

    expect(processor.grafanaAvailable).toBe(false);
  });

  it('counts a request cut off by the timeout', async () => {
    const timeout = Object.assign(new Error('The operation timed out'), {
      name: 'TimeoutError',
    });
    client.getNamespacedCustomObject.mockRejectedValue(timeout);

    for (let i = 0; i < 3; i++) {
      await process();
    }

    expect(processor.grafanaAvailable).toBe(false);
  });

  it('counts a request cut off by the real timeout middleware and HTTP client', async () => {
    // A server that accepts the connection and never answers. The request goes
    // through requestTimeout's own middleware and node-fetch, which is what the
    // Kubernetes client sends requests with, so the error that reaches the
    // processor is the one a real timeout produces rather than one we invented.
    const server = http.createServer(() => {});
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    class Obs<T> {
      constructor(private readonly promise: Promise<T>) {}
      toPromise() {
        return this.promise;
      }
    }
    const options = requestTimeout(Obs as never, 25);
    const errors: Array<{ name?: string; code?: unknown }> = [];
    client.getNamespacedCustomObject.mockImplementation(async () => {
      let signal: AbortSignal | undefined;
      options.middleware![0].pre({
        setSignal: (value: AbortSignal) => {
          signal = value;
        },
      } as never);
      try {
        await nodeFetch(`http://127.0.0.1:${port}/`, {
          signal: signal as never,
        });
      } catch (err: any) {
        errors.push({ name: err.name, code: err.code });
        throw err;
      }
    });

    try {
      for (let i = 0; i < 3; i++) {
        await process();
      }
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }

    // Whatever name the HTTP client gives it, it must be one the processor counts
    expect(errors).toHaveLength(3);
    expect(errors.map(e => e.name)).toEqual(
      Array(3).fill(expect.stringMatching(/^(AbortError|TimeoutError)$/)),
    );
    expect(processor.grafanaAvailable).toBe(false);
  });

  it('only counts failures that come one after another', async () => {
    client.getNamespacedCustomObject
      .mockRejectedValueOnce(refused())
      .mockRejectedValueOnce(refused())
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(refused())
      .mockRejectedValueOnce(refused());

    for (let i = 0; i < 5; i++) {
      await process();
    }

    // Two, a success, then two more: never three in a row
    expect(processor.grafanaAvailable).toBe(true);
  });

  it('leaves the count alone for an error that carries no status or code', async () => {
    client.getNamespacedCustomObject
      .mockRejectedValueOnce(refused())
      .mockRejectedValueOnce(new TypeError('x is not a function'))
      .mockRejectedValueOnce(refused())
      .mockRejectedValueOnce(refused());

    for (let i = 0; i < 4; i++) {
      await process();
    }

    expect(processor.grafanaAvailable).toBe(false);
  });

  it('does not try to create an object when the read failed on the connection', async () => {
    // A create would fail the same way, and doubles the errors
    client.getNamespacedCustomObject.mockRejectedValue(refused());

    await process();

    expect(client.getNamespacedCustomObject).toHaveBeenCalled();
    expect(client.createNamespacedCustomObject).not.toHaveBeenCalled();
  });

  it('asks for a missing object once, not once to update and again to create', async () => {
    client.getNamespacedCustomObject.mockRejectedValue(status(404));

    await process();

    expect(client.getNamespacedCustomObject).toHaveBeenCalledTimes(1);
    expect(client.createNamespacedCustomObject).toHaveBeenCalledTimes(1);
  });

  it('logs a failed update once', async () => {
    client.replaceNamespacedCustomObject.mockRejectedValue(status(500));

    await process();

    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('does not log an update that lost to a conflict', async () => {
    client.replaceNamespacedCustomObject.mockRejectedValue(status(409));

    await process();

    expect(logger.error).not.toHaveBeenCalled();
  });

  it('does not cache the entity whose upload hit the lost connection', async () => {
    client.getNamespacedCustomObject.mockRejectedValue(refused());
    const set = jest.fn().mockResolvedValue(undefined);
    const entity: Entity = {
      apiVersion: 'backstage.io/v1alpha1',
      kind: 'Component',
      metadata: { name: 'my-service' },
      spec: { type: 'service' },
    };

    await processor.postProcessEntity!(
      entity,
      {} as LocationSpec,
      jest.fn() as CatalogProcessorEmit,
      {
        get: jest.fn().mockResolvedValue(undefined),
        set,
      } as unknown as CatalogProcessorCache,
    );

    expect(set).not.toHaveBeenCalled();
  });

  it('reports the loss to the connection metrics', async () => {
    const attempts: boolean[] = [];
    jest
      .spyOn(processor as any, 'recordConnectionResult')
      .mockImplementation((connected: unknown) => {
        attempts.push(connected as boolean);
      });
    client.getNamespacedCustomObject.mockRejectedValue(refused());

    for (let i = 0; i < 3; i++) {
      await process();
    }

    expect(attempts).toEqual([false]);
  });
});

describe('entities with unusable names', () => {
  const CONFIG = {
    grafanaCloudCatalogInfo: {
      enable: true,
      stack_slug: 'dev',
      grafana_endpoint: 'https://grafana-dev.com',
      token: 'token',
      allow: ['kind=Component,spec.type=service'],
    },
  };

  let logger: jest.Mocked<LoggerService>;
  let processor: GrafanaServiceModelProcessor;

  beforeEach(() => {
    logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      child: jest.fn(),
    } as unknown as jest.Mocked<LoggerService>;

    jest
      .spyOn(GrafanaServiceModelProcessor.prototype as any, 'connect')
      .mockResolvedValue(true);

    processor = GrafanaServiceModelProcessor.fromConfig({
      logger,
      config: new ConfigReader(CONFIG) as Config,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function componentNamed(name: string): Entity {
    return {
      apiVersion: 'backstage.io/v1alpha1',
      kind: 'Component',
      metadata: { name },
      spec: { type: 'service' },
    };
  }

  it('skips the entity without calling the API', async () => {
    const getModel = jest.spyOn(processor, 'getModel');

    await expect(
      processor.createOrUpdateModel(componentNamed('Has-Uppercase')),
    ).resolves.toBe(false);

    expect(getModel).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Has-Uppercase'),
    );
  });

  it('warns once per name, not once per catalog cycle', async () => {
    jest.spyOn(processor, 'getModel');

    for (let cycle = 0; cycle < 20; cycle++) {
      await processor.createOrUpdateModel(componentNamed('Has-Uppercase'));
    }

    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('warns separately for each distinct unusable name', async () => {
    await processor.createOrUpdateModel(componentNamed('Has-Uppercase'));
    await processor.createOrUpdateModel(componentNamed('has_underscore'));

    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it('still uploads entities whose names are fine', async () => {
    const getModel = jest
      .spyOn(processor, 'getModel')
      .mockImplementation(async (entity: Entity) =>
        entityToServiceModel(entity, '', ''),
      );

    await expect(
      processor.createOrUpdateModel(componentNamed('a')),
    ).resolves.toBe(true);

    expect(getModel).toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('requestTimeout', () => {
  // The real Observable is a bare promise wrapper, and the client is ESM only so
  // it cannot be imported here. This matches its shape.
  class FakeObservable<T> {
    constructor(private readonly promise: Promise<T>) {}
    toPromise(): Promise<T> {
      return this.promise;
    }
  }

  const build = (timeoutMs: number) =>
    requestTimeout(FakeObservable as never, timeoutMs);

  // Drives pre() the way the client does, returning the signal it installed
  function signalFrom(options: ReturnType<typeof build>): AbortSignal {
    const setSignal = jest.fn();
    options.middleware![0].pre({ setSignal } as unknown as never);
    expect(setSignal).toHaveBeenCalledTimes(1);
    return setSignal.mock.calls[0][0];
  }

  it('installs an abort signal on the request', () => {
    const signal = signalFrom(build(30_000));

    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal.aborted).toBe(false);
  });

  it('aborts once the timeout elapses', async () => {
    const signal = signalFrom(build(20));

    await new Promise(resolve => setTimeout(resolve, 60));

    expect(signal.aborted).toBe(true);
    expect((signal.reason as Error).name).toBe('TimeoutError');
  });

  it('gives each request its own signal', () => {
    const options = build(30_000);

    const first = signalFrom(options);
    const second = signalFrom(options);

    // A signal shared across requests would abort every later request 30s after
    // the first one started.
    expect(first).not.toBe(second);
  });

  it('appends its middleware so the auth middleware survives', () => {
    expect(build(30_000).middlewareMergeStrategy).toBe('append');
  });

  it('passes the request and response through untouched', async () => {
    const options = build(30_000);
    const request = { setSignal: jest.fn() };
    const response = { status: 200 };

    await expect(
      (
        options.middleware![0].pre(request as unknown as never) as any
      ).toPromise(),
    ).resolves.toBe(request);
    await expect(
      (
        options.middleware![0].post(response as unknown as never) as any
      ).toPromise(),
    ).resolves.toBe(response);
  });
});

describe('bounding ServiceModel API calls', () => {
  const CONFIG = {
    grafanaCloudCatalogInfo: {
      enable: true,
      stack_slug: 'dev',
      grafana_endpoint: 'https://grafana-dev.com',
      token: 'token',
      allow: ['kind=Component,spec.type=service'],
    },
  };

  const entity: Entity = {
    apiVersion: 'backstage.io/v1alpha1',
    kind: 'Component',
    metadata: { name: 'my-service' },
    spec: { type: 'service' },
  };

  let processor: GrafanaServiceModelProcessor;
  let client: {
    getNamespacedCustomObject: jest.Mock;
    replaceNamespacedCustomObject: jest.Mock;
    createNamespacedCustomObject: jest.Mock;
  };
  const options = { middleware: [], middlewareMergeStrategy: 'append' };

  beforeEach(() => {
    jest
      .spyOn(GrafanaServiceModelProcessor.prototype as any, 'connect')
      .mockResolvedValue(true);

    processor = GrafanaServiceModelProcessor.fromConfig({
      logger: {
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
        child: jest.fn(),
      } as unknown as LoggerService,
      config: new ConfigReader(CONFIG) as Config,
    });

    client = {
      getNamespacedCustomObject: jest.fn().mockResolvedValue({}),
      replaceNamespacedCustomObject: jest.fn().mockResolvedValue({}),
      createNamespacedCustomObject: jest.fn().mockResolvedValue({}),
    };
    processor.client = client as never;
    processor.requestOptions = options as never;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('bounds getModel', async () => {
    await processor.getModel(entity);

    expect(client.getNamespacedCustomObject).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'my-service' }),
      options,
    );
  });

  it('bounds updateModel', async () => {
    await processor.updateModel(entity, { metadata: {} });

    expect(client.replaceNamespacedCustomObject).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'my-service' }),
      options,
    );
  });

  it('bounds both calls an upload of a new object makes', async () => {
    // The upload reads first, and creates only when the read finds nothing
    processor.grafanaAvailable = true;
    client.getNamespacedCustomObject.mockRejectedValue(
      Object.assign(new Error('not found'), { code: 404 }),
    );

    await processor.createOrUpdateModel(entity);

    expect(client.getNamespacedCustomObject).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'my-service' }),
      options,
    );
    expect(client.createNamespacedCustomObject).toHaveBeenCalledWith(
      expect.objectContaining({ plural: 'components' }),
      options,
    );
  });
});

describe('rate limited requests', () => {
  const CONFIG = {
    grafanaCloudCatalogInfo: {
      enable: true,
      stack_slug: 'dev',
      grafana_endpoint: 'https://grafana-dev.com',
      token: 'token',
      allow: ['kind=Component,spec.type=service'],
    },
  };

  const entity: Entity = {
    apiVersion: 'backstage.io/v1alpha1',
    kind: 'Component',
    metadata: { name: 'my-service' },
    spec: { type: 'service' },
  };

  let logger: jest.Mocked<LoggerService>;
  let processor: GrafanaServiceModelProcessor;
  let sleep: jest.Mock;
  let apiRequests: jest.SpyInstance;
  let client: {
    getNamespacedCustomObject: jest.Mock;
    replaceNamespacedCustomObject: jest.Mock;
    createNamespacedCustomObject: jest.Mock;
  };

  const limited = (retryAfter?: string) =>
    Object.assign(new Error('HTTP 429'), {
      code: 429,
      headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter },
    });
  const status = (code: number) =>
    Object.assign(new Error(`HTTP ${code}`), { code, headers: {} });

  beforeEach(() => {
    logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      child: jest.fn(),
    } as unknown as jest.Mocked<LoggerService>;

    jest
      .spyOn(GrafanaServiceModelProcessor.prototype as any, 'connect')
      .mockResolvedValue(true);

    processor = GrafanaServiceModelProcessor.fromConfig({
      logger,
      config: new ConfigReader(CONFIG) as Config,
    });
    processor.grafanaAvailable = true;

    sleep = jest.fn().mockResolvedValue(undefined);
    processor.rateLimitSleep = sleep;
    apiRequests = jest.spyOn((processor as any).metrics, 'recordApiRequest');

    client = {
      getNamespacedCustomObject: jest.fn().mockResolvedValue({}),
      replaceNamespacedCustomObject: jest.fn().mockResolvedValue({}),
      createNamespacedCustomObject: jest.fn().mockResolvedValue({}),
    };
    processor.client = client as never;
    processor.requestOptions = { middleware: [] } as never;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('retries a rate limited read, waiting as long as the API asked', async () => {
    client.getNamespacedCustomObject
      .mockRejectedValueOnce(limited('2'))
      .mockResolvedValue({ spec: {} });

    await expect(processor.getModel(entity)).resolves.toEqual({ spec: {} });

    expect(client.getNamespacedCustomObject).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it('retries a rate limited update', async () => {
    client.replaceNamespacedCustomObject
      .mockRejectedValueOnce(limited('1'))
      .mockResolvedValue({});

    await processor.updateModel(entity, { metadata: {} });

    expect(client.replaceNamespacedCustomObject).toHaveBeenCalledTimes(2);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('retries a rate limited create', async () => {
    client.getNamespacedCustomObject.mockRejectedValue(status(404));
    client.createNamespacedCustomObject
      .mockRejectedValueOnce(limited('1'))
      .mockResolvedValue({});

    await expect(processor.createOrUpdateModel(entity)).resolves.toBe(true);

    expect(client.createNamespacedCustomObject).toHaveBeenCalledTimes(2);
  });

  it('gives up after three attempts and reports the failure', async () => {
    client.getNamespacedCustomObject.mockRejectedValue(limited('1'));

    await expect(processor.getModel(entity)).rejects.toMatchObject({
      code: 429,
    });

    expect(client.getNamespacedCustomObject).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('does not wait out a Retry-After longer than ten seconds', async () => {
    client.getNamespacedCustomObject.mockRejectedValue(limited('60'));

    await expect(processor.getModel(entity)).rejects.toMatchObject({
      code: 429,
    });

    expect(client.getNamespacedCustomObject).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('does not retry anything but a 429', async () => {
    client.getNamespacedCustomObject.mockRejectedValue(status(500));

    await expect(processor.getModel(entity)).rejects.toMatchObject({
      code: 500,
    });

    expect(client.getNamespacedCustomObject).toHaveBeenCalledTimes(1);
  });

  it('does not create an object when the read stayed rate limited', async () => {
    // The read said nothing about whether the object exists
    client.getNamespacedCustomObject.mockRejectedValue(limited('1'));

    // The failed read is rethrown and logged once, by postProcessEntity
    await expect(processor.createOrUpdateModel(entity)).rejects.toMatchObject({
      code: 429,
    });

    expect(client.createNamespacedCustomObject).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('counts every refused attempt as an API request with code 429', async () => {
    client.getNamespacedCustomObject
      .mockRejectedValueOnce(limited('1'))
      .mockRejectedValueOnce(limited('1'))
      .mockResolvedValue({});

    await processor.getModel(entity);

    expect(apiRequests.mock.calls).toEqual([
      ['get', 429],
      ['get', 429],
      ['get', 200],
    ]);
  });

  it('counts the attempt it gives up on once, not twice', async () => {
    client.getNamespacedCustomObject.mockRejectedValue(limited('1'));

    await processor.getModel(entity).catch(() => undefined);

    expect(apiRequests.mock.calls).toEqual([
      ['get', 429],
      ['get', 429],
      ['get', 429],
    ]);
  });

  it('logs a retry at debug level only', async () => {
    client.getNamespacedCustomObject
      .mockRejectedValueOnce(limited('1'))
      .mockResolvedValue({});

    await processor.getModel(entity);

    expect(logger.debug).toHaveBeenCalledWith(
      expect.stringContaining('get was rate limited (attempt 1)'),
    );
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('syncs the entity when a 429 clears within the retries', async () => {
    client.getNamespacedCustomObject
      .mockRejectedValueOnce(limited('1'))
      .mockResolvedValue({});
    const set = jest.fn().mockResolvedValue(undefined);

    await processor.postProcessEntity!(
      entity,
      {} as LocationSpec,
      jest.fn() as CatalogProcessorEmit,
      {
        get: jest.fn().mockResolvedValue(undefined),
        set,
      } as unknown as CatalogProcessorCache,
    );

    expect(set).toHaveBeenCalledWith('component:default/my-service', entity);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('leaves an entity uncached when a 429 outlasts the retries, so the next cycle tries it again', async () => {
    client.getNamespacedCustomObject.mockRejectedValue(limited('1'));
    const set = jest.fn().mockResolvedValue(undefined);

    await processor.postProcessEntity!(
      entity,
      {} as LocationSpec,
      jest.fn() as CatalogProcessorEmit,
      {
        get: jest.fn().mockResolvedValue(undefined),
        set,
      } as unknown as CatalogProcessorCache,
    );

    expect(set).not.toHaveBeenCalled();
  });

  it('logs a failed read once, with the entity and the status code', async () => {
    client.getNamespacedCustomObject.mockRejectedValue(status(500));

    await processor.postProcessEntity!(
      entity,
      {} as LocationSpec,
      jest.fn() as CatalogProcessorEmit,
      {
        get: jest.fn().mockResolvedValue(undefined),
        set: jest.fn().mockResolvedValue(undefined),
      } as unknown as CatalogProcessorCache,
    );

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('postProcessEntity error'),
      expect.objectContaining({
        error: expect.objectContaining({ code: 500 }),
        entity: expect.objectContaining({
          metadata: expect.objectContaining({ name: 'my-service' }),
        }),
      }),
    );
  });

  describe('repeated failures', () => {
    const cache = () =>
      ({
        get: jest.fn().mockResolvedValue(undefined),
        set: jest.fn().mockResolvedValue(undefined),
      } as unknown as CatalogProcessorCache);
    const run = (e: Entity) =>
      processor.postProcessEntity!(
        e,
        {} as LocationSpec,
        jest.fn() as CatalogProcessorEmit,
        cache(),
      );

    it('logs the same failure for an unchanged entity at error once, then at warn', async () => {
      client.getNamespacedCustomObject.mockRejectedValue(status(422));

      await run(entity);
      await run(entity);
      await run(entity);

      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledTimes(2);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('repeated, entity unchanged'),
        expect.objectContaining({
          error: expect.objectContaining({ code: 422 }),
        }),
      );
    });

    it('still tries the entity and counts the failure every cycle', async () => {
      const failed = jest.spyOn((processor as any).metrics, 'recordFailed');
      client.getNamespacedCustomObject.mockRejectedValue(status(422));

      await run(entity);
      await run(entity);

      expect(client.getNamespacedCustomObject).toHaveBeenCalledTimes(2);
      expect(failed).toHaveBeenCalledTimes(2);
    });

    it('logs at error again when the entity changed', async () => {
      client.getNamespacedCustomObject.mockRejectedValue(status(422));

      await run(entity);
      await run({ ...entity, spec: { type: 'service', lifecycle: 'prod' } });

      expect(logger.error).toHaveBeenCalledTimes(2);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('logs at error again when the error changed', async () => {
      client.getNamespacedCustomObject.mockRejectedValueOnce(status(422));
      await run(entity);
      client.getNamespacedCustomObject.mockRejectedValueOnce(status(400));
      await run(entity);

      expect(logger.error).toHaveBeenCalledTimes(2);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('logs at error again after the entity uploaded in between', async () => {
      client.getNamespacedCustomObject.mockRejectedValueOnce(status(422));
      await run(entity);
      client.getNamespacedCustomObject.mockResolvedValueOnce({ spec: {} });
      await run(entity);
      client.getNamespacedCustomObject.mockRejectedValueOnce(status(422));
      await run(entity);

      expect(logger.error).toHaveBeenCalledTimes(2);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('keeps the map bounded, logging at error again once it is cleared', async () => {
      client.getNamespacedCustomObject.mockRejectedValue(status(422));
      const named = (i: number): Entity => ({
        ...entity,
        metadata: { name: `service-${i}` },
      });

      // MAX_REPORTED_FAILURES (10,000) distinct failing entities fill the map
      for (let i = 0; i < 10_000; i++) {
        await run(named(i));
      }
      // One more clears it, so the first entity is no longer a known repeat
      await run(named(10_000));
      await run(named(0));

      expect(logger.error).toHaveBeenCalledTimes(10_002);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('leaves the stack out of a repeat', async () => {
      client.getNamespacedCustomObject.mockRejectedValue(status(422));

      await run(entity);
      await run(entity);

      expect(logger.error).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          error: expect.objectContaining({ stack: expect.any(String) }),
        }),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          error: expect.objectContaining({ stack: undefined }),
        }),
      );
    });

    describe('a failed create or update', () => {
      const named = expect.objectContaining({
        entity: expect.objectContaining({
          kind: 'Component',
          metadata: expect.objectContaining({ name: 'my-service' }),
        }),
      });

      it('logs a rejected create at error once, then repeats at warn', async () => {
        client.getNamespacedCustomObject.mockRejectedValue(status(404));
        client.createNamespacedCustomObject.mockRejectedValue(status(422));

        await run(entity);
        await run(entity);
        await run(entity);

        expect(logger.error).toHaveBeenCalledTimes(1);
        expect(logger.error).toHaveBeenCalledWith(
          expect.stringContaining('createModel error'),
          named,
        );
        expect(logger.warn).toHaveBeenCalledTimes(2);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('repeated, entity unchanged'),
          named,
        );
      });

      it('still tries the create and counts the failure every cycle', async () => {
        const failed = jest.spyOn((processor as any).metrics, 'recordFailed');
        client.getNamespacedCustomObject.mockRejectedValue(status(404));
        client.createNamespacedCustomObject.mockRejectedValue(status(422));

        await run(entity);
        await run(entity);

        expect(client.createNamespacedCustomObject).toHaveBeenCalledTimes(2);
        expect(failed).toHaveBeenCalledTimes(2);
      });

      it('logs a create at error again when the entity changed', async () => {
        client.getNamespacedCustomObject.mockRejectedValue(status(404));
        client.createNamespacedCustomObject.mockRejectedValue(status(500));

        await run(entity);
        await run({ ...entity, spec: { type: 'service', lifecycle: 'prod' } });

        expect(logger.error).toHaveBeenCalledTimes(2);
        expect(logger.warn).not.toHaveBeenCalled();
      });

      it('logs a rejected update at error once, then repeats at warn', async () => {
        client.getNamespacedCustomObject.mockResolvedValue({ spec: {} });
        client.replaceNamespacedCustomObject.mockRejectedValue(status(422));

        await run(entity);
        await run(entity);

        expect(logger.error).toHaveBeenCalledTimes(1);
        expect(logger.error).toHaveBeenCalledWith(
          expect.stringContaining('error updating model'),
          named,
        );
        expect(logger.warn).toHaveBeenCalledTimes(1);
      });

      it('does not log an update that lost to a conflict', async () => {
        client.getNamespacedCustomObject.mockResolvedValue({ spec: {} });
        client.replaceNamespacedCustomObject.mockRejectedValue(status(409));

        await run(entity);

        expect(logger.error).not.toHaveBeenCalled();
        expect(logger.warn).not.toHaveBeenCalled();
      });

      it('logs at error again after the entity uploaded in between', async () => {
        client.getNamespacedCustomObject.mockRejectedValue(status(404));
        client.createNamespacedCustomObject.mockRejectedValueOnce(status(500));
        await run(entity);
        client.createNamespacedCustomObject.mockResolvedValueOnce({});
        await run(entity);
        client.createNamespacedCustomObject.mockRejectedValueOnce(status(500));
        await run(entity);

        expect(logger.error).toHaveBeenCalledTimes(2);
        expect(logger.warn).not.toHaveBeenCalled();
      });
    });

    it('tracks entities separately', async () => {
      client.getNamespacedCustomObject.mockRejectedValue(status(422));
      const other: Entity = {
        ...entity,
        metadata: { name: 'other-service' },
      };

      await run(entity);
      await run(other);

      expect(logger.error).toHaveBeenCalledTimes(2);
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });
});

describe('caching uploads', () => {
  const CONFIG = {
    grafanaCloudCatalogInfo: {
      enable: true,
      stack_slug: 'dev',
      grafana_endpoint: 'https://grafana-dev.com',
      token: 'token',
      allow: ['kind=Component,spec.type=service'],
    },
  };

  const entity: Entity = {
    apiVersion: 'backstage.io/v1alpha1',
    kind: 'Component',
    metadata: { name: 'my-service' },
    spec: { type: 'service' },
  };

  let logger: jest.Mocked<LoggerService>;
  let processor: GrafanaServiceModelProcessor;
  let upload: jest.SpyInstance<Promise<boolean>, [Entity]>;

  // Stands in for the catalog's per-entity processing cache. The catalog only
  // persists a new state when it differs from the one it passed in, so "never
  // written" and "written with the same value" both keep the stored copy.
  let stored: Entity | undefined;
  let cache: CatalogProcessorCache;
  let writes: number;

  beforeEach(() => {
    logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      child: jest.fn(),
    } as unknown as jest.Mocked<LoggerService>;

    stored = undefined;
    writes = 0;
    cache = {
      get: jest.fn(async () => stored),
      set: jest.fn(async (_key: string, value: any) => {
        stored = value;
        writes++;
      }),
    } as unknown as CatalogProcessorCache;

    jest
      .spyOn(GrafanaServiceModelProcessor.prototype as any, 'connect')
      .mockResolvedValue(true);

    processor = GrafanaServiceModelProcessor.fromConfig({
      logger,
      config: new ConfigReader(CONFIG) as Config,
    });
    processor.grafanaAvailable = true;

    upload = jest.spyOn(processor, 'createOrUpdateModel');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const process = () =>
    processor.postProcessEntity!(
      entity,
      {} as LocationSpec,
      jest.fn() as CatalogProcessorEmit,
      cache,
    );

  it('caches the entity once the upload succeeds', async () => {
    upload.mockResolvedValue(true);

    await expect(process()).resolves.toBe(entity);

    expect(upload).toHaveBeenCalledTimes(1);
    expect(stored).toEqual(entity);
  });

  it('does not cache the entity when the upload reports failure', async () => {
    upload.mockResolvedValue(false);

    await expect(process()).resolves.toBe(entity);

    expect(stored).toBeUndefined();
    expect(writes).toBe(0);
  });

  it('does not cache the entity when the upload throws', async () => {
    upload.mockRejectedValue(new Error('429 Too Many Requests'));

    await expect(process()).resolves.toBe(entity);

    expect(stored).toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('429 Too Many Requests'),
      expect.anything(),
    );
  });

  it('retries on the next cycle after a failure, then caches on success', async () => {
    upload.mockResolvedValue(false);
    await process();
    expect(upload).toHaveBeenCalledTimes(1);

    // Nothing was cached, so the next cycle tries again rather than skipping
    await process();
    expect(upload).toHaveBeenCalledTimes(2);

    upload.mockResolvedValue(true);
    await process();
    expect(upload).toHaveBeenCalledTimes(3);
    expect(stored).toEqual(entity);

    // And now it stops re-uploading
    await process();
    expect(upload).toHaveBeenCalledTimes(3);
  });

  it('does not touch the cache when the entity is unchanged', async () => {
    upload.mockResolvedValue(true);
    await process();
    expect(writes).toBe(1);

    await process();
    await process();

    // No further uploads, and no rewrites: leaving the key alone is what keeps
    // the stored copy, so there is nothing to re-set.
    expect(upload).toHaveBeenCalledTimes(1);
    expect(writes).toBe(1);
  });

  it('re-uploads when the entity has changed since it was cached', async () => {
    upload.mockResolvedValue(true);
    await process();
    expect(upload).toHaveBeenCalledTimes(1);

    stored = { ...entity, spec: { type: 'service', owner: 'someone-else' } };
    await process();

    expect(upload).toHaveBeenCalledTimes(2);
    expect(stored).toEqual(entity);
  });

  // Credit to #166, which spotted that an unreadable cache hangs the entity.
  it('treats an unreadable cache as a miss instead of hanging', async () => {
    upload.mockResolvedValue(true);
    cache.get = jest.fn().mockRejectedValue(new Error('cache backend down'));

    // Without handling, the rejection leaves postProcessEntity pending forever
    await expect(process()).resolves.toBe(entity);

    expect(upload).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('cache backend down'),
    );
  });

  it('skips the next cycle even if the catalog mutates the entity after processing', async () => {
    upload.mockResolvedValue(true);

    // The catalog sets metadata.uid on the processed entity before it
    // persists the cache state. `entity` is a shared fixture, so mutate a copy.
    const processed = structuredClone(entity);
    await processor.postProcessEntity!(
      processed,
      {} as LocationSpec,
      jest.fn() as CatalogProcessorEmit,
      cache,
    );
    processed.metadata.uid = 'abc-123';

    // The next cycle starts from a fresh, unprocessed copy without the uid.
    const next = structuredClone(entity);
    await processor.postProcessEntity!(
      next,
      {} as LocationSpec,
      jest.fn() as CatalogProcessorEmit,
      cache,
    );

    expect(upload).toHaveBeenCalledTimes(1);
  });

  it('survives a cache write failure after a successful upload', async () => {
    upload.mockResolvedValue(true);
    cache.set = jest.fn().mockRejectedValue(new Error('cache write failed'));

    await expect(process()).resolves.toBe(entity);

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('cache write failed'),
    );
  });

  it('waits for the upload before resolving', async () => {
    let finishUpload!: (value: boolean) => void;
    upload.mockImplementation(
      () =>
        new Promise<boolean>(resolve => {
          finishUpload = resolve;
        }),
    );

    let settled = false;
    const processing = process().then(result => {
      settled = true;
      return result;
    });

    await new Promise(resolve => setImmediate(resolve));
    // The catalog snapshots the cache as soon as this resolves, so resolving
    // early would make the cache write below unpersistable.
    expect(settled).toBe(false);
    expect(stored).toBeUndefined();

    finishUpload(true);
    await processing;

    expect(settled).toBe(true);
    expect(stored).toEqual(entity);
  });
});

describe('upload concurrency', () => {
  const CONFIG = {
    grafanaCloudCatalogInfo: {
      enable: true,
      stack_slug: 'dev',
      grafana_endpoint: 'https://grafana-dev.com',
      token: 'token',
      allow: ['kind=Component,spec.type=service'],
    },
  };

  let logger: LoggerService;

  beforeEach(() => {
    logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      child: jest.fn(),
    } as unknown as LoggerService;

    jest
      .spyOn(GrafanaServiceModelProcessor.prototype as any, 'connect')
      .mockResolvedValue(true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function componentNamed(name: string): Entity {
    return {
      apiVersion: 'backstage.io/v1alpha1',
      kind: 'Component',
      metadata: { name },
      spec: { type: 'service' },
    };
  }

  it('never has more than 10 uploads in flight at once', async () => {
    const processor = GrafanaServiceModelProcessor.fromConfig({
      logger,
      config: new ConfigReader(CONFIG) as Config,
    });

    processor.grafanaAvailable = true;

    let active = 0;
    let peak = 0;

    // Resolve with a model identical to the one the processor would build, so
    // createOrUpdateModel decides nothing has changed and makes no further calls.
    jest
      .spyOn(processor, 'getModel')
      .mockImplementation(async (entity: Entity) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise(resolve => setImmediate(resolve));
        active--;
        return entityToServiceModel(entity, '', '');
      });

    const entities = Array.from({ length: 50 }, (_, i) =>
      componentNamed(`entity-${i}`),
    );
    const results = await Promise.all(
      entities.map(entity => processor.createOrUpdateModel(entity)),
    );

    expect(results.every(result => result === true)).toBe(true);
    expect(peak).toBe(10);
    expect(active).toBe(0);
  });

  it('uses the configured limit on uploads in flight', async () => {
    const processor = GrafanaServiceModelProcessor.fromConfig({
      logger,
      config: new ConfigReader({
        grafanaCloudCatalogInfo: {
          ...CONFIG.grafanaCloudCatalogInfo,
          max_concurrent_requests: 3,
        },
      }) as Config,
    });

    let active = 0;
    let peak = 0;
    jest
      .spyOn(processor, 'getModel')
      .mockImplementation(async (entity: Entity) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise(resolve => setImmediate(resolve));
        active--;
        return entityToServiceModel(entity, '', '');
      });

    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        processor.createOrUpdateModel(componentNamed(`entity-${i}`)),
      ),
    );

    expect(peak).toBe(3);
  });

  it.each([0, -1, 2.5])(
    'rejects %s as the limit on uploads in flight, naming the key',
    limit => {
      expect(() =>
        GrafanaServiceModelProcessor.fromConfig({
          logger,
          config: new ConfigReader({
            grafanaCloudCatalogInfo: {
              ...CONFIG.grafanaCloudCatalogInfo,
              max_concurrent_requests: limit,
            },
          }) as Config,
        }),
      ).toThrow(/max_concurrent_requests must be a positive integer/);
    },
  );

  it('releases the slot when an upload fails', async () => {
    const processor = GrafanaServiceModelProcessor.fromConfig({
      logger,
      config: new ConfigReader(CONFIG) as Config,
    });

    processor.grafanaAvailable = true;

    // 404 means "not there yet", which createOrUpdateModel turns into a create
    const notFound = Object.assign(new Error('nope'), { code: 500 });
    jest.spyOn(processor, 'getModel').mockRejectedValue(notFound);

    // Twelve failures against a limit of ten: if a failing upload leaked its
    // slot, the last two would never run.
    const attempts = Array.from({ length: 12 }, (_, i) =>
      processor.createOrUpdateModel(componentNamed(`entity-${i}`)),
    );

    await expect(Promise.allSettled(attempts)).resolves.toHaveLength(12);
    for (const attempt of attempts) {
      await expect(attempt).rejects.toThrow('nope');
    }

    // The semaphore is not wedged
    jest
      .spyOn(processor, 'getModel')
      .mockImplementation(async (entity: Entity) =>
        entityToServiceModel(entity, '', ''),
      );
    await expect(
      processor.createOrUpdateModel(componentNamed('after-failures')),
    ).resolves.toBe(true);
  });
});

describe('createAndTestGrafanaConnection', () => {
  const CONFIG = {
    grafanaCloudCatalogInfo: {
      // Disabled, so the constructor does not start an attempt of its own
      enable: false,
      stack_slug: 'dev',
      grafana_endpoint: 'https://grafana-dev.com',
      token: 'token',
      allow: ['kind=Component,spec.type=service'],
    },
  };

  const API_VERSIONS = {
    groups: [
      {
        name: 'servicemodel.ext.grafana.com',
        preferredVersion: { version: 'v1alpha1' },
      },
    ],
  };

  let logger: jest.Mocked<LoggerService>;
  let getAPIVersions: jest.Mock;
  let makeApiClient: jest.Mock;
  let loadK8sClient: jest.SpyInstance;

  beforeEach(() => {
    logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      child: jest.fn(),
    } as unknown as jest.Mocked<LoggerService>;

    getAPIVersions = jest.fn().mockResolvedValue(API_VERSIONS);
    makeApiClient = jest.fn().mockReturnValue({ getAPIVersions });

    // The real dynamic import() cannot run under jest, see #175
    loadK8sClient = jest
      .spyOn(GrafanaServiceModelProcessor.prototype as any, 'loadK8sClient')
      .mockResolvedValue({
        CustomObjectsApi: class {},
        ApisApi: class {},
        Observable: class {},
      });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function newProcessor() {
    const processor = GrafanaServiceModelProcessor.fromConfig({
      logger,
      config: new ConfigReader(CONFIG) as Config,
    });
    // Already configured, so an attempt only has to check the ServiceModel API
    processor.kc = { makeApiClient } as unknown as KubeConfig;
    return processor;
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  // Let an attempt run until it is waiting on the API server
  const flush = () => new Promise(resolve => setImmediate(resolve));

  it('resolves false when the API client cannot be created, rather than never settling', async () => {
    makeApiClient.mockImplementation(() => {
      throw new Error('No active cluster!');
    });
    const processor = newProcessor();

    await expect(processor.createAndTestGrafanaConnection()).resolves.toBe(
      false,
    );

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('No active cluster!'),
      expect.anything(),
    );
    expect(processor.grafanaAvailable).toBe(false);
  });

  it('shares one attempt between concurrent callers and gives them the real result', async () => {
    const apiVersions = deferred<typeof API_VERSIONS>();
    getAPIVersions.mockReturnValue(apiVersions.promise);
    const processor = newProcessor();

    // Two callers in the same tick, and a third once the attempt is under way
    const first = processor.createAndTestGrafanaConnection();
    const second = processor.createAndTestGrafanaConnection();
    await flush();
    const third = processor.createAndTestGrafanaConnection();
    await flush();

    apiVersions.resolve(API_VERSIONS);

    await expect(Promise.all([first, second, third])).resolves.toEqual([
      true,
      true,
      true,
    ]);
    expect(getAPIVersions).toHaveBeenCalledTimes(1);
  });

  it('shares a failed attempt too', async () => {
    const apiVersions = deferred<typeof API_VERSIONS>();
    getAPIVersions.mockReturnValue(apiVersions.promise);
    const processor = newProcessor();

    const first = processor.createAndTestGrafanaConnection();
    const second = processor.createAndTestGrafanaConnection();
    await flush();
    const third = processor.createAndTestGrafanaConnection();
    await flush();

    apiVersions.reject(new Error('connection refused'));

    await expect(Promise.all([first, second, third])).resolves.toEqual([
      false,
      false,
      false,
    ]);
    expect(getAPIVersions).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('starts a new attempt once the previous one has settled', async () => {
    getAPIVersions.mockRejectedValueOnce(new Error('connection refused'));
    const processor = newProcessor();

    await expect(processor.createAndTestGrafanaConnection()).resolves.toBe(
      false,
    );
    await expect(processor.createAndTestGrafanaConnection()).resolves.toBe(
      true,
    );

    expect(getAPIVersions).toHaveBeenCalledTimes(2);
  });

  it('resolves false rather than rejecting when an attempt throws, and does not stay locked', async () => {
    loadK8sClient.mockRejectedValueOnce(new Error('cannot load client'));
    const processor = newProcessor();

    await expect(processor.createAndTestGrafanaConnection()).resolves.toBe(
      false,
    );
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('cannot load client'),
    );
    await expect(processor.createAndTestGrafanaConnection()).resolves.toBe(
      true,
    );
  });

  it('records a shared failed attempt once, however many callers share it', async () => {
    const apiVersions = deferred<typeof API_VERSIONS>();
    getAPIVersions.mockReturnValue(apiVersions.promise);
    const processor = newProcessor();

    const callers = [
      processor.createAndTestGrafanaConnection(),
      processor.createAndTestGrafanaConnection(),
      processor.createAndTestGrafanaConnection(),
    ];
    apiVersions.reject(new Error('connection refused'));
    await Promise.all(callers);

    expect((processor as any).consecutiveFailures).toBe(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('attempt 1'),
    );
  });

  it('sets grafanaAvailable from the attempt result', async () => {
    const processor = newProcessor();

    await expect(processor.createAndTestGrafanaConnection()).resolves.toBe(
      true,
    );
    expect(processor.grafanaAvailable).toBe(true);
  });

  it('lets postProcessEntity settle when the reconnect attempt throws', async () => {
    loadK8sClient.mockRejectedValue(new Error('cannot load client'));
    const processor = newProcessor();
    // Enabled, so postProcessEntity takes the reconnect path
    (processor as any).enable = true;
    const entity: Entity = {
      apiVersion: 'backstage.io/v1alpha1',
      kind: 'Component',
      metadata: { name: 'test-entity' },
      spec: { type: 'service' },
    };
    const cache = {
      get: jest.fn().mockResolvedValue(undefined),
      set: jest.fn().mockResolvedValue(undefined),
    } as unknown as CatalogProcessorCache;

    await expect(
      processor.postProcessEntity!(
        entity,
        {} as LocationSpec,
        jest.fn() as unknown as CatalogProcessorEmit,
        cache,
      ),
    ).resolves.toBe(entity);
    expect(processor.grafanaAvailable).toBe(false);
  });
});

// createAndTestGrafanaConnection above starts from an already configured client.
// These start from nothing, so the real getGrafanaCloudK8sConfig builds the
// kubeconfig and the real discovery logic reads the API groups. Only the
// @kubernetes/client-node module is fake, because it cannot be imported under
// jest (#175). CI=true makes the kubeconfig come from the cluster rather than
// from GCOM, which has its own tests in kube_config.test.ts.
describe('connecting from scratch', () => {
  const CONFIG = {
    grafanaCloudCatalogInfo: {
      enable: false,
      stack_slug: 'dev',
      grafana_endpoint: 'https://grafana-dev.com',
      token: 'token',
      allow: ['kind=Component,spec.type=service'],
    },
  };

  const originalCi = process.env.CI;
  let logger: jest.Mocked<LoggerService>;
  let getAPIVersions: jest.Mock;
  let makeApiClient: jest.Mock;
  let kubeConfigs: Array<{
    loadFromCluster: jest.Mock;
    makeApiClient: jest.Mock;
  }>;

  class FakeCustomObjectsApi {}
  class FakeApisApi {}

  beforeEach(() => {
    process.env.CI = 'true';
    logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      child: jest.fn(),
    } as unknown as jest.Mocked<LoggerService>;

    getAPIVersions = jest.fn().mockResolvedValue({
      groups: [
        { name: 'apps', preferredVersion: { version: 'v1' } },
        {
          name: 'servicemodel.ext.grafana.com',
          preferredVersion: { version: 'v1alpha2' },
          versions: [{ version: 'v1alpha1' }, { version: 'v1alpha2' }],
        },
      ],
    });
    makeApiClient = jest.fn((api: unknown) =>
      api === FakeApisApi ? { getAPIVersions } : {},
    );
    kubeConfigs = [];

    class FakeKubeConfig {
      loadFromCluster = jest.fn();
      makeApiClient = makeApiClient;
      constructor() {
        kubeConfigs.push(this);
      }
    }
    jest
      .spyOn(GrafanaServiceModelProcessor.prototype as any, 'loadK8sClient')
      .mockResolvedValue({
        KubeConfig: FakeKubeConfig,
        CustomObjectsApi: FakeCustomObjectsApi,
        ApisApi: FakeApisApi,
        Observable: class {},
      });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalCi === undefined) {
      delete process.env.CI;
    } else {
      process.env.CI = originalCi;
    }
  });

  function newProcessor() {
    return GrafanaServiceModelProcessor.fromConfig({
      logger,
      config: new ConfigReader(CONFIG) as Config,
    });
  }

  it('builds the clients from the loaded module and uses the preferred ServiceModel version', async () => {
    const processor = newProcessor();

    await expect(processor.createAndTestGrafanaConnection()).resolves.toBe(
      true,
    );

    expect(kubeConfigs).toHaveLength(1);
    expect(kubeConfigs[0].loadFromCluster).toHaveBeenCalled();
    expect(processor.kc).toBe(kubeConfigs[0]);
    expect(makeApiClient).toHaveBeenCalledWith(FakeCustomObjectsApi);
    expect(makeApiClient).toHaveBeenCalledWith(FakeApisApi);
    expect(processor.k8sNamespace).toBe('default');
    expect((processor as any).serviceModelVersion).toBe('v1alpha2');
    expect(processor.grafanaAvailable).toBe(true);
  });

  it('does not rebuild the kubeconfig on a later attempt', async () => {
    const processor = newProcessor();

    await processor.createAndTestGrafanaConnection();
    await processor.createAndTestGrafanaConnection();

    expect(kubeConfigs).toHaveLength(1);
    expect(getAPIVersions).toHaveBeenCalledTimes(2);
  });

  it('is not available when the API server has no ServiceModel group', async () => {
    getAPIVersions.mockResolvedValue({
      groups: [{ name: 'apps', preferredVersion: { version: 'v1' } }],
    });
    const processor = newProcessor();

    await expect(processor.createAndTestGrafanaConnection()).resolves.toBe(
      false,
    );
    expect(processor.grafanaAvailable).toBe(false);
  });

  it('is not available when the ServiceModel group has no preferred version', async () => {
    getAPIVersions.mockResolvedValue({
      groups: [{ name: 'servicemodel.ext.grafana.com' }],
    });
    const processor = newProcessor();

    await expect(processor.createAndTestGrafanaConnection()).resolves.toBe(
      false,
    );
    expect(processor.grafanaAvailable).toBe(false);
  });

  it('is not available when the response has no groups', async () => {
    getAPIVersions.mockResolvedValue({});
    const processor = newProcessor();

    await expect(processor.createAndTestGrafanaConnection()).resolves.toBe(
      false,
    );
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Invalid API versions response structure'),
    );
  });

  it('is not available when the kubeconfig cannot be built', async () => {
    kubeConfigs.length = 0;
    process.env.CI = 'true';
    jest
      .spyOn(GrafanaServiceModelProcessor.prototype as any, 'loadK8sClient')
      .mockResolvedValue({
        KubeConfig: class {
          loadFromCluster() {
            throw new Error('not running in a cluster');
          }
        },
        ApisApi: FakeApisApi,
        CustomObjectsApi: FakeCustomObjectsApi,
        Observable: class {},
      });
    const processor = newProcessor();

    await expect(processor.createAndTestGrafanaConnection()).resolves.toBe(
      false,
    );
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('not running in a cluster'),
    );
    expect(processor.kc).toBeUndefined();
  });
});

describe('metrics', () => {
  const CONFIG = {
    grafanaCloudCatalogInfo: {
      enable: true,
      stack_slug: 'dev',
      grafana_endpoint: 'https://grafana-dev.com',
      token: 'token',
      allow: ['kind=Component,spec.type=service'],
    },
  };

  const component: Entity = {
    apiVersion: 'backstage.io/v1alpha1',
    kind: 'Component',
    metadata: { name: 'test-entity' },
    spec: { type: 'service' },
  };

  type Measurement = {
    value: number;
    attributes: Record<string, unknown>;
  };

  /**
   * A MeterProvider that records every measurement, registered globally so the
   * processor resolves it through the same path it uses in production.
   */
  function installMeter() {
    const measurements = new Map<string, Measurement[]>();
    const gaugeCallbacks: Array<() => void> = [];

    const push =
      (name: string) =>
      (value: number, attributes = {}) => {
        const list = measurements.get(name) ?? [];
        list.push({ value, attributes });
        measurements.set(name, list);
      };

    const meter = {
      createCounter: (name: string) => ({ add: push(name) }),
      createHistogram: (name: string) => ({ record: push(name) }),
      createObservableGauge: (name: string) => ({
        addCallback: (cb: (r: { observe: Function }) => void) =>
          gaugeCallbacks.push(() =>
            cb({
              observe: (value: number, attributes = {}) =>
                push(name)(value, attributes),
            }),
          ),
        removeCallback: () => {},
      }),
    };

    otelMetrics.disable();
    otelMetrics.setGlobalMeterProvider({ getMeter: () => meter } as any);

    return {
      of: (name: string) => measurements.get(name) ?? [],
      names: () => [...measurements.keys()].sort(),
      /** Runs the observable gauge callbacks, as a collection cycle would. */
      collect: () => gaugeCallbacks.forEach(cb => cb()),
      total: () => [...measurements.values()].flat().length,
    };
  }

  let logger: jest.Mocked<LoggerService>;
  let connect: jest.SpyInstance;
  let meter: ReturnType<typeof installMeter>;

  beforeEach(() => {
    logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      child: jest.fn(),
    } as unknown as jest.Mocked<LoggerService>;

    meter = installMeter();

    // Stub the single attempt, so the real createAndTestGrafanaConnection
    // records the result as it does in production
    connect = jest
      .spyOn(GrafanaServiceModelProcessor.prototype as any, 'connect')
      .mockResolvedValue(true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    otelMetrics.disable();
  });

  async function newProcessor(config: object = CONFIG) {
    const processor = GrafanaServiceModelProcessor.fromConfig({
      logger,
      config: new ConfigReader(config) as Config,
    });
    // Let the constructor's connection attempt settle
    await new Promise(r => setImmediate(r));
    // A 429 is retried after a wait, which these tests have no reason to sit through
    processor.rateLimitSleep = () => Promise.resolve();
    return processor;
  }

  // postProcessEntity waits for the ServiceModel write, so this drain is only a
  // guard. setImmediate runs after all pending microtasks regardless of chain
  // depth.
  async function process(
    processor: GrafanaServiceModelProcessor,
    entity: Entity,
    cached?: Entity,
  ) {
    const result = await processor.postProcessEntity!(
      entity,
      {} as LocationSpec,
      jest.fn() as CatalogProcessorEmit,
      {
        get: jest.fn().mockResolvedValue(cached),
        set: jest.fn().mockResolvedValue(undefined),
      } as unknown as CatalogProcessorCache,
    );
    await new Promise(r => setImmediate(r));
    return result;
  }

  /**
   * Wires a fake ServiceModel client so the real create/update/noop paths run,
   * rather than stubbing createOrUpdateModel and skipping them.
   */
  function installClient(
    processor: GrafanaServiceModelProcessor,
    handlers: {
      get?: () => Promise<any>;
      create?: () => Promise<any>;
      update?: () => Promise<any>;
    },
  ) {
    const notFound = () =>
      Promise.reject(Object.assign(new Error(), { code: 404 }));
    processor.serviceModelVersion = 'v1';
    processor.k8sNamespace = 'stacks-1';
    processor.client = {
      getNamespacedCustomObject: jest.fn(handlers.get ?? notFound),
      createNamespacedCustomObject: jest.fn(
        handlers.create ?? (() => Promise.resolve({})),
      ),
      replaceNamespacedCustomObject: jest.fn(
        handlers.update ?? (() => Promise.resolve({})),
      ),
    } as unknown as typeof processor.client;
  }

  /** The ServiceModel object the processor would consider already current. */
  function storedModel(entity: Entity) {
    return entityToServiceModel(entity, 'stacks-1', 'v1');
  }

  it('registers one instrument per series', async () => {
    const processor = await newProcessor();
    installClient(processor, {});
    await process(processor, component);
    meter.collect();

    expect(meter.names()).toEqual([
      'grafana_servicemodel.api.requests',
      'grafana_servicemodel.connection.attempts',
      'grafana_servicemodel.connection.state',
      'grafana_servicemodel.entities.processed',
      'grafana_servicemodel.entities.synced',
      'grafana_servicemodel.sync.duration',
      'grafana_servicemodel.uploads.queue.wait',
      'grafana_servicemodel.uploads.queued',
    ]);
  });

  describe('connection state', () => {
    it('is sampled at collection time, not only on connection attempts', async () => {
      const processor = await newProcessor();

      // Many collections between attempts, which is the normal steady state
      meter.collect();
      meter.collect();
      expect(
        meter.of('grafana_servicemodel.connection.state').map(m => m.value),
      ).toEqual([1, 1]);

      // A later outage is visible on the very next collection
      processor.grafanaAvailable = false;
      meter.collect();
      expect(
        meter.of('grafana_servicemodel.connection.state').map(m => m.value),
      ).toEqual([1, 1, 0]);
    });

    it('emits no data point while the processor is disabled', async () => {
      await newProcessor({
        grafanaCloudCatalogInfo: {
          ...CONFIG.grafanaCloudCatalogInfo,
          enable: false,
        },
      });
      meter.collect();

      expect(meter.of('grafana_servicemodel.connection.state')).toHaveLength(0);
    });

    it('reports the outcome of each connection attempt', async () => {
      connect.mockResolvedValue(false);
      await newProcessor();

      expect(
        meter.of('grafana_servicemodel.connection.attempts')[0].attributes,
      ).toEqual({ outcome: 'failure' });
    });
  });

  describe('skip reasons', () => {
    it('counts entities the filter excludes as filtered, not processed', async () => {
      const processor = await newProcessor();

      await process(processor, {
        apiVersion: 'backstage.io/v1alpha1',
        kind: 'Component',
        metadata: { name: 'a-website' },
        spec: { type: 'website' },
      });

      expect(
        meter.of('grafana_servicemodel.entities.skipped')[0].attributes,
      ).toEqual({ kind: 'Component', reason: 'filtered' });
      expect(meter.of('grafana_servicemodel.entities.processed')).toHaveLength(
        0,
      );
    });

    it('counts a Location the same way the filter would', async () => {
      const processor = await newProcessor();

      await process(processor, {
        apiVersion: 'backstage.io/v1alpha1',
        kind: 'Location',
        metadata: { name: 'a-location' },
      });

      expect(
        meter.of('grafana_servicemodel.entities.skipped')[0].attributes,
      ).toEqual({ kind: 'Location', reason: 'filtered' });
    });

    it('counts an unchanged entity as processed and skipped, with no sync', async () => {
      const processor = await newProcessor();

      await process(processor, component, component);

      expect(
        meter.of('grafana_servicemodel.entities.processed')[0].attributes,
      ).toEqual({ kind: 'Component' });
      expect(
        meter.of('grafana_servicemodel.entities.skipped')[0].attributes,
      ).toEqual({ kind: 'Component', reason: 'unchanged' });
      expect(meter.of('grafana_servicemodel.sync.duration')).toHaveLength(0);
      expect(meter.of('grafana_servicemodel.api.requests')).toHaveLength(0);
    });

    it('counts entities left behind by an outage as disconnected', async () => {
      connect.mockResolvedValue(false);
      const processor = await newProcessor();

      await process(processor, component);

      expect(
        meter.of('grafana_servicemodel.entities.skipped')[0].attributes,
      ).toEqual({ kind: 'Component', reason: 'disconnected' });
    });
  });

  describe('sync operations', () => {
    it('labels a newly created entity as create', async () => {
      const processor = await newProcessor();
      installClient(processor, {}); // get -> 404, create -> ok
      await process(processor, component);

      expect(meter.of('grafana_servicemodel.entities.synced')).toEqual([
        { value: 1, attributes: { kind: 'Component', operation: 'create' } },
      ]);
      expect(meter.of('grafana_servicemodel.entities.failed')).toHaveLength(0);
    });

    it('labels a changed entity as update', async () => {
      const processor = await newProcessor();
      installClient(processor, {
        // Present, but with a spec that differs from the entity's
        get: () => Promise.resolve({ spec: { type: 'stale' }, metadata: {} }),
      });
      await process(processor, component);

      expect(meter.of('grafana_servicemodel.entities.synced')).toEqual([
        { value: 1, attributes: { kind: 'Component', operation: 'update' } },
      ]);
    });

    it('labels an already-current entity as noop and issues no write', async () => {
      const processor = await newProcessor();
      installClient(processor, {
        get: () => Promise.resolve(storedModel(component)),
      });
      await process(processor, component);

      expect(meter.of('grafana_servicemodel.entities.synced')).toEqual([
        { value: 1, attributes: { kind: 'Component', operation: 'noop' } },
      ]);
      expect(
        processor.client!.replaceNamespacedCustomObject,
      ).not.toHaveBeenCalled();
    });
  });

  describe('failures', () => {
    it('counts a failed create as failed, not synced', async () => {
      const processor = await newProcessor();
      installClient(processor, {
        create: () =>
          Promise.reject(Object.assign(new Error('boom'), { code: 500 })),
      });
      await process(processor, component);

      expect(meter.of('grafana_servicemodel.entities.failed')).toEqual([
        { value: 1, attributes: { kind: 'Component', code: '500' } },
      ]);
      expect(meter.of('grafana_servicemodel.entities.synced')).toHaveLength(0);
      // The write did not land, so the duration must not read as a success
      expect(
        meter.of('grafana_servicemodel.sync.duration')[0].attributes,
      ).toEqual({ kind: 'Component', outcome: 'failure' });
    });

    it('does not cache an entity whose create failed', async () => {
      const processor = await newProcessor();
      installClient(processor, {
        create: () =>
          Promise.reject(Object.assign(new Error('boom'), { code: 500 })),
      });

      const cache = {
        get: jest.fn().mockResolvedValue(undefined),
        set: jest.fn().mockResolvedValue(undefined),
      };
      await processor.postProcessEntity!(
        component,
        {} as LocationSpec,
        jest.fn() as CatalogProcessorEmit,
        cache as unknown as CatalogProcessorCache,
      );
      await new Promise(r => setImmediate(r));

      // The cache is written only after a successful upload
      expect(cache.set).not.toHaveBeenCalled();
    });

    it('counts a failed update as failed, not synced', async () => {
      const processor = await newProcessor();
      installClient(processor, {
        get: () => Promise.resolve({ spec: { type: 'stale' }, metadata: {} }),
        update: () =>
          Promise.reject(Object.assign(new Error('slow down'), { code: 429 })),
      });
      await process(processor, component);

      expect(meter.of('grafana_servicemodel.entities.failed')).toEqual([
        { value: 1, attributes: { kind: 'Component', code: '429' } },
      ]);
      expect(meter.of('grafana_servicemodel.entities.synced')).toHaveLength(0);
      expect(
        meter.of('grafana_servicemodel.sync.duration')[0].attributes,
      ).toEqual({ kind: 'Component', outcome: 'failure' });
    });

    it('does not cache an entity whose update failed', async () => {
      const processor = await newProcessor();
      installClient(processor, {
        get: () => Promise.resolve({ spec: { type: 'stale' }, metadata: {} }),
        update: () =>
          Promise.reject(Object.assign(new Error('slow down'), { code: 429 })),
      });

      const cache = {
        get: jest.fn().mockResolvedValue(undefined),
        set: jest.fn().mockResolvedValue(undefined),
      };
      await processor.postProcessEntity!(
        component,
        {} as LocationSpec,
        jest.fn() as CatalogProcessorEmit,
        cache as unknown as CatalogProcessorCache,
      );
      await new Promise(r => setImmediate(r));

      expect(cache.set).not.toHaveBeenCalled();
    });

    it('records the status code when a sync throws', async () => {
      const processor = await newProcessor();
      jest
        .spyOn(processor, 'createOrUpdateModel')
        .mockRejectedValue(Object.assign(new Error('boom'), { code: 503 }));

      await process(processor, component);

      expect(
        meter.of('grafana_servicemodel.entities.failed')[0].attributes,
      ).toEqual({ kind: 'Component', code: '503' });
    });

    it('labels a transport failure with its error code', async () => {
      const processor = await newProcessor();
      jest
        .spyOn(processor, 'createOrUpdateModel')
        .mockRejectedValue(
          Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
        );

      await process(processor, component);

      expect(
        meter.of('grafana_servicemodel.entities.failed')[0].attributes,
      ).toEqual({ kind: 'Component', code: 'ECONNRESET' });
    });

    it('labels a failure carrying no code as unknown', async () => {
      const processor = await newProcessor();
      jest
        .spyOn(processor, 'createOrUpdateModel')
        .mockRejectedValue(new Error('opaque'));

      await process(processor, component);

      expect(
        meter.of('grafana_servicemodel.entities.failed')[0].attributes,
      ).toEqual({ kind: 'Component', code: 'unknown' });
    });
  });

  describe('api requests', () => {
    it('counts each request by operation and status', async () => {
      const processor = await newProcessor();
      installClient(processor, {}); // get -> 404, then create -> 200
      await process(processor, component);

      expect(meter.of('grafana_servicemodel.api.requests')).toEqual([
        { value: 1, attributes: { operation: 'get', code: '404' } },
        { value: 1, attributes: { operation: 'create', code: '200' } },
      ]);
    });

    it('counts a throttled update with its status code, once per attempt', async () => {
      const processor = await newProcessor();
      installClient(processor, {
        get: () => Promise.resolve({ spec: { type: 'stale' }, metadata: {} }),
        update: () =>
          Promise.reject(Object.assign(new Error('slow down'), { code: 429 })),
      });
      await process(processor, component);

      // The update is tried three times before it is given up on
      expect(meter.of('grafana_servicemodel.api.requests')).toEqual([
        { value: 1, attributes: { operation: 'get', code: '200' } },
        { value: 1, attributes: { operation: 'update', code: '429' } },
        { value: 1, attributes: { operation: 'update', code: '429' } },
        { value: 1, attributes: { operation: 'update', code: '429' } },
      ]);
    });
  });

  describe('upload queue', () => {
    // The processor lets 10 uploads run at once
    const SLOTS = 10;

    const named = (name: string): Entity => ({
      ...component,
      metadata: { name },
    });

    function gated() {
      const gates: Array<() => void> = [];
      const get = () =>
        new Promise<any>(resolve => {
          gates.push(() => resolve({}));
        });
      return { gates, get };
    }

    const queued = () =>
      meter.of('grafana_servicemodel.uploads.queued').map(m => m.value);

    it('reports how many uploads are waiting for a slot', async () => {
      const processor = await newProcessor();
      const { gates, get } = gated();
      installClient(processor, { get });

      const running = Array.from({ length: SLOTS + 3 }, (_, i) =>
        process(processor, named(`service-${i}`)),
      );
      await new Promise(r => setImmediate(r));

      meter.collect();
      expect(queued()).toEqual([3]);

      // A slot frees up and a waiter takes it
      gates[0]();
      await new Promise(r => setImmediate(r));
      meter.collect();
      expect(queued()).toEqual([3, 2]);

      // Let everything finish
      while (gates.length) {
        gates.shift()!();
        await new Promise(r => setImmediate(r));
      }
      await Promise.all(running);
      meter.collect();
      expect(queued().slice(-1)).toEqual([0]);
    });

    it('reports an empty queue when nothing is waiting', async () => {
      await newProcessor();
      meter.collect();

      expect(queued()).toEqual([0]);
    });

    it('records how long each upload waited for its slot', async () => {
      const processor = await newProcessor();
      installClient(processor, {});

      await process(processor, named('service-a'));
      await process(processor, named('service-b'));

      const waits = meter.of('grafana_servicemodel.uploads.queue.wait');
      expect(waits).toHaveLength(2);
      // Nothing was queued, so the wait is effectively nothing
      expect(waits.every(w => w.value < 1)).toBe(true);
    });

    describe('slow queue warning', () => {
      const record = (processor: any, waitedMs: number, now: number) =>
        processor.recordQueueWait(waitedMs, now);

      it('stays quiet for a short wait', async () => {
        const processor = await newProcessor();

        record(processor, 29_999, 1_000_000);

        expect(logger.warn).not.toHaveBeenCalled();
      });

      it('warns when an upload waited a long time, and says how many are queued', async () => {
        const processor = await newProcessor();

        record(processor, 45_000, 1_000_000);

        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('waited 45s for a free request slot'),
        );
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('0 more queued'),
        );
      });

      it('warns even in the first minute after the process started', async () => {
        const processor = await newProcessor();

        // The clock is time since the process started, so it begins near zero
        record(processor, 45_000, 5_000);

        expect(logger.warn).toHaveBeenCalledTimes(1);
      });

      it('warns at most once a minute, however many uploads are slow', async () => {
        const processor = await newProcessor();

        for (let i = 0; i < 100; i++) {
          record(processor, 45_000, 1_000_000 + i * 100);
        }
        expect(logger.warn).toHaveBeenCalledTimes(1);

        record(processor, 45_000, 1_000_000 + 60_000);
        expect(logger.warn).toHaveBeenCalledTimes(2);
      });

      it('still records the wait when it does not warn', async () => {
        const processor = await newProcessor();

        record(processor, 45_000, 1_000_000);
        record(processor, 45_000, 1_000_100);

        expect(
          meter.of('grafana_servicemodel.uploads.queue.wait'),
        ).toHaveLength(2);
      });
    });
  });

  describe('sync duration', () => {
    it('is recorded in seconds', async () => {
      const processor = await newProcessor();
      installClient(processor, {});

      // A 1.5s sync, so a milliseconds/seconds mix-up cannot pass
      const now = jest
        .spyOn(Date, 'now')
        .mockReturnValueOnce(10_000)
        .mockReturnValue(11_500);

      await process(processor, component);
      now.mockRestore();

      expect(meter.of('grafana_servicemodel.sync.duration')).toEqual([
        { value: 1.5, attributes: { kind: 'Component', outcome: 'success' } },
      ]);
    });
  });

  it('runs normally when no MeterProvider is registered', async () => {
    otelMetrics.disable();

    const processor = await newProcessor();
    installClient(processor, {});

    await expect(process(processor, component)).resolves.toBe(component);
    expect(meter.total()).toBe(0);
  });
  describe('additions on top of #195', () => {
    it('counts an entity with an unusable name as skipped, so the counters still add up', async () => {
      const processor = await newProcessor();
      installClient(processor, {});

      await process(processor, {
        ...component,
        metadata: { name: 'My_Service' },
      });

      expect(
        meter.of('grafana_servicemodel.entities.skipped')[0].attributes,
      ).toEqual({ kind: 'Component', reason: 'invalid_name' });
      expect(meter.of('grafana_servicemodel.entities.processed')).toHaveLength(
        1,
      );
      expect(meter.of('grafana_servicemodel.sync.duration')).toHaveLength(0);
      expect(meter.of('grafana_servicemodel.api.requests')).toHaveLength(0);
    });

    it('skips an entity whose values the API would reject, without a request, and counts it', async () => {
      const processor = await newProcessor();
      const create = jest.fn();
      const get = jest.fn();
      installClient(processor, { create, get });

      const bad = {
        ...component,
        metadata: { name: 'bad-system' },
        spec: { ...component.spec, system: '1e2' },
      };
      await process(processor, bad);

      expect(create).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
      expect(
        meter.of('grafana_servicemodel.entities.skipped')[0].attributes,
      ).toEqual({ kind: 'Component', reason: 'invalid_fields' });
    });

    it('warns once about an entity the API would reject, not on every cycle', async () => {
      const processor = await newProcessor();
      installClient(processor, {});
      const bad = {
        ...component,
        metadata: { name: 'bad-system' },
        spec: { ...component.spec, system: '1e2' },
      };

      await process(processor, bad);
      await process(processor, bad);

      const warnings = (logger.warn as jest.Mock).mock.calls.filter(([m]) =>
        String(m).includes("Skipping Component 'bad-system'"),
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0][0]).toContain("spec.system '1e2'");
    });

    it('warns again when an entity is fixed and then breaks the same way', async () => {
      const processor = await newProcessor();
      installClient(processor, {});
      const bad = {
        ...component,
        metadata: { name: 'flaps' },
        spec: { ...component.spec, system: '1e2' },
      };
      const good = {
        ...component,
        metadata: { name: 'flaps' },
        spec: { ...component.spec, system: 'payments' },
      };

      await process(processor, bad);
      await process(processor, good);
      await process(processor, bad);

      const warnings = (logger.warn as jest.Mock).mock.calls.filter(([m]) =>
        String(m).includes("Skipping Component 'flaps'"),
      );
      expect(warnings).toHaveLength(2);
    });

    it('labels a request cut off by the request timeout as timeout', async () => {
      const processor = await newProcessor();
      const timedOut = Object.assign(new Error('The operation was aborted.'), {
        name: 'AbortError',
      });
      installClient(processor, {
        get: () => Promise.reject(timedOut),
      });

      await process(processor, component);

      expect(meter.of('grafana_servicemodel.api.requests')).toEqual([
        { value: 1, attributes: { operation: 'get', code: 'timeout' } },
      ]);
      expect(
        meter.of('grafana_servicemodel.entities.failed')[0].attributes,
      ).toEqual({ kind: 'Component', code: 'timeout' });
    });

    it('caches an entity once its create has succeeded', async () => {
      const processor = await newProcessor();
      installClient(processor, {});
      const cache = {
        get: jest.fn().mockResolvedValue(undefined),
        set: jest.fn().mockResolvedValue(undefined),
      };

      await processor.postProcessEntity!(
        component,
        {} as LocationSpec,
        jest.fn() as CatalogProcessorEmit,
        cache as unknown as CatalogProcessorCache,
      );

      expect(cache.set).toHaveBeenCalledTimes(1);
    });

    it('records a shared connection attempt once', async () => {
      connect.mockResolvedValue(false);
      const processor = await newProcessor();
      meter.of('grafana_servicemodel.connection.attempts').length = 0;

      await Promise.all([
        processor.createAndTestGrafanaConnection(),
        processor.createAndTestGrafanaConnection(),
      ]);

      expect(meter.of('grafana_servicemodel.connection.attempts')).toEqual([
        { value: 1, attributes: { outcome: 'failure' } },
      ]);
    });
  });
});

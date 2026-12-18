import type {
  KubeConfig,
  ConfigurationOptions,
  CustomObjectsApi,
  KubernetesObject,
  Observable,
  ObservableMiddleware,
  RequestContext,
  ResponseContext,
  V1APIGroup,
  V1ObjectMeta,
} from '@kubernetes/client-node';
import _ from 'lodash';

import {
  ComponentEntityV1alpha1,
  Entity,
  GroupEntityV1alpha1,
  stringifyEntityRef,
} from '@backstage/catalog-model';
import {
  CatalogProcessor,
  CatalogProcessorEmit,
} from '@backstage/plugin-catalog-node';
import { LocationSpec } from '@backstage/plugin-catalog-common';
import {
  CatalogProcessorCache,
  EntityFilter,
} from '@backstage/plugin-catalog-node';
import { Config } from '@backstage/config';
import { LoggerService } from '@backstage/backend-plugin-api';

import { getGrafanaCloudK8sConfig } from './kube_config';
import { K8sClient, loadK8sClient } from './k8sClient';

import { anyOfMultipleFilters, entityMatch } from './entityFilter';
import { Semaphore } from './semaphore';
import {
  AdditionalIdentifier,
  identifiersFingerprint,
  readAdditionalIdentifiers,
  resolveIdentifiers,
} from './identifiers';
import {
  GrafanaServiceModelMetrics,
  errorCode,
  type ApiOperation,
} from './metrics';
import { sleep, withRateLimitRetry } from './retry';
import { validateServiceModel } from './validate';
import { isConnectionError, isServerResponse } from './connectionErrors';

const API_GROUP = 'servicemodel.ext.grafana.com';

// Reconnect backoff schedule: 1min, 2min, 4min, 8min, ... capped at 1hr.
// Without this, a persistent connection failure produces one error log per
// entity per catalog cycle, which in a large catalog is millions of errors.
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 3_600_000;
// Upper bound on entities remembered as failing, so the map cannot grow without
// limit as entities come and go. Past it the map is cleared, which at worst
// logs one failure per entity at error again.
const MAX_REPORTED_FAILURES = 10_000;

const entityKey = (entity: Entity): string =>
  `${entity.kind}:${entity.metadata.namespace ?? 'default'}/${
    entity.metadata.name
  }`;

// The same backoff has to cover a connection that fails after it came up. This many
// connection-level request failures in a row, with no successful request between
// them, mark the connection as lost and hand over to the reconnect backoff. One
// failure alone may be a blip.
const CONNECTION_FAILURE_THRESHOLD = 3;

// Up to max_concurrent_requests requests fail together when a short blip, such
// as a 503 burst during an API upgrade, hits all of them at once. Failures that
// land within this long of the last counted one belong to the same moment and are
// not counted again, so only a failure that persists can reach the threshold.
const CONNECTION_FAILURE_SPACING_MS = 1_000;

// The catalog hands us one entity at a time but does not wait for us, so in a
// large catalog every entity's upload starts at once. Cap the in-flight requests
// so we do not get rate limited by the ServiceModel API. Operators can change the
// limit with grafanaCloudCatalogInfo.max_concurrent_requests.
const DEFAULT_MAX_CONCURRENT_K8S_REQUESTS = 10;

// The Kubernetes client applies no timeout of its own. Since postProcessEntity
// waits for the upload, an unbounded request would stall that entity's catalog
// processing and hold one of the concurrency slots for as long as the socket
// stayed open. Enough of them to fill every slot would stop uploads altogether.
const K8S_REQUEST_TIMEOUT_MS = 30_000;

// Uploads wait for a request slot, and the catalog waits for the upload, so a long
// wait slows catalog processing down to the rate the API can take. That should not
// be silent. An upload that waited this long is logged, at most once per interval
// so that a sustained slowdown does not become the log flood this plugin is built
// to avoid.
const SLOW_QUEUE_WAIT_MS = 30_000;
const SLOW_QUEUE_WARNING_INTERVAL_MS = 60_000;

// new k8s.Observable, which cannot be imported directly here: the client is an
// ESM-only package, so this module can only reach it through a dynamic import.
type ObservableConstructor = new <T>(promise: Promise<T>) => Observable<T>;

// A Kubernetes object name must be an RFC 1123 DNS subdomain: up to 253 chars
// of dot-separated DNS labels, each at most 63 chars of lowercase alphanumerics
// and dashes, starting and ending alphanumeric.
//
// Backstage's own entity name rule is looser. isValidEntityName in
// @backstage/catalog-model is isValidObjectName:
//
//   value.length >= 1 && value.length <= 63 &&
//   /^([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9]$/.test(value)
//
// which follows the Kubernetes *label value* rules, not the object name rules.
// So a name Backstage accepts can still be illegal here in three ways:
// uppercase letters, underscores, and empty dot-separated segments ('a..b').
const MAX_OBJECT_NAME_LENGTH = 253;
const MAX_DNS_LABEL_LENGTH = 63;
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

const LABELS = {
  OWNER: `${API_GROUP}/owner`,
  SYSTEM: `${API_GROUP}/system`,
  SUBCOMPONENT_OF: `${API_GROUP}/subcomponentOf`,
  PARENT: `${API_GROUP}/parent`,
  TYPE: `${API_GROUP}/type`,
};

// Extend KubernetesObject to include spec
export interface KubernetesObjectWithSpec extends KubernetesObject {
  spec?: any;
}

/**
 * readMaxConcurrentRequests reads the cap on in-flight ServiceModel requests.
 * Checked here so a bad value fails at startup, naming the config key, rather than
 * from the first upload.
 * @param config - The config service
 * @returns - The configured limit, or the default when none is set
 */
function readMaxConcurrentRequests(config: Config): number {
  // No block means the processor is disabled, so there is nothing to size
  if (!config.has('grafanaCloudCatalogInfo')) {
    return DEFAULT_MAX_CONCURRENT_K8S_REQUESTS;
  }
  const key = 'grafanaCloudCatalogInfo.max_concurrent_requests';
  const value = config.getOptionalNumber(key);
  if (value === undefined) {
    return DEFAULT_MAX_CONCURRENT_K8S_REQUESTS;
  }
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(
      `GrafanaServiceModelProcessor: ${key} must be a positive integer, got ${value}`,
    );
  }
  return value;
}

/**
 * A processor that writes entities to the GrafanaServiceModelProcessor.
 *
 * This processor hooks the poatProcess lifecycle of the catalog processor to
 * upload Entities to the GrafanaCloud ServiceModel.
 *
 * Config for this processor needs to define which entities are allowdd, by kind and type.
 *
 *
 */
export class GrafanaServiceModelProcessor implements CatalogProcessor {
  private readonly logger: LoggerService;
  private readonly config: Config;
  private readonly metrics: GrafanaServiceModelMetrics;

  // Weather the processor is enabled
  enable: boolean = false;
  // The k8s connection
  kc: KubeConfig | undefined = undefined;
  // The k8s for interacting with custom resources, which is what the ServiceModel is
  client: CustomObjectsApi | undefined = undefined;
  // The time of the last connection attempt, tomorrow sometime
  lastConnectionAttempt: Date | undefined = undefined;
  // The connection attempt currently in flight, shared by concurrent callers
  private connectionAttempt: Promise<boolean> | undefined = undefined;
  // Number of consecutive connection failures, which drives the retry backoff
  private consecutiveFailures: number = 0;
  // Connection-level request failures since the last request the API answered
  private consecutiveRequestFailures: number = 0;
  // When the last connection failure was counted, on a monotonic clock
  private lastCountedFailureAt: number = 0;
  // Set when a working connection was lost, so the next reconnect fetches a fresh
  // kubeconfig rather than reusing the one that just failed
  private rebuildConnection: boolean = false;

  // The version of the ServiceModel API we are using
  serviceModelVersion: string = '';
  // Weather the connection to Grafana is available
  grafanaAvailable: boolean = false;
  // The namespace in which for the tenant we are talking to
  k8sNamespace: string = '';
  // The filter for entities that are allowed to be uploaded
  filter: EntityFilter;
  // Per-request options that bound every ServiceModel API call, set up alongside
  // the client because both need the dynamically imported k8s module
  requestOptions: ConfigurationOptions<ObservableMiddleware> | undefined =
    undefined;
  // How a rate-limited request waits before it is retried. A field only so tests
  // can replace it.
  rateLimitSleep: (ms: number) => Promise<void> = sleep;
  // Caps in-flight ServiceModel requests; sized from config in the constructor
  private readonly semaphore: Semaphore;
  // Extra spec.identifiers attached to every uploaded entity, from config
  private readonly additionalIdentifiers: AdditionalIdentifier[];
  // Fingerprint of the configured identifiers, stored with the cached entity
  // so changing them re-checks entities the cache holds as unchanged. Empty
  // when none are configured, which leaves the cache as it was.
  private readonly identifiersCacheTag: string;
  // Entity names already reported as unusable, so each is only logged once
  private readonly warnedAboutNames = new Set<string>();
  // Entity key to the problems last warned about, so an entity is warned about
  // once per distinct set of problems rather than on every catalog cycle.
  private readonly warnedAboutFields = new Map<string, string>();
  // The last failure logged at error for each entity, so the same failure for
  // an entity that has not changed is logged at error only once, not on every
  // processing cycle. Kept in memory only, and dropped when the entity uploads.
  private readonly reportedFailures = new Map<
    string,
    { entity: Entity; signature: string }
  >();
  // When a slow queue was last logged, to keep that log to one line per interval
  // (the clock is the process's own, which starts near zero, so not 0 here)
  private lastSlowQueueWarning: number = -Infinity;

  /**
   * fromComfig creates a new GrafanaServiceModelProcessor from the config
   * @param logger - The logger service
   * @param config - The config service
   * @returns - A new GrafanaServiceModelProcessor
   */
  public static fromConfig({
    logger,
    config,
  }: {
    logger: LoggerService;
    config: Config;
  }) {
    return new GrafanaServiceModelProcessor(logger, config);
  }

  /**
   * Create a new GrafanaServiceModelProcessor
   * @param logger - The logger service
   * @param config - The config service
   * @returns - A new GrafanaServiceModelProcessor
   */
  private constructor(logger: LoggerService, config: Config) {
    this.logger = logger;
    this.config = config;
    this.semaphore = new Semaphore(readMaxConcurrentRequests(config));
    this.additionalIdentifiers = readAdditionalIdentifiers(config);
    this.identifiersCacheTag = identifiersFingerprint(
      this.additionalIdentifiers,
    );
    // Sampled at collection time, so it reflects live state rather than the
    // state at the last connection attempt. Undefined while disabled, so a
    // disabled processor does not look like an outage.
    this.metrics = new GrafanaServiceModelMetrics(
      () => (this.enable ? this.grafanaAvailable : undefined),
      undefined,
      () => this.semaphore.queued,
    );
    this.grafanaAvailable = false;

    // Gracefully disable if config block is absent (e.g. local development)
    if (!config.has('grafanaCloudCatalogInfo')) {
      this.enable = false;
      this.filter = { key: '', values: [] } as unknown as EntityFilter;
      logger.info(
        'GrafanaServiceModelProcessor: No grafanaCloudCatalogInfo config found. Disabled.',
      );
      return;
    }

    // Restrict the kinds of entities that are allowed to be uploaded to Grafana
    const allowedKinds = config.getStringArray('grafanaCloudCatalogInfo.allow');

    const filter = anyOfMultipleFilters(allowedKinds);
    if (!filter) {
      // This should never happen, as the config schema should enforce this
      throw new Error(
        'GrafanaServiceModelProcessor: No allowed kinds found in config',
      );
    }
    this.filter = filter;
    logger.info(
      'GrafanaServiceModelProcessor: Configured with filter: ',
      filter,
    );

    // Check if the processor is enabled. If not, log a message and return
    // Useful if you want the plugin installed, but not running.
    this.enable = config.getBoolean('grafanaCloudCatalogInfo.enable');
    if (!this.enable) {
      logger.info(
        'GrafanaServiceModelProcessor: Disabled. Set grafanaCloudCatalogInfo.enabled to true to enable',
      );
      return;
    }

    this.lastConnectionAttempt = new Date();
    // createAndTestGrafanaConnection records the result and never rejects. The
    // catch is a last guard: a constructor cannot await, and an unhandled
    // rejection terminates the backend by default in Node 16 and later.
    this.createAndTestGrafanaConnection().catch(error => {
      this.logger.error(
        `GrafanaServiceModelProcessor: Initial connection attempt threw: ${
          error?.message || String(error)
        }`,
      );
    });
  }

  /**
   * connectionBackoffMs is how long to wait before the next connection attempt,
   * based on how many consecutive failures we have seen.
   * @returns - The backoff window in milliseconds
   */
  private connectionBackoffMs(): number {
    const doublings = Math.max(0, this.consecutiveFailures - 1);
    return Math.min(BACKOFF_BASE_MS * 2 ** doublings, BACKOFF_MAX_MS);
  }

  /**
   * recordConnectionResult updates the failure count that drives the backoff and
   * logs the transition. Only logs on failure or on recovery, so a healthy
   * connection stays quiet.
   * @param connected - Whether the connection attempt succeeded
   */
  private recordConnectionResult(connected: boolean): void {
    this.metrics.recordConnectionAttempt(connected);

    if (connected) {
      if (this.consecutiveFailures > 0) {
        this.logger.info('GrafanaServiceModelProcessor: Connection restored.');
      }
      this.consecutiveFailures = 0;
      return;
    }

    this.consecutiveFailures++;
    this.logger.warn(
      `GrafanaServiceModelProcessor: Connection failed (attempt ${
        this.consecutiveFailures
      }). Next retry in ${Math.round(this.connectionBackoffMs() / 1000)}s.`,
    );
  }

  /**
   * trackRequestOutcome feeds the result of a ServiceModel API request back into
   * the connection state, which is what lets a connection that fails after it came
   * up fall into the same backoff as one that never came up.
   *
   * Only an error that points at the connection counts against it (see
   * isConnectionError). Anything the API answered, including a 404 for an object
   * that does not exist yet, proves the connection works and clears the count.
   * An error with no status and no known transport code, such as a bug in our own
   * code, says nothing either way.
   *
   * Failures that arrive together count once (see CONNECTION_FAILURE_SPACING_MS),
   * and the outcome of a request made on a client that has since been replaced is
   * ignored, so a reconnect is not judged by the connection it replaced.
   * @param err - The error the request rejected with, or undefined if it succeeded
   * @param client - The client the request was made on
   */
  private trackRequestOutcome(err?: unknown, client?: CustomObjectsApi): void {
    if (client !== undefined && client !== this.client) {
      return;
    }

    if (err === undefined) {
      this.consecutiveRequestFailures = 0;
      return;
    }

    if (!isConnectionError(err)) {
      if (isServerResponse(err)) {
        this.consecutiveRequestFailures = 0;
      }
      return;
    }

    // Requests still in flight when the connection was marked lost fail too. They
    // are already covered by the backoff.
    if (!this.grafanaAvailable) {
      return;
    }

    const now = performance.now();
    if (
      this.consecutiveRequestFailures > 0 &&
      now - this.lastCountedFailureAt < CONNECTION_FAILURE_SPACING_MS
    ) {
      return;
    }
    this.lastCountedFailureAt = now;
    this.consecutiveRequestFailures++;
    if (this.consecutiveRequestFailures < CONNECTION_FAILURE_THRESHOLD) {
      return;
    }

    this.logger.warn(
      `GrafanaServiceModelProcessor: Lost the connection to Grafana Cloud after ${
        this.consecutiveRequestFailures
      } consecutive request failures (last error: ${
        errorCode(err) ?? 'unknown'
      }). Pausing uploads.`,
    );
    this.consecutiveRequestFailures = 0;
    this.grafanaAvailable = false;
    this.rebuildConnection = true;
    // Claimed now so the backoff window starts from the failure, not from the
    // last time the connection was attempted, which may be days ago.
    this.lastConnectionAttempt = new Date();
    this.recordConnectionResult(false);
  }

  /**
   * createAndTestGrafanaConnection creates a connection to Grafana Cloud and tests it.
   * Callers that arrive while an attempt is already in flight share that attempt
   * and get its result, rather than starting another one. The result is recorded
   * once per attempt, however many callers share it. The promise never rejects.
   * @returns - A promise that resolves to true if the connection to Grafana is available, false otherwise
   */
  async createAndTestGrafanaConnection(): Promise<boolean> {
    if (this.connectionAttempt) {
      this.logger.debug(
        'GrafanaServiceModelProcessor: Connection attempt already in progress, waiting...',
      );
      return this.connectionAttempt;
    }

    this.connectionAttempt = this.connect()
      .catch(error => {
        this.logger.error(
          `GrafanaServiceModelProcessor: Connection attempt threw: ${
            error?.message || String(error)
          }`,
        );
        return false;
      })
      .then(result => {
        this.grafanaAvailable = result;
        this.recordConnectionResult(result);
        return result;
      })
      .finally(() => {
        this.connectionAttempt = undefined;
      });
    return this.connectionAttempt;
  }

  /**
   * loadK8sClient loads the k8s client library on demand. It is a separate method
   * so tests can substitute a fake client, because the dynamic import() cannot run
   * under jest (#175).
   */
  private loadK8sClient(): Promise<K8sClient> {
    return loadK8sClient();
  }

  /**
   * connect makes a single attempt to connect to Grafana Cloud and checks that the
   * ServiceModel API is available. Use createAndTestGrafanaConnection, which makes
   * sure only one attempt runs at a time and records the result.
   * @returns - A promise that resolves to true if the connection to Grafana is available, false otherwise
   */
  private async connect(): Promise<boolean> {
    const k8s = await this.loadK8sClient();
    // Built here because this is the only place the ESM-only client is in scope
    this.requestOptions = requestTimeout(k8s.Observable);
    if (!this.kc || this.rebuildConnection) {
      this.logger.debug(
        'GrafanaServiceModelProcessor: Trying to get connection to Grafana Cloud.',
      );

      try {
        // Get the Grafana Cloud K8s Config using configured Cloud Access Policies
        const cloudConfig = await getGrafanaCloudK8sConfig(
          this.config,
          this.logger,
          k8s,
        );
        this.kc = cloudConfig.config;
        this.k8sNamespace = cloudConfig.namespace;
        this.client = this.kc.makeApiClient(k8s.CustomObjectsApi);
        this.rebuildConnection = false;
      } catch (error: any) {
        this.logger.error(
          `GrafanaServiceModelProcessor: Error getting Grafana Cloud K8s Config: ${error.message}}`,
        );
        return false;
      }

      if (!this.kc) {
        this.logger.info(
          'GrafanaServiceModelProcessor: k8s not available. No kubeconfig. Will try again.',
        );
        return false;
      }
    }

    // Check if the ServiceModel API is available
    try {
      const apiApiClient = this.kc.makeApiClient(k8s.ApisApi);
      const response = await apiApiClient.getAPIVersions(
        undefined,
        this.requestOptions,
      );
      this.metrics.recordApiRequest('discover', 200);
      this.logger.debug(
        `GrafanaServiceModelProcessor: API versions response: ${JSON.stringify(
          response,
        )}`,
      );

      // Check if response has the expected structure
      if (!response || !response.groups) {
        this.logger.error(
          'GrafanaServiceModelProcessor: Invalid API versions response structure',
        );
        return false;
      }

      const apiGroup = response.groups.find(
        (group: V1APIGroup) => group.name === API_GROUP,
      );
      if (!apiGroup) {
        this.logger.info(
          'GrafanaServiceModelProcessor ApiGroup not available in the api server',
        );
        return false;
      }
      // Capture the latest (preferred) version of the ServiceModel API
      this.serviceModelVersion =
        apiGroup.preferredVersion?.version ?? 'notfound';
      if (this.serviceModelVersion === 'notfound') {
        this.logger.info(
          'GrafanaServiceModelProcessor ApiGroup not available in the api server',
        );
        return false;
      }
      this.logger.info(
        `GrafanaServiceModelProcessor: k8s available. Found ServiceModel API version: ${this.serviceModelVersion}. Using namespace: ${this.k8sNamespace}`,
      );
      this.grafanaAvailable = true;
      return true;
    } catch (error: any) {
      this.metrics.recordApiRequest('discover', errorCode(error));
      // Deliberately no error.body: k8s API error bodies can carry request
      // detail we do not want in the logs.
      this.logger.error(
        `GrafanaServiceModelProcessor: k8s not available. Error: ${
          error?.message || String(error) || 'Unknown error'
        }`,
        {
          error: {
            name: error?.name,
            code: error?.code,
            status: error?.status,
          },
        },
      );
      return false;
    }
  }

  getProcessorName(): string {
    return 'GrafanaServiceModelProcessor';
  }

  /**
   * postProcessEntity processes the entity and uploads it to the GrafanaServiceModel. This is the latest in the chain
   * we could hook into.
   * @param entity - The Backstage entity to process
   * @param _location - Not used
   * @param _emit - Not used
   * @param cache - The cache to store the entity in
   * @returns - A promise that resolves to the entity
   */
  postProcessEntity?(
    entity: Entity,
    _location: LocationSpec,
    _emit: CatalogProcessorEmit,
    cache: CatalogProcessorCache,
  ): Promise<Entity> {
    return new Promise(async (resolve, _reject) => {
      if (!this.enable) {
        resolve(entity);
        return;
      } else if (!this.grafanaAvailable) {
        // Still inside the backoff window from the last failure. Stay quiet and
        // let a later entity trigger the retry.
        const now = new Date();
        if (
          this.lastConnectionAttempt !== undefined &&
          now.getTime() - this.lastConnectionAttempt.getTime() <
            this.connectionBackoffMs()
        ) {
          this.metrics.recordSkipped(entity.kind, 'disconnected');
          resolve(entity);
          return;
        }

        // Claimed synchronously so the other entities in this cycle see the new
        // window and only one of them actually attempts the reconnect.
        this.lastConnectionAttempt = now;
        // The result is recorded by createAndTestGrafanaConnection. Catch you next time.
        await this.createAndTestGrafanaConnection();
        this.metrics.recordSkipped(entity.kind, 'disconnected');
        resolve(entity);
      } else {
        // Skip if kind is a Location or API
        if (entity.kind === 'Location') {
          // A fast path for what the filter below would reject anyway, so it is
          // counted the same way.
          this.metrics.recordSkipped(entity.kind, 'filtered');
          resolve(entity);
          return;
        }

        // Skip if the kind is not in the list of allowed kinds
        if (!entityMatch(entity, this.filter)) {
          this.metrics.recordSkipped(entity.kind, 'filtered');
          resolve(entity);
          return;
        }

        this.metrics.recordProcessed(entity.kind);

        this.logger.debug(
          `GrafanaServiceModelProcessor.postProcessEntity entity '${entity.kind}' with name '${entity.metadata.name}`,
        );

        // With identifiers configured the cache holds the entity together with a
        // fingerprint of that config, under its own key, so any change to the
        // config (including changing it back) re-checks the entity. Without
        // them the key and the stored value are what they always were.
        const withIdentifiers = this.identifiersCacheTag !== '';
        const CACHE_KEY = withIdentifiers
          ? `${stringifyEntityRef(entity)}|identifiers`
          : stringifyEntityRef(entity);

        // An unhandled rejection here would leave this promise pending forever,
        // stalling the entity rather than failing it. An unreadable cache is
        // treated as a miss, which re-uploads; that is idempotent.
        let cachedEntity: Entity | undefined;
        try {
          if (withIdentifiers) {
            const cachedValue = await cache.get<{
              entity: Entity;
              identifiers: string;
            }>(CACHE_KEY);
            if (cachedValue?.identifiers === this.identifiersCacheTag) {
              cachedEntity = cachedValue.entity;
            }
          } else {
            cachedEntity = await cache.get<Entity>(CACHE_KEY);
          }
        } catch (err: any) {
          this.logger.warn(
            `GrafanaServiceModelProcessor: Could not read the cache for ${CACHE_KEY}, treating it as a miss: ${
              err?.message || String(err)
            }`,
          );
        }

        if (cachedEntity && _.isEqual(entity, cachedEntity)) {
          // Already uploaded and unchanged. Writing nothing to the cache leaves
          // the stored copy in place: the catalog only persists a new cache
          // state when it differs from the one it handed us.
          this.metrics.recordSkipped(entity.kind, 'unchanged');
          resolve(entity);
          return;
        }

        this.logger.debug(
          cachedEntity
            ? `GrafanaServiceModelProcessor.postProcessEntity entity '${entity.kind}' with name '${entity.metadata.name}' differs from cached version`
            : `GrafanaServiceModelProcessor.postProcessEntity entity '${entity.kind}' with name '${entity.metadata.name}' not found in cache`,
        );

        // Awaited deliberately. The catalog snapshots the cache as soon as this
        // promise resolves, so a cache write from a still-running upload would
        // arrive too late to be persisted.
        let uploaded = false;
        try {
          uploaded = await this.createOrUpdateModel(entity);
        } catch (err: any) {
          this.metrics.recordFailed(entity.kind, errorCode(err));
          // The same failure for an entity that has not changed is a repeat.
          // It is still counted above, but logged below error so that an error
          // tracker sees it once rather than every processing cycle.
          const failureKey = entityKey(entity);
          const signature = `${errorCode(err) ?? ''}|${err?.message ?? ''}`;
          const previous = this.reportedFailures.get(failureKey);
          const repeated =
            previous !== undefined &&
            previous.signature === signature &&
            _.isEqual(previous.entity, entity);
          if (!repeated) {
            if (
              this.reportedFailures.size >= MAX_REPORTED_FAILURES &&
              !this.reportedFailures.has(failureKey)
            ) {
              this.reportedFailures.clear();
            }
            this.reportedFailures.set(failureKey, {
              entity: _.cloneDeep(entity),
              signature,
            });
          }
          const failure = {
            error: {
              name: err.name,
              message: err.message,
              // Left out of repeats, which add no new information
              stack: repeated ? undefined : err.stack,
              code: err.code,
              ...(err instanceof Error ? {} : { details: err }),
            },
            entity: {
              kind: entity.kind,
              metadata: {
                name: entity.metadata.name,
                namespace: entity.metadata.namespace,
              },
            },
          };
          const message = `GrafanaServiceModelProcessor.postProcessEntity error: ${
            err.message || 'Unknown error'
          }`;
          if (repeated) {
            this.logger.warn(
              `${message} (repeated, entity unchanged)`,
              failure,
            );
          } else {
            this.logger.error(message, failure);
          }
          // Eat the error, we don't want to stop the catalog from processing.
        }

        if (uploaded) {
          // It works now, so a later failure is a new one and is logged at error
          this.reportedFailures.delete(entityKey(entity));
          try {
            // A snapshot, not the live object. The catalog goes on to mutate the
            // entity after processing (it sets metadata.uid) and then persists
            // the cache state, so a reference would store a copy that never
            // equals the entity we see on the next cycle.
            const snapshot = structuredClone(entity);
            await cache.set(
              CACHE_KEY,
              withIdentifiers
                ? { entity: snapshot, identifiers: this.identifiersCacheTag }
                : snapshot,
            );
          } catch (err: any) {
            this.logger.warn(
              `GrafanaServiceModelProcessor: Uploaded ${CACHE_KEY} but could not write the cache, so it will be uploaded again next cycle: ${
                err?.message || String(err)
              }`,
            );
          }
        }
        // On failure the cache is deliberately left alone, so this entity is
        // tried again on the next cycle instead of being treated as uploaded.

        resolve(entity);
        return;
      }
    });
  }

  /**
   * createOrUpdateModel creates or updates the entity in the GrafanaServiceModel,
   * waiting for a free request slot first.
   * @param entity - The entity to create or update in the GrafanaServiceModel
   * @returns - A promise that resolves to true if the entity was created or updated, false otherwise
   */
  async createOrUpdateModel(entity: Entity): Promise<boolean> {
    // Checked before taking a slot, since a name we will not send is not worth
    // queueing behind the entities we will.
    if (!isValidK8sObjectName(entity.metadata.name)) {
      this.warnOnceAboutName(entity);
      this.metrics.recordSkipped(entity.kind, 'invalid_name');
      return false;
    }

    // Likewise for values the API is known to reject, such as a label value with
    // a space or a spec.system of '1e2'. Skipped here, with one warning, rather
    // than sent to fail with a 422 on every catalog cycle.
    const problems = validateServiceModel(
      entityToServiceModel(
        entity,
        this.k8sNamespace,
        this.serviceModelVersion,
        this.additionalIdentifiers,
      ),
    );
    if (problems.length > 0) {
      this.warnOnceAboutFields(entity, problems);
      this.metrics.recordSkipped(entity.kind, 'invalid_fields');
      return false;
    }
    // Valid now, so if it breaks again later that is a new problem to report
    this.warnedAboutFields.delete(entityKey(entity));

    // The slot is held until the whole upload settles, so no more than
    // the configured number of uploads are ever in flight. The duration is
    // measured inside the slot, so it does not include time spent queueing.
    // A monotonic clock, so a wall clock adjustment cannot show up as a wait
    const queuedAt = performance.now();
    return this.semaphore.run(async () => {
      this.recordQueueWait(performance.now() - queuedAt, performance.now());

      // The connection may have been marked lost while this upload waited for its
      // slot. Sending it anyway would only add to the failures the backoff exists
      // to stop.
      if (!this.grafanaAvailable) {
        this.metrics.recordSkipped(entity.kind, 'disconnected');
        return false;
      }

      const startedAt = Date.now();
      let outcome: 'success' | 'failure' = 'failure';
      try {
        const uploaded = await this.uploadModel(entity);
        outcome = uploaded ? 'success' : 'failure';
        return uploaded;
      } finally {
        this.metrics.recordSyncDuration(
          entity.kind,
          outcome,
          Date.now() - startedAt,
        );
      }
    });
  }

  /**
   * recordQueueWait records how long an upload waited for a request slot, and
   * logs when that wait was long enough to be slowing the catalog down.
   * @param waitedMs - How long the upload waited
   * @param now - The current time in ms, on the same clock as the wait
   */
  private recordQueueWait(waitedMs: number, now: number): void {
    this.metrics.recordQueueWait(waitedMs);

    if (
      waitedMs < SLOW_QUEUE_WAIT_MS ||
      now - this.lastSlowQueueWarning < SLOW_QUEUE_WARNING_INTERVAL_MS
    ) {
      return;
    }
    this.lastSlowQueueWarning = now;
    this.logger.warn(
      `GrafanaServiceModelProcessor: An upload waited ${Math.round(
        waitedMs / 1000,
      )}s for a free request slot, with ${
        this.semaphore.queued
      } more queued. The ServiceModel API is slow or rate limited, and catalog processing is slowed to match.`,
    );
  }

  /**
   * warnOnceAboutName reports an entity whose name cannot be used as a
   * Kubernetes object name. Only the first sighting of each name is logged:
   * every catalog cycle revisits the same entities, so warning each time would
   * be the same log flood the reconnect backoff exists to avoid.
   * @param entity - The entity being skipped
   */
  private warnOnceAboutName(entity: Entity): void {
    if (this.warnedAboutNames.has(entity.metadata.name)) {
      return;
    }
    this.warnedAboutNames.add(entity.metadata.name);

    this.logger.warn(
      `GrafanaServiceModelProcessor: Skipping ${entity.kind} '${entity.metadata.name}': the name is not a valid Kubernetes object name, so the ServiceModel API would reject it. Names may only contain lowercase letters, digits, '-' and '.', and must start and end with a letter or digit. Backstage permits uppercase letters and underscores in entity names, Kubernetes does not.`,
    );
  }

  /**
   * warnOnceAboutFields reports an entity skipped because the ServiceModel API
   * would reject some of its values. Logged once per distinct set of problems,
   * so a fix to the entity, or a new problem, is reported again but an
   * unchanged entity is not reported every cycle.
   * @param entity - The entity being skipped
   * @param problems - What validateServiceModel found
   */
  private warnOnceAboutFields(entity: Entity, problems: string[]): void {
    const key = entityKey(entity);
    const signature = problems.join('\n');
    if (this.warnedAboutFields.get(key) === signature) {
      return;
    }
    if (
      this.warnedAboutFields.size >= MAX_REPORTED_FAILURES &&
      !this.warnedAboutFields.has(key)
    ) {
      this.warnedAboutFields.clear();
    }
    this.warnedAboutFields.set(key, signature);

    this.logger.warn(
      `GrafanaServiceModelProcessor: Skipping ${entity.kind} '${entity.metadata.name}': the ServiceModel API would reject it. ${problems.join('; ')}`,
    );
  }

  /**
   * uploadModel gets, then creates or replaces, the entity's model in the
   * GrafanaServiceModel. Callers should go through createOrUpdateModel so that
   * the concurrency limit is applied.
   * @param entity - The entity to upload
   * @returns - A promise that resolves to true if the entity was created or updated, false otherwise
   */
  private async uploadModel(entity: Entity): Promise<boolean> {
    // This is where we convert the Backstage entity to the GrafanaServiceModel makeing any
    // shape changes needed to conform to the GrafanaServiceModel API
    const model: KubernetesObjectWithSpec = entityToServiceModel(
      entity,
      this.k8sNamespace,
      this.serviceModelVersion,
      this.additionalIdentifiers,
    );

    return this.getModel(entity)
      .then(storedModel => {
        if (!storedModel) {
          this.logger.debug(
            `GrafanaServiceModelProcessor.createOrUpdateModel: No existing model found for ${entity.kind}/${entity.metadata.name}, creating new one`,
          );
          return this.createObject(entity);
        }
        // As Backstage is the system of record, we just override the model in Grafana.
        // In the future, we may need to do some reconciliation of state, such at alerts
        // firing or incidents in progress.
        _.unset(storedModel, 'spec.metadata.uid');

        // We need to check if the entity has changed, so we need to convert the entity
        // to the same format as the model.
        const entityModel = entityToServiceModel(
          entity,
          this.k8sNamespace,
          this.serviceModelVersion,
          this.additionalIdentifiers,
        );

        if (!_.isEqual(entityModel.spec, storedModel.spec)) {
          // Update requires the last resourceVersion to be passed in
          model.metadata!.resourceVersion =
            storedModel.metadata?.resourceVersion;
          return this.updateModel(entity, model)
            .then(() => {
              this.metrics.recordSynced(entity.kind, 'update');
              return true;
            })
            .catch(err => {
              this.metrics.recordFailed(entity.kind, errorCode(err));
              if (err.code !== 409) {
                this.logger.error(
                  `GrafanaServiceModelProcessor.createOrUpdateModel error updating model`,
                  {
                    error: {
                      name: err.name,
                      message: err.message,
                      stack: err.stack,
                      code: err.code,
                    },
                    entity: {
                      kind: entity.kind,
                      metadata: {
                        name: entity.metadata.name,
                        namespace: entity.metadata.namespace,
                      },
                    },
                  },
                );
              }
              return false;
            });
        }

        this.metrics.recordSynced(entity.kind, 'noop');
        return true;
      })
      .catch(err => {
        // Seems a GET on a non-existent object throws an error with a 404
        if (err.code === 404) {
          this.logger.debug(
            `GrafanaServiceModelProcessor.createOrUpdateModel: Model not found for ${entity.kind}/${entity.metadata.name}, creating new one`,
          );
          return this.createObject(entity);
        }

        // Not logged here: the only caller, postProcessEntity, logs the failure
        // with the entity it belongs to. Logging here as well reported every
        // failed read twice, and a failed create that was not already handled
        // under the wrong label.
        throw err;
      })
      .finally(() => {
        // We don't want to stop the catalog from processing
        return true;
      });
  }

  /**
   * withRetry makes a ServiceModel API request, and makes it again if the API
   * answers 429 Too Many Requests, waiting as long as the API asked (see
   * withRateLimitRetry). The retries happen inside the caller's concurrency slot,
   * so a rate-limited API slows every upload down rather than only this one.
   * Each refused attempt is counted as an API request with code 429; the attempt
   * that ends the retrying is counted by the caller, as it would be without them.
   * @param operation - Which API operation the request is, for the metrics
   * @param request - Makes one attempt
   * @returns - What the request resolves to
   */
  private withRetry<T>(
    operation: ApiOperation,
    request: () => Promise<T>,
  ): Promise<T> {
    return withRateLimitRetry(request, {
      sleep: ms => this.rateLimitSleep(ms),
      onRetry: ({ attempt, delayMs }) => {
        this.metrics.recordApiRequest(operation, 429);
        this.logger.debug(
          `GrafanaServiceModelProcessor: ${operation} was rate limited (attempt ${attempt}). Retrying in ${Math.round(
            delayMs,
          )}ms.`,
        );
      },
    });
  }

  /**
   * getModel gets the model from the GrafanaServiceModel
   * @param entity - The entity to get from the GrafanaServiceModel
   * @returns - A promise that resolves to the model from the GrafanaServiceModel
   */
  async getModel(entity: Entity): Promise<KubernetesObjectWithSpec> {
    if (!this.client) {
      throw new Error('Kubernetes client not initialized');
    }

    const client = this.client;
    return this.withRetry('get', () =>
      client.getNamespacedCustomObject(
        {
          group: API_GROUP,
          version: this.serviceModelVersion,
          namespace: this.k8sNamespace,
          plural: pluralize(entity.kind),
          name: entity.metadata.name,
        },
        this.requestOptions,
      ),
    )
      .then((response: any) => {
        this.metrics.recordApiRequest('get', 200);
        this.trackRequestOutcome(undefined, client);
        this.logger.debug(
          `GrafanaServiceModelProcessor.getModel response: ${JSON.stringify(
            response,
          )}`,
        );
        return response as KubernetesObjectWithSpec;
      })
      .catch((err: any) => {
        this.metrics.recordApiRequest('get', errorCode(err));
        this.trackRequestOutcome(err, client);
        throw err;
      });
  }

  /**
   * updateModel updates the model in the GrafanaServiceModel
   * @param entity - The entity to update in the GrafanaServiceModel
   * @param model - The model to update in the GrafanaServiceModel
   * @returns - A promise that resolves to the updated model in the GrafanaServiceModel
   */
  async updateModel(entity: Entity, model: KubernetesObjectWithSpec) {
    if (!this.client) {
      throw new Error('Kubernetes client not initialized');
    }
    let k8sObject: KubernetesObjectWithSpec | undefined;

    const client = this.client;
    return this.withRetry('update', () =>
      client.replaceNamespacedCustomObject(
        {
          group: API_GROUP,
          version: this.serviceModelVersion,
          namespace: this.k8sNamespace,
          plural: pluralize(entity.kind),
          name: entity.metadata.name,
          body: model,
        },
        this.requestOptions,
      ),
    )
      .then((response: any) => {
        k8sObject = response as KubernetesObjectWithSpec;
        this.metrics.recordApiRequest('update', 200);
        this.trackRequestOutcome(undefined, client);
        this.logger.debug(
          `GrafanaServiceModelProcessor.updateModel replaceNamespacedCustomObject() response: ${JSON.stringify(
            k8sObject,
          )}`,
        );
      })
      .catch((err: any) => {
        this.metrics.recordApiRequest('update', errorCode(err));
        this.trackRequestOutcome(err, client);
        // Not logged here: the only caller, createOrUpdateModel, logs the failure
        // with the entity it belongs to, and leaves out a 409 on purpose. Logging
        // here as well reported every failed update twice, and every conflict.
        throw err;
      });
  }

  /**
   * createObject creates the model without first checking that it is missing, for
   * a caller that has just seen that it is: a 404, or no object at all. Asking
   * again would double the requests for every new entity.
   *
   * If another writer created it in between, the create is refused with a 409 and
   * counted as a failure, and the next cycle finds the object and updates it.
   * @param entity - The entity to create in the GrafanaServiceModel
   * @returns - True if the object was created, false if the create failed
   */
  private async createObject(entity: Entity): Promise<boolean> {
    let k8sObject: KubernetesObjectWithSpec | undefined;
    const k8sModel = entityToServiceModel(
      entity,
      this.k8sNamespace,
      this.serviceModelVersion,
      this.additionalIdentifiers,
    );
    if (!this.client) {
      throw new Error('Kubernetes client not initialized');
    }
    const createClient = this.client;
    return this.withRetry('create', () =>
      createClient.createNamespacedCustomObject(
        {
          group: API_GROUP,
          version: this.serviceModelVersion,
          namespace: this.k8sNamespace,
          plural: pluralize(entity.kind),
          body: k8sModel,
        },
        this.requestOptions,
      ),
    )
      .then((response: any) => {
        k8sObject = response as KubernetesObjectWithSpec;
        this.metrics.recordApiRequest('create', 200);
        this.trackRequestOutcome(undefined, createClient);
        this.metrics.recordSynced(entity.kind, 'create');
        this.logger.debug(
          `GrafanaServiceModelProcessor.createModel response: ${JSON.stringify(
            k8sObject,
          )}`,
        );
        return true;
      })
      .catch((e: any) => {
        this.metrics.recordApiRequest('create', errorCode(e));
        this.trackRequestOutcome(e, createClient);
        this.metrics.recordFailed(entity.kind, errorCode(e));
        this.logger.error(
          `GrafanaServiceModelProcessor.createModel error: ${
            e?.message || String(e) || 'Unknown error'
          }`,
          {
            error: { name: e?.name, code: e?.code, status: e?.status },
          },
        );
        return false;
      });
  }
}

function pluralize(s: string): string {
  return `${s.toLowerCase()}s`;
}

/**
 * requestTimeout builds the per-request options that bound a single ServiceModel
 * API call. The client hands RequestContext's signal straight to node-fetch, so
 * this aborts the request rather than merely abandoning it, which matters because
 * an abandoned request would still hold its concurrency slot.
 *
 * A fresh signal is created per request, inside pre().
 * @param ObservableCtor - The client's Observable, from the dynamic import
 * @param timeoutMs - How long any one request may take
 * @returns - Options to pass as the second argument to a client method
 */
export function requestTimeout(
  ObservableCtor: ObservableConstructor,
  timeoutMs: number = K8S_REQUEST_TIMEOUT_MS,
): ConfigurationOptions<ObservableMiddleware> {
  const passThrough = <T>(context: T): Observable<T> =>
    new ObservableCtor(Promise.resolve(context));

  const timeoutMiddleware: ObservableMiddleware = {
    pre: (context: RequestContext) => {
      context.setSignal(AbortSignal.timeout(timeoutMs));
      return passThrough(context);
    },
    post: (context: ResponseContext) => passThrough(context),
  };

  return {
    middleware: [timeoutMiddleware],
    // Append rather than replace, so the auth middleware the KubeConfig installs
    // is preserved.
    middlewareMergeStrategy: 'append',
  };
}

/**
 * isValidK8sObjectName reports whether a name can be used as a Kubernetes
 * object name, and so whether it is safe to put in a ServiceModel API path.
 * Note that a single character is a valid name.
 * @param name - The name to check, normally entity.metadata.name
 * @returns - True if the name is a valid RFC 1123 DNS subdomain
 */
export function isValidK8sObjectName(name: string): boolean {
  if (name.length === 0 || name.length > MAX_OBJECT_NAME_LENGTH) {
    return false;
  }

  return name
    .split('.')
    .every(
      label => label.length <= MAX_DNS_LABEL_LENGTH && DNS_LABEL.test(label),
    );
}

// According to the k8s spec for labels:
//   - must be 63 characters or less (can be empty),
//   - unless empty, must begin and end with an alphanumeric character ([a-z0-9A-Z]),
//   - could contain dashes (-), underscores (_), dots (.), and alphanumerics between.
// So we will "lay down" the offending characters with
//  - .. for :
//  - __ for /
//
// There may be an alternative, https://github.com/prometheus/proposals/blob/main/proposals/2023-08-21-utf8.md#text-escaping
function cleanEntityRef(ref: string): string {
  return ref.replace(/:/g, '..').replace(/\//g, '__');
}

// Create the Grafana Resource for the Backstage Entity
// Basically copy the Entity metadata to the spec slot then
// add some labels for the one-to-one relations we know about
// Then just copy the spec to the spec slot, and see what sticks
// Any configured additional identifiers are resolved for the entity and added
// to spec.identifiers, after those the entity already declares.
export function entityToServiceModel(
  entity: Entity,
  namespace: string,
  serviceModelVersion: string,
  additionalIdentifiers: AdditionalIdentifier[] = [],
): KubernetesObjectWithSpec {
  const labels: Record<string, string> = {};

  // Raise up the well-known relations
  // I've not seen these from Backstage yet
  for (const relation of entity.relations || []) {
    labels[`${API_GROUP}/${relation.type}`] = cleanEntityRef(
      relation.targetRef,
    );
  }

  // Raise up the well-known relations onto labels, for identity.
  // Most of these are the 1:1 relations. The 1:N relations will be handed by Gamma
  //
  // There might be a better type-safe way to do this.
  if (entity.spec?.owner) {
    labels[LABELS.OWNER] = cleanEntityRef(entity.spec?.owner as string);
  }

  if (entity.spec?.system) {
    labels[LABELS.SYSTEM] = cleanEntityRef(entity.spec?.system as string);
  }

  if (entity.spec?.subcomponentOf) {
    labels[LABELS.SUBCOMPONENT_OF] = cleanEntityRef(
      (entity as ComponentEntityV1alpha1).spec.subcomponentOf ?? '',
    );
  }

  if (entity.spec?.parent) {
    labels[LABELS.PARENT] = cleanEntityRef(
      (entity as GroupEntityV1alpha1).spec.parent ?? '',
    );
  }

  if (entity.spec?.type) {
    labels[LABELS.TYPE] = entity.spec.type as string;
  }

  const metadata: V1ObjectMeta = {
    name: entity.metadata.name,
    namespace: namespace,
    labels: labels,
  };

  const serviceModel: KubernetesObjectWithSpec = {
    // Set the API version and kind
    apiVersion: `${API_GROUP}/${serviceModelVersion}`,
    kind: entity.kind,
    metadata: metadata,

    // Copy original metadata to spec.metadata
    spec: {
      backstageMetadata: entity.metadata,
    },
  };

  // copy all fields from entity.spec to serviceModel.spec
  // Kubernetes will drop any fields that are not in the CRD spec
  Object.assign(serviceModel.spec, entity.spec);

  const extra = resolveIdentifiers(entity, additionalIdentifiers);
  if (extra.length > 0) {
    const declared: unknown[] = Array.isArray(serviceModel.spec.identifiers)
      ? serviceModel.spec.identifiers
      : [];
    serviceModel.spec.identifiers = _.uniqWith(
      [...declared, ...extra],
      _.isEqual,
    );
  }

  return serviceModel;
}

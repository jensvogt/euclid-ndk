/**
 * euclid-ndk - the Node.js SDK for a euclid server.
 *
 * Start here:
 *
 * ```ts
 * import { Euclid } from "euclid-ndk";
 *
 * const session = await Euclid.forServer("https://euclid.example.com").login("jens", "secret");
 * const users = await session.listUsers({ prefix: "j", pageSize: 25 });
 * for (const user of users.items) console.log(user.userId, user.email);
 * session.close();
 * ```
 *
 * Fifteen modules so far. EAM - euclid's access management module - is where a login comes from; ESM
 * (storage), EQS (queues), ENS (notifications), EKM (keys), EKV (tables), EAP (applications), ESS (secrets),
 * EAG (the API gateway), ETS (FTP and SFTP servers), EMO (monitoring), EMM (the module manager itself),
 * EDS (DNS), EES (euclid's own events) and EAD (the audit trail) are reached from the session it hands
 * back:
 *
 * ```ts
 * const bucket = await session.esm().createBucket("reports");
 * const queue = await session.eqs().createQueue("orders");
 * const key = await session.ekm().createKey({ description: "customer exports" });
 * const password = await session.ess().getSecret("db-password");
 * await session.eap().startApplication("order-service");
 * await session.eag().createRoute("orders", "/api/orders", { applicationId: "order-service" });
 * ```
 *
 * EMD is the one still to come, and speaks the same protocol through the same client;
 * {@link EuclidSession.call} and
 * {@link import("./modules/base.js").ModuleClient.call} reach any action this SDK does not name.
 */

import { EuclidEam, type EuclidSession } from "./modules/eam.js";

export {
  RFC9421,
  SIGV4,
  SignableRequest,
  signingSchemeOf,
  type SigningScheme,
  rfc9421,
  sigv4,
} from "./auth/index.js";
export {
  credentialsPath,
  isTokenValid,
  type CachedCredentials,
} from "./credentials.js";
export { CONTAINS, ENDS_WITH, MATCH_TYPES, PREFIX, REGEX, type MatchType, withMatch } from "./match.js";
export {
  EVERY_NAMESPACE,
  PRIORITY_HIGH,
  PRIORITY_LOW,
  PRIORITY_MEDIUM,
  QUEUE,
  TOPIC,
  VARIANT_BINARY,
  VARIANT_BOOL,
  VARIANT_DOUBLE,
  VARIANT_FLOAT,
  VARIANT_INT,
  VARIANT_LONG,
  VARIANT_STRING,
  toSubscribeResult,
  toSubscription,
  toVariant,
  toVariantMap,
  variantMapToJson,
  variantOf,
  variantToJson,
  type SubscribeResult,
  type Subscription,
  type Variant,
  type VariantInput,
} from "./dto/com.js";
export type {
  AccessKey,
  Account,
  Grant,
  Role,
  CopyUserGroupResult,
  CopyUserResult,
  CreateAccessKeyResult,
  LoginResult,
  Metadata,
  MyAccounts,
  Namespace,
  Page,
  RegistrationCode,
  User,
  UserGroup,
} from "./dto/eam.js";
export type {
  AllowedSources,
  ListListenersResult,
  Listener,
  ListenerCertificate,
  Route,
  RouteCount,
  RouteUpload,
} from "./dto/eag.js";
export type {
  Application,
  DeleteJobRunResult,
  DeleteNodeResult,
  DrainNodeResult,
  EgressLimitResult,
  EgressLimits,
  EgressPermit,
  EgressRelease,
  EgressSite,
  EgressSiteRemoved,
  EgressSites,
  EgressThrottle,
  Endpoint,
  InfrastructureChange,
  InfrastructureKept,
  InfrastructureResult,
  JobHistoryCleared,
  JobRun,
  JobRuns,
  LoadReport,
  LogLevelResult,
  Platform,
  PlatformResult,
  RebalanceResult,
  RestartResult,
  WorkerNode,
  WorkerNodeApplication,
  WorkerNodeDetails,
} from "./dto/eap.js";
export {
  CREATED_ATTRIBUTE,
  MODIFIED_ATTRIBUTE,
  type Item,
  type QueryResult,
  type ScanResult,
  type TableDescription,
} from "./dto/ekv.js";
export type {
  Certificate,
  CreateKeyResult,
  DeleteCertificateResult,
  DeleteKeyResult,
  Key,
  KeyDescriptionResult,
  RevokeKeyResult,
} from "./dto/ekm.js";
export type {
  Archive,
  Backup,
  BackupListing,
  BackupStarted,
  ImportResult,
  ImportedCollection,
  InstanceLimitsResult,
  Module,
  ModuleInstance,
  ModuleLogLevelResult,
  ModuleStateResult,
  ModuleThreadsResult,
  PlainArchive,
  RestartModuleResult,
  SealedArchive,
  SkippedCollection,
} from "./dto/emm.js";
export type {
  CreateTopicResult,
  EmailDeliveries,
  EmailDelivery,
  ResendResult,
  Topic,
  TopicMessage,
  TopicMessageAttribute,
  TopicMaxMessageLengthResult,
  TopicMessageCount,
  TopicMetadata,
  TopicDeleteAfterDeliveryResult,
  TopicRetentionResult,
  TopicStateResult,
  TopicUpdateMessageBodyResult,
} from "./dto/ens.js";
export type { AuditEvent, AuditEvents } from "./dto/ead.js";
export type {
  AnswerRecord,
  DnsAnswer,
  DnsRecord,
  HostedZone,
} from "./dto/eds.js";
export type {
  AckResult,
  Event,
  EventSubscription,
  EventSubscriptions,
  ReceivedEvents,
  UnsubscribeResult,
} from "./dto/ees.js";
export type { DeleteSecretResult, Secret, SecretValue } from "./dto/ess.js";
export {
  GAUGE,
  RATE,
  RESOLUTION_DAY,
  RESOLUTION_HOUR,
  RESOLUTION_RAW,
  STORED_GAUGE,
  STORED_RATE,
  gaugeMetric,
  metricLabels,
  metricQueryToJson,
  rateMetric,
  toAlert,
  toAlertRule,
  toAlertTransition,
  toDashboard,
  toMetricSample,
  type Alert,
  type AlertRule,
  type AlertTransition,
  type Dashboard,
  type DashboardSummary,
  type Metric,
  type MetricCatalog,
  type MetricCatalogEntry,
  type MetricQuery,
  type MetricSample,
  type SavedDashboard,
} from "./dto/emo.js";
export type { DeleteServerResult, TransferServer } from "./dto/ets.js";
export type {
  CreateQueueResult,
  Queue,
  QueueDelayResult,
  QueueMaxMessageLengthResult,
  QueueMaxRetriesResult,
  QueueMessage,
  QueueMessageAttribute,
  QueueMessageCount,
  QueueMessageMetadata,
  QueueMetadata,
  QueueStatusResult,
  QueueUpdateMessageBodyResult,
  PurgeQueueResult,
  RedriveDlqResult,
  RedriveTarget,
  SendBatchFailure,
  SendBatchResult,
} from "./dto/eqs.js";
export type {
  Bucket,
  BucketEvent,
  BucketLifecycle,
  BucketVersioningResult,
  BucketStateResult,
  AbortUploadResult,
  CopyBucketResult,
  CopyJob,
  CreateBucketResult,
  CreateDownloadResult,
  CreateUploadResult,
  DeleteObjectsResult,
  DisableEncryptionResult,
  EnableEncryptionResult,
  DeleteVersionResult,
  EsmObject,
  LifecycleRule,
  ObjectAttribute,
  ObjectCount,
  ObjectLifecycle,
  ObjectListing,
  ObjectProblem,
  ObjectVersion,
  ObjectVersions,
  DeleteBucketResult,
  PurgeBucketResult,
  RenameBucketResult,
  SetBucketInternalResult,
  SetBucketPriorityResult,
  StoredObject,
  TouchObjectResult,
  VerifyObjectsResult,
} from "./dto/esm.js";
export { EuclidAuthenticationError, EuclidError, EuclidServiceError } from "./errors.js";
export { DEFAULT_CA_CERT_PATH, EuclidHttpClient, Response } from "./http/client.js";
export { ModuleClient, type Bytes, type ModuleClientOptions, type PageOptions } from "./modules/base.js";
export {
  AUTH_AUTO,
  AUTH_BEARER,
  AUTH_SIGNATURE,
  EVERY_PERMISSION,
  EuclidEam,
  EuclidSession,
  ROLE_ACCOUNT_ADMINISTRATOR,
  ROLE_APPLICATION,
  ROLE_CONSUMER,
  ROLE_OPERATOR,
  ROLE_PUBLISHER,
  ROLE_READER,
  ROLE_TRANSFER,
  VERIFICATION_CODE_DIGITS,
  VERIFICATION_CODE_GONE,
  VERIFICATION_NOT_SENT,
  VERIFICATION_REQUIRED,
  VERIFICATION_TOO_SOON,
  VERIFICATION_WRONG_CODE,
  type AuthMode,
  type GrantOptions,
  type ListGrantsOptions,
  type ListOptions,
  type ListRolesOptions,
  type PermissionCheck,
  type RegisterOptions,
} from "./modules/eam.js";
export {
  DEFAULT_UPLOAD_PART_SIZE,
  EuclidEag,
  GATEWAY_DEFAULT_TIMEOUT,
  MAX_ROUTE_TIMEOUT,
  PROTOCOL_HTTP,
  PROTOCOL_HTTPS,
  ROUTE_AUTH_BASIC,
  ROUTE_AUTH_EUCLID,
  ROUTE_AUTH_NONE,
  ROUTE_PROXY,
  ROUTE_UPLOAD,
  type CopyRouteChanges,
  type CreateModuleRouteOptions,
  type CreateRouteOptions,
  type CreateUploadRouteOptions,
  type UpdateRouteChanges,
} from "./modules/eag.js";
export {
  DEFAULT_JOB_RUN_PAGE_SIZE,
  DEFAULT_MAX_INSTANCES,
  DEFAULT_MIN_INSTANCES,
  DEFAULT_READY_TIMEOUT_MS,
  EGRESS_ALL_SITES,
  EGRESS_BLOCKED,
  EGRESS_CONCURRENCY,
  EGRESS_RATE,
  EuclidEap,
  LOG_DEBUG,
  LOG_ERROR,
  LOG_FATAL,
  LOG_INFO,
  LOG_OFF,
  LOG_TRACE,
  LOG_WARNING,
  RUNTIME_BINARY,
  RUNTIME_JAVA,
  RUNTIME_JAVA21,
  RUNTIME_JAVA25,
  RUNTIME_NODEJS,
  RUNTIME_PYTHON,
  RUNTIME_RUST,
  RUN_COMPLETED,
  RUN_CRASHED,
  RUN_LOST,
  RUN_OOM_KILLED,
  RUN_RUNNING,
  RUN_STOPPED,
  STATE_RUNNING,
  STATE_STOPPED,
  TYPE_JOB,
  TYPE_PROCESS,
  type ApplicationLimits,
  type ApplyInfrastructureOptions,
  type CreateApplicationOptions,
  type JobRunsOptions,
  type PlanInfrastructureOptions,
  type PlatformOptions,
  type ReportLoadOptions,
  type ScaleApplicationBounds,
  type UpdateApplicationChanges,
} from "./modules/eap.js";
export {
  EuclidEkv,
  KEY_BINARY,
  KEY_NUMBER,
  KEY_STRING,
  SCAN_BY_MODIFIED,
  SCAN_BY_PARTITION_KEY,
  SCAN_BY_SORT_KEY,
  SORT_BEGINS_WITH,
  SORT_BETWEEN,
  SORT_EQ,
  SORT_GE,
  SORT_GT,
  SORT_LE,
  SORT_LT,
  WHOLE_PARTITION,
  type CreateTableOptions,
  type QueryOptions,
  type ScanOptions,
} from "./modules/ekv.js";
export {
  AES,
  DEFAULT_KEY_LENGTH,
  DEFAULT_PENDING_WINDOW_DAYS,
  EuclidEkm,
  type CreateCertificateOptions,
  type CreateKeyOptions,
} from "./modules/ekm.js";
export {
  BUCKET,
  DEFAULT_EMAIL_LIMIT,
  EMAIL,
  EMAIL_FAILED,
  EMAIL_PENDING,
  EMAIL_SENDING,
  EuclidEns,
  SUBSCRIPTION_ACTIVE,
  SUBSCRIPTION_INACTIVE,
  type ListEmailsOptions,
  INSTALLATION_RETENTION,
  RETENTION_FOREVER,
  TOPIC_RUNNING,
  TOPIC_STOPPED,
  type PublishMessageOptions,
  type PurgeAllTopicsOptions,
} from "./modules/ens.js";
export {
  DEFAULT_MAX_RETRIES,
  DEFAULT_VISIBILITY,
  EuclidEqs,
  INSTALLATION_MAX_MESSAGE_LENGTH,
  MAX_QUEUE_DELAY,
  type CreateQueueOptions,
  type DeleteQueueOptions,
  type ListMessagesOptions,
  type ListQueuesOptions,
  type PurgeQueueOptions,
  type PurgeAllQueuesOptions,
  type ReceiveMessagesOptions,
  type SendMessageBatchEntry,
  type SendMessageOptions,
} from "./modules/eqs.js";
export {
  EuclidEss,
  type CreateSecretOptions,
  type UpdateSecretChanges,
} from "./modules/ess.js";
export {
  EuclidEad,
  LIST_TOTAL_LIMIT,
  type AuditQuery,
} from "./modules/ead.js";
export {
  DEFAULT_EVENT_VISIBILITY,
  DEFAULT_MAX_EVENTS,
  DELIVERY_DURABLE,
  DELIVERY_LIVE,
  EuclidEes,
  MAX_WAIT_TIME,
  type ReceiveEventsOptions,
  type SubscribeEventsOptions,
} from "./modules/ees.js";
export {
  DEFAULT_ZONE_TTL,
  EuclidEds,
  MAX_TTL,
  RCODE_NOERROR,
  RCODE_NXDOMAIN,
  RCODE_REFUSED,
  RCODE_SERVFAIL,
  RECORD_A,
  RECORD_AAAA,
  RECORD_CNAME,
  RECORD_MX,
  RECORD_NS,
  RECORD_PTR,
  RECORD_SRV,
  RECORD_TXT,
  ZONE_APEX,
  type CreateZoneOptions,
  type ListRecordsOptions,
  type ListZonesOptions,
  type UpdateRecordOptions,
  type UpdateZoneOptions,
} from "./modules/eds.js";
export {
  EuclidEmm,
  MAX_WORKER_THREADS,
  MODULE_COMPLETED,
  MODULE_CRASHED,
  MODULE_PENDING_RESTART,
  MODULE_RESTARTING,
  MODULE_RUNNING,
  MODULE_STARTING,
  MODULE_STOPPED,
  MODULE_STOPPING,
  MODULE_UNKNOWN,
  NOTHING_PENDING,
  type ExportOptions,
  type ImportOptions,
  type InstanceLimits,
} from "./modules/emm.js";
export {
  ALERT_CRITICAL,
  ALERT_NODATA,
  ALERT_OK,
  ALERT_WARNING,
  COMPARISON_ABOVE,
  COMPARISON_BELOW,
  Counter,
  DEFAULT_STEP_MS,
  EuclidEmo,
  Gauge,
  MeterRegistry,
  STATISTIC_MAX,
  STATISTIC_MIN,
  STATISTIC_VALUE,
  Timer,
  type AlertHistoryOptions,
  type AlertRuleChanges,
  type AlertRuleOptions,
  type ListAlertsOptions,
  type MetricCatalogOptions,
  type RegistryOptions,
} from "./modules/emo.js";
export {
  DEFAULT_ADDRESS,
  DEFAULT_PASV_MAX,
  DEFAULT_PASV_MIN,
  EuclidEts,
  MAX_PORT,
  PROTOCOL_FTP,
  PROTOCOL_SFTP,
  type CreateServerOptions,
  type UpdateServerChanges,
} from "./modules/ets.js";
export {
  COPY_FAILED,
  COPY_FINISHED,
  COPY_RUNNING,
  DEFAULT_CONCURRENCY,
  DEFAULT_PART_SIZE,
  DELIMITER,
  EuclidEsm,
  LIFECYCLE_ARCHIVED,
  LIFECYCLE_STANDARD,
  NOTHING_LEFT,
  OBJECT_CREATED,
  OBJECT_DELETED,
  OBJECT_UPDATED,
  PROBLEM_EMPTY,
  PROBLEM_KINDS,
  PROBLEM_LONG,
  PROBLEM_MISMATCH,
  PROBLEM_MISSING,
  PROBLEM_SHORT,
  PROBLEM_UNREADABLE,
  parseBucketEvent,
  type AttributeOptions,
  type BucketVersioningOptions,
  type CopyBucketOptions,
  type CountBucketsOptions,
  type DeleteBucketOptions,
  type DownloadOptions,
  type ListBucketsOptions,
  type CountObjectsOptions,
  type ListObjectsOptions,
  type SubscribeOptions,
  type TouchObjectOptions,
  type LifecycleRuleInput,
  type ObjectRef,
  type UploadOptions,
  type VerifyObjectsOptions,
} from "./modules/esm.js";

/** The version this package was published as. */
export const VERSION = "0.27.0";

/** Options {@link Euclid.login} passes through to the builder, for the case that needs no builder. */
export interface LoginOptions {
  email?: string;
  /**
   * The code emailed for a first login on an installation that verifies email addresses - see
   * {@link import("./modules/eam.js").EuclidEam.verificationCode}.
   *
   * There is nothing to pass on a first attempt: a login without one is what has a code sent, and is refused
   * with {@link import("./modules/eam.js").VERIFICATION_REQUIRED} to say so.
   */
  verificationCode?: string;
  namespace?: string;
  caCertPath?: string | null;
  verify?: boolean;
  timeoutMs?: number;
  signingScheme?: import("./auth/index.js").SigningScheme;
  auth?: import("./modules/eam.js").AuthMode;
  useCache?: boolean;
  loginPath?: string;
}

/**
 * Entry point: names a server, and hands out the module clients for it.
 *
 * Exists so that a caller writes the server's URL once. Only EAM is reached from here, because only
 * EAM is reached before logging in; every other module hangs off the session that login answers with -
 * {@link EuclidSession.esm}, {@link EuclidSession.eqs}, {@link EuclidSession.ens},
 * {@link EuclidSession.ekm}, {@link EuclidSession.ekv}, {@link EuclidSession.eap},
 * {@link EuclidSession.ess}, {@link EuclidSession.eag}, {@link EuclidSession.ets},
 * {@link EuclidSession.emo} - as in euclid-jdk and euclid-pdk.
 */
export class Euclid {
  readonly #baseUrl: string;

  constructor(baseUrl: string) {
    if (!baseUrl) throw new Error("baseUrl must not be empty");
    this.#baseUrl = baseUrl;
  }

  /** Targets a euclid server, e.g. `https://euclid.example.com`. */
  static forServer(baseUrl: string): Euclid {
    return new Euclid(baseUrl);
  }

  get baseUrl(): string {
    return this.#baseUrl;
  }

  /** Starts a login against this server. */
  access(): EuclidEam {
    return EuclidEam.forServer(this.#baseUrl);
  }

  /** Alias for {@link access}, for callers who think in module names. */
  eam(): EuclidEam {
    return this.access();
  }

  /** Logs in, for the common case that needs no builder. */
  async login(username?: string, password?: string, options: LoginOptions = {}): Promise<EuclidSession> {
    const builder = this.access();
    if (username !== undefined) builder.username(username);
    if (password !== undefined) builder.password(password);
    if (options.email !== undefined) builder.email(options.email);
    if (options.verificationCode !== undefined) builder.verificationCode(options.verificationCode);
    if (options.namespace !== undefined) builder.namespace(options.namespace);
    if (options.caCertPath !== undefined) builder.caCertPath(options.caCertPath);
    if (options.verify !== undefined) builder.verify(options.verify);
    if (options.timeoutMs !== undefined) builder.timeout(options.timeoutMs);
    if (options.signingScheme !== undefined) builder.signingScheme(options.signingScheme);
    if (options.auth !== undefined) builder.auth(options.auth);
    if (options.useCache !== undefined) builder.useCache(options.useCache);
    if (options.loginPath !== undefined) builder.loginPath(options.loginPath);
    return builder.login();
  }
}

/**
 * The shapes EAP sends back.
 *
 * Parsed the same defensive way as every other module's, and on this module the field names are worth
 * reading twice: a request and the response to it call some of the same things by different names. An
 * application is deployed from a `bucket` and an `artifact`, and comes back describing a
 * {@link Application.bucketErn} and an {@link Application.artifactKey}. Names are what an operator has
 * in hand; ERNs are what euclid stores, and the server resolves the one into the other.
 */

import { documents, flag, number, object, stringMap, strings, text } from "./json.js";

/**
 * One running instance of an application, and where it can be reached.
 *
 * A pool's instances are started and stopped as it grows and shrinks, and each is given a port of its
 * own when it starts - so this is a snapshot rather than a setting.
 */
export interface Endpoint {
  instanceId: string;
  pid: number;
  httpPort: number;
}

/**
 * A deployed application: what euclid runs, as what, and how much of it.
 *
 * `desiredState` is what somebody asked for - see
 * {@link import("../modules/eap.js").EuclidEap.startApplication} - and `state` is what is actually
 * running, which is `RUNNING` exactly when at least one instance answers. The two differing is the
 * ordinary picture of an application starting up, and the lasting picture of one that cannot.
 *
 * `userId` is the identity the application runs as. Unless one was named at deployment it is a technical
 * principal euclid made for it - no password, no login, one access key - so that nothing an application
 * leaks is a person's credential.
 */
export interface Application {
  applicationId: string;
  /**
   * What everything belonging to this application on a host is actually called: its directory under the data
   * directory, its row in the module list, its socket, its log channel, and the technical principal named
   * after it (`app-<runtimeName>`).
   *
   * Distinct from `applicationId` because an ID is only unique within an account and namespace, while these
   * names are installation-wide - so the server issues a short unique name at deployment and keeps it across
   * a move between namespaces. For an application deployed before the field existed it is the bare
   * `applicationId`.
   */
  runtimeName: string;
  ern: string;
  accountId: string;
  /**
   * The other half of what identifies this application: an `applicationId` is unique within
   * (`accountId`, `namespace`), so the ID alone does not say which application this is. Empty for one at the
   * account root, and the only way to see where an application ended up after a move.
   */
  namespace: string;
  region: string;
  /** `JAVA`, `JAVA21`, `JAVA25`, `PYTHON`, `NODEJS`, `BINARY` or `RUST` - see {@link import("../modules/eap.js")}. */
  runtime: string;
  /** The bucket the artifact was deployed from, as an ERN. Deployed by name. */
  bucketErn: string;
  /** The object key of the artifact within that bucket. */
  artifactKey: string;
  version: string;
  /**
   * ESM's checksum of the artifact - the same hash the manager compares the copy on the host against,
   * and the one a redeploy has to differ from.
   */
  md5Sum: string;
  /**
   * The size of the artifact as it was deployed, in bytes - what the manager copied to each host, and the
   * figure worth reading next to {@link md5Sum} when a deployment looks wrong.
   *
   * 0 for an application deployed before euclid recorded it, which is not a zero-byte artifact.
   */
  artifactSize: number;
  command: string;
  arguments: string[];
  environment: Record<string, string>;
  /**
   * The ERNs of the buckets, queues, topics and secrets this application was granted, resolved from the
   * names it was deployed with.
   *
   * `["*"]` is what a deployment that named none of them gets: every resource in the namespace, which is
   * the only safe reading of a deployment that says nothing about what it needs.
   */
  resources: string[];
  /**
   * The labels a worker node has to carry for this application to be placed on it - see
   * {@link import("../modules/eap.js").EuclidEap.listNodes}. Empty is the ordinary case and means the
   * manager runs the application itself rather than handing it to a node.
   */
  nodeLabels: Record<string, string>;
  userId: string;
  /**
   * Whether the identity in {@link userId} still exists.
   *
   * `false` is the answer worth having, and why the server reports it: the user is checked when the
   * application is created and never again, so a principal can be deleted or renamed underneath a definition
   * that goes on naming it. The application then runs, authenticates as nobody, and is refused everything -
   * which arrives as "euclid refused my secret" rather than as "this application's user does not exist".
   */
  userExists: boolean;
  /** The level this application logs at, or empty when it is under the configured default. */
  logLevel: string;
  minInstances: number;
  maxInstances: number;
  readyTimeoutMs: number;
  /**
   * The memory each instance may use, in MiB, or 0 for no limit - see
   * {@link import("../modules/eap.js").EuclidEap.setApplicationLimits}.
   *
   * This is what the account's nodes are admitted against: a limit the fleet cannot keep is refused when
   * it is set, rather than discovered when an instance is placed. {@link WorkerNode.memoryMb} is the
   * figure it is measured against.
   */
  memoryLimitMb: number;
  /** How many CPUs each instance may use - `1.5` is a CPU and a half - or 0 for no limit. */
  cpuLimit: number;
  /**
   * `PROCESS` or `JOB` - what finishing means for this application, and so whether an exit is a fault. See
   * {@link import("../modules/eap.js").TYPE_JOB}.
   *
   * An application stored before the field existed reads as `PROCESS`, which is what it has always behaved
   * as. A value this SDK does not know reads as itself rather than being mapped onto one of the two: it came
   * from a newer euclid, and guessing is how a job would be treated as a service.
   */
  type: string;
  /** The cron expression a JOB runs on, in UTC, or empty when it only runs on demand. */
  schedule: string;
  /**
   * When the schedule next fires, as an ISO 8601 instant - **empty when there is no schedule**, rather than
   * the epoch, which would read as a job fifty years overdue rather than one that is not scheduled at all.
   */
  nextRunAt: string;
  /** `RUNNING` or `STOPPED`, as asked for. */
  desiredState: string;
  /** `RUNNING` or `STOPPED`, as observed - which is not the same as having been started. */
  state: string;
  /** How many instances are running - the length of {@link endpoints}. */
  instances: number;
  endpoints: Endpoint[];
  created: string;
  modified: string;
}

/**
 * What an application logs at now, and the channel it logs on.
 *
 * An empty `logLevel` means the level was taken back rather than changed: the application is under
 * whatever the installation's logging configuration says again.
 */
export interface LogLevelResult {
  applicationId: string;
  logLevel: string;
  channel: string;
}

/**
 * What a restart request came to.
 *
 * `restarting` says the request was recorded, not that anything has happened: the manager stops and starts
 * the instances on its next reconcile. `instances` is what was running when the request was answered, so it
 * is the size of the pool about to be cycled rather than the one that came back.
 */
export interface RestartResult {
  applicationId: string;
  restarting: boolean;
  instances: number;
}

/**
 * What a rebalance request came to.
 *
 * `rebalancing` says the request was recorded, not that anything has moved: the manager moves one instance
 * per pass until no move would help. `instances` is what was running when the request was answered - the
 * pool there is to spread, not where any of it ended up.
 */
export interface RebalanceResult {
  applicationId: string;
  rebalancing: boolean;
  instances: number;
}

/**
 * One run of a job: when a process started, how long it took and how it ended.
 *
 * `runId` is what names this row, and the only field that does: a job that failed and was retried has
 * several runs sharing one {@link instanceId}, since the slot is the same one each attempt ran in. It is
 * also what {@link import("../modules/eap.js").EuclidEap.deleteJobRun} takes.
 *
 * `endedAt` is **empty while the run is still going**, rather than a time nobody can read - and
 * `elapsedMs` is then how long it has been running so far rather than how long it took. `state` is
 * `RUNNING` until the worker reports the end, and after it one of {@link import("../modules/eap.js").RUN_COMPLETED},
 * `CRASHED`, `OOM_KILLED`, `STOPPED` or `LOST`.
 *
 * `exit` is the worker's own words for how the process ended - `"exit code 0"`, `"signal 9 - the kernel's
 * OOM killer"`. Empty while it runs, and empty from a worker too old to send it, so it is worth showing
 * when it is there rather than relying on it.
 *
 * `pid` is -1 when the worker did not say, which is not a process whose id was zero.
 */
export interface JobRun {
  runId: string;
  /** The slot the process ran in, shared by every attempt of one firing. */
  instanceId: string;
  /** Where it ran: the worker node's name, and the address that node registered with. */
  node: string;
  host: string;
  pid: number;
  state: string;
  startedAt: string;
  /** Empty while the run is still going. */
  endedAt: string;
  /** Milliseconds from start to end, or to now while it is still going. */
  elapsedMs: number;
  /** How the process ended, in the worker's words. Empty while it runs, and from an older worker. */
  exit: string;
}

/**
 * An application's run history, newest first.
 *
 * `type` is reported so that an empty history can be told apart from a job that never ran: history is kept
 * for a {@link import("../modules/eap.js").TYPE_JOB} and not for a
 * {@link import("../modules/eap.js").TYPE_PROCESS}, so `runs` being empty on a PROCESS means "not kept for
 * this kind of application" rather than "never started".
 *
 * `total` is every run on record for the application, not the length of this page - that is `runs.length`.
 * Rows are removed by the server after its retention window (ninety days by default), so a history reaching
 * back no further than that is not a history that was cleared.
 */
export interface JobRuns {
  applicationId: string;
  type: string;
  total: number;
  runs: JobRun[];
}

/** One run removed from an application's history, and that it went. */
export interface DeleteJobRunResult {
  applicationId: string;
  runId: string;
  deleted: boolean;
}

/**
 * What clearing a history came to: how many rows went.
 *
 * `removed` counts the runs that had **ended**. A run still going is kept, so that the end of it, when the
 * worker reports it, still has a row to close - which is why clearing the history of a job firing right now
 * can leave one run behind.
 */
export interface JobHistoryCleared {
  applicationId: string;
  removed: number;
}

/**
 * What applying an infrastructure declaration came to, or would - see `dryRun`.
 *
 * `declared` false means the application has no declaration stored - not that applying one failed. Nothing was
 * created, deleted or granted, and the lists are empty; an application that provisions its resources by hand
 * reads this way every time and is not in error.
 *
 * `created` is what did not exist; `adopted` what existed untagged and is now this owner's; `updated` what
 * existed and had a setting the declaration names brought into line. A setting the declaration leaves out is
 * left alone.
 *
 * `deleted` is the half worth reading before trusting a declaration: an object this owner made and the
 * declaration no longer names is removed - but **only when empty**. One that still holds something - a queue's
 * messages, a bucket's objects, a table's items - is in `kept` with the reason, and stays owned so the next
 * apply offers it again. A line removed from a file is not a decision to destroy what is in the queue.
 *
 * `granted` and `revoked` name roles rather than permissions, and are made to match the declaration rather
 * than replaced: what it asks for and already has is left alone, so a re-apply that changes nothing reports
 * nothing in either, and a grant an operator made by hand survives.
 */
export interface InfrastructureResult {
  applicationId: string;
  declared: boolean;
  /**
   * Whether this was a plan rather than a change - see
   * {@link import("../modules/eap.js").EuclidEap.planInfrastructure}. A plan's lists say what *would*
   * happen, and nothing has.
   */
  dryRun: boolean;
  created: string[];
  /**
   * Resources the declaration names that already existed and are now recorded as this application's.
   * Adopting is not creating: nothing was made, and what was there is untouched.
   */
  adopted: string[];
  /** Resources that stay but change - a retention period, a limit - and what about them changes. */
  updated: InfrastructureChange[];
  deleted: string[];
  /**
   * Resources the declaration no longer names and that were **not** removed, each with the server's
   * reason - `no longer declared, but it still holds 3 message(s)`, or that pruning was off. They stay
   * owned, so the next apply offers them again; reading this is how a caller finds out that a reconcile
   * left something behind rather than silently keeping it.
   */
  kept: InfrastructureKept[];
  granted: string[];
  revoked: string[];
}

/** One resource a reconcile changes in place, and what about it changes. */
export interface InfrastructureChange {
  ern: string;
  changes: string[];
}

/** One resource a reconcile would have removed, and why it did not. */
export interface InfrastructureKept {
  ern: string;
  reason: string;
}

/** What applying or planning a platform declaration came to - an infrastructure plan, plus whose. */
export interface PlatformResult extends InfrastructureResult {
  platform: string;
}

/**
 * A stored platform: the shared infrastructure of a namespace, owned by nobody's application.
 *
 * `owns` is every resource the last apply recorded as this platform's, and `declaration` is the
 * declaration as it was stored - the same shape a file holds, and `null` for a record this euclid
 * could not parse.
 */
export interface Platform {
  name: string;
  namespace: string;
  owns: string[];
  declaration: Record<string, unknown> | null;
  modified: string;
}

/**
 * One worker node: a host that has registered itself with euclid and can be given instances to run.
 *
 * A node registers itself and renews a lease; nothing here is configured through this SDK. What an operator
 * does with a node is read it, drain it, and - once it is gone for good - remove its registration.
 *
 * Named `WorkerNode` rather than `Node` because this package runs on Node.js and in a browser-typed
 * project, where `Node` is already a DOM interface.
 */
export interface WorkerNode {
  /**
   * The whole identity, as `region/accountId/namespace/name` - with `*` where the node serves every
   * namespace of its account, and the bare name for a registration from before nodes had a region.
   *
   * **A name alone is not one node.** Two accounts each have a `worker-1`, and one host runs a worker for
   * dev and another for prod under the host's own name. This is what tells them apart, and what
   * {@link import("../modules/eap.js").EuclidEap.getNode}, `drainNode` and `deleteNode` take when a name
   * would be several nodes' - see those, which refuse an ambiguous name with HTTP 409 rather than picking
   * one.
   */
  id: string;
  name: string;
  /** The region the node serves in, and the account it belongs to - two of the four parts of {@link id}. */
  region: string;
  accountId: string;
  /**
   * The namespace it serves, and **empty for a node that serves every namespace of its account** - which is
   * the ordinary fleet-wide worker, not a node with nowhere to run. {@link id} writes that case as `*`.
   */
  namespace: string;
  /** Where the manager reaches it. */
  address: string;
  /**
   * The principal that registered this name, and the only one that may renew it: a node able to take over
   * another's name would be handed its assignments and, with them, its applications' credentials.
   */
  principal: string;
  /**
   * What this node offers - `os=windows`, `gpu=true` - matched against an application's
   * {@link Application.nodeLabels} when the manager decides where to place an instance.
   */
  labels: Record<string, string>;
  cpuCount: number;
  /**
   * How much memory this node offers applications, in MiB - and the figure an application's memory limit
   * is admitted against.
   *
   * Less than {@link memoryTotalMb} whenever the worker's own unit caps it: the machine's memory, minus a
   * `MemoryMax=` and the reserve. **0 means the node has not said**, which placement treats as unknown
   * rather than as none - a worker too old to report it is not a worker with no memory.
   */
  memoryMb: number;
  /**
   * The machine's installed physical memory, in MiB, and how much of it was in use at the node's last
   * renewal - what an operator means by "a 128 GB node", and the pair to read as "64 GB / 128 GB".
   *
   * Used is total less what the kernel says is available, so the page cache does not count as used.
   * Refreshed by every renewal, which makes both exactly as current as {@link lastSeen} says. Zero on a
   * platform with no reading, or a node that has not said.
   */
  memoryTotalMb: number;
  memoryUsedMb: number;
  /**
   * The one-minute load average from the node's last heartbeat, set by the same tick that set
   * {@link lastSeen}. Divide it by {@link cpuCount} for the figure placement compares nodes on.
   *
   * Zero for a heartbeat that carried no reading, which is also what an idle machine reports - the two are
   * not told apart here, any more than placement tells them apart. A node sharing the manager's own host
   * publishes no reading at all.
   */
  loadAverage: number;
  /** The worker's own version, and the platform it reports running on. */
  version: string;
  os: string;
  arch: string;
  /**
   * Whether the node is being emptied. A drained node keeps what it is running and keeps renewing - it is
   * only refused *new* instances, which is the whole difference between draining and stopping.
   */
  drained: boolean;
  /**
   * Whether the lease is current. A node that stopped renewing reads `live: false` while its registration,
   * and everything it was running, is still on record - which is how an absent host is told from a
   * deregistered one.
   */
  live: boolean;
  lastSeen: string;
}

/**
 * One application a node is holding slots for.
 *
 * `instances` is the slots on this node and `running` the ones actually serving out of them. Both, because
 * a node holding four slots and running none is exactly the state worth seeing, and one number cannot say
 * it.
 */
export interface WorkerNodeApplication {
  applicationId: string;
  runtimeName: string;
  namespace: string;
  runtime: string;
  instances: number;
  running: number;
}

/**
 * A node and what it is running.
 *
 * Only {@link import("../modules/eap.js").EuclidEap.getNode} answers with this: the server deliberately
 * leaves `applications` off a listing, since working it out means walking every pool once per node and a
 * listing is read to find a node rather than to read what is on it.
 */
export interface WorkerNodeDetails extends WorkerNode {
  applications: WorkerNodeApplication[];
}

/** A node and whether it is now being emptied. */
export interface DrainNodeResult {
  node: string;
  drained: boolean;
}

/** The name of a deregistered node, and that it went. */
export interface DeleteNodeResult {
  node: string;
  deleted: boolean;
}

/**
 * A load report as the server recorded it, which is not always as it was sent.
 *
 * `utilisation` comes back clamped to 0-100 and the two counts floored at zero, so this is worth reading
 * rather than discarding: a client reporting 150 learns here that euclid stored 100.
 */
export interface LoadReport {
  instanceId: string;
  utilisation: number;
  backlog: number;
  active: number;
}

/**
 * How often one application may call one outside site, all of its instances together.
 *
 * `requestsPerSecond` is the rate its bucket refills at and `burst` how many it holds, so a site left alone
 * for a while can be called `burst` times at once before the rate applies. `concurrent` caps the requests
 * in flight at one time, whatever the rate allows.
 */
export interface EgressLimits {
  requestsPerSecond: number;
  burst: number;
  concurrent: number;
}

/**
 * What asking for an egress permit came to. Both answers are HTTP 200: being told to wait is the action
 * working, not failing.
 *
 * Granted, it carries the `permitId` to release and when the slot lapses on its own (`expiresAt`).
 * Refused, it carries why - `"blocked"` (the site said to stay away), `"concurrency"` (every slot is held)
 * or `"rate"` (the bucket is empty) - and how long to wait before asking again, `retryAfterMs`.
 */
export interface EgressPermit {
  applicationId: string;
  site: string;
  granted: boolean;
  /** What the application is held to for this site, as it stood when the permit was decided. */
  limits: EgressLimits;
  permitId: string;
  expiresAt: string;
  reason: string;
  retryAfterMs: number;
}

/**
 * A permit given back. `released` false means its lease had already run out - not an error: the slot is free
 * either way, and a client releasing late has nothing to do about it.
 */
export interface EgressRelease {
  applicationId: string;
  site: string;
  released: boolean;
}

/** A site's refusal, recorded: no instance of the application is granted a permit for it until `blockedUntil`. */
export interface EgressThrottle {
  applicationId: string;
  site: string;
  blockedUntil: string;
}

/**
 * What one application is held to for one site after a limit was set or removed. After a removal these are
 * the limits it falls back to - its own `"*"` entry, or the installation's default.
 */
/** A site that has been forgotten entirely - its limits and its state with it. */
export interface EgressSiteRemoved {
  applicationId: string;
  site: string;
  removed: boolean;
}

export interface EgressLimitResult {
  applicationId: string;
  site: string;
  limits: EgressLimits;
}

/**
 * One application's standing with one site, as of the moment it was listed rather than its last write: a
 * bucket nobody drew on for an hour reads full, and slots whose lease ran out read free.
 *
 * The `"*"` entry is an application's default for sites without a limit of their own and nothing else -
 * nobody acquires a permit for it - so its `tokens`, `inFlight`, `blockedUntil` and `lastUsed` read zero and
 * empty.
 */
export interface EgressSite {
  applicationId: string;
  site: string;
  limits: EgressLimits;
  /** Whether these limits were set for this site, rather than inherited from `"*"` or the default. */
  limitsSet: boolean;
  tokens: number;
  inFlight: number;
  /** Empty unless the site is blocked now. */
  blockedUntil: string;
  lastUsed: string;
}

/** Every egress site of the applications listed, and what an application with no limits of its own is held to. */
export interface EgressSites {
  defaultLimits: EgressLimits;
  sites: EgressSite[];
}

// -- parsers ---------------------------------------------------------------------------------------

export function toEndpoint(document: unknown): Endpoint {
  return {
    instanceId: text(document, "instanceId"),
    pid: number(document, "pid"),
    httpPort: number(document, "httpPort"),
  };
}

export function toApplication(document: unknown): Application {
  return {
    applicationId: text(document, "applicationId"),
    runtimeName: text(document, "runtimeName"),
    ern: text(document, "ern"),
    accountId: text(document, "accountId"),
    namespace: text(document, "namespace"),
    region: text(document, "region"),
    runtime: text(document, "runtime"),
    bucketErn: text(document, "bucketErn"),
    artifactKey: text(document, "artifactKey"),
    version: text(document, "version"),
    md5Sum: text(document, "md5Sum"),
    artifactSize: number(document, "artifactSize"),
    command: text(document, "command"),
    arguments: strings(document, "arguments"),
    environment: stringMap(document, "environment"),
    resources: strings(document, "resources"),
    nodeLabels: stringMap(document, "nodeLabels"),
    userId: text(document, "userId"),
    // True when the server did not say, unlike every other flag here, because this one's false is an
    // alarm: against a euclid too old to report it, defaulting the other way would have every
    // application claiming its identity had been deleted.
    userExists: flag(document, "userExists", true),
    logLevel: text(document, "logLevel"),
    minInstances: number(document, "minInstances"),
    maxInstances: number(document, "maxInstances"),
    readyTimeoutMs: number(document, "readyTimeoutMs"),
    memoryLimitMb: number(document, "memoryLimitMb"),
    cpuLimit: number(document, "cpuLimit"),
    // "PROCESS" when absent, which is the server's own rule for a definition stored before the field
    // existed: it is one, and has to go on behaving as one. Written out rather than taken from
    // TYPE_PROCESS so that this file stays below the modules in the import graph.
    type: text(document, "type") || "PROCESS",
    schedule: text(document, "schedule"),
    nextRunAt: text(document, "nextRunAt"),
    desiredState: text(document, "desiredState"),
    state: text(document, "state"),
    instances: number(document, "instances"),
    endpoints: documents(document, "endpoints").map(toEndpoint),
    created: text(document, "created"),
    modified: text(document, "modified"),
  };
}

export function toRestartResult(document: unknown): RestartResult {
  return {
    applicationId: text(document, "applicationId"),
    restarting: flag(document, "restarting"),
    instances: number(document, "instances"),
  };
}

export function toRebalanceResult(document: unknown): RebalanceResult {
  return {
    applicationId: text(document, "applicationId"),
    rebalancing: flag(document, "rebalancing"),
    instances: number(document, "instances"),
  };
}

export function toJobRun(document: unknown): JobRun {
  return {
    runId: text(document, "runId"),
    instanceId: text(document, "instanceId"),
    node: text(document, "node"),
    host: text(document, "host"),
    // -1 rather than 0: the server sends -1 for a worker that did not say which process it was, and a
    // missing field defaulting to 0 would read as a process id rather than as nothing.
    pid: typeof object(document)["pid"] === "number" ? number(document, "pid") : -1,
    state: text(document, "state"),
    startedAt: text(document, "startedAt"),
    endedAt: text(document, "endedAt"),
    elapsedMs: number(document, "elapsedMs"),
    exit: text(document, "exit"),
  };
}

export function toJobRuns(document: unknown): JobRuns {
  return {
    applicationId: text(document, "applicationId"),
    type: text(document, "type"),
    total: number(document, "total"),
    runs: documents(document, "runs").map(toJobRun),
  };
}

export function toDeleteJobRunResult(document: unknown): DeleteJobRunResult {
  return {
    applicationId: text(document, "applicationId"),
    runId: text(document, "runId"),
    deleted: flag(document, "deleted"),
  };
}

export function toJobHistoryCleared(document: unknown): JobHistoryCleared {
  return { applicationId: text(document, "applicationId"), removed: number(document, "removed") };
}

export function toInfrastructureResult(document: unknown): InfrastructureResult {
  return {
    applicationId: text(document, "applicationId"),
    declared: flag(document, "declared"),
    dryRun: flag(document, "dryRun"),
    created: strings(document, "created"),
    adopted: strings(document, "adopted"),
    updated: documents(document, "updated").map((entry) => ({
      ern: text(entry, "ern"),
      changes: strings(entry, "changes"),
    })),
    deleted: strings(document, "deleted"),
    kept: documents(document, "kept").map((entry) => ({
      ern: text(entry, "ern"),
      reason: text(entry, "reason"),
    })),
    granted: strings(document, "granted"),
    revoked: strings(document, "revoked"),
  };
}

export function toPlatformResult(document: unknown): PlatformResult {
  return { ...toInfrastructureResult(document), platform: text(document, "platform") };
}

export function toPlatform(document: unknown): Platform {
  const declaration = object(document)["declaration"];
  return {
    name: text(document, "name"),
    namespace: text(document, "namespace"),
    owns: strings(document, "owns"),
    // Null for a record this euclid could not parse, which is the server's own answer rather than an
    // empty object - those are different things to a caller about to re-apply it.
    declaration:
      declaration !== null && typeof declaration === "object" && !Array.isArray(declaration)
        ? (declaration as Record<string, unknown>)
        : null,
    modified: text(document, "modified"),
  };
}

export function toPlatforms(document: unknown): Platform[] {
  return documents(document, "platforms").map(toPlatform);
}

export function toWorkerNode(document: unknown): WorkerNode {
  return {
    id: text(document, "id"),
    name: text(document, "name"),
    region: text(document, "region"),
    accountId: text(document, "accountId"),
    // Empty is "every namespace of this account" rather than nothing - see the field.
    namespace: text(document, "namespace"),
    address: text(document, "address"),
    principal: text(document, "principal"),
    labels: stringMap(document, "labels"),
    cpuCount: number(document, "cpuCount"),
    memoryMb: number(document, "memoryMb"),
    memoryTotalMb: number(document, "memoryTotalMb"),
    memoryUsedMb: number(document, "memoryUsedMb"),
    loadAverage: number(document, "loadAverage"),
    version: text(document, "version"),
    os: text(document, "os"),
    arch: text(document, "arch"),
    drained: flag(document, "drained"),
    live: flag(document, "live"),
    lastSeen: text(document, "lastSeen"),
  };
}

export function toWorkerNodes(document: unknown): WorkerNode[] {
  return documents(document, "nodes").map(toWorkerNode);
}

export function toWorkerNodeApplication(document: unknown): WorkerNodeApplication {
  return {
    applicationId: text(document, "applicationId"),
    runtimeName: text(document, "runtimeName"),
    namespace: text(document, "namespace"),
    runtime: text(document, "runtime"),
    instances: number(document, "instances"),
    running: number(document, "running"),
  };
}

export function toWorkerNodeDetails(document: unknown): WorkerNodeDetails {
  return {
    ...toWorkerNode(document),
    applications: documents(document, "applications").map(toWorkerNodeApplication),
  };
}

export function toDrainNodeResult(document: unknown): DrainNodeResult {
  return { node: text(document, "node"), drained: flag(document, "drained") };
}

export function toDeleteNodeResult(document: unknown): DeleteNodeResult {
  return { node: text(document, "node"), deleted: flag(document, "deleted") };
}

export function toLoadReport(document: unknown): LoadReport {
  return {
    instanceId: text(document, "instanceId"),
    utilisation: number(document, "utilisation"),
    backlog: number(document, "backlog"),
    active: number(document, "active"),
  };
}

export function toEgressSiteRemoved(document: unknown): EgressSiteRemoved {
  return {
    applicationId: text(document, "applicationId"),
    site: text(document, "site"),
    removed: flag(document, "removed"),
  };
}

export function toEgressLimits(document: unknown): EgressLimits {
  return {
    requestsPerSecond: number(document, "requestsPerSecond"),
    burst: number(document, "burst"),
    concurrent: number(document, "concurrent"),
  };
}

export function toEgressPermit(document: unknown): EgressPermit {
  return {
    applicationId: text(document, "applicationId"),
    site: text(document, "site"),
    granted: flag(document, "granted"),
    limits: toEgressLimits(object(document)["limits"]),
    permitId: text(document, "permitId"),
    expiresAt: text(document, "expiresAt"),
    reason: text(document, "reason"),
    retryAfterMs: number(document, "retryAfterMs"),
  };
}

export function toEgressRelease(document: unknown): EgressRelease {
  return {
    applicationId: text(document, "applicationId"),
    site: text(document, "site"),
    released: flag(document, "released"),
  };
}

export function toEgressThrottle(document: unknown): EgressThrottle {
  return {
    applicationId: text(document, "applicationId"),
    site: text(document, "site"),
    blockedUntil: text(document, "blockedUntil"),
  };
}

export function toEgressLimitResult(document: unknown): EgressLimitResult {
  return {
    applicationId: text(document, "applicationId"),
    site: text(document, "site"),
    limits: toEgressLimits(object(document)["limits"]),
  };
}

export function toEgressSite(document: unknown): EgressSite {
  return {
    applicationId: text(document, "applicationId"),
    site: text(document, "site"),
    limits: toEgressLimits(object(document)["limits"]),
    limitsSet: flag(document, "limitsSet"),
    tokens: number(document, "tokens"),
    inFlight: number(document, "inFlight"),
    blockedUntil: text(document, "blockedUntil"),
    lastUsed: text(document, "lastUsed"),
  };
}

export function toEgressSites(document: unknown): EgressSites {
  return {
    defaultLimits: toEgressLimits(object(document)["defaultLimits"]),
    sites: documents(document, "sites").map(toEgressSite),
  };
}

export function toLogLevelResult(document: unknown): LogLevelResult {
  return {
    applicationId: text(document, "applicationId"),
    logLevel: text(document, "logLevel"),
    channel: text(document, "channel"),
  };
}

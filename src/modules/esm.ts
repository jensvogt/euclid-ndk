/**
 * ESM - euclid's storage module: buckets, objects, attributes, subscriptions and transfers.
 *
 * One object, {@link EuclidEsm}, built from a session that has already logged in:
 *
 * ```ts
 * const esm = (await Euclid.forServer(url).login("jens", "secret")).esm();
 * const bucket = await esm.createBucket("reports");
 * await esm.uploadFile(bucket.ern, "2026/q3.pdf", "q3.pdf");
 * ```
 *
 * Most of what it does is the same JSON action every other module speaks. Four actions are not:
 * `put-object`, `get-object`, `upload-part` and `download-part` carry the object's bytes themselves,
 * with the bucket, the key and the part number riding as headers instead of in a body - which is what
 * keeps a 5 MiB part 5 MiB on the wire rather than a third larger as base64 inside JSON.
 *
 * Those four also authenticate differently: they present the session's bearer token rather than a
 * signature, which is what euclid-cli, euclid-jdk and euclid-pdk do for the same four actions, so
 * every client writes objects the same way. A session that asked for `AUTH_SIGNATURE` signs
 * them anyway - it asked not to be handed a token silently, and a signature over raw bytes is exact
 * here in a way it is not in every language.
 */

import { mkdir, open, writeFile, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";

import {
  QUEUE,
  TOPIC,
  toSubscribeResult,
  toSubscription,
  toVariantMap,
  variantMapToJson,
  variantOf,
  variantToJson,
  type SubscribeResult,
  type Subscription,
  type Variant,
  type VariantInput,
} from "../dto/com.js";
import {
  type BucketEvent,
  type CopyBucketResult,
  type CopyJob,
  type CreateBucketResult,
  type CreateDownloadResult,
  type CreateUploadResult,
  type DeleteObjectsResult,
  type DisableEncryptionResult,
  type EnableEncryptionResult,
  type EsmObject,
  type ObjectAttribute,
  type DeleteBucketResult,
  type PurgeBucketResult,
  type RenameBucketResult,
  type SetBucketInternalResult,
  type BucketLifecycle,
  type BucketStateResult,
  type BucketVersioningResult,
  type DeleteVersionResult,
  type ObjectCount,
  type ObjectLifecycle,
  type ObjectVersions,
  type SetBucketPriorityResult,
  type VerifyObjectsResult,
  type AbortUploadResult,
  type StoredObject,
  type TouchObjectResult,
  type Bucket,
  type ObjectListing,
  toAbortUploadResult,
  toCopyBucketResult,
  toCopyJob,
  toObjectListing,
  toBucket,
  toBucketEvent,
  toCreateBucketResult,
  toCreateDownloadResult,
  toCreateUploadResult,
  toDeleteObjectsResult,
  toDisableEncryptionResult,
  toEnableEncryptionResult,
  toEsmObject,
  toObjectAttribute,
  toDeleteBucketResult,
  toPurgeBucketResult,
  toRenameBucketResult,
  toSetBucketInternalResult,
  toBucketLifecycle,
  toBucketStateResult,
  toBucketVersioningResult,
  toDeleteVersionResult,
  toObjectCount,
  toObjectLifecycle,
  toObjectVersions,
  toSetBucketPriorityResult,
  toVerifyObjectsResult,
  toStoredObject,
  toTouchObjectResult,
} from "../dto/esm.js";
import { toPage, type Page } from "../dto/eam.js";
import { EuclidServiceError } from "../errors.js";
import type { Response } from "../http/client.js";
import { PREFIX, withMatch, type MatchType } from "../match.js";
import { listPayload, ModuleClient, type Bytes, type ListOptions } from "./base.js";
import type { EuclidSession } from "./eam.js";

export const TARGET = "esm";

/** The object events a subscription can ask for. Asking for none asks for all of them. */
/**
 * Where an object's bytes are. `STANDARD` is on disk and readable; `ARCHIVED` is in a month's archive and
 * has to be restored before it can be read - see {@link EuclidEsm.restoreObject}.
 */
export const LIFECYCLE_STANDARD = "STANDARD";
export const LIFECYCLE_ARCHIVED = "ARCHIVED";

export const OBJECT_CREATED = "esm.object.created";
export const OBJECT_UPDATED = "esm.object.updated";
export const OBJECT_DELETED = "esm.object.deleted";

/**
 * The one delimiter {@link EuclidEsm.listObjects} accepts - the separator a key's parent path is cut
 * at. Anything else is refused by the server.
 */
export const DELIMITER = "/";

/**
 * A bucket copy's states - see {@link EuclidEsm.getCopyJob}. `COPY_RUNNING` covers one waiting to be
 * resumed after the instance working on it stopped: a job is not failed by an interruption, only by
 * its target going away.
 */
export const COPY_RUNNING = "RUNNING";
export const COPY_FINISHED = "FINISHED";
export const COPY_FAILED = "FAILED";

/** What an {@link import("../dto/esm.js").ObjectProblem}'s `problem` says: no file at all. */
export const PROBLEM_MISSING = "missing";
/** A file of no bytes, for an object that has some. */
export const PROBLEM_EMPTY = "empty";
/** Fewer bytes than the record says. */
export const PROBLEM_SHORT = "short";
/** More bytes than the record says. */
export const PROBLEM_LONG = "long";
/** An encrypted file whose header records a different length than the object does. */
export const PROBLEM_MISMATCH = "mismatch";
/** A file that could not be opened or read; `detail` says why. */
export const PROBLEM_UNREADABLE = "unreadable";
/** Every kind of problem {@link EuclidEsm.verifyObjects} reports. */
export const PROBLEM_KINDS: readonly string[] = [
  PROBLEM_MISSING,
  PROBLEM_EMPTY,
  PROBLEM_SHORT,
  PROBLEM_LONG,
  PROBLEM_MISMATCH,
  PROBLEM_UNREADABLE,
];
/**
 * The kinds with nothing left worth keeping - what `euclid-cli esm verify-objects --delete` deletes
 * unless told otherwise. A short or long file is still some of the bytes, and whether that is worth
 * more than nothing is the owner's call rather than a default's.
 */
export const NOTHING_LEFT: readonly string[] = [PROBLEM_EMPTY, PROBLEM_MISSING];

/**
 * How much of a file goes into one part. Larger parts mean fewer round trips and more memory in
 * flight; 5 MiB is what euclid-cli, euclid-jdk and euclid-pdk use, which is what makes a file
 * uploaded by one of them arrive in the same pieces as one uploaded by another.
 */
export const DEFAULT_PART_SIZE = 5 * 1024 * 1024;

/** How many parts travel at once. */
export const DEFAULT_CONCURRENCY = 4;

/**
 * How many attempts one step of a transfer gets. Transfers are long and made of many steps, so a
 * transient failure in any of them would otherwise throw away everything already transferred.
 */
export const MAX_PART_ATTEMPTS = 4;

/** The delay before retrying, in milliseconds, multiplied by the attempt number. */
export const PART_RETRY_BASE_DELAY_MS = 500;

/**
 * What `get-object` answers when the object is at or above the size the caller said it would accept.
 * Not an error in {@link EuclidEsm.downloadFile}: it is the server saying the object needs the
 * multipart path.
 */
export const PAYLOAD_TOO_LARGE = 413;

/** The actions that carry raw bytes rather than JSON - see this module's documentation. */
export const BYTE_ACTIONS = ["put-object", "get-object", "upload-part", "download-part"];

/** How a bucket listing is paged, and whether euclid's own buckets are in it. */
export interface ListBucketsOptions extends ListOptions {
  includeInternal?: boolean;
}

/** How an object listing is paged, and whether the directory markers are in it. */
export interface ListObjectsOptions extends ListOptions {
  includeDirectories?: boolean;
  /**
   * {@link DELIMITER} to list one level rather than the whole subtree - see
   * {@link EuclidEsm.listObjects}. Left out, or empty, for the subtree.
   */
  delimiter?: string;
}

/** Which buckets to count. Naming nothing counts every bucket the caller would see listed. */
export interface CountBucketsOptions {
  prefix?: string;
  /** How `prefix` is matched - see {@link import("../match.js")}. */
  matchType?: MatchType;
  /** Count euclid's own buckets too. Only an administrator is answered; for anybody else it is dropped. */
  includeInternal?: boolean;
}

/** How a bucket is copied - see {@link EuclidEsm.copyBucket}. */
export interface CopyBucketOptions {
  /**
   * Raise an object-created event for each object placed, so subscriptions on the new bucket see the
   * copy as uploads. Off by default: a copy of a million objects is a million events.
   */
  notify?: boolean;
}

/**
 * How a bucket is deleted. Both default to false, which is the plain "delete it and its objects".
 *
 * They are not combined: `ifEmpty` has already established there is nothing to empty, so it never runs in
 * the background whatever `background` says.
 */
export interface DeleteBucketOptions {
  /** Answer as soon as the work is written down, and empty the bucket behind it. */
  background?: boolean;
  /** Refuse with HTTP 409 rather than deleting, if the bucket holds anything at all. */
  ifEmpty?: boolean;
}

/**
 * One object, named the way the caller happens to hold it: by its own ERN, or by its bucket and key.
 *
 * The server takes either and refuses both at once, so this is one or the other rather than a bag of
 * optional fields.
 */
export type ObjectRef = { ern: string } | { bucketErn: string; key: string };

/** One lifecycle rule as a caller writes it; `prefix` empty covers the whole bucket. */
export interface LifecycleRuleInput {
  /** The rule's own name, which has to be there and be unique within the bucket. */
  id: string;
  prefix?: string;
  /** Days since an object was last accessed before it is archived; 1 to 36500. */
  archiveAfterDays: number;
  /** How long a restore of a covered object keeps it online; 1 to 36500. */
  restoreDays: number;
  /** On unless this says otherwise, which is how a rule is parked without being deleted. */
  enabled?: boolean;
}

/**
 * What a bucket's versioning is set to. At least one is required; the other is left as it stands.
 *
 * Both are values rather than omissions when named: `enabled: false` stops new versions, and
 * `maxVersions: 0` takes the limit off rather than meaning "unset".
 */
export interface BucketVersioningOptions {
  /** Whether an upload over an existing key keeps the object it replaces. */
  enabled?: boolean;
  /** The most non-current versions a key keeps; 0 keeps them all. Negative is refused. */
  maxVersions?: number;
}

/** Where a verification carries on from, and how much of the bucket it takes. */
export interface VerifyObjectsOptions {
  /** The previous answer's `nextKey`; empty starts at the beginning of the bucket. */
  afterKey?: string;
  /** 1 to 100000 objects; the server's own default is 10000. */
  limit?: number;
  /**
   * The problems to delete as the page comes in - any of {@link PROBLEM_KINDS}, and
   * {@link NOTHING_LEFT} is what `euclid-cli esm verify-objects --delete` takes. Empty, the default,
   * deletes nothing.
   */
  deleteKinds?: readonly string[];
}

/** What to narrow a count to. Naming neither counts the whole bucket, markers excluded. */
export interface CountObjectsOptions {
  /** Only count objects whose key matches this - starts with it, unless `matchType` says otherwise. */
  prefix?: string;

  /**
   * How `prefix` is matched against the key - see {@link import("../match.js")}. Literal unless
   * `REGEX`, so `a.b` does not count `aXb`.
   */
  matchType?: MatchType;

  /**
   * Count the zero-byte markers that stand for directories too. Off by default, which matches what
   * a listing shows and what the bucket's own stored figure counts.
   */
  includeDirectories?: boolean;
}

/**
 * The two attribute maps a write carries, and they are not the same one.
 *
 * `attributes` are the caller's own, listed back by {@link EuclidEsm.listObjectAttributes} and
 * meaningless to euclid. `systemAttributes` are euclid's envelope: they travel with the object across
 * every hop and are never mixed into the caller's. The one euclid acts on is `priority` - an object
 * written with `systemAttributes: { priority: PRIORITY_LOW }` produces a notification carrying it,
 * which is how a producer's decision survives a hop through a bucket.
 */
export interface AttributeOptions {
  attributes?: Record<string, VariantInput>;
  systemAttributes?: Record<string, VariantInput>;
}

/** How a file is cut up on the way out, and what the object it becomes carries. */
export interface UploadOptions extends AttributeOptions {
  partSize?: number;
  concurrency?: number;
}

/** How an object is fetched: in what parts, and how many at a time. */
export interface DownloadOptions {
  partSize?: number;
  concurrency?: number;
  /**
   * A non-current version to read instead of the object as it is now - see
   * {@link EuclidEsm.listObjectVersions}. Empty reads the current object, which is what a bucket
   * without versioning only ever has.
   */
  versionId?: string;
}

/** Which of a bucket's events a subscription asks for, and which keys they have to match. */
export interface SubscribeOptions {
  /** {@link OBJECT_CREATED}, {@link OBJECT_UPDATED}, {@link OBJECT_DELETED}, or none for all. */
  eventTypes?: Iterable<string>;
  prefix?: string;
  /** Whether the zero-byte directory markers are delivered too. */
  directories?: boolean;
}

/** Which of a bucket's objects are re-announced, and whether the caller waits for it. */
export interface TouchObjectOptions {
  prefix?: string;
  background?: boolean;
}

/**
 * The notification a bucket subscription delivered, out of the message that carried it.
 *
 * A subscription puts its notification into a queue or a topic as an ordinary message, so nothing
 * about receiving it is special - whatever reads that queue hands the message body to this.
 *
 * @throws {SyntaxError} if the body is not JSON at all.
 */
export function parseBucketEvent(messageBody: string | Buffer): BucketEvent {
  return toBucketEvent(JSON.parse(typeof messageBody === "string" ? messageBody : messageBody.toString("utf8")));
}

/**
 * ESM's operations, on the credentials of the session that created it.
 *
 * Built by {@link EuclidSession.esm} rather than directly, so that it shares that session's identity,
 * namespace and connection settings - and follows them as they change.
 */
/** An object reference as the server reads it: an ERN, or a bucket and a key, never both. */
function objectPayload(object: ObjectRef): Record<string, unknown> {
  return "ern" in object ? { ern: object.ern } : { bucketErn: object.bucketErn, key: object.key };
}

export class EuclidEsm extends ModuleClient {
  /**
   * How long the byte-carrying actions may take, in milliseconds, or null for the session's own
   * timeout. Worth raising: the session's default is sized for an action that answers from a
   * database, and a 5 MiB part on a slow link is not that.
   */
  transferTimeoutMs: number | null = null;

  /**
   * The delay before one step of a transfer is tried again, multiplied by the attempt number.
   *
   * A field rather than a constant because it is the one thing about a retry a caller may reasonably
   * want to change: nothing in a test suite wants to wait out a backoff that exists to be kind to a
   * struggling server.
   */
  retryBaseDelayMs = PART_RETRY_BASE_DELAY_MS;

  constructor(session: EuclidSession) {
    super(session, { target: TARGET, byteActions: BYTE_ACTIONS });
  }

  /**
   * {@link parseBucketEvent}, reachable from the client so that the call that reads a subscription's
   * messages is found next to the call that created the subscription.
   */
  static readonly parseBucketEvent = parseBucketEvent;

  // -- buckets ---------------------------------------------------------------------------------

  /**
   * Creates a bucket, and answers with the ERN everything else names it by.
   *
   * `internal` marks it as euclid's own plumbing rather than somebody's bucket, which leaves it out of
   * an ordinary listing - see {@link setBucketInternal}, which is how a bucket that already exists
   * changes its mind about that.
   *
   * `priority` is for the notifications a subscription of this bucket produces, not for the bucket -
   * see {@link setBucketPriority}. Left empty it is not sent at all.
   */
  async createBucket(name: string, internal = false, priority = ""): Promise<CreateBucketResult> {
    // The priority is left off the request entirely when there is none, rather than sent empty: a
    // bucket that says nothing about priority is the default, and a create that always carried the
    // field would hand an older installation one it has no meaning for.
    const request: Record<string, unknown> = { name, internal };
    if (priority) request["priority"] = priority;
    return toCreateBucketResult(await this.call("create-bucket", request));
  }

  /**
   * Deletes a bucket, and its objects with it.
   *
   * Nothing else ever would: an object is only ever reached through its bucket, so a row left behind would
   * be unreachable for good and the file it names would be disk nothing accounts for. {@link purgeBucket}
   * is the one that empties a bucket and keeps it.
   *
   * `background` is what a bucket of any size wants: emptying one can take minutes, and holding a request
   * open for all of it is a request that times out while the removal carries on invisibly behind it. The
   * server then answers as soon as it has written the work down.
   *
   * The bucket goes when the emptying finishes, so until then it stays listed - and still deletable. A
   * caller watching for it to disappear is watching the right thing.
   *
   * Deleting inline answers with nothing, since the bucket is gone by then; the result is only worth
   * reading when `background` is true.
   *
   * `ifEmpty` is the other half of this call - "remove it only if nothing is using it", which is what an
   * automated caller means and what an operator deciding the contents go too does not. A bucket holding
   * anything is then refused with HTTP 409 naming the count, and nothing is deleted. Directory markers
   * count, because a marker is an object somebody's transfer client can see. It never takes the background
   * path: there is by definition nothing to empty, and a background job to remove no objects is a job that
   * exists only to be waited on.
   */
  async deleteBucket(ern: string, options: DeleteBucketOptions | boolean = {}): Promise<DeleteBucketResult> {
    // A bare boolean is the older form of this call, which took `background` positionally. Kept
    // working rather than renamed, since what it meant has not changed.
    const settings = typeof options === "boolean" ? { background: options } : options;
    return toDeleteBucketResult(
      await this.call("delete-bucket", {
        ern,
        async: settings.background ?? false,
        ifEmpty: settings.ifEmpty ?? false,
      }),
    );
  }

  /**
   * One page of buckets, and how many exist in total.
   *
   * euclid's own buckets are left out unless `includeInternal` asks for them, so a listing shows what
   * a person would recognise rather than the artifact bucket applications are deployed from. Only an
   * administrator is answered that; for anybody else the ask is dropped.
   *
   * `matchType` says what `prefix` is - the start of the name, its end, any part of it or a regular
   * expression; see {@link import("../match.js")}.
   */
  async listBuckets(options: ListBucketsOptions = {}): Promise<Page<Bucket>> {
    const payload = { ...listPayload(options, "name"), includeInternal: options.includeInternal ?? false };
    return toPage(await this.call("list-buckets", payload), "buckets", toBucket);
  }

  /**
   * How many buckets there are, optionally only those whose name matches.
   *
   * The total of a one-row {@link listBuckets}, which is how `euclid-cli esm get-bucket-count`
   * answers it too - the server has no count action for buckets, and a listing's total is counted
   * under the same filter as its page.
   */
  async countBuckets(options: CountBucketsOptions = {}): Promise<number> {
    return (await this.listBuckets({ ...options, pageSize: 1 })).total;
  }

  /**
   * One bucket, by name or by ERN.
   *
   * What comes back is exactly what {@link listBuckets} describes each of its own with - the ERN,
   * the account and namespace, the size and object count, encryption, tags and timestamps - so this
   * is the single-bucket form of a listing rather than another view of one.
   *
   * A value starting with `ern:` is taken as an ERN and names one bucket in the installation;
   * anything else is a name and is resolved in the session's own account and namespace, the way
   * {@link getBucketErn} resolves one. A bucket that exists only in another namespace is a 404 when
   * asked for by name.
   */
  async getBucket(nameOrErn: string): Promise<Bucket> {
    const payload = nameOrErn.startsWith("ern:") ? { ern: nameOrErn } : { name: nameOrErn };
    return toBucket((await this.call("get-bucket", payload)).bucket);
  }

  /** The ERN of the bucket of this name, in the session's account and namespace. */
  async getBucketErn(name: string): Promise<string> {
    return this.textOf("get-bucket-ern", { name }, "ern");
  }

  /**
   * Whether a bucket exists.
   *
   * Three answers, not two. `true` and `false` are the ones a caller expects; the third is a
   * {@link EuclidServiceError}, and it is the one that matters. An expired session, an unreachable
   * gateway or a refused permission is not the same as "not there", and resolving to `false` for
   * them would have callers deleting and recreating things over an outage. Only HTTP 404 - the
   * answer that actually says it is absent - becomes `false`; everything else rejects.
   *
   * Asks about the bucket, not about anything in it: an empty bucket exists.
   *
   * @param name name of the bucket, resolved in the session's account and namespace.
   */
  async existsBucket(name: string): Promise<boolean> {
    try {
      await this.getBucketErn(name);
    } catch (error) {
      if (error instanceof EuclidServiceError && error.status === 404) {
        return false;
      }
      throw error;
    }
    return true;
  }

  /** How many bytes a bucket holds. */
  async getBucketSize(ern: string): Promise<number> {
    return this.numberOf("get-bucket-size", { ern }, "size");
  }

  /**
   * Renames a bucket, and with it everything that named the old one.
   *
   * The objects and subscriptions in ESM, and outside it the applications, grants and API gateway
   * upload routes that named it by ERN - the result says how many of each. The ERN changes too, and
   * nothing answers to the old one afterwards, so the one in the result is what later calls have to
   * use.
   *
   * Refused with HTTP 409 when a bucket of the new name already exists, and when the bucket is
   * declared by an application's `euclid/` folder: EAP finds it there by name, so renamed here the
   * next apply would create the old one again, empty. It is renamed in the folder instead.
   *
   * A rename whose references could not all be moved is answered with HTTP 500 although the bucket
   * itself *was* renamed - the message says so, and running it again finds nothing left under the old
   * name in ESM.
   */
  async renameBucket(ern: string, newName: string): Promise<RenameBucketResult> {
    return toRenameBucketResult(await this.call("rename-bucket", { ern, newName }));
  }

  /**
   * A new bucket configured like an existing one, and its objects copied into it.
   *
   * The bucket is created at once, beside the source in its namespace, with the source's encryption
   * key, versioning, lifecycle rules, priority, tags and internal flag; the objects follow in the
   * background, as a job any instance can resume - so the answer is HTTP 202 and a `jobId` for
   * {@link getCopyJob}. The target's own counters move as the copy goes, so {@link getBucketSize} on
   * it shows progress too. Two things are deliberately not carried over: a stopped source makes a
   * started copy, since a copy that started out stopped would hold every event it raised until
   * somebody noticed; and the tag saying which application declared the source, since the copy is the
   * caller's.
   *
   * What is copied is what the source holds now, not how it came to hold it: no versions, and no
   * archived objects - those are skipped rather than restored, and counted as skipped. A key already in
   * the target is never overwritten. Where both buckets' files are on one file system an object costs
   * no bytes, being a hard link to the source's file.
   *
   * Refused with HTTP 409 when a bucket of the new name already exists in the source's namespace, and
   * when the source is encrypted under a key that can no longer encrypt - the copy could be created,
   * but nothing could ever be written into it.
   *
   * @param ern the bucket to copy.
   * @param newName the new bucket's name, in the source's account and namespace.
   */
  async copyBucket(ern: string, newName: string, options: CopyBucketOptions = {}): Promise<CopyBucketResult> {
    return toCopyBucketResult(await this.call("copy-bucket", { ern, newName, notify: options.notify ?? false }));
  }

  /**
   * How a bucket copy is getting on, or how it went - for a week after it finished.
   *
   * A job whose target is in another account, or which this caller may not see, is HTTP 404 like one
   * that does not exist: a job id is not a credential.
   */
  async getCopyJob(jobId: string): Promise<CopyJob> {
    return toCopyJob(await this.call("get-copy-job", { jobId }));
  }

  /**
   * Marks a bucket as euclid's own plumbing, or stops doing so.
   *
   * Separate from creating one because the bucket this exists for usually predates anybody thinking
   * about it, and reversible for the same reason: a flag that can only be set is one nobody dares set.
   */
  async setBucketInternal(ern: string, internal = true): Promise<SetBucketInternalResult> {
    return toSetBucketInternalResult(await this.call("set-bucket-internal", { ern, internal }));
  }

  /**
   * Sets the priority the notifications this bucket sends are given.
   *
   * The bucket does nothing with it. A bucket is not consumed from and has no queue of its own, so there
   * is nothing here for a priority to mean - it exists to be handed on, to the messages a subscription of
   * this bucket turns an object event into. "Everything that lands in this bucket is urgent" is the
   * statement it makes, and the queue on the other side of the subscription is where that statement
   * finally has an effect.
   *
   * **Which priority wins.** Four statements can be in play about one message, least specific first: the
   * target queue's own default, this, the priority in the object's own system attributes, and a priority a
   * message already had when a topic passed it on. The object's beats the bucket's because it is the
   * narrower claim - which is what lets a bucket set a floor without taking away the ability to say more
   * about a particular object.
   *
   * **Empty is not MEDIUM.** An empty `priority` clears it, and is the only way back to letting the queue
   * decide. A bucket that says nothing leaves a queue created with `LOW` delivering at `LOW`, where a
   * bucket saying `MEDIUM` would override it. Sent even when empty, unlike {@link createBucket}, because
   * here it is an instruction rather than an omission.
   *
   * @param ern the bucket, by name or by ERN.
   * @param priority `"LOW"`, `"MEDIUM"` or `"HIGH"`, or empty to clear it. Case is not significant;
   *   anything else is refused rather than ignored.
   */
  async setBucketPriority(ern: string, priority = ""): Promise<SetBucketPriorityResult> {
    return toSetBucketPriorityResult(await this.call("set-bucket-priority", { ern, priority }));
  }

  /**
   * Deletes a bucket's objects, leaving the bucket itself in place.
   *
   * A prefix narrows it to the keys that start with that; an empty one purges everything.
   *
   * `background` is what a bucket of any size wants: emptying one can take minutes, and holding a request
   * open for all of it is a request that times out while the removal carries on invisibly behind it. The
   * server then answers as soon as it has written the work down, and the result's `count` is what the
   * bucket held rather than what has gone.
   *
   * Written down is the point: the job survives the instance that took it on being stopped - which the
   * autoscaler does to an instance it sees no requests on - and another picks it up and carries on.
   */
  async purgeBucket(ern: string, prefix = "", background = false): Promise<PurgeBucketResult> {
    return toPurgeBucketResult(await this.call("purge-bucket", { ern, prefix, async: background }));
  }

  /**
   * Encrypts every object written to this bucket from now on, under an EKM key.
   *
   * What it does not do is touch the objects already there: their bytes stay as they were stored, each
   * one records the key it is under, and the result says how many such objects there are.
   * Re-encrypting them is a decision for whoever owns the data.
   *
   * A named key has to exist and be usable for encryption. An unnamed one is created here as AES-256
   * and belongs to EKM from that moment on - which means deleting it there is what makes this
   * bucket's objects unrecoverable.
   */
  async enableEncryption(bucketErn: string, keyId = ""): Promise<EnableEncryptionResult> {
    return toEnableEncryptionResult(await this.call("enable-encryption", { bucketErn, keyId }));
  }

  /**
   * Stops encrypting new objects written to a bucket.
   *
   * The mirror image of {@link enableEncryption} in one respect and no other: it says what happens to
   * the next upload, and it is not an undo. Nothing already stored is decrypted or rewritten, and the
   * key is left alone rather than revoked - those objects are still under it.
   */
  async disableEncryption(bucketErn: string): Promise<DisableEncryptionResult> {
    return toDisableEncryptionResult(await this.call("disable-encryption", { bucketErn }));
  }

  /** Tags a bucket. A key that is already tagged keeps its value - {@link setBucketTag} overwrites. */
  async addBucketTag(bucketErn: string, key: string, value: string): Promise<void> {
    await this.call("add-bucket-tag", { ern: bucketErn, key, value });
  }

  /** Tags a bucket, overwriting any value the key already had. */
  async setBucketTag(bucketErn: string, key: string, value: string): Promise<void> {
    await this.call("set-bucket-tag", { ern: bucketErn, key, value });
  }

  /** Removes a tag from a bucket. */
  async deleteBucketTag(bucketErn: string, key: string): Promise<void> {
    await this.call("delete-bucket-tag", { ern: bucketErn, key });
  }

  // -- objects ---------------------------------------------------------------------------------

  /**
   * One page of a bucket's objects, and how many it holds in total.
   *
   * Keys are opaque strings, so a bucket only has "directories" in the sense that keys share a prefix;
   * the markers for them are left out unless `includeDirectories` asks for them.
   *
   * Two different questions, and `delimiter` is which one is asked. Without it `prefix` is matched
   * against every key and the answer is the whole subtree. With {@link DELIMITER} it names one level:
   * the answer is the keys at that level, and what is below it comes back as `commonPrefixes` rather
   * than as the keys inside. A level is a path, so it then has to end in `/` (or be empty, for the
   * top), and `matchType` has to stay `PREFIX`.
   *
   * `matchType` says how `prefix` is matched against the key - see {@link import("../match.js")}. An
   * expression starting with `^` and a literal is narrowed by the key index; any other looks at every
   * key in the bucket, which is slow on a large one. `total` counts the matching keys.
   *
   * @throws {RangeError} for a delimiter other than `/`, a level not ending in it, or a level combined
   *   with a match type - all three of which the server refuses too, and a refusal is cheaper here.
   */
  async listObjects(bucketErn: string, options: ListObjectsOptions = {}): Promise<ObjectListing> {
    const delimiter = options.delimiter ?? "";
    if (delimiter) {
      if (delimiter !== DELIMITER) {
        throw new RangeError(`delimiter must be "${DELIMITER}" - the separator a key's parent path is cut at`);
      }
      if (options.prefix && !options.prefix.endsWith(DELIMITER)) {
        throw new RangeError(`with a delimiter, prefix names a level and must end in "${DELIMITER}"`);
      }
      if ((options.matchType ?? PREFIX) !== PREFIX) {
        throw new RangeError("a level is a path, not a search: matchType must be PREFIX with a delimiter");
      }
    }
    const payload: Record<string, unknown> = {
      bucketErn,
      ...listPayload(options, "name"),
      includeDirectories: options.includeDirectories ?? false,
    };
    // Left out unless asked for, so a subtree listing is the request an older server understood.
    if (delimiter) payload["delimiter"] = delimiter;
    return toObjectListing(await this.call("list-objects", payload));
  }

  /**
   * The bucket's stored object count, without counting.
   *
   * That figure is a running total, moved as objects are written and removed rather than counted on
   * demand, so this costs one document read whatever the bucket holds. It is always the whole
   * bucket, and only as current as the last time euclid's monitoring module recomputed it. Use
   * {@link countObjects} when the answer has to be exact, or has to be about part of a bucket.
   *
   * This took a `prefix` until euclid 1.0.73 and the server ignored it, answering the whole
   * bucket's figure regardless. The parameter is gone rather than fixed, because the stored total
   * is a property of the bucket and there is no per-prefix one to read.
   */
  async getObjectCount(bucketErn: string): Promise<number> {
    return this.numberOf("get-object-count", { ern: bucketErn }, "count");
  }

  /**
   * Counts a bucket's objects, optionally only those whose key matches.
   *
   * With a `prefix` this runs a query, so the figure is right at the moment of asking and costs what
   * counting those objects costs - a regular expression that cannot use the key index looks at every
   * key in the bucket. Without one it is the whole bucket, and the server answers from the bucket's
   * own running totals instead of counting: one document read rather than seconds on a bucket of
   * millions. Those totals are moved by every write and recounted on a schedule, so they are exact in
   * practice.
   *
   * `matchType` says how `prefix` is matched - see {@link import("../match.js")}; it is literal
   * unless `REGEX`, so `a.b` does not count `aXb`. Unlike {@link getObjectCount},
   * `includeDirectories` counts the zero-byte markers that stand for "directories" here too.
   */
  async countObjects(bucketErn: string, options: CountObjectsOptions = {}): Promise<number> {
    return (await this.countObjectsDetailed(bucketErn, options)).count;
  }

  /**
   * The same count, with where the figure came from.
   *
   * `source` is `counter` when the answer is the bucket's own running total and `count` when the
   * objects were actually counted - one read against a scan. Only a count of the whole bucket can use
   * the counter, so narrowing by a prefix, a match type or the directory markers is what makes this
   * the expensive kind, and this is how a caller can tell which it just paid for.
   */
  async countObjectsDetailed(bucketErn: string, options: CountObjectsOptions = {}): Promise<ObjectCount> {
    return toObjectCount(
      await this.call(
        "count-objects",
        withMatch(
          {
            ern: bucketErn,
            prefix: options.prefix ?? "",
            includeDirectories: options.includeDirectories ?? false,
          },
          options.matchType,
        ),
      ),
    );
  }

  /**
   * Deletes one object, by its own ERN.
   *
   * `versionId` deletes **only that version** of the key, leaving the others - which is how a version
   * kept by {@link setBucketVersioning} is removed, since nothing else ever removes one. Without it the
   * key goes, versions and all.
   */
  async deleteObject(ern: string, versionId = ""): Promise<DeleteVersionResult> {
    const payload: Record<string, unknown> = { ern };
    // Left out unless named: an empty version on the wire would read as "this version", and the
    // server would look for one with no id.
    if (versionId) payload["versionId"] = versionId;
    return toDeleteVersionResult(await this.call("delete-object", payload));
  }

  /**
   * Deletes several named objects from a bucket in one call.
   *
   * A key that names no object is not an error, so the result reports both how many keys were asked
   * for and how many objects went. Deleting everything under a prefix is {@link purgeBucket} rather
   * than a variant of this - the server refuses keys and a prefix in the same request, since answering
   * both would delete more than either.
   *
   * `background` has the server answer as soon as it has taken the work on rather than when it has
   * finished, in which case the count is what it took on.
   */
  async deleteObjects(bucketErn: string, keys: readonly string[], background = false): Promise<DeleteObjectsResult> {
    const payload = { ern: bucketErn, keys: [...keys], async: background };
    return toDeleteObjectsResult(await this.call("delete-objects", payload));
  }

  /**
   * Copies an object, leaving the source in place.
   *
   * The copy gets its own bytes on disk and its own ERN, so the two are independent from here on. Both
   * ends are permission-checked, and an existing object at the target is refused with HTTP 409 rather
   * than silently replaced.
   */
  async copyObject(
    sourceBucketErn: string,
    sourceKey: string,
    targetBucketErn: string,
    targetKey: string,
  ): Promise<EsmObject> {
    return this.#transferObject("copy-object", sourceBucketErn, sourceKey, targetBucketErn, targetKey);
  }

  /**
   * Moves an object to another bucket or key, removing the source.
   *
   * The bytes are not copied - the same file answers to a different key from now on - so this costs
   * the same whatever the object's size. Refuses an existing target exactly as {@link copyObject} does.
   */
  async moveObject(
    sourceBucketErn: string,
    sourceKey: string,
    targetBucketErn: string,
    targetKey: string,
  ): Promise<EsmObject> {
    return this.#transferObject("move-object", sourceBucketErn, sourceKey, targetBucketErn, targetKey);
  }

  /**
   * Renames an object within its bucket - a {@link moveObject} that cannot leave it, which is the
   * whole difference between the two.
   */
  async renameObject(bucketErn: string, key: string, newKey: string): Promise<EsmObject> {
    return toEsmObject(await this.call("rename-object", { bucketErn, key, newKey }));
  }

  /**
   * Re-announces objects already in a bucket, so a listener that missed their creation events hears
   * about them now.
   *
   * Nothing about the objects changes - not a byte, not their modified time. "Touch" here means what
   * it does to listeners, not what it does to storage: a timestamp is something consumers compare
   * against, and moving it would make this destructive in exactly the way it is trying not to be.
   *
   * `background` is what a bucket of any size wants: the announcement is per object, and holding a
   * request open for all of them is a request that times out.
   */
  async touchObject(bucketErn: string, options: TouchObjectOptions = {}): Promise<TouchObjectResult> {
    const payload = { ern: bucketErn, prefix: options.prefix ?? "", async: options.background ?? false };
    return toTouchObjectResult(await this.call("touch-object", payload));
  }

  /**
   * How many bytes one object holds, without fetching it - by its ERN, or by its bucket (name or ERN)
   * and key.
   *
   * An object whose upload has not completed is refused with HTTP 409 rather than answered: it has no
   * final size yet.
   */
  async getObjectSize(object: ObjectRef): Promise<number> {
    return this.numberOf("get-object-size", objectPayload(object), "size");
  }

  /**
   * Whether an object exists, by bucket and key.
   *
   * The same three answers as {@link existsBucket}: `true`, `false`, or a {@link EuclidServiceError}
   * when the question could not be answered. A bucket that is not there is that third answer rather
   * than `false` - "no" about a mistyped bucket name would send a caller on to upload, or to report a
   * file missing, on the strength of it. So the bucket is looked up first, which is what
   * `euclid-cli esm exists-object` does too.
   *
   * The key is matched exactly. An object still being uploaded counts as not there: it has no bytes
   * anybody can read yet, which is what a caller asking is almost always about.
   *
   * @param bucket the bucket's name or ERN.
   * @throws {EuclidServiceError} if the question could not be answered - including HTTP 404 for the
   *   bucket.
   */
  async existsObject(bucket: string, key: string): Promise<boolean> {
    await this.getBucket(bucket);
    try {
      await this.getObjectSize({ bucketErn: bucket, key });
    } catch (error) {
      // 409: the record is there, the upload is not finished.
      if (error instanceof EuclidServiceError && (error.status === 404 || error.status === 409)) {
        return false;
      }
      throw error;
    }
    return true;
  }

  // -- archiving -------------------------------------------------------------------------------

  /**
   * Moves one object's bytes into an archive, leaving the object itself in place.
   *
   * The object stays listed, keeps its key, its size and its attributes, and answers every call about it
   * except a read of its bytes: {@link getObject} and {@link downloadFile} need it restored first. What
   * changes is where the bytes are - one archive file per month, rather than a file of their own.
   *
   * No rule is needed. This is what an operator does to something they know is not wanted online, where
   * {@link setBucketLifecycle} is what a bucket does on its own.
   *
   * Idempotent: an object already archived is answered as it stands. Refused with HTTP 409 for an upload
   * that has not finished, for a directory marker, and for an object of one of euclid's own buckets -
   * those are read straight off the disk by the modules that use them, which know nothing of an archive.
   */
  async archiveObject(object: ObjectRef): Promise<ObjectLifecycle> {
    return toObjectLifecycle(await this.call("archive-object", objectPayload(object)));
  }

  /**
   * Brings an archived object's bytes back online, for a while.
   *
   * A restore is a grace period rather than a state: `restoredUntil` says when the object goes back to
   * being archived, and the archive it came out of stays named until then, because the bytes are still in
   * it. Idempotent, as {@link archiveObject} is.
   *
   * @param days how long to keep it online, 1 to 36500. Left out, the covering lifecycle rule's
   *   `restoreDays` decides - which is what a bucket with rules means by a restore.
   */
  async restoreObject(object: ObjectRef, days?: number): Promise<ObjectLifecycle> {
    const payload = objectPayload(object);
    // Left out rather than sent as zero: zero is what says "use the rule's own period", and a bucket
    // with no covering rule would be given a restore of no days at all.
    if (days !== undefined) payload["days"] = days;
    return toObjectLifecycle(await this.call("restore-object", payload));
  }

  /**
   * The lifecycle rules a bucket archives by, as they now stand.
   *
   * An empty list is a bucket that archives nothing on its own, which is every bucket until somebody
   * says otherwise.
   */
  async getBucketLifecycle(bucketErn: string): Promise<BucketLifecycle> {
    return toBucketLifecycle(await this.call("get-bucket-lifecycle", { ern: bucketErn }));
  }

  /**
   * Replaces a bucket's lifecycle rules - all of them, not one.
   *
   * Validated as a whole, so a bucket never ends up holding half of a set: a rule with no id, a period
   * outside 1 to 36500 days, or two rules sharing an id refuses the request and changes nothing.
   *
   * Rules decide what to archive, not what to bring back. Objects already archived stay archived
   * whatever is set here, and {@link restoreObject} is the only thing that returns one.
   *
   * Refused with HTTP 409 for one of euclid's own buckets - application artifacts and infrastructure
   * declarations are read straight off the disk by the modules that use them.
   */
  async setBucketLifecycle(bucketErn: string, rules: readonly LifecycleRuleInput[]): Promise<BucketLifecycle> {
    const payload = {
      ern: bucketErn,
      rules: rules.map((rule) => ({
        id: rule.id,
        prefix: rule.prefix ?? "",
        archiveAfterDays: rule.archiveAfterDays,
        restoreDays: rule.restoreDays,
        // Sent either way, since the server reads an absent flag as enabled and a caller passing false
        // means it.
        enabled: rule.enabled ?? true,
      })),
    };
    return toBucketLifecycle(await this.call("set-bucket-lifecycle", payload));
  }

  /**
   * Removes every lifecycle rule from a bucket, so it archives nothing on its own from here on.
   *
   * Not a restore: what is already archived stays where it is, and {@link restoreObject} is what brings
   * one back.
   */
  async deleteBucketLifecycle(bucketErn: string): Promise<BucketLifecycle> {
    return toBucketLifecycle(await this.call("delete-bucket-lifecycle", { ern: bucketErn }));
  }

  // -- holding a bucket's events ---------------------------------------------------------------

  /**
   * Keeps the object an upload replaces, instead of overwriting it.
   *
   * With versioning on, an upload over an existing key becomes the current object and the one it
   * replaces is kept as a non-current version: its file stays on disk and its row moves to the version
   * collection, where {@link listObjectVersions} finds it. Off - which is how every bucket starts - an
   * upload replaces the object and its file, as it always has.
   *
   * **An upload of bytes the key already holds is ignored**, which is the part worth knowing before
   * turning this on: nothing is written, no event is published, and the upload answers with
   * `unchanged: true` and the version that already held them. Compared by MD5, so a re-upload of an
   * identical file costs the transfer and nothing else - and a subscriber does not see an event for an
   * object that did not change.
   *
   * Turning it off keeps the versions already made; it only stops new ones. Nothing here deletes a
   * version - {@link deleteObject} with a `versionId` does.
   *
   * `maxVersions` caps how many non-current versions a key keeps, **0 meaning all of them**. It is
   * counted per key and does not count the current object, so 3 keeps the object and the three versions
   * before it, and it is applied when an upload makes a new version: the oldest beyond the limit go,
   * row and file. Lowering it therefore takes effect for each key the next time *that key* is written
   * rather than pruning the bucket at once - a bucket left untouched keeps what it already has.
   *
   * **Each setting is left alone unless it is named.** Turning versioning on or off and capping how
   * many versions are kept cost very different amounts of disk, and are changes somebody may well mean
   * one at a time, so a request that sets only the limit leaves versioning as it stands and the other
   * way round. Naming neither is refused rather than being a call that does nothing.
   *
   * @param bucketErn the bucket, by name or by ERN
   * @param versioning `true` or `false` for the old form, or `{ enabled, maxVersions }` to set either
   *   or both
   */
  async setBucketVersioning(
    bucketErn: string,
    versioning: BucketVersioningOptions | boolean,
  ): Promise<BucketVersioningResult> {
    // A bare boolean is the older form of this call, which took `enabled` on its own. Kept working
    // rather than renamed, since what it meant has not changed.
    const settings = typeof versioning === "boolean" ? { enabled: versioning } : versioning;
    if (settings.enabled === undefined && settings.maxVersions === undefined) {
      throw new Error("name enabled, maxVersions, or both");
    }

    const payload: Record<string, unknown> = { ern: bucketErn };
    // Each one sent only when named, because that is how the server is told to leave the other as it
    // is - and false and 0 are both values here rather than omissions.
    if (settings.enabled !== undefined) payload["enabled"] = settings.enabled;
    if (settings.maxVersions !== undefined) payload["maxVersions"] = settings.maxVersions;
    return toBucketVersioningResult(await this.call("set-bucket-versioning", payload));
  }

  /**
   * Every version of one key, with the current object among them.
   *
   * `latest` marks the current one. The rest are what uploads replaced, newest first, each with the
   * size and checksum it had - which is what makes this the way back to a file somebody overwrote.
   *
   * Answers for a key in a bucket that never kept versions too: one version, marked latest. A key that
   * has neither a current object nor any version is HTTP 404.
   */
  async listObjectVersions(bucketErn: string, key: string): Promise<ObjectVersions> {
    return toObjectVersions(await this.call("list-object-versions", { bucketErn, key }));
  }

  /**
   * Holds a bucket's event notifications instead of delivering them.
   *
   * The objects are untouched: what stops is the messages a subscription would have sent, and they are
   * kept rather than dropped - `held` says how many are waiting. This is what a subscriber being
   * redeployed asks for, and the bucket goes on accepting uploads throughout.
   *
   * Idempotent: stopping a stopped bucket changes nothing and says so.
   */
  async stopBucket(bucketErn: string): Promise<BucketStateResult> {
    return toBucketStateResult(await this.call("stop-bucket", { ern: bucketErn }));
  }

  /**
   * Delivers a stopped bucket's events again, and lets go of everything it held.
   *
   * `released` is how many went. Starting a bucket that was never stopped releases nothing and is not an
   * error, which is what makes this safe to call when the state is not known.
   */
  async startBucket(bucketErn: string): Promise<BucketStateResult> {
    return toBucketStateResult(await this.call("start-bucket", { ern: bucketErn }));
  }

  /**
   * Checks a page of a bucket's objects against the files behind them.
   *
   * What it finds is the one failure a listing cannot show: a record whose file is missing, or whose file
   * is not the size the record says. An upload in progress, an archived object and a directory marker are
   * *skipped* rather than reported - the first has no final file yet and the second's bytes are in a zip.
   *
   * Paged by key rather than by index, because a bucket being written to while it is checked would
   * otherwise skip or repeat objects: pass the previous answer's `nextKey` as `afterKey`, and stop when
   * it comes back empty.
   *
   * What to do with an object reported here is to delete it and have it sent again - the bytes are
   * gone. `deleteKinds` does that as the page comes in, through {@link deleteObject} one object at a
   * time, so the bucket's counters, its versions and the delete event are what any other delete gives.
   * Each problem of a kind asked for then says whether it was `deleted`; one the server refused is
   * recorded on it as `deleteError` rather than thrown, so one refusal does not stop a walk of the
   * bucket.
   *
   * @param bucketErn the bucket to check
   * @param options where to carry on from, how many objects to take - 1 to 100000, default 10000 -
   *   and which problems to delete
   * @throws {RangeError} for an unknown kind in `deleteKinds` - a misspelt one would match nothing,
   *   and a walk of hours would end having deleted none of what it was meant to.
   */
  async verifyObjects(bucketErn: string, options: VerifyObjectsOptions = {}): Promise<VerifyObjectsResult> {
    const kinds = new Set(options.deleteKinds ?? []);
    const unknown = [...kinds].filter((kind) => !PROBLEM_KINDS.includes(kind));
    if (unknown.length > 0) {
      throw new RangeError(`unknown problem kinds ${unknown.join(", ")}; known: ${PROBLEM_KINDS.join(", ")}`);
    }
    const payload: Record<string, unknown> = { bucketErn };
    if (options.afterKey) payload["afterKey"] = options.afterKey;
    if (options.limit !== undefined) payload["limit"] = options.limit;
    const result = toVerifyObjectsResult(await this.call("verify-objects", payload));
    for (const problem of result.problems) {
      if (!kinds.has(problem.problem)) continue;
      try {
        await this.deleteObject(problem.ern);
        problem.deleted = true;
      } catch (error) {
        // Only the server's refusals are recorded; a lost connection is not something the next
        // object would fare better against.
        if (!(error instanceof EuclidServiceError)) throw error;
        problem.deleted = false;
        problem.deleteError = error.message;
      }
    }
    return result;
  }

  /** copy-object and move-object take the same request and differ only in whether the source survives. */
  async #transferObject(
    action: string,
    sourceBucketErn: string,
    sourceKey: string,
    targetBucketErn: string,
    targetKey: string,
  ): Promise<EsmObject> {
    return toEsmObject(await this.call(action, { sourceBucketErn, sourceKey, targetBucketErn, targetKey }));
  }

  // -- object attributes -----------------------------------------------------------------------

  /**
   * Adds a user-defined attribute to an object. One of that name already there keeps its value -
   * {@link setObjectAttribute} overwrites.
   *
   * The value is a {@link Variant}, or a plain value to be tagged as one - see
   * {@link import("../dto/com.js").variantOf}.
   */
  async addObjectAttribute(ern: string, name: string, value: VariantInput): Promise<ObjectAttribute> {
    return this.#objectAttribute("add-object-attribute", ern, name, value);
  }

  /** Sets a user-defined attribute on an object, overwriting any value it already had. */
  async setObjectAttribute(ern: string, name: string, value: VariantInput): Promise<ObjectAttribute> {
    return this.#objectAttribute("set-object-attribute", ern, name, value);
  }

  /** Every user-defined attribute of an object, keyed by name. */
  async listObjectAttributes(ern: string): Promise<Record<string, Variant>> {
    const response = await this.call("list-object-attributes", { ern });
    return toVariantMap(response["attributes"]);
  }

  /** Deletes one user-defined attribute from an object. */
  async deleteObjectAttribute(ern: string, name: string): Promise<void> {
    await this.call("delete-object-attribute", { ern, name });
  }

  async #objectAttribute(
    action: string,
    ern: string,
    name: string,
    value: VariantInput,
  ): Promise<ObjectAttribute> {
    return toObjectAttribute(
      await this.call(action, { ern, name, value: variantToJson(variantOf(value)) }),
    );
  }

  // -- subscriptions ---------------------------------------------------------------------------

  /**
   * Announces a bucket's object events to a queue or a topic from now on.
   *
   * What lands there is a {@link BucketEvent}, carried as the body of an ordinary message - see
   * {@link parseBucketEvent}. The filters are applied by the server as it publishes, so a subscription
   * only ever delivers what it asked for rather than the target receiving everything and discarding
   * most of it.
   *
   * Not idempotent: a second call registers a second subscription and the target then receives every
   * matching event twice, so a caller that may run twice checks {@link listSubscriptions} first.
   *
   * @param bucketErn bucket resource name
   * @param targetType {@link QUEUE} or {@link TOPIC}, which is also what decides how a bare target
   *   name is resolved.
   * @param targetErn target resource name
   * @param options call options
   */
  async subscribe(
    bucketErn: string,
    targetType: string,
    targetErn: string,
    options: SubscribeOptions = {},
  ): Promise<SubscribeResult> {
    return toSubscribeResult(
      await this.call("subscribe", {
        sourceErn: bucketErn,
        type: targetType,
        targetErn,
        eventTypes: [...(options.eventTypes ?? [])],
        prefix: options.prefix ?? "",
        directories: options.directories ?? false,
      }),
    );
  }

  /**
   * Removes a subscription, by the ERN {@link subscribe} answered with - not the bucket's, and not the
   * target's.
   */
  async unsubscribe(ern: string): Promise<void> {
    await this.call("unsubscribe", { ern });
  }

  /** Every subscription currently registered on a bucket. */
  async listSubscriptions(bucketErn: string): Promise<Subscription[]> {
    const response = await this.call("list-subscriptions", { bucketErn });
    const subscriptions = response["subscriptions"];
    return Array.isArray(subscriptions) ? subscriptions.map(toSubscription) : [];
  }

  // -- objects, in bytes -----------------------------------------------------------------------

  /**
   * Uploads an object in a single request, skipping the multipart sequence entirely.
   *
   * A string is stored as its UTF-8 bytes, which is what the object then is; anything that matters
   * about the encoding is the caller's to decide before calling this.
   *
   * Takes two attribute maps, which are not the same one - see {@link AttributeOptions}.
   */
  async putObject(
    bucketErn: string,
    key: string,
    data: Bytes,
    options: AttributeOptions = {},
  ): Promise<StoredObject> {
    const headers = {
      "x-euclid-bucket-ern": bucketErn,
      "x-euclid-key": key,
      ...attributeHeaders(options),
    };
    // Answers with JSON even though the request carried bytes: the same payload complete-upload
    // answers with, so a caller that needs the ERN does not have to take the multipart path.
    const response = await this.postBytes("put-object", data, headers);
    return toStoredObject(this.result("put-object", response));
  }

  /**
   * Downloads an object's bytes in a single request.
   *
   * The size limit is the server's to enforce rather than this client's: a download's size is not
   * known until the server is asked, unlike an upload's, so the caller declares how large a response
   * it is willing to take and an object at or above that comes back as HTTP 413.
   * {@link downloadFile} uses exactly that to decide whether an object needs the multipart path.
   */
  async getObject(bucketErn: string, key: string, maxInlineSize = DEFAULT_PART_SIZE, versionId = ""): Promise<Buffer> {
    const response = await this.#getObject(bucketErn, key, maxInlineSize, versionId);
    if (!response.ok) throw new EuclidServiceError(TARGET, "get-object", response.status, response.text);
    return response.content;
  }

  /**
   * Uploads a local file in parts, several at a time.
   *
   * The file is read a part at a time rather than into memory, and no more than `concurrency` parts
   * are ever in flight, so the memory this costs is bounded by the two together whatever the file's
   * size. An empty file is one empty part, so that the object exists.
   *
   * Attributes belong on the upload rather than added afterwards: completing an upload is finished off
   * in the background, and the object row written at the end carries what this call supplied - an
   * attribute added between here and there is overwritten and silently lost.
   *
   * @throws {EuclidServiceError} if a part or one of the calls bracketing them failed for good.
   * @throws {Error} if `partSize` is less than a byte, which the server rejects too.
   */
  async uploadFile(
    bucketErn: string,
    key: string,
    file: string,
    options: UploadOptions = {},
  ): Promise<StoredObject> {
    const partSize = options.partSize ?? DEFAULT_PART_SIZE;
    checkPartSize(partSize);
    const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);

    // Opened before anything is sent, so a path that is not there costs no round trip at all.
    const source = await open(file, "r");
    try {
      const { size } = await source.stat();

      // One part is not a multipart upload.
      //
      // Below the part size the file goes up whole, in a single put-object. create-upload,
      // upload-part and complete-upload are three round trips, and on the server an upload
      // directory, a part file, an assembly pass and a separate MD5 - none of which buys anything
      // when there is only ever going to be one part. An empty file takes this route too, and the
      // object it leaves is the same zero bytes at the key.
      //
      // Measured on a development installation before this existed: 0.94 parts per upload, so
      // essentially every one was single-part, and 793,614 objects written in an hour with every
      // one of them under a kilobyte.
      if (size < partSize) {
        return this.putObject(bucketErn, key, await readPart(source, 0, size), options);
      }

      const upload = await this.#createUpload(bucketErn, key, concurrency);
      const parts = Math.max(1, Math.ceil(size / partSize));
      await runBounded(parts, concurrency, async (index) => {
        const offset = index * partSize;
        const data = await readPart(source, offset, Math.min(partSize, Math.max(0, size - offset)));
        await this.#uploadPart(upload.uploadId, index + 1, data);
      });
      return this.#completeUpload(upload.uploadId, options);
    } finally {
      await source.close();
    }
  }

  /**
   * Downloads an object to a local file, fetching its parts several at a time.
   *
   * An object that fits in one part skips multipart entirely. Unlike an upload - whose source this
   * client has already stat'ed - a download's size is not known before asking, so the single-request
   * path is tried first and HTTP 413 is what says the object was too large for it.
   *
   * Missing parent directories are created. Answers with the number of bytes written.
   *
   * @throws {Error} if `partSize` is less than a byte, which the server rejects too.
   */
  async downloadFile(
    bucketErn: string,
    key: string,
    file: string,
    options: DownloadOptions = {},
  ): Promise<number> {
    const partSize = options.partSize ?? DEFAULT_PART_SIZE;
    checkPartSize(partSize);
    const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);

    const inline = await this.#getObject(bucketErn, key, partSize, options.versionId ?? "");
    if (inline.status !== PAYLOAD_TOO_LARGE) {
      if (!inline.ok) throw new EuclidServiceError(TARGET, "get-object", inline.status, inline.text);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, inline.content);
      return inline.content.length;
    }

    const download = await this.#createDownload(bucketErn, key, concurrency, options.versionId ?? "");
    await mkdir(dirname(file), { recursive: true });
    const sink = await open(file, "w");
    try {
      // Sized up front so that each part can be written at its own offset whatever order the parts
      // arrive in - the download's answer to uploadFile() reading its source in order while letting
      // the parts themselves complete out of order.
      await sink.truncate(download.size);
      const parts = Math.ceil(download.size / partSize);
      await runBounded(parts, concurrency, async (index) => {
        const part = await this.#downloadPart(download.downloadId, index + 1, partSize);
        if (part.length > 0) await sink.write(part, 0, part.length, index * partSize);
      });
    } finally {
      await sink.close();
    }
    await this.#completeDownload(download.downloadId);
    return download.size;
  }

  // -- monitoring ------------------------------------------------------------------------------

  /**
   * ESM's own metrics, as the server collects them. Answered unparsed - the shape belongs to the
   * monitoring module rather than to ESM.
   */
  async metrics(): Promise<Record<string, unknown>> {
    return this.call("get-metrics");
  }

  // -- the multipart sequence ------------------------------------------------------------------

  /**
   * Opens a multipart upload, declaring the concurrency it is about to use so that the gateway's
   * autoscaler can ramp storage instances toward it rather than discover the load.
   *
   * Retried on 5xx: the object row the server seeds is keyed on the bucket and key, so a second
   * attempt updates the same row, and the only cost of a repeat is the scratch directory the abandoned
   * upload ID left behind.
   */
  async #createUpload(bucketErn: string, key: string, concurrency: number): Promise<CreateUploadResult> {
    return toCreateUploadResult(
      await this.#callWithRetry("create-upload", { bucketErn, key }, concurrencyHeader(concurrency)),
    );
  }

  async #uploadPart(uploadId: string, number: number, data: Buffer): Promise<void> {
    await this.#withRetry("upload-part", () =>
      this.postBytes("upload-part", data, {
        "x-euclid-upload-id": uploadId,
        "x-euclid-part-number": String(number),
      }),
    );
  }

  /**
   * Assembles the parts into the object.
   *
   * The attributes ride on this request because the background pass that finishes the upload builds
   * the object row from what this call was given. Retried on 5xx like the create: failing here
   * discards every part already uploaded, and an upload the server did accept fails a retry with 404
   * rather than being assembled twice.
   */
  async #completeUpload(uploadId: string, options: AttributeOptions): Promise<StoredObject> {
    return toStoredObject(
      await this.#callWithRetry("complete-upload", { uploadId }, attributeHeaders(options)),
    );
  }

  /**
   * Throws away a multipart upload that will not be finished.
   *
   * Discards the parts staged under `uploadId` and - for a first upload - the object row that was
   * seeded for bytes which never arrived. A *re-upload*'s object row is left exactly as it is: that
   * row is the previous version of the object, still published and still readable, and not this
   * upload's to delete. {@link AbortUploadResult.objectRemoved} says which happened.
   *
   * {@link uploadFile} does not need this - it completes or it fails within one call. What needs it
   * is an upload nothing is driving any more: one whose client was killed, or one the API gateway
   * abandoned. The id comes from a log or from whatever started the upload, which is why this takes
   * one rather than being folded into the multipart helpers.
   *
   * An upload that has already completed answers 404, because there is no longer any such upload.
   */
  async abortUpload(uploadId: string): Promise<AbortUploadResult> {
    return toAbortUploadResult(await this.call("abort-upload", { uploadId }));
  }

  /**
   * Opens a multipart download, which stages the object and says how large it is.
   *
   * Retried on 5xx: the session it opens is scratch state keyed by a fresh download ID, so a retried
   * attempt starts a new one and the abandoned session is simply never used.
   */
  async #createDownload(bucketErn: string, key: string, concurrency: number, versionId = ""): Promise<CreateDownloadResult> {
    const payload: Record<string, unknown> = { bucketErn, key };
    if (versionId) payload["versionId"] = versionId;
    return toCreateDownloadResult(
      await this.#callWithRetry("create-download", payload, concurrencyHeader(concurrency)),
    );
  }

  async #downloadPart(downloadId: string, number: number, partSize: number): Promise<Buffer> {
    const response = await this.#withRetry("download-part", () =>
      this.postBytes("download-part", Buffer.alloc(0), {
        "x-euclid-download-id": downloadId,
        "x-euclid-part-number": String(number),
        "x-euclid-part-size": String(partSize),
      }),
    );
    return response.content;
  }

  /**
   * Releases the download's server-side scratch state. Retried on 5xx for the same reason completing
   * an upload is: failing here throws away every part already fetched.
   */
  async #completeDownload(downloadId: string): Promise<void> {
    await this.#callWithRetry("complete-download", { downloadId }, {});
  }

  /** The raw response, so a caller can tell an object that was too large from one that failed. */
  async #getObject(bucketErn: string, key: string, maxInlineSize: number, versionId = ""): Promise<Response> {
    const headers: Record<string, string> = {
      "x-euclid-bucket-ern": bucketErn,
      "x-euclid-key": key,
      "x-euclid-part-size": String(maxInlineSize),
    };
    // A header rather than a field, because this request carries bytes rather than a body - the same
    // reason the bucket and the key travel this way.
    if (versionId) headers["x-euclid-version-id"] = versionId;
    return this.postBytes("get-object", Buffer.alloc(0), headers);
  }

  // -- transport -------------------------------------------------------------------------------

  /**
   * One of the JSON actions bracketing a transfer, retried the way the parts between them are.
   *
   * They run once per transfer rather than once per part, but giving up on a transient failure in one
   * of them discards the whole file, which is what makes them worth the same treatment.
   */
  async #callWithRetry(
    action: string,
    payload: Record<string, unknown>,
    headers: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const response = await this.#withRetry(action, () => this.post(action, payload, headers));
    return this.result(action, response);
  }

  /**
   * Sends one step of a transfer, retrying while it looks transient.
   *
   * A 4xx means the request itself is wrong and a repeat would be answered identically, so only a 5xx
   * and a request that never got an answer are tried again. An error thrown here is the transport
   * failing rather than the server refusing - a refusal arrives as a status.
   */
  async #withRetry(action: string, send: () => Promise<Response>): Promise<Response> {
    for (let attempt = 1; ; attempt += 1) {
      const last = attempt === MAX_PART_ATTEMPTS;
      let response: Response | null = null;
      try {
        response = await send();
      } catch (error) {
        if (last) throw error;
      }
      if (response !== null && (response.status < 500 || last)) {
        if (!response.ok) throw new EuclidServiceError(TARGET, action, response.status, response.text);
        return response;
      }
      await delay(this.retryBaseDelayMs * attempt);
    }
  }

  /**
   * The byte-carrying actions, on this client's transfer timeout rather than the session's - a 5 MiB
   * part on a slow link is not an action that answers from a database.
   */
  protected override async postBytes(
    action: string,
    data: Bytes,
    headers: Record<string, string> = {},
    timeoutMs?: number,
  ): Promise<Response> {
    return super.postBytes(action, data, headers, timeoutMs ?? this.transferTimeoutMs ?? undefined);
  }
}

/**
 * The two attribute maps, as the headers that carry them.
 *
 * Headers rather than body fields because the actions that take them are the ones whose body is either
 * the object's bytes or nothing at all. An empty map is left out entirely, so a request that has
 * nothing to say about attributes says nothing.
 */
function attributeHeaders(options: AttributeOptions): Record<string, string> {
  const headers: Record<string, string> = {};
  if (options.attributes !== undefined && Object.keys(options.attributes).length > 0) {
    headers["x-euclid-attributes"] = JSON.stringify(variantMapToJson(options.attributes));
  }
  if (options.systemAttributes !== undefined && Object.keys(options.systemAttributes).length > 0) {
    headers["x-euclid-system-attributes"] = JSON.stringify(variantMapToJson(options.systemAttributes));
  }
  return headers;
}

/** What a transfer declares up front, so the gateway can ramp toward it rather than discover it. */
function concurrencyHeader(concurrency: number): Record<string, string> {
  return { "x-euclid-expected-concurrency": String(concurrency) };
}

/**
 * Refused here rather than on arrival: a part size of zero would otherwise upload a file as one empty
 * part and call it stored, which is a corrupt object rather than an error.
 */
function checkPartSize(partSize: number): void {
  if (!Number.isInteger(partSize) || partSize < 1) throw new Error("partSize must be at least 1 byte");
}

/**
 * One part of a file, read at its own offset.
 *
 * Positioned reads rather than a shared file position, so the parts can be read in whatever order the
 * pool gets to them. A short read is read again rather than treated as the end of the file: a read may
 * answer with fewer bytes than it was asked for, and a part shorter than it should be is a corrupt
 * object at the other end.
 */
async function readPart(source: FileHandle, offset: number, length: number): Promise<Buffer> {
  const part = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await source.read(part, filled, length - filled, offset + filled);
    if (bytesRead === 0) return part.subarray(0, filled);
    filled += bytesRead;
  }
  return part;
}

/**
 * Runs `task` for every index below `count`, no more than `concurrency` of them outstanding.
 *
 * Workers pull the next index as they finish one rather than the work being handed out in advance, so
 * a part that takes longer than the rest does not leave a worker idle - and the memory in flight is
 * bounded by the concurrency rather than by the number of parts.
 *
 * The first failure is what the caller sees, thrown after the pool has drained: a part still in flight
 * when another one failed is one the server is already writing, and abandoning it would not stop that.
 */
async function runBounded(
  count: number,
  concurrency: number,
  task: (index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  // An array rather than one slot, so that "has anything failed yet" stays readable from inside the
  // workers; only the first one is ever thrown.
  const failures: unknown[] = [];

  const worker = async (): Promise<void> => {
    while (failures.length === 0) {
      const index = next;
      next += 1;
      if (index >= count) return;
      try {
        await task(index);
      } catch (error) {
        failures.push(error);
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, count) }, worker));
  if (failures.length > 0) throw failures[0];
}

function delay(milliseconds: number): Promise<void> {
  return milliseconds > 0 ? new Promise((resolve) => setTimeout(resolve, milliseconds)) : Promise.resolve();
}

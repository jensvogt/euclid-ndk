/**
 * ENS - euclid's notification module: topics, published messages, and the subscriptions that deliver
 * them onward.
 *
 * One object, {@link EuclidEns}, built from a session that has already logged in:
 *
 * ```ts
 * const ens = session.ens();
 * const topic = await ens.createTopic("order-events");
 *
 * await ens.subscribe(topic.ern, await session.eqs().getQueueErn("orders"));
 * await ens.publishMessage(topic.ern, JSON.stringify({ order: 17 }));
 * ```
 *
 * The difference from EQS is what happens to a message once it is there. A queue holds a message until
 * a consumer takes it; a topic hands each message to every subscriber and keeps it as a record of having
 * done so. So there is no receive here, and no receipt handle: a subscriber consumes from its own queue,
 * which is where the message was delivered.
 *
 * Two things about a topic can be changed while it is in service. {@link EuclidEns.stopTopic} holds delivery
 * without refusing publishers - what arrives meanwhile is kept and fanned out when the topic is started
 * again - which is what a subscriber being redeployed asks for. And {@link EuclidEns.setTopicRetention} says
 * how long a published message is kept at all, since a topic is fanned out at publish time and nothing else
 * would ever remove it.
 */

import {
  QUEUE,
  toSubscribeResult,
  toSubscription,
  variantMapToJson,
  variantOf,
  variantToJson,
  type SubscribeResult,
  type Subscription,
  type VariantInput,
} from "../dto/com.js";
import { toPage, type Page } from "../dto/eam.js";
import {
  toCreateTopicResult,
  toTopic,
  toTopicMessage,
  toTopicMessageAttribute,
  toTopicMessageCount,
  toTopicMaxMessageLengthResult,
  toTopicMetadata,
  toTopicRetentionResult,
  toEmailDeliveries,
  toResendResult,
  toTopicDeleteAfterDeliveryResult,
  toTopicStateResult,
  toTopicUpdateMessageBodyResult,
  type CreateTopicResult,
  type Topic,
  type TopicMessage,
  type TopicMessageAttribute,
  type TopicMaxMessageLengthResult,
  type TopicMessageCount,
  type TopicMetadata,
  type TopicRetentionResult,
  type EmailDeliveries,
  type ResendResult,
  type TopicDeleteAfterDeliveryResult,
  type TopicStateResult,
  type TopicUpdateMessageBodyResult,
} from "../dto/ens.js";
import { EuclidServiceError } from "../errors.js";
import { listPayload, ModuleClient, pagePayload, type ListOptions, type PageOptions } from "./base.js";
import type { EuclidSession } from "./eam.js";

export const TARGET = "ens";

/**
 * What a topic delivers to, beyond a queue.
 *
 * {@link import("../dto/com.js").QUEUE} is the original and still the ordinary one. {@link BUCKET}
 * writes each message into an ESM bucket as an object, for a topic whose messages are a record rather
 * than work. {@link EMAIL} sends one, and is the one whose target is **not a euclid resource**: its
 * `targetErn` is an email address, checked against what the installation allows when the subscription
 * is made rather than at every send, so an address that could never be delivered to is refused once
 * instead of failing quietly forever.
 */
export const BUCKET = "ESM";
export const EMAIL = "EMAIL";

/** What a subscription's `status` reads as. */
export const SUBSCRIPTION_ACTIVE = "ACTIVE";
/** Nothing is delivered to the target, and nothing is kept for it either - see setSubscriptionStatus. */
export const SUBSCRIPTION_INACTIVE = "INACTIVE";

/** What an email delivery's `status` reads as. A send that succeeded is not kept. */
export const EMAIL_PENDING = "PENDING";
export const EMAIL_SENDING = "SENDING";
export const EMAIL_FAILED = "FAILED";

/** How many email records a listing answers with unless it asks for another number. */
export const DEFAULT_EMAIL_LIMIT = 100;

/** Which of a topic's email deliveries to list, and how many. */
export interface ListEmailsOptions {
  /** {@link EMAIL_PENDING}, {@link EMAIL_SENDING} or {@link EMAIL_FAILED}; all three when left out. */
  status?: string;
  /** 1 to 1000; the server clamps anything outside that rather than refusing it. */
  limit?: number;
}

/** The largest message a topic accepts, in bytes, unless it is given a limit of its own. */
export const DEFAULT_MAX_MESSAGE_LENGTH = 1024 * 1024;

/** What a topic's `status` reads as: delivering what is published to it... */
export const TOPIC_RUNNING = "RUNNING";
/** ...or holding it until somebody starts the topic again. */
export const TOPIC_STOPPED = "STOPPED";

/**
 * The retention period that means "whatever the installation says", rather than a number of seconds of this
 * topic's own - see {@link EuclidEns.setTopicRetention}.
 */
export const INSTALLATION_RETENTION = 0;

/**
 * The retention period that keeps every message published to the topic.
 *
 * Not a very large number of seconds: the server stores such a message with no expiry at all, which is what
 * its TTL index ignores, so nothing is ever going to remove it. The topic then grows without limit and only
 * {@link EuclidEns.purgeTopic} empties it - see {@link EuclidEns.setTopicRetention}.
 */
export const RETENTION_FOREVER = -1;

/** What a published message carries besides its body. */
export interface PublishMessageOptions {
  /** The publisher's own attributes, which travel onto the queues the message is delivered to. */
  attributes?: Record<string, VariantInput>;
  /** `LOW`, `MEDIUM` or `HIGH`; left empty, the topic's own default applies. */
  priority?: string;
}

/** Which topics a blanket purge applies to. The account and region default to the session's own. */
export interface PurgeAllTopicsOptions {
  region?: string;
  accountId?: string;
  /**
   * The namespace to narrow it to, which defaults to the session's own. Name
   * {@link import("../dto/com.js").EVERY_NAMESPACE} to purge every namespace of the account instead - an
   * empty string is a value here rather than "unspecified", since it is what the server reads as "all".
   */
  namespace?: string;
}

/**
 * ENS's operations, on the credentials of the session that created it.
 *
 * Built by {@link EuclidSession.ens} rather than directly, so that it shares that session's identity,
 * namespace and connection settings - and follows them as they change.
 */
export class EuclidEns extends ModuleClient {
  constructor(session: EuclidSession) {
    super(session, { target: TARGET });
  }

  // -- topics ----------------------------------------------------------------------------------

  /**
   * Creates a topic, and answers with the ERN everything else names it by.
   *
   * `maxMessageLength` is changeable afterwards with {@link setTopicMaxMessageLength}, and is what a publish
   * is measured against.
   */
  async createTopic(name: string, maxMessageLength = DEFAULT_MAX_MESSAGE_LENGTH): Promise<CreateTopicResult> {
    return toCreateTopicResult(await this.call("create-topic", { name, maxMessageLength }));
  }

  /** Deletes a topic, its messages and its subscriptions. */
  async deleteTopic(ern: string): Promise<void> {
    await this.call("delete-topic", { ern });
  }

  /**
   * One page of topics, and how many exist in total. `prefix` is read as `matchType` says - see
   * {@link import("../match.js")}.
   */
  async listTopics(options: ListOptions = {}): Promise<Page<Topic>> {
    return toPage(await this.call("list-topics", listPayload(options, "name")), "topics", toTopic);
  }

  /**
   * How many topics there are, optionally only those whose name matches.
   *
   * The total of a one-row {@link listTopics}, which is how `euclid-cli ens get-topic-count` answers it
   * too: there is no counting action of its own.
   */
  async countTopics(options: Omit<ListOptions, keyof PageOptions> = {}): Promise<number> {
    return (await this.listTopics({ ...options, pageSize: 1, pageIndex: 0 })).total;
  }

  /** The ERN of the topic of this name, in the session's account and namespace. */
  /**
   * One topic, by name or by ERN.
   *
   * What comes back is exactly what {@link listTopics} describes each of its own with - the ERN,
   * the owner, retention, tags, how much it holds and what has been published through it - so this
   * is the single-topic form of a listing rather than another view of one.
   *
   * A value starting with `ern:` is taken as an ERN and names one topic in the installation;
   * anything else is a name and is resolved in the session's own account and namespace, the way
   * {@link getTopicErn} resolves one.
   */
  async getTopic(nameOrErn: string): Promise<Topic> {
    const payload = nameOrErn.startsWith("ern:") ? { ern: nameOrErn } : { name: nameOrErn };
    return toTopic((await this.call("get-topic", payload)).topic);
  }

  /** One published message, by its id. */
  async getMessage(messageId: string): Promise<TopicMessage> {
    return toTopicMessage((await this.call("get-message", { messageId })).message);
  }

  async getTopicErn(name: string): Promise<string> {
    return this.textOf("get-topic-ern", { name }, "ern");
  }

  /**
   * Whether a topic exists.
   *
   * Three answers, not two. `true` and `false` are the ones a caller expects; the third is a
   * {@link EuclidServiceError}, and it is the one that matters. An expired session, an unreachable
   * gateway or a refused permission is not the same as "not there", and resolving to `false` for
   * them would have callers deleting and recreating things over an outage. Only HTTP 404 - the
   * answer that actually says it is absent - becomes `false`; everything else rejects.
   *
   * @param name name of the topic, resolved in the session's account and namespace.
   */
  async existsTopic(name: string): Promise<boolean> {
    try {
      await this.getTopicErn(name);
    } catch (error) {
      if (error instanceof EuclidServiceError && error.status === 404) {
        return false;
      }
      throw error;
    }
    return true;
  }

  /**
   * Where a topic lives, how much has been published to it, and whether it is delivering.
   *
   * `held` is the useful half of a stopped topic: it says how much has piled up waiting for
   * {@link startTopic}, which is what decides whether starting it is a moment's work or a fan-out of a
   * fortnight's traffic.
   */
  async getTopicMetadata(ern: string): Promise<TopicMetadata> {
    return toTopicMetadata(await this.call("get-topic-metadata", { ern }));
  }

  /**
   * Stops a topic delivering, without stopping it accepting.
   *
   * A stopped topic still takes what is published to it and stores it - it simply does not fan it out. That
   * is the point: a subscriber being redeployed, or a downstream system taken down for the evening, is a
   * reason to hold delivery rather than to lose what arrives meanwhile. Those messages are kept and
   * delivered oldest first when {@link startTopic} runs.
   *
   * Nothing already delivered is affected: a message on a subscriber's queue belongs to that queue, and this
   * is about what happens next.
   */
  async stopTopic(ern: string): Promise<TopicStateResult> {
    return toTopicStateResult(await this.call("stop-topic", { ern }));
  }

  /**
   * Starts a topic delivering again, and hands its subscribers everything it held.
   *
   * The backlog goes out oldest first as part of this call, so a topic that collected a fortnight of traffic
   * is a fortnight of fan-out here - the result's `released` says how many messages went. The server works a
   * page at a time and marks each message as it goes, so a start that is interrupted has delivered a prefix
   * rather than nothing, and running it again picks up where it stopped.
   *
   * Starting a topic that was never stopped is not an error: there is nothing held, nothing is released, and
   * the status simply reads {@link TOPIC_RUNNING}.
   */
  async startTopic(ern: string): Promise<TopicStateResult> {
    return toTopicStateResult(await this.call("start-topic", { ern }));
  }

  /**
   * Hands what a topic still holds to its subscribers again, oldest first, each message with the payload,
   * attributes and priority it was published with.
   *
   * A topic is not consumed the way a queue is: publishing fans a message out there and then, and what stays
   * behind is the record of what was published - kept for the topic's retention period, and once a subscriber
   * has consumed the queue message it received, that record is the only copy left. This is the way back to it
   * for a subscriber that was down, one subscribed after the fact, or one that acknowledged a message and
   * then failed to process it.
   *
   * **It goes to every subscriber**, not only the one that missed something. A consumer that is idempotent
   * does not care; one that is not will double-process. On a busy topic, name a single `messageId` rather
   * than replaying a fortnight of traffic to everybody.
   *
   * Messages held because the topic was stopped are not resent - they have never been delivered at all, and
   * {@link startTopic} is what releases them and marks them delivered. They are counted in the result's
   * `held` instead. A stopped topic is refused outright, for the same reason: it delivers nothing by
   * somebody's decision, and this would be the way around that.
   *
   * @param messageId resend only this message, as {@link listMessages} reports its id; omitted resends
   * everything the topic holds. One belonging to another topic is refused rather than fanned out to
   * subscriptions it was never published to.
   *
   * @param background answer as soon as the server has counted what it is about to hand over, rather than
   * when it has finished. What a topic with a long retention wants: resending a fortnight of traffic
   * outlasts the request, and inline the caller waits for all of it, gets a timeout anyway, and the
   * resending carries on invisibly behind the abandoned request. Nothing is resumed if the server stops
   * partway and nothing needs to be - a resend removes nothing, so asking again hands over all of them,
   * the ones already sent for a second time. That is the same replay this call always is. Cannot be
   * combined with `messageId`: one delivery is not worth a status the caller then has to chase, and the
   * server refuses the pair rather than quietly ignoring one of them.
   */
  async resendMessages(ern: string, messageId = "", background = false): Promise<ResendResult> {
    return toResendResult(await this.call("resend-messages", { ern, messageId, async: background }));
  }

  /**
   * Sets how long a message published to this topic is kept, in seconds.
   *
   * Worth setting. A topic is fanned out at publish time, so nothing ever consumes its messages and nothing
   * else removes them: without a retention period the collection only grows, and because every topic shares
   * it, one busy topic is paid for by every publish in the installation.
   *
   * The change applies to messages published afterwards; the ones already stored keep the expiry they were
   * given, since that is stamped on each message rather than looked up when it is read.
   *
   * @param retentionPeriod seconds; {@link INSTALLATION_RETENTION} to follow
   *   `euclid.modules.ens.retention-period` as it changes rather than freezing a copy of what it says today;
   *   or {@link RETENTION_FOREVER} to keep every message published to this topic.
   * @throws {Error} if the period is below {@link RETENTION_FOREVER}, which the server refuses anyway - this
   *   just says so before the round trip.
   */
  async setTopicRetention(ern: string, retentionPeriod: number): Promise<TopicRetentionResult> {
    // -1 is the one negative that means something: keep everything. Anything below it is a typo the server
    // refuses too, said here so that it costs no round trip.
    if (retentionPeriod < RETENTION_FOREVER) {
      throw new Error(
        "retentionPeriod has to be seconds, 0 to follow the installation default, or -1 to keep messages forever",
      );
    }
    return toTopicRetentionResult(await this.call("set-topic-retention", { ern, retentionPeriod }));
  }

  /**
   * Removes a message once every subscriber has had it, rather than keeping it until its retention runs
   * out.
   *
   * The other answer to the problem {@link setTopicRetention} solves, and the tighter one: a topic is
   * fanned out at publish time, so nothing ever consumes its messages and a retention period is only how
   * long the record of a delivery outlives the delivery itself. Where that record is not wanted, this
   * removes it as soon as it is complete, and the collection stops growing with traffic rather than with
   * time.
   *
   * What it costs is exactly that record: `listMessages`, `getMessage` and {@link resendMessages} have
   * nothing to work with once a message is gone, so a topic whose deliveries have to be replayable or
   * auditable wants a retention period instead.
   *
   * Applies to what is published from here on. The messages the topic already holds were delivered under
   * the old rule and stay until their retention runs out - turning this on is not a purge, and
   * {@link purgeTopic} is the call that is.
   */
  async setTopicDeleteAfterDelivery(ern: string, deleteAfterDelivery: boolean): Promise<TopicDeleteAfterDeliveryResult> {
    return toTopicDeleteAfterDeliveryResult(
      await this.call("set-topic-delete-after-delivery", { ern, deleteAfterDelivery }),
    );
  }

  /**
   * Deletes every message a topic has kept, leaving the topic and its subscriptions in place.
   *
   * It does not un-deliver anything: a message already handed to a subscriber is on that subscriber's
   * queue and belongs to it now.
   */
  async purgeTopic(ern: string): Promise<void> {
    await this.call("purge-topic", { ern });
  }

  /**
   * Purges every topic of an account, which defaults to this session's own.
   *
   * As blunt as it sounds, and there is no undo: it exists for a test environment between runs.
   *
   * Narrowed to the session's namespace unless told otherwise, so a session scoped to one namespace cannot
   * empty another's topics by accident. `namespace: EVERY_NAMESPACE` asks for the account's lot, which is
   * what {@link import("./eqs.js").EuclidEqs.purgeAllQueues} does by default - the two differ because each
   * keeps the default it shipped with.
   */
  async purgeAllTopics(options: PurgeAllTopicsOptions = {}): Promise<void> {
    await this.call("purge-all-topics", {
      region: options.region || this.session.region,
      accountId: options.accountId || this.session.accountId,
      // Nullish rather than falsy: an explicit empty string is how a caller asks for every namespace, and
      // falling back to the session's there would make that impossible to say.
      nameSpace: options.namespace ?? this.session.namespace,
    });
  }

  /**
   * Changes the largest message a topic accepts, in bytes.
   *
   * What is published from here on: a message already in the topic was accepted under the rule in force when
   * it arrived, and lowering the limit is not a reason to go back and lose it.
   *
   * Positive only, where {@link import("./eqs.js").EuclidEqs.setQueueMaxMessageLength} also takes zero: a
   * topic has no notion of "no limit of its own" to set it back to, and a topic that accepted nothing would be
   * {@link stopTopic} said irreversibly.
   *
   * @throws {Error} if the length is not positive, which the server refuses anyway - this just says so before
   *   the round trip.
   */
  async setTopicMaxMessageLength(ern: string, maxMessageLength: number): Promise<TopicMaxMessageLengthResult> {
    if (maxMessageLength <= 0) {
      throw new Error("maxMessageLength has to be a positive number of bytes");
    }
    const response = await this.call("set-topic-max-message-length", { ern, maxMessageLength });
    return toTopicMaxMessageLengthResult(response);
  }

  /** Tags a topic. */
  async addTopicTag(ern: string, key: string, value: string): Promise<void> {
    await this.call("add-topic-tag", { ern, key, value });
  }

  /** Sets the value of a tag the topic already has. */
  async setTopicTag(ern: string, key: string, value: string): Promise<void> {
    await this.call("set-topic-tag", { ern, key, value });
  }

  /** Removes a tag from a topic. */
  async deleteTopicTag(ern: string, key: string): Promise<void> {
    await this.call("delete-topic-tag", { ern, key });
  }

  // -- messages --------------------------------------------------------------------------------

  /**
   * Publishes a message to a topic, and answers with the ID the server gave it.
   *
   * Every subscription on the topic gets a copy, each on its own queue and each consumed independently:
   * a subscriber that is slow or stopped delays nobody else, and a message already delivered is not
   * withdrawn if the subscription is later removed.
   *
   * A body longer than the topic accepts is refused with HTTP 400 saying both figures. What counts is the
   * body alone, so attributes travel alongside it rather than against the limit;
   * {@link setTopicMaxMessageLength} is what changes that limit. A notification euclid itself publishes - a
   * bucket's object event - is not measured against it: there is nobody to answer 400 to.
   */
  async publishMessage(topicErn: string, body: string, options: PublishMessageOptions = {}): Promise<string> {
    const payload: Record<string, unknown> = {
      ern: topicErn,
      body,
      attributes: variantMapToJson(options.attributes),
    };
    if (options.priority) payload["priority"] = options.priority;
    return this.textOf("publish-message", payload, "messageId");
  }

  /** One page of the messages a topic has kept, and how many it holds in total. */
  async listMessages(topicErn: string, options: PageOptions = {}): Promise<Page<TopicMessage>> {
    const payload = { topicErn, ...pagePayload(options, "created") };
    return toPage(await this.call("list-messages", payload), "messages", toTopicMessage);
  }

  /** A topic's message counters: what is on it, what went out, and what had to go out again. */
  async getMessageCount(ern: string): Promise<TopicMessageCount> {
    return toTopicMessageCount(await this.call("get-message-count", { ern }));
  }

  /**
   * Replaces the body of a message already published to the topic.
   *
   * The whole body, not part of it. The message keeps its ID and its attributes; the body, its size
   * and its content type are what change.
   *
   * What this reaches is the copy ENS still holds - what `listMessages` and `getMessage` answer with,
   * and what a resend would send. A topic fans a message out to its subscribers when it is published,
   * so the copies that already left are past changing: this corrects the record rather than the
   * delivery, which is the opposite of what one would assume.
   *
   * The topic's maximum message length applies exactly as it does to `publishMessage`.
   */
  async updateMessageBody(messageId: string, body: string): Promise<TopicUpdateMessageBodyResult> {
    return toTopicUpdateMessageBodyResult(await this.call("update-message-body", { messageId, body }));
  }

  /**
   * One attribute of one published message.
   *
   * The attribute's name travels as `key` throughout ENS and as `name` in most of EQS - the server's own
   * asymmetry, reproduced rather than papered over.
   */
  async getMessageAttribute(messageId: string, key: string): Promise<TopicMessageAttribute> {
    return toTopicMessageAttribute(await this.call("get-message-attribute", { messageId, key }));
  }

  /** Sets one attribute of one published message, creating it if it was not there. */
  async setMessageAttribute(
    messageId: string,
    key: string,
    value: VariantInput,
  ): Promise<TopicMessageAttribute> {
    const payload = { messageId, key, value: variantToJson(variantOf(value)) };
    return toTopicMessageAttribute(await this.call("set-message-attribute", payload));
  }

  // -- subscriptions ---------------------------------------------------------------------------

  /**
   * Delivers a topic's messages onward from now on - to a queue, a bucket, or an email address.
   *
   * What `targetErn` is depends on `targetType`: {@link QUEUE} names an EQS queue, {@link BUCKET} an
   * ESM bucket that each message is written into as an object, and {@link EMAIL} an **email address**,
   * which is the one target that is not a euclid resource at all. An address is checked against what
   * the installation allows when the subscription is made rather than at every send, so one that could
   * never be delivered to is refused here rather than failing quietly later.
   *
   * A message published before this call is not delivered retrospectively - a subscription says what
   * happens next.
   *
   * `filter` narrows which messages reach the target: an attribute name to a regular expression its
   * **whole** value has to match, and every named attribute has to match for the message to go. Empty -
   * the default - delivers everything. It can be changed afterwards with
   * {@link setSubscriptionFilter}.
   *
   * Not idempotent: a second call registers a second subscription and the target then receives every
   * message twice, so a caller that may run twice checks {@link listSubscriptions} first.
   */
  async subscribe(
    topicErn: string,
    targetErn: string,
    targetType = QUEUE,
    filter?: Record<string, string>,
  ): Promise<SubscribeResult> {
    const payload: Record<string, unknown> = { sourceErn: topicErn, type: targetType, targetErn };
    // Left out unless named, so a subscription that filters nothing is the request an older server
    // already understood.
    if (filter !== undefined) payload["filter"] = filter;
    return toSubscribeResult(await this.call("subscribe", payload));
  }

  /**
   * Holds or resumes one subscription's deliveries.
   *
   * `INACTIVE` stops messages reaching this target while leaving every other subscription of the topic
   * alone - which is the difference from {@link stopTopic}, where the topic holds everything for all of
   * them. Nothing is kept for an inactive subscription either: a message published while it is off is
   * delivered to the others and not to this one, and turning it back on does not replay what it missed.
   * {@link resendMessages} is what does.
   *
   * @param ern the subscription's own ERN, as {@link subscribe} answered with
   * @param status {@link SUBSCRIPTION_ACTIVE} or {@link SUBSCRIPTION_INACTIVE}; anything else is
   *   refused rather than read as one of them
   */
  async setSubscriptionStatus(ern: string, status: string): Promise<Subscription> {
    return toSubscription(await this.call("set-subscription-status", { ern, status }));
  }

  /**
   * Changes which of a topic's messages reach one target.
   *
   * The filter is an attribute name to a regular expression its **whole** value has to match, and every
   * named attribute has to match for a message to be delivered - so naming two attributes narrows
   * twice rather than either-or. A message missing a named attribute does not match.
   *
   * **`{}` removes the filter**, which is how a subscription goes back to delivering everything; it is
   * a value here rather than an omission. The whole filter is replaced rather than merged, so changing
   * one entry means sending the ones that stay.
   *
   * The server refuses an expression it cannot compile rather than storing a filter that silently
   * matches nothing.
   */
  async setSubscriptionFilter(ern: string, filter: Record<string, string>): Promise<Subscription> {
    return toSubscription(await this.call("set-subscription-filter", { ern, filter }));
  }

  /**
   * The emails a topic has pending or failed, newest first.
   *
   * The delivery log of its `EMAIL` subscriptions rather than its messages: one message to three
   * addresses is three records. **A send that succeeded is not kept**, so an empty answer is the
   * ordinary state of a topic whose mail is going out - this is where a backlog or a failure shows,
   * not a history.
   *
   * `attempts` and `lastError` are what make a failure legible: how often it has been tried, and what
   * the mail server said the last time.
   *
   * @param topicErn the topic whose deliveries to read
   * @param options one status to narrow to, and how many records - 1 to 1000, the server's own default
   *   being {@link DEFAULT_EMAIL_LIMIT}
   */
  async listEmails(topicErn: string, options: ListEmailsOptions = {}): Promise<EmailDeliveries> {
    const payload: Record<string, unknown> = { topicErn };
    if (options.status) payload["status"] = options.status;
    if (options.limit !== undefined) payload["limit"] = options.limit;
    return toEmailDeliveries(await this.call("list-emails", payload));
  }

  /**
   * Removes a subscription, by the ERN {@link subscribe} answered with - not the topic's, and not the
   * queue's.
   */
  async unsubscribe(ern: string): Promise<void> {
    await this.call("unsubscribe", { ern });
  }

  /** Every subscription currently registered on a topic. */
  async listSubscriptions(topicErn: string): Promise<Subscription[]> {
    const response = await this.call("list-subscriptions", { topicErn });
    const subscriptions = response["subscriptions"];
    return Array.isArray(subscriptions) ? subscriptions.map(toSubscription) : [];
  }

  // -- monitoring ------------------------------------------------------------------------------

  /**
   * ENS's own metrics, as the server collects them. Answered unparsed - the shape belongs to the
   * monitoring module rather than to ENS.
   */
  async metrics(): Promise<Record<string, unknown>> {
    return this.call("get-metrics");
  }
}

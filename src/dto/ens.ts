/**
 * The shapes ENS sends back.
 *
 * Parsed the same defensive way as every other module's. Where a type here looks like one in
 * {@link import("./eqs.js")}, it is not the same type: a topic's message has no receipt handle and no
 * visibility, because nothing leases it - it is delivered to the topic's subscribers and kept as a
 * record of that. The server keeps them apart for the same reason, so this does too.
 *
 * A subscription is the exception, and lives in {@link import("./com.js")}: ENS and ESM describe one
 * the same way.
 */

import { toVariant, toVariantMap, type Variant } from "./com.js";
import { documents, flag, number, object, stringMap, text } from "./json.js";

// -- resources -----------------------------------------------------------------------------------

/** A topic: what a publisher publishes to, and what subscriptions hang off. */
export interface Topic {
  name: string;
  owner: string;
  ern: string;
  tags: Record<string, string>;
  size: number;
  messages: number;
  maxMessageLength: number;
  /**
   * `RUNNING` or `STOPPED` - see {@link import("../modules/ens.js").EuclidEns.stopTopic}. A stopped topic
   * still accepts what is published to it; it holds it rather than fanning it out.
   */
  status: string;
  /**
   * How long a published message is kept, in seconds. Zero means this topic has never been told what it
   * wants and follows the installation's default as that changes.
   */
  retentionPeriod: number;
  created: string;
  modified: string;
}

/** One message published to a topic. */
export interface TopicMessage {
  ern: string;
  topicErn: string;
  messageId: string;
  status: string;
  body: string;
  contentType: string;
  attributes: Record<string, Variant>;
  lastReceived: string;
  created: string;
  modified: string;
}

/**
 * One attribute of one published message.
 *
 * The wire field is `key` here and `name` in EQS - the same thing under two names, which this SDK
 * reproduces rather than papers over, so that a request built from this documentation matches what the
 * server and euclid-cli exchange.
 */
export interface TopicMessageAttribute {
  messageId: string;
  key: string;
  value: Variant;
}

// -- what the actions answer with ------------------------------------------------------------------

/** A newly created topic: its name, and the ERN everything else names it by. */
export interface CreateTopicResult {
  name: string;
  ern: string;
}

/** Where a topic lives, how much has been published to it, and whether it is delivering. */
export interface TopicMetadata {
  region: string;
  accountId: string;
  owner: string;
  namespace: string;
  name: string;
  ern: string;
  size: number;
  messages: number;
  /** `RUNNING` or `STOPPED`. */
  status: string;
  /** How long a published message is kept, in seconds; zero follows the installation's default. */
  retentionPeriod: number;
  /**
   * How many messages are waiting for this topic to be started again. Nothing but a stopped topic - or one
   * that was stopped - has any, and the server only counts them for a topic that is stopped.
   */
  held: number;
  /**
   * Whether a message is removed once every subscriber has had it, rather than kept until its retention
   * runs out - see
   * {@link import("../modules/ens.js").EuclidEns.setTopicDeleteAfterDelivery}.
   */
  deleteAfterDelivery: boolean;
}

/**
 * A topic after being started or stopped, and what starting it let go.
 *
 * `released` is how many held messages were delivered to the topic's subscriptions on the way - zero for a
 * stop, and zero for a start of a topic that was never stopped. It is delivery rather than a promise of it:
 * the messages went to the subscriptions as they went out.
 */
export interface TopicStateResult {
  ern: string;
  /** `RUNNING` or `STOPPED`, as it now stands. */
  status: string;
  released: number;
}

/**
 * What a resend handed over, and what it passed by.
 *
 * `held` is the number that says a resend was not the right command: those messages were published while the
 * topic was stopped and have never been delivered at all, so {@link EuclidEns.startTopic} is what releases
 * them. A resend leaves them alone, because delivering one from here would hand it over without marking it
 * delivered and the next start would deliver it a second time.
 *
 * `background` says the server answered before handing over any of them, in which case `messages` is how
 * many the topic held when the resend started and both counts are zero. The module log carries the
 * finished figures.
 */
export interface ResendResult {
  ern: string;
  /** How many messages went to the topic's subscriptions again; zero when `background`. */
  resent: number;
  /** How many were passed over as never having been delivered; zero when `background`. */
  held: number;
  /** How many the topic held when a background resend started, zero otherwise. */
  messages: number;
  /** Whether the server is still handing them over. */
  background: boolean;
}

/** A topic's message-size limit after setting it, in bytes. Always a positive number here. */
export interface TopicMaxMessageLengthResult {
  ern: string;
  maxMessageLength: number;
}

/**
 * Whether a topic now removes a message once it has been delivered to every subscriber.
 *
 * What is published from here on. The messages the topic already holds were delivered under the old rule
 * and stay until their retention runs out - turning this on is not a purge, and `purgeTopic` is.
 */
export interface TopicDeleteAfterDeliveryResult {
  ern: string;
  deleteAfterDelivery: boolean;
}

/**
 * A topic's retention period after setting it, in seconds. Zero means the installation's own; -1 means the
 * topic keeps everything published to it.
 */
export interface TopicRetentionResult {
  ern: string;
  retentionPeriod: number;
}

/**
 * A topic's message counters - the server's own three, which are not a queue's.
 *
 * A topic does not hold a backlog the way a queue does, so these count delivery rather than state: what
 * is on the topic, what has gone out to subscribers, and what had to go out again.
 */
export interface TopicMessageCount {
  ern: string;
  available: number;
  send: number;
  resend: number;
}

/**
 * What a message looks like after its body was replaced.
 *
 * `previousSize` is the one thing a caller cannot go back and check: the body it replaced is gone by
 * the time the answer arrives.
 */
export interface TopicUpdateMessageBodyResult {
  messageId: string;
  topicErn: string;
  size: number;
  previousSize: number;
  contentType: string;
}

// -- parsers ---------------------------------------------------------------------------------------

export function toTopic(document: unknown): Topic {
  return {
    name: text(document, "name"),
    owner: text(document, "owner"),
    ern: text(document, "ern"),
    tags: stringMap(document, "tags"),
    size: number(document, "size"),
    messages: number(document, "messages"),
    maxMessageLength: number(document, "maxMessageLength"),
    status: text(document, "status"),
    retentionPeriod: number(document, "retentionPeriod"),
    created: text(document, "created"),
    modified: text(document, "modified"),
  };
}

export function toTopicMessage(document: unknown): TopicMessage {
  return {
    ern: text(document, "ern"),
    topicErn: text(document, "topicErn"),
    messageId: text(document, "messageId"),
    status: text(document, "status"),
    body: text(document, "body"),
    contentType: text(document, "contentType"),
    attributes: toVariantMap(object(document)["attributes"]),
    lastReceived: text(document, "lastReceived"),
    created: text(document, "created"),
    modified: text(document, "modified"),
  };
}

export function toTopicUpdateMessageBodyResult(document: unknown): TopicUpdateMessageBodyResult {
  return {
    messageId: text(document, "messageId"),
    topicErn: text(document, "topicErn"),
    size: number(document, "size"),
    previousSize: number(document, "previousSize"),
    contentType: text(document, "contentType"),
  };
}

export function toTopicMessageAttribute(document: unknown): TopicMessageAttribute {
  return {
    messageId: text(document, "messageId"),
    key: text(document, "key"),
    value: toVariant(object(document)["value"]),
  };
}

export function toCreateTopicResult(document: unknown): CreateTopicResult {
  return { name: text(document, "name"), ern: text(document, "ern") };
}

export function toTopicMetadata(document: unknown): TopicMetadata {
  return {
    region: text(document, "region"),
    accountId: text(document, "accountId"),
    owner: text(document, "owner"),
    namespace: text(document, "nameSpace"),
    name: text(document, "name"),
    ern: text(document, "ern"),
    size: number(document, "size"),
    messages: number(document, "messages"),
    status: text(document, "status"),
    retentionPeriod: number(document, "retentionPeriod"),
    held: number(document, "held"),
    deleteAfterDelivery: flag(document, "deleteAfterDelivery"),
  };
}

export function toTopicDeleteAfterDeliveryResult(document: unknown): TopicDeleteAfterDeliveryResult {
  return { ern: text(document, "ern"), deleteAfterDelivery: flag(document, "deleteAfterDelivery") };
}

export function toTopicStateResult(document: unknown): TopicStateResult {
  return {
    ern: text(document, "ern"),
    status: text(document, "status"),
    released: number(document, "released"),
  };
}

export function toResendResult(document: unknown): ResendResult {
  return {
    ern: text(document, "ern"),
    resent: number(document, "resent"),
    held: number(document, "held"),
    messages: number(document, "messages"),
    background: flag(document, "async"),
  };
}

export function toTopicMaxMessageLengthResult(document: unknown): TopicMaxMessageLengthResult {
  return { ern: text(document, "ern"), maxMessageLength: number(document, "maxMessageLength") };
}

export function toTopicRetentionResult(document: unknown): TopicRetentionResult {
  return { ern: text(document, "ern"), retentionPeriod: number(document, "retentionPeriod") };
}

export function toTopicMessageCount(document: unknown): TopicMessageCount {
  return {
    ern: text(document, "ern"),
    available: number(document, "available"),
    send: number(document, "send"),
    resend: number(document, "resend"),
  };
}

/**
 * One email ENS sent, or tried to, for an `EMAIL` subscription.
 *
 * The delivery log rather than the message: `messageId` is the published message this came from, and
 * `subscriptionErn` the subscription that asked for it, so one message to three addresses is three
 * records here.
 *
 * `attempts` and `lastError` are what make a failure legible - how many times it has been tried and
 * what the mail server said the last time - which is the whole reason a send that failed is kept rather
 * than dropped.
 *
 * Two of the times are **conditional, and empty rather than absent**: a field this SDK did not get reads
 * as `""`, so a column showing one shows nothing instead of showing a wrong date. Which of them is there
 * follows from `status`, and is worth reading before a UI promises either on every row.
 */
export interface EmailDelivery {
  emailId: string;
  messageId: string;
  subscriptionErn: string;
  recipient: string;
  subject: string;
  /** `PENDING`, `SENDING` or `FAILED`. A send that succeeded is not kept. */
  status: string;
  attempts: number;
  /** What the mail server said the last time, or empty for one that has not failed yet. */
  lastError: string;
  created: string;
  /**
   * When a `PENDING` email may be tried again - and **empty on any other status**.
   *
   * A `SENDING` one has the field stored, as the end of the claim the sending instance holds, but the
   * server does not report it: when that email next moves is a matter of its claim lapsing rather than of
   * a time anybody scheduled, and showing the two in one column would read as a retry that was planned. A
   * `FAILED` one is not tried again at all.
   */
  nextAttemptAt: string;
  /**
   * When a `FAILED` email stops being kept - and **empty on any other status**, since nothing is scheduled
   * to remove an email that may still go out.
   *
   * It is also empty on a failed email from before euclid recorded it, which is one that will be kept
   * until something removes it rather than one expiring now.
   */
  expireAt: string;
}

/** The emails a topic has pending or failed, and how many match. */
export interface EmailDeliveries {
  total: number;
  emails: EmailDelivery[];
}

export function toEmailDelivery(document: unknown): EmailDelivery {
  return {
    emailId: text(document, "emailId"),
    messageId: text(document, "messageId"),
    subscriptionErn: text(document, "subscriptionErn"),
    recipient: text(document, "recipient"),
    subject: text(document, "subject"),
    status: text(document, "status"),
    attempts: number(document, "attempts"),
    lastError: text(document, "lastError"),
    created: text(document, "created"),
    // Both are sent only on the status that has one - see EmailDelivery. There is no `modified`: an
    // email is written once and then claimed, and the server has never sent one.
    nextAttemptAt: text(document, "nextAttemptAt"),
    expireAt: text(document, "expireAt"),
  };
}

export function toEmailDeliveries(document: unknown): EmailDeliveries {
  return {
    total: number(document, "total"),
    emails: documents(document, "emails").map(toEmailDelivery),
  };
}

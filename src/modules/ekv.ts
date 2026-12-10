/**
 * EKV - euclid's key-value store: tables of items, read by key rather than searched.
 *
 * One object, {@link EuclidEkv}, built from a session that has already logged in:
 *
 * ```ts
 * const ekv = session.ekv();
 * await ekv.createTable("sessions", "userId", { sortKey: "startedAt", sortKeyType: KEY_NUMBER });
 *
 * await ekv.putItem("sessions", { userId: "jens", startedAt: 1757462400, host: "laptop" });
 * const recent = await ekv.query("sessions", "jens", { sortOperator: SORT_GE, sortValue: 1757462400 });
 * ```
 *
 * A table is keyed on one attribute, or on two: a partition key that identifies an item, and optionally a
 * sort key that orders the items sharing a partition key - which is what makes a partition readable as a
 * range. The key attributes have declared types, and those are what make a range mean what it should: a
 * {@link KEY_NUMBER} sort key orders 2, 9, 10, 100 rather than putting "10" before "9". They cannot be
 * changed after the table is created.
 *
 * An item's other attributes are free-form documents - scalars, arrays, nested objects - and are not
 * declared anywhere. They are also not typed the way a queue message's attributes are: EKV stores what JSON
 * can express, so nothing here takes a {@link import("../dto/com.js").Variant}.
 */

import { toPage, type Page } from "../dto/eam.js";
import {
  toItem,
  toQueryResult,
  toScanResult,
  toTableDescription,
  type Item,
  type QueryResult,
  type ScanResult,
  type TableDescription,
} from "../dto/ekv.js";
import { EuclidServiceError } from "../errors.js";
import { listPayload, ModuleClient, type ListOptions } from "./base.js";
import type { EuclidSession } from "./eam.js";

export const TARGET = "ekv";

/**
 * The types a key attribute can have. A table's keys are the only attributes with a declared type, and the
 * type is what a comparison is made under.
 */
export const KEY_STRING = "string";
export const KEY_NUMBER = "number";
export const KEY_BINARY = "binary";

/**
 * How {@link EuclidEkv.query} narrows by sort key. The default takes the whole partition; the rest need a
 * table that declares a sort key, and asking one that does not is refused with HTTP 400.
 */
export const WHOLE_PARTITION = "";
export const SORT_EQ = "eq";
export const SORT_LT = "lt";
export const SORT_LE = "le";
export const SORT_GT = "gt";
export const SORT_GE = "ge";
/** Takes a lower and an upper bound, both inclusive - see {@link EuclidEkv.query}. */
export const SORT_BETWEEN = "between";
/**
 * The one operator that is not a comparison, and so the one that applies to a string sort key only: a prefix
 * of a number or of a blob is not a thing.
 */
export const SORT_BEGINS_WITH = "begins-with";

/** HTTP 404, which is how a read says the item is not there - see {@link EuclidEkv.findItem}. */
const NOT_FOUND = 404;

/** What a table is keyed on, beyond the partition key every table has. */
export interface CreateTableOptions {
  /** {@link KEY_STRING}, {@link KEY_NUMBER} or {@link KEY_BINARY}. */
  partitionKeyType?: string;
  /**
   * The attribute items sharing a partition key are ordered by, which is what makes a partition readable as
   * a range. Left empty, the table has none and {@link EuclidEkv.query} can only take whole partitions.
   */
  sortKey?: string;
  /** The sort key's type, which decides what its ordering means. */
  sortKeyType?: string;
}

/** How a query narrows a partition, and in what order and quantity it reads it. */
export interface QueryOptions {
  /**
   * {@link SORT_EQ}, {@link SORT_LT}, {@link SORT_LE}, {@link SORT_GT}, {@link SORT_GE},
   * {@link SORT_BETWEEN} or {@link SORT_BEGINS_WITH}, or {@link WHOLE_PARTITION} for all of it.
   */
  sortOperator?: string;
  /** What to compare the sort key against - the lower bound for {@link SORT_BETWEEN}. */
  sortValue?: unknown;
  /** The upper bound, for {@link SORT_BETWEEN} only. */
  sortUpper?: unknown;
  /**
   * Whether to read in ascending sort-key order. Always sent, because the server reads an absent flag as
   * descending rather than as "unspecified".
   */
  forward?: boolean;
  /** The most items to return; 0 means no limit. */
  pageSize?: number;
  /** The zero-based page, applied when `pageSize` is set. */
  pageIndex?: number;
}

/** A scan in partition-key order. */
export const SCAN_BY_PARTITION_KEY = "pk";
/** A scan in sort-key order. */
export const SCAN_BY_SORT_KEY = "sk";
/** A scan in the order items were last written. */
export const SCAN_BY_MODIFIED = "modified";

/**
 * How much of a table a scan reads at a time, in what order, and what it narrows the answer to.
 *
 * A filter that says nothing is left out of the request, since the server reads an absent one as "do
 * not narrow by this". The filters narrow what comes back but not what is read: a scan walks the table
 * whatever they say, so they save bandwidth rather than work.
 */
export interface ScanOptions {
  /** The most items to return; 0 means no limit. */
  pageSize?: number;
  /** The zero-based page, applied when `pageSize` is set. */
  pageIndex?: number;
  /**
   * {@link SCAN_BY_PARTITION_KEY}, {@link SCAN_BY_SORT_KEY} or {@link SCAN_BY_MODIFIED}. Only the
   * columns stored beside an item, never one of its attributes; anything else is key order.
   */
  sortColumn?: string;
  /** `desc` for descending; anything else ascends. */
  sortDirection?: string;
  /** ISO 8601; only items written at or after it. The server refuses one it cannot parse. */
  modifiedFrom?: string;
  /** ISO 8601; only items written at or before it. Refused if it is before `modifiedFrom`. */
  modifiedTo?: string;
  /**
   * An attribute to compare - any attribute, not only a key one; reaching a key is what
   * {@link EuclidEkv.query} is for.
   */
  attributeName?: string;
  /**
   * How to compare it, in the vocabulary a query uses for the sort key: {@link SORT_EQ} (the default
   * once an attribute is named), {@link SORT_LT}, {@link SORT_LE}, {@link SORT_GT}, {@link SORT_GE},
   * {@link SORT_BETWEEN} or {@link SORT_BEGINS_WITH}, the last for a string value only.
   */
  attributeOperator?: string;
  /** What to compare against, typed as the attribute is written - a number compares as a number. */
  attributeValue?: unknown;
  /** The upper bound, for {@link SORT_BETWEEN} only. */
  attributeUpper?: unknown;
}

/**
 * EKV's operations, on the credentials of the session that created it.
 *
 * Built by {@link EuclidSession.ekv} rather than directly, so that it shares that session's identity,
 * namespace and connection settings - and follows them as they change.
 */
export class EuclidEkv extends ModuleClient {
  constructor(session: EuclidSession) {
    super(session, { target: TARGET });
  }

  // -- tables ----------------------------------------------------------------------------------

  /**
   * Creates a table, and answers with it as it was created - with an item count of zero.
   *
   * Refused with HTTP 409 if this account and namespace already hold a table of that name - the pair a table
   * name is unique within, so the same name in another namespace is another table - and with HTTP 400 if a
   * key attribute is empty, starts with `$`, contains `.`, or if the sort key names the same attribute as the
   * partition key.
   *
   * @param name name of the table
   * @param partitionKey the attribute every item is identified by.
   * @param options table options
   */
  async createTable(
    name: string,
    partitionKey: string,
    options: CreateTableOptions = {},
  ): Promise<TableDescription> {
    return toTableDescription(
      await this.call("create-table", {
        name,
        partitionKey,
        partitionKeyType: options.partitionKeyType ?? KEY_STRING,
        sortKey: options.sortKey ?? "",
        sortKeyType: options.sortKeyType ?? KEY_STRING,
      }),
    );
  }

  /**
   * A table's key, and how many items it holds.
   *
   * The count is counted rather than looked up, so this is not free on a large table.
   */
  async getTable(name: string): Promise<TableDescription> {
    return toTableDescription(await this.call("get-table", { name }));
  }

  /**
   * Whether a table exists.
   *
   * Three answers, not two. `true` and `false` are the ones a caller expects; the third is a
   * {@link EuclidServiceError}, and it is the one that matters. An expired session, an unreachable
   * gateway or a refused permission is not the same as "not there", and resolving to `false` for
   * them would have callers deleting and recreating things over an outage. Only HTTP 404 - the
   * answer that actually says it is absent - becomes `false`; everything else rejects.
   *
   * Costs a query on a large table: `get-table` counts the table's items to answer, and EKV has
   * no by-name lookup that does not.
   *
   * @param name name of the table.
   */
  async existsTable(name: string): Promise<boolean> {
    try {
      await this.getTable(name);
    } catch (error) {
      if (error instanceof EuclidServiceError && error.status === 404) {
        return false;
      }
      throw error;
    }
    return true;
  }

  /**
   * One table.
   *
   * @deprecated Renamed to {@link getTable}, for consistency with every other module's way of
   * naming the call that reads one thing. This delegate sends `get-table` like its replacement
   * does - the old `describe-table` action no longer exists server-side, so keeping it here would
   * only produce a 4xx.
   */
  async describeTable(name: string): Promise<TableDescription> {
    return this.getTable(name);
  }

  /**
   * One page of tables, each described as {@link getTable} would describe it.
   *
   * The session's own account and namespace, and `total` counts that scope rather than the account.
   */
  async listTables(options: ListOptions = {}): Promise<Page<TableDescription>> {
    const response = await this.call("list-tables", listPayload(options, "name"));
    return toPage(response, "tables", toTableDescription);
  }

  /**
   * Deletes a table and every item in it, and answers with how many items went with it.
   *
   * There is no confirmation and nothing is kept.
   */
  async deleteTable(name: string): Promise<number> {
    return this.numberOf("delete-table", { name }, "deletedItems");
  }

  // -- items -----------------------------------------------------------------------------------

  /**
   * Writes an item, replacing whatever was stored under its key.
   *
   * It replaces rather than merges: an item written with two attributes has two attributes afterwards,
   * whatever it had before. So changing one field means reading the item, changing it and writing the whole
   * thing back - which is why {@link import("../dto/ekv.js").Item} keeps the server's timestamps out of its
   * attributes, where they would otherwise be written back as two attributes of the caller's own.
   *
   * The item has to carry the table's key attributes with the types the table declared for them, and no
   * attribute name may be empty, start with `$` or contain `.`.
   */
  async putItem(table: string, item: Record<string, unknown>): Promise<Item> {
    return toItem(await this.call("put-item", { table, item }));
  }

  /**
   * Reads one item by its key.
   *
   * The key names the table's key attributes and only those - the partition key alone where the table has no
   * sort key, both where it has one.
   *
   * An item that is not there is HTTP 404, and so a {@link EuclidServiceError} rather than an empty item:
   * "there is no such item" and "here is an item with nothing in it" are different, and a caller should not
   * have to tell them apart. Where a miss is an ordinary outcome, use {@link findItem}.
   */
  async getItem(table: string, key: Record<string, unknown>): Promise<Item> {
    return toItem(await this.call("get-item", { table, key }));
  }

  /**
   * The same read as {@link getItem}, answering null rather than throwing when there is no such item.
   *
   * Only a 404 becomes null. A refusal, a malformed key or a table that does not exist still throws, because
   * none of those mean "not there".
   */
  async findItem(table: string, key: Record<string, unknown>): Promise<Item | null> {
    try {
      return await this.getItem(table, key);
    } catch (error) {
      if (error instanceof EuclidServiceError && error.status === NOT_FOUND) return null;
      throw error;
    }
  }

  /**
   * Removes one item by its key, and says whether there was one to remove.
   *
   * False rather than an error for a key that names nothing: deleting what is not there has already achieved
   * what the caller asked for.
   */
  async deleteItem(table: string, key: Record<string, unknown>): Promise<boolean> {
    const response = await this.call("delete-item", { table, key });
    return response["deleted"] === true;
  }

  // -- reading many ----------------------------------------------------------------------------

  /**
   * Reads the items of one partition, in sort-key order.
   *
   * This is the lookup EKV is for: it addresses a partition by key rather than reading the table. Narrowing
   * by sort key needs a table that declares one, and asking one that does not for anything but
   * {@link WHOLE_PARTITION} is refused with HTTP 400.
   *
   * @param table name of the table
   * @param partitionKey the partition key's value, of the type the table declared for it.
   * @param options table options
   * @throws {Error} if {@link SORT_BETWEEN} was asked for without both bounds, which the server refuses
   *   anyway - this just says so before the round trip.
   */
  async query(table: string, partitionKey: unknown, options: QueryOptions = {}): Promise<QueryResult> {
    const sortOperator = options.sortOperator ?? WHOLE_PARTITION;
    if (sortOperator === SORT_BETWEEN && (options.sortValue === undefined || options.sortUpper === undefined)) {
      throw new Error("between needs both a sortValue and a sortUpper");
    }

    // Null rather than absent for the two bounds: JSON.stringify drops an undefined field altogether, and
    // the server reads the pair as sent rather than as defaulted.
    return toQueryResult(
      await this.call("query", {
        table,
        partitionKey,
        sortOperator,
        sortValue: options.sortValue ?? null,
        sortUpper: options.sortUpper ?? null,
        forward: options.forward ?? true,
        pageSize: options.pageSize ?? 0,
        pageIndex: options.pageIndex ?? 0,
      }),
    );
  }

  /**
   * Reads a table's items without regard to their key.
   *
   * This reads the table rather than an index: fine for a small table or an export, the wrong tool for a
   * lookup - {@link query} is that. A `pageSize` of 0 means no limit, so a scan of a large table with no
   * paging brings all of it back.
   *
   * The filters in {@link ScanOptions} narrow the page; `total` stays the table's item count, not the
   * number that matched.
   *
   * @throws {Error} for a filter the server would refuse anyway: {@link SORT_BETWEEN} without both
   *   bounds, or an operator with no attribute to compare.
   */
  async scan(table: string, options: ScanOptions = {}): Promise<ScanResult> {
    const payload: Record<string, unknown> = { table, pageSize: options.pageSize ?? 0, pageIndex: options.pageIndex ?? 0 };
    if (options.sortColumn) payload.sortColumn = options.sortColumn;
    if (options.sortDirection) payload.sortDirection = options.sortDirection;
    if (options.modifiedFrom) payload.modifiedFrom = options.modifiedFrom;
    if (options.modifiedTo) payload.modifiedTo = options.modifiedTo;
    if (options.attributeName) {
      // Naming an attribute without an operator tests it for equality, the condition almost always meant.
      const attributeOperator = options.attributeOperator || SORT_EQ;
      if (attributeOperator === SORT_BETWEEN && (options.attributeValue === undefined || options.attributeUpper === undefined)) {
        throw new Error("a between filter needs both attributeValue and attributeUpper");
      }
      payload.attributeName = options.attributeName;
      payload.attributeOperator = attributeOperator;
      payload.attributeValue = options.attributeValue ?? null;
      if (options.attributeUpper !== undefined) payload.attributeUpper = options.attributeUpper;
    } else if (options.attributeOperator) {
      throw new Error("attributeOperator needs an attributeName to compare");
    }
    return toScanResult(await this.call("scan", payload));
  }

  // -- monitoring ------------------------------------------------------------------------------

  /**
   * EKV's own metrics, as the server collects them. Answered unparsed - the shape belongs to the monitoring
   * module rather than to EKV.
   */
  async metrics(): Promise<Record<string, unknown>> {
    return this.call("get-metrics");
  }
}

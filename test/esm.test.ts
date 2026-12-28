/**
 * ESM, end to end against a fake euclid server.
 *
 * The JSON actions are checked the way EAM's are - what went on the wire, and what came back off it.
 * The transfers are checked against a storage stand-in that actually assembles what it is sent
 * (`fake-storage.ts`), because the part of a multipart upload a unit test cannot see is exactly the
 * part that corrupts an object: a part number off by one, a part size the two ends disagree about, or
 * a reassembly that depends on the order the parts happened to arrive in.
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  CONTAINS,
  COPY_RUNNING,
  DELIMITER,
  Euclid,
  NOTHING_LEFT,
  REGEX,
  LIFECYCLE_ARCHIVED,
  LIFECYCLE_STANDARD,
  parseBucketEvent,
  QUEUE,
  type EuclidEsm,
  type EuclidSession,
} from "../src/index.js";
import { EuclidServiceError } from "../src/errors.js";
import { AUTH_SIGNATURE } from "../src/index.js";
import { MAX_PART_ATTEMPTS, OBJECT_CREATED } from "../src/modules/esm.js";
import { FakeGateway, prepareLogin } from "./fake-gateway.js";
import { bucketErn, FakeStorage } from "./fake-storage.js";

const BUCKET = bucketErn("reports");

let gateway: FakeGateway;
let storage: FakeStorage;
let session: EuclidSession;
let esm: EuclidEsm;
let scratch = "";
let previous: string | undefined;

beforeEach(async () => {
  gateway = await new FakeGateway().start();
  storage = new FakeStorage().install(gateway);
  // Its own credentials file, as in the EAM suite: logging in writes the cache, and a test that forgot
  // this would overwrite the credentials of whoever ran the suite.
  previous = process.env["EUCLID_CREDENTIALS_FILE"];
  scratch = await mkdtemp(join(tmpdir(), "euclid-ndk-esm-"));
  process.env["EUCLID_CREDENTIALS_FILE"] = join(scratch, "credentials");

  prepareLogin(gateway);
  session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
  esm = session.esm();
  // Retries without the waiting. The delays are what make a retry kind to a struggling server, and
  // what would make this suite take a minute to tell us the same thing.
  esm.retryBaseDelayMs = 0;
});

afterEach(async () => {
  session.close();
  await gateway.stop();
  if (previous === undefined) delete process.env["EUCLID_CREDENTIALS_FILE"];
  else process.env["EUCLID_CREDENTIALS_FILE"] = previous;
});

/** A path under this test's scratch directory. */
function path(...parts: string[]): string {
  return join(scratch, ...parts);
}

/** Every request of one action, in the order they were sent. */
function requestsFor(action: string) {
  return gateway.requests.filter((request) => request.action === action);
}

// -- buckets -----------------------------------------------------------------------------------

describe("buckets", () => {
  it("creates and lists them", async () => {
    gateway.answer("esm", "create-bucket", { name: "reports", ern: BUCKET });
    gateway.answer("esm", "list-buckets", {
      total: 2,
      buckets: [
        {
          name: "reports",
          ern: BUCKET,
          owner: "jens",
          size: 2048,
          objects: 3,
          tags: { team: "finance" },
          encrypted: true,
          encryptionKeyErn: "ern:ekm:key/1",
          created: "2026-01-01",
        },
        { name: "euclid-artifacts", internal: true },
      ],
    });

    const created = await esm.createBucket("reports");
    assert.deepEqual([created.name, created.ern], ["reports", BUCKET]);
    assert.deepEqual(gateway.last().json(), { name: "reports", internal: false });

    const listed = await esm.listBuckets({ prefix: "rep", pageSize: 25, includeInternal: true });
    assert.deepEqual(gateway.last().json(), {
      prefix: "rep",
      pageSize: 25,
      pageIndex: 0,
      sortColumn: "name",
      sortDirection: "asc",
      includeInternal: true,
    });
    assert.equal(listed.total, 2);
    assert.deepEqual(listed.items.map((bucket) => bucket.name), ["reports", "euclid-artifacts"]);
    assert.deepEqual(listed.items[0]?.tags, { team: "finance" });
    assert.equal(listed.items[0]?.encryptionKeyErn, "ern:ekm:key/1");
    assert.equal(listed.items[1]?.internal, true);
    // A field the server did not send reads as empty rather than throwing.
    assert.equal(listed.items[1]?.owner, "");
    assert.deepEqual(listed.items[1]?.tags, {});
  });

  it("describes one bucket the way a listing describes each", async () => {
    gateway.answer("esm", "get-bucket", {
      bucket: {
        name: "reports",
        ern: BUCKET,
        owner: "jens",
        size: 2048,
        objects: 7,
        tags: { team: "media" },
        encrypted: true,
        encryptionKeyErn: "ern:ekm:key/1",
      },
    });

    const bucket = await esm.getBucket("reports");

    assert.deepEqual(gateway.last().json(), { name: "reports" });
    assert.equal(bucket.ern, BUCKET);
    assert.equal(bucket.size, 2048);
    assert.equal(bucket.objects, 7);
    assert.deepEqual(bucket.tags, { team: "media" });
    assert.equal(bucket.encrypted, true);
  });

  it("asks for a bucket by ERN as well as by name", async () => {
    // A name is resolved in the session's own namespace and an ERN is not, so which of the two was
    // given has to reach the server as the field it is - the caller should not have to say.
    gateway.answer("esm", "get-bucket", { bucket: { name: "reports", ern: BUCKET } });

    await esm.getBucket(BUCKET);

    assert.deepEqual(gateway.last().json(), { ern: BUCKET });
  });

  it("answers the single-value actions as values", async () => {
    // An ERN, a size and a count are one string or one number; wrapping them would only mean the
    // caller unwrapping them again.
    gateway.answer("esm", "get-bucket-ern", { ern: BUCKET });
    gateway.answer("esm", "get-bucket-size", { ern: BUCKET, size: 4096 });
    gateway.answer("esm", "get-object-count", { ern: BUCKET, count: 12 });

    assert.equal(await esm.getBucketErn("reports"), BUCKET);
    assert.deepEqual(gateway.last().json(), { name: "reports" });
    assert.equal(await esm.getBucketSize(BUCKET), 4096);
    assert.equal(await esm.getObjectCount(BUCKET), 12);
    assert.deepEqual(gateway.last().json(), { ern: BUCKET });
  });

  it("counts for real, which is a different question from the stored total", async () => {
    // The two were one call until euclid 1.0.73, which took a prefix and ignored it - so a caller
    // asking about part of a bucket was quietly given the whole bucket's figure.
    gateway.answer("esm", "count-objects", {
      ern: BUCKET,
      prefix: "2026/",
      includeDirectories: false,
      count: 12,
    });

    assert.equal(await esm.countObjects(BUCKET, { prefix: "2026/" }), 12);
    assert.deepEqual(gateway.last().json(), {
      ern: BUCKET,
      prefix: "2026/",
      includeDirectories: false,
    });

    gateway.answer("esm", "count-objects", {
      ern: BUCKET,
      prefix: "",
      includeDirectories: true,
      count: 15,
    });

    assert.equal(await esm.countObjects(BUCKET, { includeDirectories: true }), 15);
    assert.deepEqual(gateway.last().json(), {
      ern: BUCKET,
      prefix: "",
      includeDirectories: true,
    });
  });

  it("counts by a match type, and leaves the default off the wire", async () => {
    gateway.answer("esm", "count-objects", { ern: BUCKET, count: 4, source: "count" });

    assert.equal(await esm.countObjects(BUCKET, { prefix: "^2026/q[34]/", matchType: REGEX }), 4);
    assert.deepEqual(gateway.last().json(), {
      ern: BUCKET,
      prefix: "^2026/q[34]/",
      includeDirectories: false,
      matchType: "regex",
    });

    // PREFIX is what an older server already does, so it is not sent at all.
    await esm.countObjects(BUCKET, { prefix: "2026/", matchType: "prefix" });
    assert.equal("matchType" in gateway.last().json(), false);

    // A typo is refused before the round trip rather than after it.
    const sent = gateway.requests.length;
    await assert.rejects(esm.countObjects(BUCKET, { prefix: "x", matchType: "glob" as never }), RangeError);
    assert.equal(gateway.requests.length, sent);
  });

  it("counts buckets as the total of a one-row listing", async () => {
    gateway.answer("esm", "list-buckets", { total: 42, buckets: [{ name: "reports" }] });

    assert.equal(await esm.countBuckets({ prefix: "rep", matchType: CONTAINS, includeInternal: true }), 42);
    assert.deepEqual(gateway.last().json(), {
      prefix: "rep",
      pageSize: 1,
      pageIndex: 0,
      sortColumn: "name",
      sortDirection: "asc",
      includeInternal: true,
      matchType: "contains",
    });
  });

  it("copies a bucket, and follows the job filling it", async () => {
    gateway.answer(
      "esm",
      "copy-bucket",
      { name: "reports-copy", ern: bucketErn("reports-copy"), jobId: "job-9", sourceObjects: 120, sourceSize: 4096 },
      202,
    );
    gateway.answer("esm", "get-copy-job", {
      jobId: "job-9",
      sourceErn: BUCKET,
      targetErn: bucketErn("reports-copy"),
      state: "RUNNING",
      copiedObjects: 60,
      copiedSize: 2048,
      linkedObjects: 58,
      skippedObjects: 1,
      lastKey: "2026/q2.pdf",
      started: "2026-12-10T10:00:00Z",
      modified: "2026-12-10T10:00:05Z",
    });

    const copy = await esm.copyBucket(BUCKET, "reports-copy");
    assert.deepEqual(gateway.last().json(), { ern: BUCKET, newName: "reports-copy", notify: false });
    assert.deepEqual(
      [copy.ern, copy.jobId, copy.sourceObjects, copy.sourceSize],
      [bucketErn("reports-copy"), "job-9", 120, 4096],
    );

    await esm.copyBucket(BUCKET, "reports-copy", { notify: true });
    assert.equal(gateway.last().json()["notify"], true);

    const job = await esm.getCopyJob("job-9");
    assert.deepEqual(gateway.last().json(), { jobId: "job-9" });
    assert.equal(job.state, COPY_RUNNING);
    assert.deepEqual([job.copiedObjects, job.linkedObjects, job.skippedObjects], [60, 58, 1]);
    assert.equal(job.lastKey, "2026/q2.pdf");
    // Not sent while the job runs, and empty rather than undefined.
    assert.deepEqual([job.finished, job.error], ["", ""]);
  });

  it("tags, renames, purges and flags them", async () => {
    gateway.answer("esm", "add-bucket-tag", {});
    gateway.answer("esm", "set-bucket-tag", {});
    gateway.answer("esm", "delete-bucket-tag", {});
    gateway.answer("esm", "rename-bucket", {
      name: "archive",
      ern: bucketErn("archive"),
      objects: 7,
      subscriptions: 1,
      applications: 2,
      grants: 3,
      routes: 1,
    });
    gateway.answer("esm", "set-bucket-internal", { ern: BUCKET, name: "reports", internal: true });
    gateway.answer("esm", "purge-bucket", { ern: BUCKET, count: 7 });
    gateway.answer("esm", "delete-bucket", {});

    await esm.addBucketTag(BUCKET, "team", "finance");
    assert.deepEqual(gateway.last().json(), { ern: BUCKET, key: "team", value: "finance" });
    await esm.setBucketTag(BUCKET, "team", "ops");
    await esm.deleteBucketTag(BUCKET, "team");
    assert.deepEqual(gateway.last().json(), { ern: BUCKET, key: "team" });

    const renamed = await esm.renameBucket(BUCKET, "archive");
    assert.deepEqual([renamed.ern, renamed.objects, renamed.subscriptions], [bucketErn("archive"), 7, 1]);
    // What outside ESM named the bucket moved with it, and says so.
    assert.deepEqual([renamed.applications, renamed.grants, renamed.routes], [2, 3, 1]);

    assert.equal((await esm.setBucketInternal(BUCKET)).internal, true);
    assert.deepEqual(gateway.last().json(), { ern: BUCKET, internal: true });

    assert.equal((await esm.purgeBucket(BUCKET, "2025/")).count, 7);
    assert.deepEqual(gateway.last().json(), { ern: BUCKET, prefix: "2025/", async: false });
    await esm.deleteBucket(BUCKET);
  });

  it("deletes a bucket in the background", async () => {
    // A bucket goes with its objects, and a large one is emptied in the background first.
    gateway.answer("esm", "delete-bucket", { ern: BUCKET, async: true, jobId: "job-7", objects: 40000 }, 202);

    // The bare boolean is the older form of this call, and still means background.
    const result = await esm.deleteBucket(BUCKET, true);

    assert.deepEqual(gateway.last().json(), { ern: BUCKET, async: true, ifEmpty: false });
    assert.deepEqual([result.count, result.background, result.jobId], [40000, true, "job-7"]);

    await esm.deleteBucket(BUCKET, { background: true });
    assert.deepEqual(gateway.last().json(), { ern: BUCKET, async: true, ifEmpty: false });
  });

  it("refuses to delete a bucket that still holds something, when asked to", async () => {
    gateway.answer("esm", "delete-bucket", { ern: BUCKET, deleted: true, count: 0 });

    await esm.deleteBucket(BUCKET, { ifEmpty: true });
    assert.deepEqual(gateway.last().json(), { ern: BUCKET, async: false, ifEmpty: true });

    // The refusal is the server's, and it names the count rather than just saying no.
    gateway.answer("esm", "delete-bucket", { error: "Bucket is not empty: 3 object(s) remain." }, 409);
    await assert.rejects(
      () => esm.deleteBucket(BUCKET, { ifEmpty: true }),
      (error: EuclidServiceError) => {
        assert.deepEqual([error.action, error.status], ["delete-bucket", 409]);
        assert.match(error.reason, /3 object\(s\) remain/);
        return true;
      },
    );
  });

  it("aborts an upload and says what was discarded", async () => {
    gateway.answer("esm", "abort-upload", {
      uploadId: "upload-1",
      bucketErn: BUCKET,
      key: "onix/big.xml",
      parts: 12,
      objectRemoved: true,
    });

    const result = await esm.abortUpload("upload-1");

    assert.deepEqual(gateway.last().json(), { uploadId: "upload-1" });
    assert.deepEqual([result.key, result.parts, result.objectRemoved], ["onix/big.xml", 12, true]);
  });

  it("leaves the published object when an abandoned re-upload is aborted", async () => {
    // The row is the previous version - still published, still readable - so it is not removed,
    // and the difference is what a caller cleaning up after a failure has to be able to see.
    gateway.answer("esm", "abort-upload", { uploadId: "upload-1", parts: 3, objectRemoved: false });

    assert.equal((await esm.abortUpload("upload-1")).objectRemoved, false);
  });

  it("purges a bucket in the background", async () => {
    // Emptying a bucket can take minutes, so the server writes the work down and answers at once.
    gateway.answer("esm", "purge-bucket", { ern: BUCKET, async: true, jobId: "job-42", objects: 120000 }, 202);

    const result = await esm.purgeBucket(BUCKET, "", true);

    assert.deepEqual(gateway.last().json(), { ern: BUCKET, prefix: "", async: true });
    // "objects" here, "count" when it runs inline: the same figure at two points in the same work.
    assert.deepEqual([result.count, result.background, result.jobId], [120000, true, "job-42"]);
  });

  it("reports what encryption did not touch", async () => {
    // Both calls say what happens to the next upload; neither rewrites what is already stored, and the
    // counts are how a caller finds out.
    gateway.answer("esm", "enable-encryption", {
      ern: BUCKET,
      name: "reports",
      keyErn: "ern:ekm:key/7",
      keyId: "reports-key",
      algorithm: "AES-256",
      keyCreated: true,
      existingObjects: 42,
    });
    gateway.answer("esm", "disable-encryption", {
      ern: BUCKET,
      name: "reports",
      previousKeyErn: "ern:ekm:key/7",
      previousKeyId: "reports-key",
      encryptedObjects: 43,
    });

    const enabled = await esm.enableEncryption(BUCKET);
    assert.deepEqual(gateway.last().json(), { bucketErn: BUCKET, keyId: "" });
    assert.deepEqual([enabled.keyId, enabled.algorithm, enabled.keyCreated], ["reports-key", "AES-256", true]);
    assert.equal(enabled.existingObjects, 42);

    const disabled = await esm.disableEncryption(BUCKET);
    assert.equal(disabled.previousKeyId, "reports-key");
    assert.equal(disabled.encryptedObjects, 43);
  });
});

// -- objects -----------------------------------------------------------------------------------

describe("objects", () => {
  it("names both ends when copying, moving and renaming", async () => {
    const stored = {
      ern: `${BUCKET}/2026/q3.pdf`,
      bucketErn: BUCKET,
      key: "2026/q3.pdf",
      size: 12,
      status: "STORED",
      contentType: "application/pdf",
    };
    gateway.answer("esm", "copy-object", stored);
    gateway.answer("esm", "move-object", stored);
    gateway.answer("esm", "rename-object", stored);

    assert.equal((await esm.copyObject(BUCKET, "q3.pdf", BUCKET, "2026/q3.pdf")).key, "2026/q3.pdf");
    assert.deepEqual(gateway.last().json(), {
      sourceBucketErn: BUCKET,
      sourceKey: "q3.pdf",
      targetBucketErn: BUCKET,
      targetKey: "2026/q3.pdf",
    });
    assert.equal((await esm.moveObject(BUCKET, "q3.pdf", BUCKET, "2026/q3.pdf")).size, 12);
    assert.equal(gateway.last().action, "move-object");
    assert.equal((await esm.renameObject(BUCKET, "q3.pdf", "2026/q3.pdf")).contentType, "application/pdf");
    assert.deepEqual(gateway.last().json(), { bucketErn: BUCKET, key: "q3.pdf", newKey: "2026/q3.pdf" });
  });

  it("reports how many of the keys asked for named an object", async () => {
    // They differ when a key named nothing, which is not an error - so a caller that cares compares
    // the two.
    gateway.answer("esm", "delete-objects", { ern: BUCKET, asked: 3, objects: 2 });

    const result = await esm.deleteObjects(BUCKET, ["a", "b", "gone"]);

    assert.deepEqual(gateway.last().json(), { ern: BUCKET, keys: ["a", "b", "gone"], async: false });
    assert.deepEqual([result.asked, result.objects, result.background], [3, 2, false]);
  });

  it("touches a bucket in the background", async () => {
    gateway.answer(
      "esm",
      "touch-object",
      { ern: BUCKET, bucketName: "reports", prefix: "2026/", objects: 900, async: true },
      202,
    );

    const result = await esm.touchObject(BUCKET, { prefix: "2026/", background: true });

    assert.deepEqual(gateway.last().json(), { ern: BUCKET, prefix: "2026/", async: true });
    assert.deepEqual([result.objects, result.background, result.bucketName], [900, true, "reports"]);
  });

  it("lists one level, with the directories below it", async () => {
    gateway.answer("esm", "list-objects", {
      total: 1,
      objects: [{ key: "2026/readme.txt", size: 12 }],
      commonPrefixes: ["2026/q3/", "2026/q4/"],
    });

    const level = await esm.listObjects(BUCKET, { prefix: "2026/", delimiter: DELIMITER });

    assert.equal(gateway.last().json()["delimiter"], "/");
    assert.deepEqual(level.items.map((object) => object.key), ["2026/readme.txt"]);
    assert.deepEqual(level.commonPrefixes, ["2026/q3/", "2026/q4/"]);
  });

  it("refuses a level the server would refuse, before asking", async () => {
    const sent = gateway.requests.length;
    await assert.rejects(esm.listObjects(BUCKET, { delimiter: "|" }), RangeError);
    // A level is a path, so "2026" without its separator would name a different question.
    await assert.rejects(esm.listObjects(BUCKET, { prefix: "2026", delimiter: DELIMITER }), RangeError);
    await assert.rejects(
      esm.listObjects(BUCKET, { prefix: "2026/", delimiter: DELIMITER, matchType: CONTAINS }),
      RangeError,
    );
    assert.equal(gateway.requests.length, sent);
  });

  it("searches keys by a match type, and a subtree listing has no directories", async () => {
    await esm.putObject(BUCKET, "2026/q3.pdf", Buffer.from("a report"));

    const listed = await esm.listObjects(BUCKET, { prefix: "q3", matchType: CONTAINS });

    assert.equal(gateway.last().json()["matchType"], "contains");
    assert.equal("delimiter" in gateway.last().json(), false);
    assert.deepEqual(listed.commonPrefixes, []);
  });

  it("says whether an object exists, and cannot-tell is not no", async () => {
    gateway.answer("esm", "get-bucket", { bucket: { name: "reports", ern: BUCKET } });
    gateway.answer("esm", "get-object-size", { size: 8 });
    assert.equal(await esm.existsObject("reports", "q3.pdf"), true);
    assert.deepEqual(gateway.last().json(), { bucketErn: "reports", key: "q3.pdf" });

    gateway.answer("esm", "get-object-size", { error: "Object not found" }, 404);
    assert.equal(await esm.existsObject("reports", "q4.pdf"), false);

    // Still uploading: the record is there, the bytes are not.
    gateway.answer("esm", "get-object-size", { error: "Upload not completed" }, 409);
    assert.equal(await esm.existsObject("reports", "q5.pdf"), false);

    // A bucket that is not there is not an answer about the key.
    gateway.answer("esm", "get-bucket", { error: "Bucket not found" }, 404);
    await assert.rejects(esm.existsObject("repotrs", "q3.pdf"), EuclidServiceError);

    gateway.answer("esm", "get-bucket", { bucket: { name: "reports", ern: BUCKET } });
    gateway.answer("esm", "get-object-size", { error: "boom" }, 500);
    await assert.rejects(esm.existsObject("reports", "q3.pdf"), EuclidServiceError);
  });

  it("lists them as a page", async () => {
    await esm.putObject(BUCKET, "2026/q3.pdf", Buffer.from("a report"));

    const listed = await esm.listObjects(BUCKET, { prefix: "2026/" });

    assert.deepEqual(gateway.last().json(), {
      bucketErn: BUCKET,
      prefix: "2026/",
      pageSize: 10,
      pageIndex: 0,
      sortColumn: "name",
      sortDirection: "asc",
      includeDirectories: false,
    });
    assert.deepEqual(listed.items.map((object) => object.key), ["2026/q3.pdf"]);
    assert.equal(listed.items[0]?.size, "a report".length);
    assert.equal(listed.items[0]?.status, "STORED");
  });
});

// -- object attributes -------------------------------------------------------------------------

describe("object attributes", () => {
  it("types them on the way out and back", async () => {
    // A plain value is tagged with the type euclid stores it under, so a caller only reaches for a
    // variant when it wants a tag other than the obvious one.
    gateway.answer("esm", "set-object-attribute", {
      ern: "ern:esm:object/1",
      name: "retries",
      value: { type: "long", value: 3 },
    });
    gateway.answer("esm", "list-object-attributes", {
      ern: "ern:esm:object/1",
      total: 3,
      attributes: {
        tenant: { type: "string", value: "acme" },
        retries: { type: "long", value: 3 },
        thumbnail: { type: "binary", value: "YWJj" },
      },
    });
    gateway.answer("esm", "delete-object-attribute", {});

    const attribute = await esm.setObjectAttribute("ern:esm:object/1", "retries", 3);
    assert.deepEqual(gateway.last().json(), {
      ern: "ern:esm:object/1",
      name: "retries",
      value: { type: "long", value: 3 },
    });
    assert.deepEqual(attribute.value, { type: "long", value: 3 });

    const attributes = await esm.listObjectAttributes("ern:esm:object/1");
    assert.equal(attributes["tenant"]?.value, "acme");
    assert.deepEqual(attributes["retries"], { type: "long", value: 3 });
    // binary is base64 on the wire and bytes here, so a caller never sees the encoding.
    assert.deepEqual(attributes["thumbnail"]?.value, Buffer.from("abc"));

    await esm.deleteObjectAttribute("ern:esm:object/1", "retries");
    assert.deepEqual(gateway.last().json(), { ern: "ern:esm:object/1", name: "retries" });
  });

  it("keeps the tag an explicit variant was given", async () => {
    gateway.answer("esm", "add-object-attribute", {
      ern: "ern:esm:object/1",
      name: "count",
      value: { type: "int", value: 3 },
    });

    await esm.addObjectAttribute("ern:esm:object/1", "count", { type: "int", value: 3 });

    assert.deepEqual(gateway.last().json()["value"], { type: "int", value: 3 });
  });
});

// -- subscriptions -----------------------------------------------------------------------------

describe("subscriptions", () => {
  it("subscribes a queue to a bucket's events", async () => {
    gateway.answer("esm", "subscribe", {
      ern: "ern:esm:subscription/1",
      sourceErn: BUCKET,
      type: "SQS",
      targetErn: "ern:eqs:queue/reports",
    });
    gateway.answer("esm", "list-subscriptions", {
      total: 1,
      subscriptions: [
        {
          ern: "ern:esm:subscription/1",
          sourceErn: BUCKET,
          type: "SQS",
          targetErn: "ern:eqs:queue/reports",
          created: "2026-01-01",
        },
      ],
    });
    gateway.answer("esm", "unsubscribe", {});

    const created = await esm.subscribe(BUCKET, QUEUE, "ern:eqs:queue/reports", {
      eventTypes: [OBJECT_CREATED],
      prefix: "2026/",
    });

    assert.deepEqual(gateway.last().json(), {
      sourceErn: BUCKET,
      type: "SQS",
      targetErn: "ern:eqs:queue/reports",
      eventTypes: ["esm.object.created"],
      prefix: "2026/",
      directories: false,
    });
    assert.equal(created.ern, "ern:esm:subscription/1");

    const subscriptions = await esm.listSubscriptions(BUCKET);
    assert.deepEqual(subscriptions.map((subscription) => subscription.targetErn), ["ern:eqs:queue/reports"]);

    // The subscription's own ERN, not the bucket's and not the target's.
    await esm.unsubscribe(created.ern);
    assert.deepEqual(gateway.last().json(), { ern: "ern:esm:subscription/1" });
  });

  it("reads a delivered notification as a bucket event", () => {
    const body = JSON.stringify({
      eventType: "esm.object.created",
      bucketErn: BUCKET,
      key: "q3.pdf",
      ern: `${BUCKET}/q3.pdf`,
      size: 8,
      contentType: "application/pdf",
      md5Sum: "d41d8",
    });

    const event = parseBucketEvent(body);

    assert.deepEqual([event.eventType, event.key, event.size], ["esm.object.created", "q3.pdf", 8]);
    assert.deepEqual(parseBucketEvent(Buffer.from(body, "utf8")), event);
    // A notification that carried none reads as none rather than throwing.
    assert.deepEqual([event.attributes, event.systemAttributes], [{}, {}]);
  });

  it("carries the object's own attributes on the notification", async () => {
    // The whole point of them: whatever put the object there knows things the bucket cannot express,
    // and a subscriber that has to read the object to find out has been told the wrong thing.
    const event = parseBucketEvent(
      JSON.stringify({
        eventType: "esm.object.created",
        bucketErn: BUCKET,
        key: "incoming/onix.xml",
        size: 2048,
        attributes: { supplier: { type: "string", value: "acme" }, retries: { type: "long", value: 2 } },
        systemAttributes: { correlationId: { type: "string", value: "c-4711" } },
      }),
    );

    assert.deepEqual(event.attributes["supplier"], { type: "string", value: "acme" });
    assert.deepEqual(event.attributes["retries"], { type: "long", value: 2 });
    assert.deepEqual(event.systemAttributes["correlationId"], { type: "string", value: "c-4711" });
  });
});

// -- archiving ------------------------------------------------------------------------------------

describe("archiving", () => {
  it("archives and restores one object, by ern or by bucket and key", async () => {
    gateway.answer("esm", "archive-object", {
      ern: `${BUCKET}/q3.pdf`,
      bucketErn: BUCKET,
      key: "q3.pdf",
      lifecycleState: "ARCHIVED",
      archivedAt: "2026-11-05T09:00:00Z",
      archiveFile: "2026-11/reports.zip",
    });

    const archived = await esm.archiveObject({ bucketErn: BUCKET, key: "q3.pdf" });
    assert.deepEqual(gateway.last().json(), { bucketErn: BUCKET, key: "q3.pdf" });
    assert.equal(archived.lifecycleState, LIFECYCLE_ARCHIVED);
    // The archive holding the bytes is named: one file per month, not a file per object.
    assert.equal(archived.archiveFile, "2026-11/reports.zip");

    gateway.answer("esm", "restore-object", {
      ern: `${BUCKET}/q3.pdf`,
      bucketErn: BUCKET,
      key: "q3.pdf",
      lifecycleState: "STANDARD",
      restoredAt: "2026-11-05T09:05:00Z",
      restoredUntil: "2026-11-12T09:05:00Z",
      archiveFile: "2026-11/reports.zip",
    });

    // The ERN form, which is the other way a caller holds an object.
    const restored = await esm.restoreObject({ ern: `${BUCKET}/q3.pdf` }, 7);
    assert.deepEqual(gateway.last().json(), { ern: `${BUCKET}/q3.pdf`, days: 7 });
    assert.equal(restored.lifecycleState, LIFECYCLE_STANDARD);
    // A restore is a grace period rather than a state, and the archive stays named until it ends.
    assert.deepEqual([restored.restoredUntil, restored.archiveFile], ["2026-11-12T09:05:00Z", "2026-11/reports.zip"]);
  });

  it("leaves days out when it was not given one", async () => {
    // Zero is what says "use the covering rule's period", so sending it for an absent argument would
    // give a bucket with no rule a restore of no days at all.
    gateway.answer("esm", "restore-object", { ern: "x", lifecycleState: "STANDARD" });

    await esm.restoreObject({ ern: "x" });

    assert.deepEqual(gateway.last().json(), { ern: "x" });
  });

  it("reads an object with nothing said about its lifecycle as online", async () => {
    // What an object written before archiving existed is, and what a euclid too old to report it means.
    gateway.answer("esm", "list-objects", {
      total: 1,
      objects: [{ ern: "x", bucketErn: BUCKET, key: "q3.pdf", size: 8, status: "COMPLETED" }],
    });

    const [object] = (await esm.listObjects(BUCKET)).items;
    assert.equal(object?.lifecycleState, LIFECYCLE_STANDARD);
    assert.equal(object?.restoredUntil, "");
  });

  it("sets, reads and clears a bucket's lifecycle rules", async () => {
    const rules = [
      { id: "cold-reports", prefix: "reports/", archiveAfterDays: 90, restoreDays: 7, enabled: true },
    ];
    gateway.answer("esm", "set-bucket-lifecycle", { ern: BUCKET, name: "reports", rules });
    gateway.answer("esm", "get-bucket-lifecycle", { ern: BUCKET, name: "reports", rules });
    gateway.answer("esm", "delete-bucket-lifecycle", { ern: BUCKET, name: "reports", rules: [] });

    const set = await esm.setBucketLifecycle(BUCKET, [
      { id: "cold-reports", prefix: "reports/", archiveAfterDays: 90, restoreDays: 7 },
    ]);
    // enabled is sent either way: the server reads an absent flag as on, and a caller passing false
    // means it.
    assert.deepEqual(gateway.last().json(), {
      ern: BUCKET,
      rules: [{ id: "cold-reports", prefix: "reports/", archiveAfterDays: 90, restoreDays: 7, enabled: true }],
    });
    assert.equal(set.rules[0]?.archiveAfterDays, 90);

    assert.equal((await esm.getBucketLifecycle(BUCKET)).rules.length, 1);
    // Clearing the rules is not a restore: what is archived stays archived.
    assert.deepEqual((await esm.deleteBucketLifecycle(BUCKET)).rules, []);
  });

  it("reads a rule that says nothing about being enabled as enabled", async () => {
    gateway.answer("esm", "get-bucket-lifecycle", {
      ern: BUCKET,
      rules: [{ id: "cold", archiveAfterDays: 30, restoreDays: 3 }],
    });

    assert.equal((await esm.getBucketLifecycle(BUCKET)).rules[0]?.enabled, true);
  });
});

describe("counting and reading back", () => {
  it("says whether a count came from the counter or an actual count", async () => {
    gateway.answer("esm", "count-objects", {
      ern: BUCKET,
      prefix: "",
      includeDirectories: false,
      count: 412,
      source: "counter",
    });

    // The plain call still answers the number alone.
    assert.equal(await esm.countObjects(BUCKET), 412);

    const whole = await esm.countObjectsDetailed(BUCKET);
    // One read of the bucket's own running total, which only a count of the whole bucket can use.
    assert.deepEqual([whole.count, whole.source], [412, "counter"]);

    gateway.answer("esm", "count-objects", {
      ern: BUCKET,
      prefix: "reports/",
      includeDirectories: false,
      count: 17,
      source: "count",
    });
    const narrowed = await esm.countObjectsDetailed(BUCKET, { prefix: "reports/" });
    // Narrowing makes it a scan, and this is how a caller can tell which it just paid for.
    assert.deepEqual([narrowed.count, narrowed.source], [17, "count"]);
  });

  it("reports when an object was last read", async () => {
    // What a lifecycle rule's archiveAfterDays is measured from, which is why a rule does not archive
    // what is being used.
    gateway.answer("esm", "list-objects", {
      total: 1,
      objects: [{ ern: "x", bucketErn: BUCKET, key: "q3.pdf", lastAccessed: "2026-12-20T08:00:00Z" }],
    });

    const [object] = (await esm.listObjects(BUCKET)).items;
    assert.equal(object?.lastAccessed, "2026-12-20T08:00:00Z");
  });

  it("says which version is current after one is deleted", async () => {
    // A non-current version goes and the key reads as it did...
    gateway.answer("esm", "delete-object", {
      ern: `${BUCKET}/q3.pdf`,
      versionId: "v-1",
      currentVersionId: "v-3",
    });

    const other = await esm.deleteObject(`${BUCKET}/q3.pdf`, "v-1");
    assert.deepEqual(gateway.last().json(), { ern: `${BUCKET}/q3.pdf`, versionId: "v-1" });
    assert.equal(other.currentVersionId, "v-3");

    // ...while deleting the current one promotes the newest version left, and this says which.
    gateway.answer("esm", "delete-object", {
      ern: `${BUCKET}/q3.pdf`,
      versionId: "v-3",
      currentVersionId: "v-2",
    });
    const promoted = await esm.deleteObject(`${BUCKET}/q3.pdf`, "v-3");
    assert.deepEqual([promoted.versionId, promoted.currentVersionId], ["v-3", "v-2"]);
  });
});

// -- versioning -----------------------------------------------------------------------------------

describe("versioning", () => {
  it("turns it on, and reports it on the bucket", async () => {
    gateway.answer("esm", "set-bucket-versioning", { ern: BUCKET, name: "reports", versioning: true });
    gateway.answer("esm", "list-buckets", { total: 1, buckets: [{ name: "reports", ern: BUCKET, versioning: true }] });

    const result = await esm.setBucketVersioning(BUCKET, true);

    assert.deepEqual(gateway.last().json(), { ern: BUCKET, enabled: true });
    assert.equal(result.versioning, true);
    assert.equal((await esm.listBuckets()).items[0]?.versioning, true);

    // False is a value, not an omission: it stops new versions and keeps the ones already made.
    gateway.answer("esm", "set-bucket-versioning", { ern: BUCKET, name: "reports", versioning: false });
    await esm.setBucketVersioning(BUCKET, false);
    assert.deepEqual(gateway.last().json(), { ern: BUCKET, enabled: false });

    // The options form means the same thing as the boolean one.
    gateway.answer("esm", "set-bucket-versioning", { ern: BUCKET, name: "reports", versioning: true });
    await esm.setBucketVersioning(BUCKET, { enabled: true });
    assert.deepEqual(gateway.last().json(), { ern: BUCKET, enabled: true });
  });

  it("sets the version limit without saying anything about versioning", async () => {
    gateway.answer("esm", "set-bucket-versioning", {
      ern: BUCKET,
      name: "reports",
      versioning: true,
      maxVersions: 3,
    });

    const limited = await esm.setBucketVersioning(BUCKET, { maxVersions: 3 });

    // Only the limit: turning versioning on or off and capping the versions kept cost very different
    // amounts of disk, so the server leaves whichever was not named as it stands.
    assert.deepEqual(gateway.last().json(), { ern: BUCKET, maxVersions: 3 });
    // Both come back whichever was asked for.
    assert.deepEqual([limited.versioning, limited.maxVersions], [true, 3]);

    // Zero is a value, not an omission: it takes the limit off.
    gateway.answer("esm", "set-bucket-versioning", { ern: BUCKET, name: "reports", versioning: true, maxVersions: 0 });
    await esm.setBucketVersioning(BUCKET, { maxVersions: 0 });
    assert.deepEqual(gateway.last().json(), { ern: BUCKET, maxVersions: 0 });
  });

  it("refuses a call that names neither before the round trip", async () => {
    // The server refuses it too; this just says so without a request.
    await assert.rejects(() => esm.setBucketVersioning(BUCKET, {}), /enabled, maxVersions, or both/);
  });

  it("reports the limit on the bucket and beside a version listing", async () => {
    gateway.answer("esm", "list-buckets", {
      total: 1,
      buckets: [{ name: "reports", ern: BUCKET, versioning: true, maxVersions: 3 }],
    });
    gateway.answer("esm", "list-object-versions", {
      bucketErn: BUCKET,
      key: "q3.pdf",
      versioning: true,
      maxVersions: 3,
      total: 2,
      versions: [{ versionId: "v-3", latest: true }, { versionId: "v-2" }],
    });

    assert.equal((await esm.listBuckets()).items[0]?.maxVersions, 3);

    // Worth reading beside the versions: a listing shorter than the key's history is the limit
    // having pruned the oldest, not a listing that lost anything.
    const listing = await esm.listObjectVersions(BUCKET, "q3.pdf");
    assert.equal(listing.maxVersions, 3);
    assert.equal(listing.versions.length, 2);
  });

  it("reads a bucket that says nothing about a limit as keeping every version", async () => {
    // 0 is the server's own "keep them all", and what a bucket written before the limit existed means.
    gateway.answer("esm", "list-buckets", { total: 1, buckets: [{ name: "reports", ern: BUCKET }] });

    assert.equal((await esm.listBuckets()).items[0]?.maxVersions, 0);
  });

  it("lists every version of a key, with the current one marked", async () => {
    gateway.answer("esm", "list-object-versions", {
      bucketErn: BUCKET,
      key: "q3.pdf",
      ern: `${BUCKET}/q3.pdf`,
      versioning: true,
      total: 2,
      versions: [
        { versionId: "v-2", latest: true, size: 2048, md5Sum: "bbb", contentType: "application/pdf", status: "COMPLETED" },
        { versionId: "v-1", latest: false, size: 1024, md5Sum: "aaa", status: "COMPLETED", lifecycleState: "ARCHIVED" },
      ],
    });

    const listing = await esm.listObjectVersions(BUCKET, "q3.pdf");

    assert.deepEqual(gateway.last().json(), { bucketErn: BUCKET, key: "q3.pdf" });
    assert.deepEqual([listing.total, listing.versioning], [2, true]);
    // latest marks the current object; the rest are what uploads replaced.
    assert.deepEqual(listing.versions.map((version) => version.latest), [true, false]);
    assert.deepEqual([listing.versions[0]?.versionId, listing.versions[0]?.size], ["v-2", 2048]);
    // A version can be archived like any other object, and one that says nothing is online.
    assert.deepEqual(
      [listing.versions[0]?.lifecycleState, listing.versions[1]?.lifecycleState],
      [LIFECYCLE_STANDARD, LIFECYCLE_ARCHIVED],
    );
  });

  it("says when an upload changed nothing", async () => {
    // A versioning bucket ignores an upload of the bytes the key already holds: no row, no file, no
    // event. The object is there, so this is not a failure - it is the one thing a plain "stored"
    // answer could not have told the caller.
    const stored = await esm.putObject(BUCKET, "q3.pdf", Buffer.from("a report"));
    assert.equal(stored.unchanged, false);
    assert.equal(stored.versionId, "");
  });

  it("reads and deletes one version rather than the key", async () => {
    gateway.answer("esm", "delete-object", {});

    // Without a version the key goes, versions and all...
    await esm.deleteObject(`${BUCKET}/q3.pdf`);
    assert.deepEqual(gateway.last().json(), { ern: `${BUCKET}/q3.pdf` });

    // ...and with one, only that version does, which is the only way a kept version is removed.
    await esm.deleteObject(`${BUCKET}/q3.pdf`, "v-1");
    assert.deepEqual(gateway.last().json(), { ern: `${BUCKET}/q3.pdf`, versionId: "v-1" });
  });

  it("asks for a version by header on an inline read", async () => {
    await esm.putObject(BUCKET, "q3.pdf", Buffer.from("a report"));

    // The bucket and the key travel as headers because the request carries bytes rather than a body;
    // a version is asked for the same way.
    await esm.getObject(BUCKET, "q3.pdf", 1024, "v-1");
    assert.equal(gateway.last().headers["x-euclid-version-id"], "v-1");

    await esm.getObject(BUCKET, "q3.pdf", 1024);
    assert.equal(gateway.last().headers["x-euclid-version-id"], undefined);
  });
});

// -- holding a bucket's events --------------------------------------------------------------------

describe("stopping a bucket", () => {
  it("holds its events and lets them go again", async () => {
    gateway.answer("esm", "stop-bucket", { ern: BUCKET, name: "reports", stopped: true, held: 12 });

    const stopped = await esm.stopBucket(BUCKET);
    assert.deepEqual(gateway.last().json(), { ern: BUCKET });
    // The objects are untouched: what stops is the notifications, and they are kept rather than dropped.
    assert.deepEqual([stopped.stopped, stopped.held], [true, 12]);

    gateway.answer("esm", "start-bucket", { ern: BUCKET, name: "reports", stopped: false, released: 12 });
    const started = await esm.startBucket(BUCKET);
    assert.deepEqual([started.stopped, started.released], [false, 12]);
  });

  it("reports the flag on the bucket itself", async () => {
    gateway.answer("esm", "list-buckets", {
      total: 1,
      buckets: [{ name: "reports", ern: BUCKET, stopped: true }],
    });

    assert.equal((await esm.listBuckets()).items[0]?.stopped, true);
  });
});

// -- verifying ------------------------------------------------------------------------------------

describe("verifying objects", () => {
  it("checks a page and says where to carry on", async () => {
    gateway.answer("esm", "verify-objects", {
      bucketErn: BUCKET,
      afterKey: "",
      scanned: 10000,
      checked: 9994,
      skipped: 6,
      nextKey: "reports/q3.pdf",
      problems: [
        {
          key: "reports/q1.pdf",
          ern: `${BUCKET}/reports/q1.pdf`,
          problem: "size-mismatch",
          recordedSize: 2048,
          fileSize: 1024,
          expectedFileSize: 2048,
          internalName: "a1b2c3",
          internalDir: "2026/11",
          created: "2026-11-01",
        },
      ],
    });

    const result = await esm.verifyObjects(BUCKET, { limit: 10000 });

    assert.deepEqual(gateway.last().json(), { bucketErn: BUCKET, limit: 10000 });
    // Scanned, checked and skipped are three different numbers: an upload in progress, an archived
    // object and a directory marker are skipped rather than reported as problems.
    assert.deepEqual([result.scanned, result.checked, result.skipped], [10000, 9994, 6]);
    assert.equal(result.problems[0]?.problem, "size-mismatch");
    assert.deepEqual([result.problems[0]?.recordedSize, result.problems[0]?.fileSize], [2048, 1024]);
    // A full page may have more behind it, and the next request carries on by key rather than index.
    assert.equal(result.nextKey, "reports/q3.pdf");

    gateway.answer("esm", "verify-objects", { bucketErn: BUCKET, scanned: 11, checked: 11, nextKey: "" });
    const last = await esm.verifyObjects(BUCKET, { afterKey: "reports/q3.pdf" });
    assert.deepEqual(gateway.last().json(), { bucketErn: BUCKET, afterKey: "reports/q3.pdf" });
    // Empty is the end of the bucket, which is what stops a caller looping.
    assert.equal(last.nextKey, "");
  });

  it("deletes the kinds asked for, and records a refusal rather than stopping", async () => {
    const problem = (key: string, kind: string) => ({ key, ern: `${BUCKET}/${key}`, problem: kind });
    gateway.answer("esm", "verify-objects", {
      bucketErn: BUCKET,
      scanned: 3,
      checked: 3,
      nextKey: "",
      problems: [problem("a", "missing"), problem("b", "short"), problem("c", "empty")],
    });
    gateway.on("esm", "delete-object", (request) =>
      request.json()["ern"] === `${BUCKET}/c` ? [409, { error: "object is locked" }] : [200, {}],
    );

    const result = await esm.verifyObjects(BUCKET, { deleteKinds: NOTHING_LEFT });

    // Not sent: the deleting is this client's, through delete-object, as euclid-cli does it.
    assert.equal("deleteKinds" in requestsFor("verify-objects")[0]!.json(), false);
    assert.deepEqual(
      requestsFor("delete-object").map((request) => request.json()["ern"]),
      [`${BUCKET}/a`, `${BUCKET}/c`],
    );
    const [missing, short, empty] = result.problems;
    assert.equal(missing?.deleted, true);
    // A kind nobody asked for is left alone, and says nothing about deleting.
    assert.equal(short?.deleted, undefined);
    assert.equal(empty?.deleted, false);
    assert.match(empty?.deleteError ?? "", /409/);
  });

  it("refuses an unknown kind before checking anything", async () => {
    const sent = gateway.requests.length;
    await assert.rejects(esm.verifyObjects(BUCKET, { deleteKinds: ["mising"] }), RangeError);
    assert.equal(gateway.requests.length, sent);
  });
});

// -- objects, in bytes ---------------------------------------------------------------------------

describe("objects in bytes", () => {
  it("puts and gets one in a single request", async () => {
    const stored = await esm.putObject(BUCKET, "q3.pdf", Buffer.from("a report"));

    assert.deepEqual(storage.object(BUCKET, "q3.pdf"), Buffer.from("a report"));
    assert.deepEqual([stored.key, stored.size, stored.status], ["q3.pdf", 8, "STORED"]);
    // The bytes go over the wire as bytes, not as base64 inside a JSON field.
    assert.deepEqual(gateway.last().body, Buffer.from("a report"));
    assert.equal(gateway.last().headers["x-euclid-bucket-ern"], BUCKET);
    assert.equal(gateway.last().headers["content-type"], "application/octet-stream");

    assert.deepEqual(await esm.getObject(BUCKET, "q3.pdf"), Buffer.from("a report"));
  });

  it("stores a string as its UTF-8 bytes", async () => {
    await esm.putObject(BUCKET, "notes.txt", "grüße\n");

    assert.deepEqual(storage.object(BUCKET, "notes.txt"), Buffer.from("grüße\n", "utf8"));
  });

  it("carries both attribute maps", async () => {
    await esm.putObject(BUCKET, "q3.pdf", Buffer.from("a report"), {
      attributes: { tenant: "acme", retries: 3 },
      systemAttributes: { priority: "LOW" },
    });

    assert.deepEqual(storage.attributes(BUCKET, "q3.pdf"), {
      tenant: { type: "string", value: "acme" },
      retries: { type: "long", value: 3 },
    });
    // euclid's own envelope, never mixed into the caller's: this is what carries a producer's priority
    // across a hop through a bucket.
    assert.deepEqual(storage.systemAttributes(BUCKET, "q3.pdf"), {
      priority: { type: "string", value: "LOW" },
    });
  });

  it("says nothing about attributes when there are none", async () => {
    await esm.putObject(BUCKET, "q3.pdf", Buffer.from("a report"));

    assert.equal(storage.attributes(BUCKET, "q3.pdf"), undefined);
    assert.equal(gateway.last().headers["x-euclid-attributes"], undefined);
  });

  it("says so when an object is too large for one response", async () => {
    await esm.putObject(BUCKET, "big", Buffer.alloc(100, "x"));

    await assert.rejects(
      () => esm.getObject(BUCKET, "big", 50),
      (error: EuclidServiceError) => {
        assert.equal(error.status, 413);
        assert.equal(error.reason, "Object too large for a single response");
        return true;
      },
    );
  });

  it("uploads and downloads a file in parts", async () => {
    const source = path("q3.pdf");
    // 12032 bytes: three parts at this part size, the last one short.
    const content = Buffer.concat(Array.from({ length: 47 }, () => Buffer.from(Array.from({ length: 256 }, (_, i) => i))));
    await writeFile(source, content);

    const stored = await esm.uploadFile(BUCKET, "2026/q3.pdf", source, { partSize: 5000, concurrency: 3 });

    assert.deepEqual(storage.object(BUCKET, "2026/q3.pdf"), content);
    assert.equal(stored.size, content.length);
    const parts = requestsFor("upload-part");
    const numbers = parts.map((request) => Number(request.headers["x-euclid-part-number"]));
    assert.deepEqual([...numbers].sort((left, right) => left - right), [1, 2, 3]);
    assert.deepEqual(
      parts
        .slice()
        .sort((left, right) => Number(left.headers["x-euclid-part-number"]) - Number(right.headers["x-euclid-part-number"]))
        .map((request) => request.body.length),
      [5000, 5000, 2032],
    );
    // The concurrency is declared up front so the gateway's autoscaler can ramp toward it.
    assert.equal(storage.declaredConcurrency.at(-1), "3");

    const target = path("downloaded", "q3.pdf");
    const written = await esm.downloadFile(BUCKET, "2026/q3.pdf", target, { partSize: 5000, concurrency: 3 });

    assert.equal(written, content.length);
    assert.deepEqual(await readFile(target), content);
    assert.equal(requestsFor("download-part").length, 3);
    assert.equal(gateway.last().action, "complete-download");
  });

  it("downloads a small object in one request", async () => {
    // A download's size is not known before asking, so the single-request path is tried first and 413
    // is what says it was not enough.
    await esm.putObject(BUCKET, "small", Buffer.from("a report"));

    const written = await esm.downloadFile(BUCKET, "small", path("small"), { partSize: 5000 });

    assert.equal(written, 8);
    assert.deepEqual(await readFile(path("small"), "utf8"), "a report");
    assert.deepEqual(
      gateway.requests.filter((request) => request.target === "esm").map((request) => request.action),
      ["put-object", "get-object"],
    );
  });

  it("sends one put-object for a file below the part size", async () => {
    // One part is not a multipart upload. create-upload, upload-part and complete-upload are three
    // round trips, and on the server an upload directory, a part file, an assembly pass and a
    // separate MD5 - none of which buys anything when there is only ever going to be one part.
    // Measured before this existed: 0.94 parts per upload, and 793,614 objects written in an hour
    // with every one of them under a kilobyte.
    await writeFile(path("q3.pdf"), "a report");

    await esm.uploadFile(BUCKET, "q3.pdf", path("q3.pdf"), { partSize: 5000 });

    assert.deepEqual(storage.object(BUCKET, "q3.pdf"), Buffer.from("a report"));
    assert.equal(requestsFor("put-object").length, 1);
    assert.equal(requestsFor("create-upload").length, 0);
    assert.equal(requestsFor("upload-part").length, 0);
  });

  it("still uses multipart for a file exactly one part long", async () => {
    // The boundary, stated rather than left to the reader: strictly below goes whole, equal does not.
    await writeFile(path("q3.pdf"), "a report");

    await esm.uploadFile(BUCKET, "q3.pdf", path("q3.pdf"), { partSize: 8 });

    assert.equal(requestsFor("create-upload").length, 1);
    assert.equal(requestsFor("put-object").length, 0);
  });

  it("carries the attributes of a small upload too", async () => {
    // put-object takes them on its own headers, so a file that changed route could lose the
    // metadata whatever put it there knows about it.
    await writeFile(path("q3.pdf"), "a report");

    await esm.uploadFile(BUCKET, "q3.pdf", path("q3.pdf"), {
      partSize: 5000,
      attributes: { tenant: "acme" },
      systemAttributes: { priority: "HIGH" },
    });

    const put = requestsFor("put-object")[0];
    assert.deepEqual(JSON.parse(put.headers["x-euclid-attributes"] as string), {
      tenant: { type: "string", value: "acme" },
    });
    assert.deepEqual(JSON.parse(put.headers["x-euclid-system-attributes"] as string), {
      priority: { type: "string", value: "HIGH" },
    });
  });

  it("still makes an object out of an empty file", async () => {
    await writeFile(path("empty"), Buffer.alloc(0));

    await esm.uploadFile(BUCKET, "empty", path("empty"));

    // It used to create an upload, send one empty part and complete it - three calls to store
    // nothing, with the part manufactured because an empty file yields none. The object is the
    // same either way.
    assert.deepEqual(storage.object(BUCKET, "empty"), Buffer.alloc(0));
    assert.equal(requestsFor("put-object").length, 1);
    assert.equal(requestsFor("create-upload").length, 0);
  });

  it("rides the upload's attributes on the call that completes it", async () => {
    // Rather than adding them afterwards: the row the server writes when it finishes assembling is
    // built from what completing the upload was given, so an attribute added later is overwritten.
    await writeFile(path("q3.pdf"), "a report");

    // partSize 2 against 8 bytes: four parts, so this stays a multipart upload. Left at the
    // default the file goes up whole and there is no complete-upload to assert on.
    await esm.uploadFile(BUCKET, "q3.pdf", path("q3.pdf"), {
      partSize: 2,
      attributes: { tenant: "acme" },
      systemAttributes: { priority: "HIGH" },
    });

    const complete = requestsFor("complete-upload").at(-1)!;
    assert.deepEqual(JSON.parse(complete.headers["x-euclid-attributes"]!), {
      tenant: { type: "string", value: "acme" },
    });
    assert.deepEqual(JSON.parse(complete.headers["x-euclid-system-attributes"]!), {
      priority: { type: "string", value: "HIGH" },
    });
  });
});

// -- retries -------------------------------------------------------------------------------------

describe("retries", () => {
  it("sends a part that failed transiently again", async () => {
    await writeFile(path("q3.pdf"), "a report");
    storage.failNext("upload-part", 2);

    // partSize 8 is exactly the file: one part, still multipart, so the count is about the
    // retry rather than about how many pieces the file was cut into.
    await esm.uploadFile(BUCKET, "q3.pdf", path("q3.pdf"), { partSize: 8, concurrency: 1 });

    assert.deepEqual(storage.object(BUCKET, "q3.pdf"), Buffer.from("a report"));
    assert.equal(requestsFor("upload-part").length, 3);
  });

  it("retries the calls bracketing a transfer too", async () => {
    // They run once per transfer rather than once per part, but giving up on a transient failure there
    // discards the whole file.
    await writeFile(path("q3.pdf"), "a report");
    storage.failNext("create-upload", 1);
    storage.failNext("complete-upload", 1);

    await esm.uploadFile(BUCKET, "q3.pdf", path("q3.pdf"), { partSize: 8 });

    assert.deepEqual(storage.object(BUCKET, "q3.pdf"), Buffer.from("a report"));
    assert.equal(requestsFor("create-upload").length, 2);
  });

  it("gives up with the server's reason when a part keeps failing", async () => {
    await writeFile(path("q3.pdf"), "a report");
    storage.failNext("upload-part", 99);

    await assert.rejects(
      () => esm.uploadFile(BUCKET, "q3.pdf", path("q3.pdf"), { partSize: 8 }),
      (error: EuclidServiceError) => {
        assert.deepEqual([error.target, error.action, error.status], ["esm", "upload-part", 500]);
        assert.equal(error.reason, "Storage temporarily unavailable");
        return true;
      },
    );
    assert.equal(requestsFor("upload-part").length, MAX_PART_ATTEMPTS);
  });

  it("does not retry a rejected part", async () => {
    // A 4xx means the request itself is wrong, and a repeat would be answered identically.
    await writeFile(path("q3.pdf"), "a report");
    storage.failNext("upload-part", 99, 400);

    await assert.rejects(
      () => esm.uploadFile(BUCKET, "q3.pdf", path("q3.pdf"), { partSize: 8 }),
      (error: EuclidServiceError) => {
        assert.equal(error.status, 400);
        return true;
      },
    );
    assert.equal(requestsFor("upload-part").length, 1);
  });

  it("refuses a part size of nothing before anything is sent", async () => {
    // It would otherwise upload the file as one empty part and call it stored, which is a corrupt
    // object rather than an error.
    await writeFile(path("q3.pdf"), "a report");

    await assert.rejects(() => esm.uploadFile(BUCKET, "q3.pdf", path("q3.pdf"), { partSize: 0 }), /partSize/);
    await assert.rejects(() => esm.downloadFile(BUCKET, "q3.pdf", path("out"), { partSize: 0 }), /partSize/);

    assert.deepEqual(gateway.requests.filter((request) => request.target === "esm"), []);
  });

  it("opens no session when downloading an object that is not there", async () => {
    // The single-request attempt is also what finds out the object does not exist, and a 404 is not the
    // 413 that means "too large for this path".
    await assert.rejects(
      () => esm.downloadFile(BUCKET, "missing", path("missing")),
      (error: EuclidServiceError) => {
        assert.equal(error.status, 404);
        return true;
      },
    );
    assert.deepEqual(
      gateway.requests.filter((request) => request.target === "esm").map((request) => request.action),
      ["get-object"],
    );
  });
});

// -- authentication ------------------------------------------------------------------------------

describe("how ESM authenticates", () => {
  it("signs the JSON actions and presents the token for the byte actions", async () => {
    // The one place the SDKs deliberately agree to use the token: an object's bytes are written the
    // same way by euclid-cli, euclid-jdk, euclid-pdk and this client.
    await esm.listObjects(BUCKET);
    assert.equal(gateway.last().auth, "sigv4");
    assert.equal(gateway.last().headers["x-euclid-target"], "esm");

    await esm.putObject(BUCKET, "q3.pdf", Buffer.from("a report"));
    assert.equal(gateway.last().auth, "bearer");
  });

  it("signs the bytes too when the session asked for signatures", async () => {
    // It asked not to be handed a token quietly, and hashing raw bytes here is exact - so the signature
    // covers the object as it went over the wire, which the gateway verifies.
    const signing = await Euclid.forServer(gateway.baseUrl).login("jens", "secret", { auth: AUTH_SIGNATURE });
    try {
      await signing.esm().putObject(BUCKET, "q3.pdf", Buffer.from("a report"));
    } finally {
      signing.close();
    }

    assert.equal(gateway.last().auth, "sigv4");
    assert.equal(gateway.last().subject, "jens");
  });

  it("follows the session it came from", async () => {
    // A namespace changed between two calls scopes the second one: the client reads the session rather
    // than a copy of it taken when it was created.
    gateway.answer("eam", "change-namespace", {});

    await esm.listObjects(BUCKET);
    assert.equal(gateway.last().headers["x-euclid-namespace"], undefined);

    await session.changeNamespace("development");
    await esm.listObjects(BUCKET);
    assert.equal(gateway.last().headers["x-euclid-namespace"], "development");

    // The same client each time, so an application that calls esm() per operation pays for one
    // connection rather than one per call.
    assert.equal(session.esm(), esm);
  });
});

// -- escape hatch ---------------------------------------------------------------------------------

describe("call", () => {
  it("reaches an ESM action this SDK does not wrap", async () => {
    gateway.answer("esm", "some-future-action", { ok: true });

    assert.deepEqual(await esm.call("some-future-action", { x: 1 }), { ok: true });
    assert.deepEqual(gateway.last().json(), { x: 1 });
    assert.equal(gateway.last().auth, "sigv4");
  });

  it("sets the priority its notifications are sent with", async () => {
    gateway.answer("esm", "set-bucket-priority", { ern: BUCKET, name: "inbox", priority: "HIGH" });

    const result = await esm.setBucketPriority(BUCKET, "HIGH");

    assert.equal(result.priority, "HIGH");
    assert.deepEqual(gateway.last().json(), { ern: BUCKET, priority: "HIGH" });
  });

  it("clears a bucket priority by sending the field empty", async () => {
    // Empty is an instruction here, not an omission: it is the only way back to letting the target
    // queue's own default decide. Leaving the field out would ask the server to change nothing.
    gateway.answer("esm", "set-bucket-priority", { ern: BUCKET, name: "inbox", priority: "" });

    await esm.setBucketPriority(BUCKET);

    assert.deepEqual(gateway.last().json(), { ern: BUCKET, priority: "" });
  });

  it("only carries a priority into create-bucket when there is one", async () => {
    gateway.answer("esm", "create-bucket", { name: "inbox", ern: BUCKET });

    await esm.createBucket("inbox");
    // Absent rather than empty, so an older installation is not handed a field it has no meaning for.
    assert.equal("priority" in (gateway.last().json() as object), false);

    await esm.createBucket("inbox", false, "HIGH");
    assert.equal((gateway.last().json() as { priority: string }).priority, "HIGH");
  });

  it("answers metrics unparsed", async () => {
    gateway.answer("esm", "get-metrics", { items: [{ name: "esm-objects", value: 3 }] });

    assert.deepEqual(await esm.metrics(), { items: [{ name: "esm-objects", value: 3 }] });
  });
});

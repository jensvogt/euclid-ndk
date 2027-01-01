# euclid-ndk

![Release](https://img.shields.io/github/v/release/jensvogt/euclid-ndk)
![Downloads](https://img.shields.io/npm/dm/euclid-ndk?label=downloads)
![License](https://img.shields.io/github/license/jensvogt/euclid-ndk)
![Language](https://img.shields.io/github/languages/top/jensvogt/euclid-ndk)
![CI](https://img.shields.io/github/actions/workflow/status/jensvogt/euclid-ndk/node.yml)

Node.js client library for the [euclid](https://github.com/jensvogt/euclid) server.

Fifteen modules so far. EAM - euclid's access management module - is where a login comes from; ESM
(storage), EQS (queues), ENS (notifications), EKM (keys), EKV (tables), EAP (applications), ESS (secrets),
EAG (the API gateway), ETS (FTP and SFTP servers), EMO (monitoring), EMM (the module manager itself),
EDS (DNS), EES (euclid's own events) and EAD (the audit trail) are reached from the session it hands
back. EMD is the one still to come, and speaks the same protocol over the same client.

Requires Node 20 or newer, and **has no dependencies**. Installing this SDK does not bring a TLS
stack, an HTTP client and a JSON parser along with it: the wire protocol is JSON over HTTP and the
signatures are HMAC-SHA256, all of which node's standard library already covers. TypeScript is a
development dependency, not a runtime one - what npm ships is JavaScript with its declarations
beside it.

## Installation

```bash
npm install euclid-ndk
```

ESM only, with types: `import { Euclid } from "euclid-ndk"`. A CommonJS application can reach it
with `await import("euclid-ndk")`.

## Usage

Log in once and reuse the session:

```ts
import { Euclid } from "euclid-ndk";

const session = await Euclid.forServer("https://euclid.example.com").login("jens", "secret");

const users = await session.listUsers({ prefix: "j", pageSize: 25 });
for (const user of users.items) console.log(user.userId, user.email);

session.close();
```

The builder form takes the same options one at a time, which reads better when there are several:

```ts
import { Euclid, RFC9421 } from "euclid-ndk";

const session = await Euclid.forServer("https://euclid.example.com")
  .access()
  .credentials("jens", "secret")
  .namespace("development")
  .signingScheme(RFC9421)
  .caCertPath("/etc/euclid/euclid_cert.crt")
  .login();
```

A session holds a connection, so close it when you are done:

```ts
try {
  await session.createAccount("111", "acme", "an account");
} finally {
  session.close();
}
```

Every listing answers with a page - `total` is how many exist, `items` is the page:

```ts
const { total, items } = await session.listAccounts({ pageSize: 5 });
```

The other modules hang off that session - `session.esm()`, `session.eqs()`, `session.ens()`,
`session.ekm()`, `session.ekv()`, `session.eap()`, `session.ess()`, `session.eag()`, `session.ets()`, `session.emo()`,
`session.emm()`, `session.eds()`, `session.ees()`, `session.ead()` - and each answers
with the same client every time, so asking for one inside a loop costs one connection rather than one
per iteration:

```ts
const esm = session.esm();
const bucket = await esm.createBucket("reports");
await esm.uploadFile(bucket.ern, "2026/q3.pdf", "q3.pdf");
```

### The credentials cache

`login()` writes `~/.euclid/credentials` and reads it back on the next call, so logging in twice
costs one round trip. It is the same file `euclid-cli`, `euclid-jdk` and `euclid-pdk` use, with the
same field names, so a login from any of the four is picked up by the others.
`EUCLID_CREDENTIALS_FILE` overrides the path, which is also how euclid hands a managed application
its own credentials. A file the manager wrote names the server `endpoint` where a file this SDK wrote
names it `baseUrl`; both are read, so a managed application does not end up with a valid token and no
idea where to send it.

Pass `useCache(false)` to force a fresh login and leave the file alone.

`refreshSession()` trades the token in hand for a new one and **adopts it**: the session's own token is
replaced and the cache rewritten, so every module client built from it keeps working. A login is not the
way to renew a token - a password is not always to hand, and an access key is not either - and the server
reissues the access key rather than minting a new one, so nothing signed stops verifying. A euclid-managed
application wants `tokenProvider` instead, since euclid rewrites its credentials file before the token in
it expires.

`changeUserId` moves an identity rather than a row: a grant's principal, an application's technical
identity and the audit trail all name a user by its ID, so the rename takes all of them - and is refused
with 409, naming the application, when a running application would be left authenticating as nobody.

### Account and namespace scope

Everything euclid stores belongs to an account and a namespace. The account is the logged-in user's; the
namespace is the session's, and travels as `x-euclid-namespace` on every request - set it with `namespace()`
at login or `changeNamespace` later, and read it back from `session.namespace`. Empty means the account root,
which is a scope like any other rather than "all of them".

That pair is what a **name** is unique within, so a bare name always means "mine, here":

```ts
await session.changeNamespace("development");
const ern = await session.eqs().getQueueErn("orders");   // development's orders queue

await session.changeNamespace("production");
const other = await session.eqs().getQueueErn("orders"); // a different queue, same name
```

The same holds for a bucket name, a topic name, an EKV table name, an EAP application ID and an EAG route ID:
two namespaces can each have one of that name, and neither can reach the other's by naming it. An **ERN**
carries its scope, so anything that takes one is unambiguous whatever the session is scoped to - which is why
most calls here take ERNs and only the `get*Ern` lookups take names.

Listings are scoped the same way. `listTables`, `listApplications` and `listRoutes` show what this session
could then address rather than everything the installation holds; `changeNamespace` is how to look elsewhere.

Two places treat a namespace as a filter rather than as a scope, because the server does:

* `purgeAllQueues` and `purgeAllTopics` take a `namespace`, where **empty means every namespace of the
  account**. Their defaults differ - the queue one purges the account, the topic one the session's namespace -
  and each keeps what it shipped with; `EVERY_NAMESPACE` asks for all of them explicitly.
* `updateApplication({ namespace })` *moves* an application, since the namespace is part of what identifies
  it. See [What EAP covers](#what-eap-covers).

### Signing

A login returns two credentials: a bearer token, and - when the user has one - an access key and
secret. By default a session signs with the access key when it has one and presents the token
otherwise, which is what `AUTH_AUTO` means. euclid accepts either for every action.

```ts
import { AUTH_BEARER } from "euclid-ndk";

const session = await Euclid.forServer(url).login("jens", "secret", { auth: AUTH_BEARER });
```

Two signing schemes are implemented, both keyed by the same access key and secret:

| Scheme | Where the signature travels | Notes |
| --- | --- | --- |
| `SIGV4` | `Authorization`, plus `x-amz-date` and `x-amz-content-sha256` | The default, and what euclid has understood from the start |
| `RFC9421` | `Signature` and `Signature-Input`, plus `Content-Digest` | [RFC 9421](https://www.rfc-editor.org/rfc/rfc9421.html) HTTP Message Signatures, the standard scheme meant to replace it |

Both cover a **fixed** set of headers rather than a set the request declares: the method, path and
authority, the body digest, and the `x-euclid-account-id`, `x-euclid-action`, `x-euclid-region`,
`x-euclid-target` and `x-euclid-user-id` headers that carry what the request is asking for and on
whose behalf. euclid's server compares that list against its own for exact equality, so a signature
covering more, fewer, or the same components in another order is rejected. `x-euclid-namespace` is
*not* covered - a real gap rather than a simplification, and one that has to be closed on both sides
at once.

Verification is implemented too, not just signing, and is what the test suite's fake gateway uses:

```ts
import { SignableRequest, signingSchemeOf } from "euclid-ndk";

const request = new SignableRequest("POST", "/")
  .headersFrom(incomingHeaders)
  .setBody(incomingBody)
  .setScheme("https");

const scheme = signingSchemeOf(request);
const keyId = scheme?.verify(request, lookupSecret) ?? null;
```

### TLS

`https://` URLs are verified against the system trust store. A euclid deployment usually presents
its own certificate, so `/etc/euclid/euclid_cert.crt` is trusted *alongside* the system store when
that file exists - the same default `euclid-cli --ca-cert` uses. Node replaces the trust store when
it is given a CA, so the union is spelled out here rather than assumed. Point `caCertPath` elsewhere,
or pass `verify(false)` for a development server whose certificate nothing vouches for.

### Errors

| Error | Thrown when |
| --- | --- |
| `EuclidAuthenticationError` | a login was refused |
| `EuclidServiceError` | a module refused or failed an action; carries `target`, `action`, `status` and `reason` |
| `EuclidError` | base class for both |

`reason` is the server's own message, pulled out of the `{"error": "..."}` body every euclid module
answers failures with.

### Retries

Two, both narrow on purpose:

* A request that failed because the connection was closed while it sat idle is sent again once, on a
  fresh connection. Only failures that produced no response at all qualify.
* A 401 whose body says the credentials had expired is sent again once with rebuilt headers, if
  rebuilding them produces something different. A wrong password or a missing permission is answered
  once, as before.

For a process that outlives its token, set `session.tokenProvider` to something that re-reads the
credentials file; the retry then has a fresh token to use.

### Searching a listing

Every listing that takes a `prefix` also takes a `matchType`, which says what the text is:

```ts
import { CONTAINS, REGEX } from "euclid-ndk";

await session.eqs().listQueues({ prefix: "orders", matchType: CONTAINS });
await session.eqs().listMessages(queueErn, { body: "order 17", matchType: CONTAINS });
const count = await session.ens().countTopics({ prefix: "^audit-", matchType: REGEX });
```

`PREFIX` (the default), `ENDS_WITH` and `CONTAINS` take the text literally, so `a.b` does not also find
`aXb`; `REGEX` reads it as MongoDB's (PCRE) dialect, unanchored unless it starts with `^` or ends with `$`.
The server refuses an expression it cannot compile with a 400 rather than answering an empty page, which
would read as "nothing matched". `total` on a page counts the matches. The default is left out of the
request rather than sent, so a listing that asks for nothing new is the one an older server already
understood. `countQueues` and `countTopics` are the total of a one-row listing, which is how `euclid-cli`
counts them too.

## What EAM covers

| Method | Action |
| --- | --- |
| `listUsers`, `getUser`, `register`, `deleteUser` | users |
| `sendRegistrationCode` | emailing a code to verify an address before the user exists |
| `changeUserId`, `changeEmail` | renaming a user, or giving them another address to log in with, as an administrator |
| `copyUser`, `copyUserGroup` | a new user who stands where another stands; a group with another's members and grants |
| `changePassword`, `resetPassword` | your own password, given the current one; or somebody else's, as an administrator |
| `refreshSession` | a fresh token for a session that is still valid, for a process that outlives one |
| `createAccessKey`, `listAccessKeys`, `deleteAccessKey` | the caller's own signing credentials |
| `createUserGroup`, `listUserGroups`, `getUserGroup`, `deleteUserGroup`, `addUserToUserGroup`, `removeUserFromUserGroup` | groups |
| `createAccount`, `listAccounts`, `getAccount`, `deleteAccount` | accounts |
| `listMyAccounts` | the accounts this user may work in, and which is their own |
| `createNamespace`, `listNamespaces`, `deleteNamespace` | namespaces |
| `createRole`, `updateRole`, `getRole`, `listRoles`, `deleteRole` | what a role of this account carries |
| `grantRole`, `revokeRole`, `listGrants` | who may do what, and where |
| `checkPermission`, `listPermissions` | why a call was allowed or refused, and what can be granted at all |
| `changeNamespace` | which namespace this session is scoped to |
| `refreshSession` | a fresh token for this session, which it adopts |
| `metrics` | EAM's own metrics |
| `call(action, payload)` | anything the server gained that this SDK has not wrapped yet |

Several of these are administrator-only server-side; `session.isAdmin` says whether the logged-in
user is one, though the server enforces it regardless.

`listUsers`, `listUserGroups`, `listAccounts`, `listNamespaces` and `listRoles` take a `matchType` beside
their `prefix` - `PREFIX` (the default), `ENDS_WITH`, `CONTAINS` or `REGEX`:

```ts
import { REGEX } from "euclid-ndk";

const { items } = await session.listUsers({ prefix: "^svc-.*-eu$", matchType: REGEX });
```

`copyUser` brings the original's account, region, grants and group memberships, and leaves behind what is a
way of *being* the original - access keys, a federated identity, sessions. The copy needs its own password
and its own email, since an email is unique across users. `copyUserGroup` copies every member and grant;
what it cannot copy is what a name means, so a copy of the administrators group makes nobody an
administrator.

### Registering a user, and verifying the address

`register` creates a user. It is administrator-only, with one exception the server makes on purpose: when
the user store is **completely empty** the call goes through unauthenticated and the new user is made an
administrator, so an installation can always be bootstrapped.

```ts
const user = await session.register("alice", "s3cret", { email: "alice@example.com" });
```

An installation can be configured to verify email addresses
(`euclid.modules.eam.email-verification.enabled`). Where it is, every registration but that very first one
needs a valid `email`, and the user is emailed an 8-digit code which they are **asked for on their first
login**. That is the ordinary flow, and nothing here has to pass a code: the code goes to the user, not to
the administrator registering them.

The login side of it is a refusal with a status of its own, so a client can tell what to do next:

```ts
import { EuclidAuthenticationError, VERIFICATION_REQUIRED, VERIFICATION_WRONG_CODE } from "euclid-ndk";

const builder = Euclid.forServer(url).access().credentials("alice", "s3cret");
try {
  session = await builder.login();
} catch (error) {
  if (error instanceof EuclidAuthenticationError && error.status === VERIFICATION_REQUIRED) {
    // A code has just been emailed. Ask the user for it, then log in again.
    session = await builder.verificationCode(await askTheUser()).login();
  } else throw error;
}
```

| Status | Constant | What it means |
| --- | --- | --- |
| 428 | `VERIFICATION_REQUIRED` | First login, no code given - one has just been emailed |
| 422 | `VERIFICATION_WRONG_CODE` | Not that code; another try is allowed |
| 410 | `VERIFICATION_CODE_GONE` | Expired, used, or tried too often - a new one has to be sent |
| 429 | `VERIFICATION_TOO_SOON` | A code sent recently still stands; use that one |
| 502 | `VERIFICATION_NOT_SENT` | The mail server would not take it - an operator's problem, not the user's |

**There is no action that asks for a code.** Logging in again without one is what sends another, and that is
deliberate: nobody is authenticated at that point, so anything else would let an unauthenticated caller have
euclid email anybody. For the same reason the code is only ever checked after the password has been found
right - otherwise the refusal itself would say that a user exists.

A code is for **one user and one address together**, is used up by the login that gets it right, and each
wrong guess costs an attempt. 428 is not a refusal of the password, so a client that treats every
`EuclidAuthenticationError` as bad credentials will tell the user the wrong thing - check `error.status`.

To verify the address *before* the user exists - an operator setting up an account while the person is on
the phone - send the code first and pass it to `register`:

```ts
const { expiresIn } = await session.sendRegistrationCode("alice", "alice@example.com");
await session.register("alice", "s3cret", { email: "alice@example.com", verificationCode: code });
```

The answer says the address and how long the code is good for in seconds - **never the code**, since having
received the email is the whole of what it proves. `register` has to be given the same address, and the user
registered this way logs in with the password alone.

Two things are true whatever the installation says. An address under `.invalid` is registered without a code,
because the domain is reserved for addresses that do not exist (RFC 2606) and is what a worker node's
principal is registered with - no code could reach it. And a mail server that will not take the code does not
undo a registration: the user exists, unverified, and their first login sends a code of its own.

`verificationCode` travels on every login and registration, empty when there is none. An older euclid reads
the fields it knows and ignores the rest, so this costs nothing against a server that does not verify
addresses at all.

Who is still waiting is readable from the user itself: `emailVerified` is false between registering and that
first login, and nothing else on a user says that their password gets them nowhere yet.

```ts
const waiting = (await session.listUsers()).items.filter((user) => !user.emailVerified);
```

It reads **true when the server does not send it**, which is what an installation older than the field means
by saying nothing - otherwise every user of one would be reported as waiting on a code that nothing is going
to ask them for.

### Roles and grants

Access is a role granted to a principal, scoped. A **role** is a named set of permissions belonging to one
account; a **grant** gives that role to a user or a user group, in some namespaces and over some resources.
What a user may do is the union of the grants held by them and by every group they are in.

```ts
import { EVERY_PERMISSION, ROLE_OPERATOR } from "euclid-ndk";

await session.createRole("reporting", ["esm:list-objects", "esm:get-object"], "reads the reports bucket");
const grant = await session.grantRole("reporting", userErn, { namespaces: ["production"] });
// ... and to take it away again:
await session.revokeRole(grant.grantId);
```

A permission is `<module>:<action>` - `esm:put-object` - with `<module>:*` for one module's lot and
`EVERY_PERMISSION` (`*:*`) for everything a role can reach, which is still not installation administration.
`listPermissions` is the vocabulary the server actually answers, and a permission outside it is refused
naming the one it did not know. A role with no permissions is refused here before the round trip.

Seven roles are euclid's own - `ROLE_ACCOUNT_ADMINISTRATOR`, `ROLE_OPERATOR`, `ROLE_READER`,
`ROLE_PUBLISHER`, `ROLE_CONSUMER`, `ROLE_APPLICATION`, `ROLE_TRANSFER` - computed rather than stored, so they
can be granted in any account, stay current as modules gain actions, and cannot be changed or deleted.
`listRoles` leaves them out unless `includeBuiltin` asks, since they are the same everywhere; a role's
`builtin` flag says which kind it is. `updateRole` replaces the permission list rather than adding to it.

A grant is revoked by its own `grantId`, not by the (role, principal) pair: the same role can be granted to
the same principal twice with different scope, and revoking has to say which. Deleting a role while anybody
still holds it is refused - the grants go first.

**This replaced the old namespace grants.** `grantNamespaceAccess` and `revokeNamespaceAccess` are gone from
the server, and with them from this SDK: access to a namespace is now a role granted in it, so one call says
what a principal may do there as well as where. `session.isAdmin` is unchanged - installation administration
is membership of the `administrator` user group rather than a role, because roles are per account and an
installation administrator is by definition not.

## What ESM covers

`session.esm()` answers with the storage client, and with the same one every time - a connection per
module rather than per call. It follows the session it came from: a `changeNamespace` between two
calls scopes the second one.

| Method | Action |
| --- | --- |
| `createBucket`, `listBuckets`, `countBuckets`, `getBucketErn`, `existsBucket`, `getBucketSize`, `renameBucket`, `purgeBucket`, `deleteBucket` | buckets |
| `copyBucket`, `getCopyJob` | a new bucket configured like another, filled in the background |
| `addBucketTag`, `setBucketTag`, `deleteBucketTag` | bucket tags |
| `enableEncryption`, `disableEncryption` | encryption at rest, under an EKM key |
| `setBucketInternal` | whether a bucket is euclid's own plumbing, and so left out of a listing |
| `setBucketPriority` | the priority the notifications this bucket sends are given |
| `listObjects`, `copyObject`, `moveObject`, `renameObject`, `deleteObject`, `deleteObjects` | objects - the whole subtree, or one level with `delimiter: "/"` |
| `existsObject` | whether an object is there - and a thrown error, not `false`, when that could not be told |
| `countObjects`, `countObjectsDetailed`, `getObjectCount`, `getObjectSize` | how many there are, where that figure came from, and how large one is |
| `archiveObject`, `restoreObject` | moving one object's bytes into an archive, and bringing them back |
| `getBucketLifecycle`, `setBucketLifecycle`, `deleteBucketLifecycle` | what a bucket archives on its own |
| `stopBucket`, `startBucket` | holding a bucket's event notifications, and letting them go |
| `setBucketVersioning`, `listObjectVersions` | keeping the objects an upload replaces, how many of them, and reading them back |
| `verifyObjects` | checking the files behind the records, and deleting what lost them |
| `touchObject` | re-announce objects already stored, for a listener that missed their events |
| `addObjectAttribute`, `setObjectAttribute`, `listObjectAttributes`, `deleteObjectAttribute` | user-defined attributes |
| `subscribe`, `listSubscriptions`, `unsubscribe`, `parseBucketEvent` | a bucket's events, into a queue or a topic |
| `putObject`, `getObject`, `uploadFile`, `downloadFile`, `abortUpload` | the object's bytes themselves |
| `metrics` | ESM's own metrics |
| `call(action, payload)` | anything the server gained that this SDK has not wrapped yet |

Buckets and objects are named by ERN, not by name - `createBucket` answers with the one everything
else takes, and `getBucketErn` is how an existing bucket's is looked up.

`deleteBucket` takes `{ ifEmpty: true }` for "remove it only if nothing is using it" - what an automated
caller means, as against an operator who has decided the contents go too. A bucket holding anything is then
refused with 409 naming the count, directory markers included, since a marker is an object somebody's
transfer client can see. `{ background: true }` is the other half, for a bucket large enough that emptying
it outlasts the request; the two are never combined, because `ifEmpty` has already established there is
nothing to empty. EQS's `deleteQueue({ ifEmpty: true })` is the same idea, and counts events still on their
way into the queue as well - one is about to become a message, and a delete discards it.

`existsBucket` is one of a family - ESM, EQS, ENS, EKM, EKV and ESS each have one, for buckets, queues,
topics, keys, tables and secrets. All six answer three ways rather than two. `true` and `false` are the
expected pair; the third is a thrown `EuclidServiceError`, and it is the one that matters. Only HTTP 404 -
the answer that actually says the thing is absent - becomes `false`. An expired session, an unreachable
gateway or a refused permission throws, because resolving `false` for those would have a caller recreating
something over an outage:

```ts
if (!(await session.esm().existsBucket("reports"))) await session.esm().createBucket("reports");
```

`existsObject(bucket, key)` answers the same three ways, and a bucket that is not there is the third
rather than `false`: "no" about a mistyped bucket name would send a caller on to upload. An object still
being uploaded counts as not there.

`listBuckets`, `countBuckets`, `listObjects` and `countObjects` take a `matchType` beside the `prefix` -
`PREFIX` (the default), `ENDS_WITH`, `CONTAINS` or `REGEX` - so a search is not only by what a name
starts with:

```ts
import { CONTAINS, DELIMITER, REGEX } from "euclid-ndk";

await esm.countObjects(bucketErn, { prefix: "^2026/q[34]/.*\\.pdf$", matchType: REGEX });
await esm.listBuckets({ prefix: "reports", matchType: CONTAINS });
const level = await esm.listObjects(bucketErn, { prefix: "2026/", delimiter: DELIMITER });
level.commonPrefixes;   // ["2026/q3/", "2026/q4/"] - the "directories" one level down
```

A regular expression is MongoDB's (PCRE) and unanchored; one starting with `^` and a literal is narrowed
by the key index, any other looks at every key in the bucket. `delimiter` lists one level instead of the
subtree: the level has to end in `/`, and a match type other than `PREFIX` is refused, since a level is a
path rather than a search. `countObjects` without a prefix is answered from the bucket's running totals
rather than counted - one read instead of seconds on a bucket of millions. `countObjectsDetailed` is the
same count with `source` beside it, `counter` or `count`, which is how a caller can tell which of the two
it just paid for rather than inferring it from the request it sent.

`Object.lastAccessed` is when an object was last read - what a lifecycle rule's `archiveAfterDays` is
measured from, and the reason a rule does not archive what is being used.

`deleteObject` answers with `currentVersionId`, worth reading when a version was named: deleting a
non-current version changes nothing about the key, while deleting the **current** one promotes the newest
version left - row, file and lifecycle state - and that field says which it is.

`copyBucket` answers at once with the new bucket and a job id: the bucket is created there and then, beside
the source, with its key, versioning, lifecycle rules, priority and tags, and its objects follow in the
background as a job any instance can resume. `getCopyJob` follows it. What is copied is what the source
holds now - no versions, and archived objects skipped rather than restored - and an object costs no bytes
where both buckets' files share a file system, being a hard link.

`renameBucket` moves what outside ESM named the bucket as well - applications, grants and upload routes -
and says how many of each. A bucket an application's `euclid/` folder declares is refused with 409 and
renamed there instead, since the next apply would otherwise create the old one again, empty.

### Archiving

An object's bytes can be moved into an archive - one file per month - while the object itself stays
exactly where it was:

```ts
await esm.archiveObject({ bucketErn, key: "2024/q1.pdf" });
await esm.restoreObject({ bucketErn, key: "2024/q1.pdf" }, 7);   // online again for seven days
```

An archived object is still listed, still has its key, size and attributes, and answers every call about
it **except a read of its bytes**: `getObject` and `downloadFile` need it restored first. `lifecycleState`
on the object says which it is, and an object that says nothing reads as `STANDARD` - what everything
written before archiving existed is.

A restore is a grace period rather than a state. `restoredUntil` says when the object goes back to being
archived, and the archive it came out of stays named until then, because the bytes are still in it.
Leaving `days` out uses the covering rule's `restoreDays`, which is what a bucket with rules means by a
restore.

`setBucketLifecycle` is what a bucket does on its own, and replaces every rule rather than adding one:

```ts
await esm.setBucketLifecycle(bucketErn, [
  { id: "cold-reports", prefix: "reports/", archiveAfterDays: 90, restoreDays: 7 },
]);
```

`archiveAfterDays` is measured from an object's last access rather than its age, so a rule does not
archive what is being read. The set is validated as a whole - a rule with no id, a period outside 1 to
36500 days, or two rules sharing an id refuses the request and changes nothing - and rules decide what to
archive, never what to bring back: clearing them with `deleteBucketLifecycle` leaves what is already
archived where it is. euclid's own buckets cannot have rules at all, since the modules that read them know
nothing of an archive.

### Versioning

With `setBucketVersioning(bucketErn, true)`, an upload over an existing key becomes the current object
and the one it replaces is kept: its file stays on disk and its row moves to the version collection,
where `listObjectVersions` finds it. Off - how every bucket starts - an upload replaces the object and
its file.

**An upload of bytes the key already holds is ignored.** Nothing is written, no event is published, and
the upload answers `unchanged: true` with the version that already held them. Compared by MD5, so a
re-upload of an identical file costs the transfer and nothing else, and a subscriber does not see an
event for an object that did not change. That is worth knowing before turning versioning on: a caller
that treats "stored" as "changed" would be wrong for the first time.

```ts
const versions = await esm.listObjectVersions(bucketErn, "q3.pdf");   // latest marks the current one
await esm.downloadFile(bucketErn, "q3.pdf", "old.pdf", { versionId: versions.versions[1].versionId });
await esm.deleteObject(objectErn, versions.versions[1].versionId);    // only that version
```

`getObject` and `downloadFile` read the current object unless given a `versionId`, and `deleteObject`
with one removes **only that version** - which is the only way a kept version is ever removed, since
turning versioning off keeps the ones already made. `Object.versionId` is empty for a current object
written before versioning was turned on; every non-current version has one. `Bucket.versioning` reports
the setting.

**`maxVersions` caps how many are kept**, and **0 keeps them all**:

```ts
await esm.setBucketVersioning(bucketErn, { maxVersions: 3 });   // the object, and three behind it
```

It is counted per key and does not count the current object, so 3 keeps the object and the three
versions before it. It is applied when an upload makes a new version - the oldest beyond the limit go,
row and file - so lowering it takes effect for each key the next time *that key* is written rather than
pruning the bucket at once. A bucket nobody uploads to keeps what it already has.

Each setting is left alone unless named: a call that sets only the limit leaves versioning as it stands,
and the other way round, because the two cost very different amounts of disk and are changes somebody
may well mean one at a time. Naming neither throws here rather than making a request the server would
refuse. `setBucketVersioning(bucketErn, true)` still means what it did.

`Bucket.maxVersions` reports it, and so does `listObjectVersions` - worth reading beside the versions it
answers with, since a listing shorter than a key's history is the limit having pruned the oldest rather
than a listing that lost anything.

### Holding a bucket's events

`stopBucket` holds the notifications a subscription would have sent, and keeps them: `held` says how many
are waiting, `startBucket` lets them go and says how many went. The objects are untouched and the bucket
goes on accepting uploads throughout, which is what a subscriber being redeployed asks for. Starting a
bucket that was never stopped releases nothing and is not an error. `Bucket.stopped` reports the state.

### Verifying

`verifyObjects` checks a page of a bucket's objects against the files behind them - the one failure a
listing cannot show. An upload in progress, an archived object and a directory marker are *skipped*
rather than reported, which is why `scanned`, `checked` and `skipped` are three separate numbers.

It pages by key, not by index, because a bucket being written to while it is checked would otherwise skip
or repeat objects: pass the previous answer's `nextKey` as `afterKey` and stop when it comes back empty.

What to do with an object reported is to delete it and have it sent again, and `deleteKinds` does that as
the page comes in - through `deleteObject`, so counters, versions and events are what any delete gives:

```ts
import { NOTHING_LEFT } from "euclid-ndk";

const page = await esm.verifyObjects(bucketErn, { deleteKinds: NOTHING_LEFT });   // empty and missing
for (const problem of page.problems) if (problem.deleted === false) console.error(problem.deleteError);
```

`NOTHING_LEFT` is what `euclid-cli esm verify-objects --delete` takes by default; `PROBLEM_KINDS` is every
kind. A delete the server refuses is recorded on its problem rather than thrown, so one refusal does not
end a walk of the bucket, and an unknown kind is refused before anything is checked - a misspelt one
would otherwise match nothing.

### Writing and reading bytes

`putObject` and `getObject` are one request each; `uploadFile` and `downloadFile` are the multipart
path, and are what a file of any size wants:

```ts
await esm.uploadFile(bucket.ern, "data/large.bin", "large.bin", { partSize: 5 * 1024 * 1024, concurrency: 4 });
const written = await esm.downloadFile(bucket.ern, "data/large.bin", "copy.bin");
```

The file is read a part at a time and no more than `concurrency` parts are ever in flight, so what an
upload costs in memory is bounded by the two together whatever the file's size. A download does not
know its size before asking, so one request is tried first and the server answering HTTP 413 is what
says the object needs the parts - a caller does not have to know which of the two an object needs.

Each step of a transfer is retried up to four times on a 5xx or a request that got no answer at all,
including the `create-upload` and `complete-upload` bracketing the parts: those run once per transfer
rather than once per part, but giving up on a transient failure in one of them discards the whole
file. A 4xx is answered once, since a repeat would be answered identically.

These four actions - `put-object`, `get-object`, `upload-part`, `download-part` - carry the object's
bytes as the request body, with the bucket, key and part number riding as headers, which is what
keeps a 5 MiB part 5 MiB on the wire rather than a third larger as base64 inside JSON. They also
present the session's bearer token rather than a signature, which is what euclid-cli, euclid-jdk and
euclid-pdk do for the same four, so every client writes objects the same way. A session that asked
for `AUTH_SIGNATURE` signs them anyway: it asked not to be handed a token silently.

### Attributes

An object carries two attribute maps, and they are not the same one. `attributes` are the caller's
own, listed back by `listObjectAttributes` and meaningless to euclid; `systemAttributes` are euclid's
envelope, which travels with the object across every hop. The one euclid acts on is `priority`.

```ts
import { PRIORITY_LOW } from "euclid-ndk";

await esm.putObject(bucket.ern, "notes/hello.txt", Buffer.from("hello\n"), {
  attributes: { author: "euclid-ndk", revision: 1 },
  systemAttributes: { priority: PRIORITY_LOW },
});
```

Values are typed on the wire: a plain value is tagged with the type euclid stores it under - a whole
number as `long`, anything else numeric as `double`, a `Uint8Array` as `binary` and base64 encoded -
and `{ type: "int", value: 3 }` is how a caller asks for a tag other than the obvious one. `binary`
comes back as a `Buffer`, so the encoding never reaches the caller.

Attributes belong on the write rather than added afterwards: completing an upload is finished off in
the background from what that call carried, so an attribute added between the two is overwritten.

### Subscriptions

A subscription announces a bucket's object events to a queue or a topic, filtered by the server as it
publishes. What lands there is an ordinary message whose body is the event:

```ts
import { OBJECT_CREATED, QUEUE, parseBucketEvent } from "euclid-ndk";

await esm.subscribe(bucket.ern, QUEUE, queueErn, { eventTypes: [OBJECT_CREATED], prefix: "2026/" });
const event = parseBucketEvent(message.body);
```

The event carries the object's own **attributes** as well as its key and size, which is the whole point of
having put them on the object: whatever uploaded it knows things the bucket cannot express - which supplier
it came from, how urgent it is - and a subscriber that has to read the object to find that out has been told
the wrong thing. `event.attributes` and `event.systemAttributes` are typed variant maps, empty when the
notification carried none. Binary values are left out by the server, since a notification is metadata and
nothing reading one wants a blob inlined into it.

`unsubscribe` takes the subscription's own ERN - not the bucket's, and not the target's. Subscribing
is not idempotent: a second call delivers every matching event twice, so a caller that may run twice
checks `listSubscriptions` first.

`setBucketPriority` is about those messages rather than about the bucket. A bucket is not consumed from
and has no queue of its own, so there is nothing there for a priority to mean - it is handed on to the
notifications a subscription turns an object event into. "Everything that lands here is urgent" is the
statement, and the queue on the far side of the subscription is where it takes effect:

```ts
import { PRIORITY_HIGH } from "euclid-ndk";

await esm.setBucketPriority(bucket.ern, PRIORITY_HIGH);
await esm.setBucketPriority(bucket.ern, "");  // back to letting the queue decide
```

Four statements can be in play about one message, least specific first: the target queue's own default,
the bucket's, the priority in the object's own system attributes, and one a message already carried when
a topic passed it on. The object's beats the bucket's because it is the narrower claim - which is what
lets a bucket set a floor without giving up the ability to say more about a particular object.

**Empty is not `MEDIUM`.** Clearing it is the only way back to letting the queue decide: a bucket that
says nothing leaves a queue created `LOW` delivering at `LOW`, where a bucket saying `MEDIUM` overrides
it. `createBucket` takes a priority too, and omits the field entirely when it is empty; `setBucketPriority`
sends it either way, because there an empty value is the instruction.

## What EQS covers

`session.eqs()` answers with the queue client.

| Method | Action |
| --- | --- |
| `createQueue`, `listQueues`, `countQueues`, `getQueueErn`, `existsQueue`, `getQueueMetadata`, `purgeQueue`, `purgeAllQueues`, `deleteQueue` | queues |
| `deleteQueue({ ifEmpty })`, `purgeQueue({ background })` | removing one only if nothing is using it; emptying a backlog without waiting |
| `addQueueTag`, `setQueueTag`, `deleteQueueTag` | queue tags |
| `stopQueue`, `startQueue`, `setQueueVisibility` | what a queue hands out, and for how long |
| `setQueueDelay`, `setQueueMaxMessageLength`, `setQueueMaxRetries` | how long a send is held back, how large it may be, and how often it may be received |
| `sendMessage`, `sendMessageBatch`, `receiveMessages`, `receiveAllMessages`, `deleteMessage`, `deleteMessageById` | messages |
| `listMessages`, `getMessageCount`, `getMessageMetadata` | inspecting a queue without consuming it - `listMessages` searching by body |
| `getMessageAttribute`, `setMessageAttribute`, `setMessageVisibility`, `updateMessageBody` | one message at a time |
| `redriveDlq` | moving a dead letter queue's messages back where they came from |
| `asInternal`, `metrics` | euclid's own traffic, and EQS's own metrics |
| `call(action, payload)` | anything the server gained that this SDK has not wrapped yet |

Receiving is a lease rather than a read. A message a consumer takes is invisible to every other
consumer until its visibility timeout expires, and deleting it with the receipt handle is what says the
work was done - so the delete belongs after the work, not before it:

```ts
const eqs = session.eqs();
const queue = await eqs.createQueue("orders", { visibility: 30, maxRetries: 5, dlqName: "orders-dlq" });

await eqs.sendMessage(queue.ern, JSON.stringify({ order: 17 }), { attributes: { tenant: "acme" } });

for (const message of (await eqs.receiveMessages(queue.ern, { waitTimeSeconds: 20 })).items) {
  await handle(message.body);
  await eqs.deleteMessage(message.receiptHandle);
}
```

A consumer that dies instead simply stops holding the lease and the message comes back; after
`maxRetries` deliveries it goes to the dead letter queue, where `getMessageMetadata` explains why.

`waitTimeSeconds` is a long poll, and the waiting is the server's: it holds the request open until a
message lands or the window runs out, so an idle queue costs one request for the whole window rather
than one per tick, and the request gets a timeout of its own rather than the session's. Two details are
the client's:

* With no wait asked for, the queue's depth is checked first - a receive is a write, and one that takes
  nothing is work the server did for nothing.
* The server keeps a bounded number of long-poll slots so that waiting consumers cannot starve the
  producers sending to them. With none free it answers at once, which comes back empty with time still
  on the clock; the client then pauses briefly and asks again for what is left of the window, rather
  than hammering a server that is already short of threads.

### Delay and message size

Three things about a queue are changeable while it is in service, and all three apply to what happens next
rather than to what is already on it:

```ts
import { INSTALLATION_MAX_MESSAGE_LENGTH, MAX_QUEUE_DELAY } from "euclid-ndk";

await eqs.setQueueVisibility(queue.ern, 120);        // the lease new receives get
await eqs.setQueueDelay(queue.ern, 30);             // how long a send waits to become receivable
await eqs.setQueueMaxMessageLength(queue.ern, 262144);
```

A message already waiting had its delay turned into a timestamp when it arrived, so changing the delay neither
releases it early nor holds back one promised sooner; a message already on the queue was measured against the
limit in force when it arrived, so lowering the limit does not go back and reject it; and a lease already
handed out keeps the window it was given. The delay runs from none to `MAX_QUEUE_DELAY` (900 seconds, the bound
SQS holds `DelaySeconds` to) and a value outside that is refused here before the round trip.

`sendMessage` now refuses a body the queue will not take with HTTP 400 saying both figures. What is measured is
the **body alone** - the same number a message's `size` reports - so attributes travel alongside it rather than
against the limit.

`setQueueMaxMessageLength` answers with two numbers, because zero is a value: `maxMessageLength` is what the
queue now holds and `effectiveMaxMessageLength` is what a send is actually measured against.
`INSTALLATION_MAX_MESSAGE_LENGTH` (zero) means the queue carries no limit of its own - which is what a queue
created before the limit meant anything holds - and is measured against the installation's 1 MiB instead. It
does not mean "accept nothing".

`asInternal()` marks a client's requests as euclid's own traffic. The same `get-message-count` is a
user's question one moment and a metric collector's poll the next, and only the caller knows which, so
instrumentation says so rather than leaving the server to guess from a rate.

## What ENS covers

`session.ens()` answers with the notification client.

| Method | Action |
| --- | --- |
| `createTopic`, `listTopics`, `countTopics`, `getTopicErn`, `existsTopic`, `getTopicMetadata`, `purgeTopic`, `purgeAllTopics`, `deleteTopic` | topics |
| `addTopicTag`, `setTopicTag`, `deleteTopicTag` | topic tags |
| `stopTopic`, `startTopic` | holding delivery, and handing over what was held |
| `resendMessages` | handing what the topic still holds to its subscribers again |
| `setTopicRetention`, `setTopicMaxMessageLength`, `setTopicDeleteAfterDelivery` | how long a published message is kept, how large it may be, and whether it is kept at all |
| `publishMessage`, `listMessages`, `getMessageCount` | messages |
| `getMessageAttribute`, `setMessageAttribute`, `updateMessageBody` | one published message at a time |
| `subscribe`, `listSubscriptions`, `unsubscribe` | delivery onward to a queue, a topic or an email address |
| `setSubscriptionStatus`, `setSubscriptionFilter` | holding one subscription's delivery, and narrowing what it is sent |
| `listEmails` | what an `EMAIL` subscription has pending or failed to send |
| `metrics` | ENS's own metrics |

`setTopicDeleteAfterDelivery` is the other answer to the problem retention solves, and the tighter one: a
message is removed as soon as every subscriber has had it, so the collection stops growing with traffic
rather than with time. What it costs is the record of the delivery - `listMessages`, `getMessage` and
`resendMessages` have nothing to work with once a message is gone - so a topic whose deliveries have to be
replayable or auditable wants a retention period instead. Either way it applies to what is published from
here on; turning it on is not a purge.

`updateMessageBody` replaces a stored body - the whole of it, since a body is opaque to euclid and
there is nothing that could merge two. Both modules answer with `previousSize` alongside the new one,
because the body it replaced is gone by the time the answer arrives. The queue's or topic's maximum
message length applies exactly as it does to a send or a publish, so sending something short and then
growing it is not a way around a limit.

On a topic it corrects **the record rather than the delivery**: a publish fans a message out to its
subscribers immediately, so the copies that already left are past changing. What this reaches is the
copy ENS still holds - what `listMessages` and `getMessage` answer with, and what `resendMessages`
would send.
| `call(action, payload)` | anything the server gained that this SDK has not wrapped yet |

What a topic does with a message is the whole difference from a queue: a queue holds one until a
consumer takes it, a topic hands each one to every subscriber and keeps it as a record of having done
so. There is no receive here and no receipt handle - a subscriber consumes from its own queue:

```ts
await ens.subscribe(topic.ern, await eqs.getQueueErn("orders"));
await ens.publishMessage(topic.ern, JSON.stringify({ order: 17 }), { priority: PRIORITY_HIGH });
```

Each subscriber consumes independently, so one that is slow or stopped delays nobody else. A message
published before a subscription existed is not delivered retrospectively, and one already delivered is
not withdrawn when the subscription goes. Subscribing is not idempotent, as in ESM.

A topic's counters are not a queue's: `available`, `send` and `resend` count delivery rather than a
backlog, since a topic does not hold one.

### Holding delivery

`stopTopic` stops a topic delivering without stopping it accepting - what is published while it is stopped
is stored and fanned out when `startTopic` runs, oldest first:

```ts
await ens.stopTopic(topic.ern);                       // subscribers are being redeployed
// ... publishers carry on, and nothing is lost
const started = await ens.startTopic(topic.ern);
console.log(`${started.released} held message(s) delivered`);
```

So a subscriber being redeployed, or a downstream system taken down for the evening, is a reason to hold
delivery rather than to lose what arrives meanwhile. `released` is delivery rather than a promise of it: the
fan-out happens inside that call, so starting a topic that collected a fortnight of traffic is a fortnight of
fan-out here. The server works a page at a time and marks each message as it goes, so an interrupted start has
delivered a prefix rather than nothing and running it again picks up where it stopped. Starting a topic that
was never stopped is not an error - nothing is held, nothing is released.

`getTopicMetadata` is where to look before starting one: `held` says how much has piled up, and `status` reads
`TOPIC_RUNNING` or `TOPIC_STOPPED`. Both also appear on every topic a listing returns. Nothing already
delivered is affected by either call - a message on a subscriber's queue belongs to that queue.

### Retention

A topic is fanned out at publish time, so nothing ever consumes its messages and nothing else removes them:
without a retention period the collection only grows, and because every topic shares it, one busy topic is
paid for by every publish in the installation. `setTopicRetention` is what bounds that:

```ts
import { INSTALLATION_RETENTION, RETENTION_FOREVER } from "euclid-ndk";

await ens.setTopicRetention(topic.ern, 7 * 24 * 60 * 60);       // seconds: keep a week
await ens.setTopicRetention(topic.ern, INSTALLATION_RETENTION); // or follow the installation's own
await ens.setTopicRetention(topic.ern, RETENTION_FOREVER);      // or keep everything
```

`INSTALLATION_RETENTION` (zero) means this topic has never been told what it wants and follows
`euclid.modules.ens.retention-period` as that changes, rather than freezing a copy of what it says today.
`RETENTION_FOREVER` (-1) is not a very long period but the absence of one: the server stores such a message
with no expiry at all, which is exactly what its TTL index ignores, so nothing ever removes it — the topic
then grows without limit and only `purgeTopic` empties it. A period below -1 is refused here before the round
trip, as the server would refuse it anyway. The change applies to messages published afterwards: the expiry is
stamped on each message when it is stored and enforced by a TTL index, so the ones already there keep the
expiry they were given.

### Message size

`setTopicMaxMessageLength` changes the largest message a topic accepts, and `publishMessage` refuses a longer
body with HTTP 400 saying both figures. As in EQS it is the **body alone** that counts, so attributes travel
alongside it; unlike EQS the length has to be positive, since a topic has no "no limit of my own" to be set
back to and one accepting nothing would be `stopTopic` said irreversibly. A notification euclid publishes
itself - a bucket's object event - is not measured against it, because there is nobody to answer 400 to.

Like retention, it governs what is published from here on: a message already in the topic was accepted under
the rule in force when it arrived, and lowering the limit is not a reason to go back and lose it.

One wire asymmetry is reproduced rather than papered over: an attribute's name travels as `name` in
most of EQS and as `key` throughout ENS, so a request this SDK builds matches what euclid-cli and
euclid-jdk send.

### Email deliveries

A subscription whose `targetType` is `EMAIL` delivers into an outbox rather than onto the EventBus, and
`listEmails` is how to read it:

```ts
import { EMAIL_FAILED, EMAIL_PENDING } from "euclid-ndk";

const failed = await ens.listEmails(topicErn, { status: EMAIL_FAILED, limit: 50 });
for (const email of failed.emails) {
  console.log(email.recipient, email.attempts, email.lastError, email.expireAt);
}
```

A send that **succeeded is not kept**, so an empty answer is the ordinary state of a topic whose mail is
going out rather than a topic that has sent nothing. One published message to three addresses is three
records, each naming the `messageId` it came from and the `subscriptionErn` that asked for it. `status` is
`PENDING`, `SENDING` or `FAILED`, and `limit` is clamped server-side to 1-1000 (100 unless said).

Two of the times are **conditional, and come back empty rather than absent** - so a column showing one shows
nothing instead of a wrong date:

| Field | Sent for |
| --- | --- |
| `nextAttemptAt` | `PENDING` only: when it may be tried again |
| `expireAt` | `FAILED` only: when it stops being kept |

A `SENDING` email has `nextAttemptAt` stored as the end of the claim its sending instance holds, and the
server deliberately does not report it: when that email next moves is a matter of the claim lapsing rather
than of a retry anybody scheduled. A `FAILED` one is not tried again at all. Nothing is scheduled to remove
an email that may still go out, which is why `expireAt` is empty on the other two - and empty on a failed
email from before euclid recorded it, which is one kept until something removes it rather than one expiring
now.

There is no `modified`: an email is written once and then claimed, and the server has never sent one.

## What EKM covers

`session.ekm()` answers with the key client.

| Method | Action |
| --- | --- |
| `createKey`, `listKeys`, `getKey`, `existsKey`, `setKeyDescription`, `addKeyTag`, `deleteKeyTag` | keys - `listKeys` and `listCertificates` take a `matchType` |
| `revokeKey`, `deleteKey` | taking a key out of use, and out of existence |
| `encrypt`, `decrypt` | using one |
| `importCertificate`, `createCertificate`, `getCertificate`, `listCertificates`, `deleteCertificate` | the certificates a deployment serves |
| `metrics` | EKM's own metrics |
| `call(action, payload)` | anything the server gained that this SDK has not wrapped yet |

Key material never leaves the server: the bytes go to the key rather than the key coming to the bytes.

```ts
const ekm = session.ekm();
const key = await ekm.createKey({ description: "customer exports" });

const sealed = await ekm.encrypt(key.name, "account 4711");     // IV || ciphertext || tag
const plain = await ekm.decrypt(key.name, sealed);
```

A key is named two ways and they are not interchangeable: `name` is the ID the server minted, and is what
encrypts, decrypts and is deleted; the ERN is what revokes, describes and tags. Both are on every key a
listing returns, and nothing a listing returns is material.

Revoking and deleting are different in the way that matters. A revoked key encrypts nothing further and
still decrypts what it wrote; `deleteKey` schedules a date - seven days out by default - after which
everything it encrypted is unreadable. That window is the only chance anybody gets to notice, which is
why it is a date rather than an act, and a key inside it still decrypts.

`encrypt` and `decrypt` carry raw bytes and present the session's bearer token, exactly as ESM's transfer
actions do, and for the same reasons - including that a session which asked for `AUTH_SIGNATURE` signs
them anyway. A `description` is worth supplying at creation: a key outlives the reason it was made, and
months later it is the only thing that answers whether the key can be deleted.

## What EKV covers

`session.ekv()` answers with the key-value store.

| Method | Action |
| --- | --- |
| `createTable`, `getTable`, `existsTable`, `listTables`, `deleteTable` | tables |
| `putItem`, `getItem`, `findItem`, `deleteItem` | one item at a time |
| `query` | the items of one partition, in sort-key order |
| `scan` | a table's items without regard to their key |
| `metrics` | EKV's own metrics |
| `call(action, payload)` | anything the server gained that this SDK has not wrapped yet |

A table is keyed on one attribute or on two: a partition key that identifies an item, and optionally a sort
key that orders the items sharing a partition key - which is what makes a partition readable as a range.

```ts
import { KEY_NUMBER, SORT_GE } from "euclid-ndk";

const ekv = session.ekv();
await ekv.createTable("sessions", "userId", { sortKey: "startedAt", sortKeyType: KEY_NUMBER });

await ekv.putItem("sessions", { userId: "jens", startedAt: 1757462400, host: "laptop" });
const recent = await ekv.query("sessions", "jens", { sortOperator: SORT_GE, sortValue: 1757462400 });
for (const item of recent.items) console.log(item.attributes.host);
```

The key types are what make a range mean what it should: a `KEY_NUMBER` sort key orders 2, 9, 10, 100 rather
than putting "10" before "9". They cannot be changed after the table is created. Everything else about an
item is a free-form document - scalars, arrays, nested objects - and is *not* the typed `Variant` that EQS,
ENS and ESM attributes use: EKV stores what JSON can express.

`putItem` replaces rather than merges, so changing one field means reading the item, changing it and writing
the whole thing back. That is why `Item` keeps the server's `_created` and `_modified` out of `attributes`:
left in, they would be written back as two attributes of the caller's own, and they would stick.

`getItem` throws on a miss, because "there is no such item" and "here is an item with nothing in it" are
different answers and a caller should not have to tell them apart; `findItem` is the same read answering
`null` instead, and only for a 404. `query` is the lookup EKV is for - it addresses a partition by key -
while `scan` reads the table, which is right for an export and wrong for a lookup.

A scan can still be narrowed - by when an item was last written, and by one attribute of any name - and
ordered by key or by `SCAN_BY_MODIFIED`:

```ts
const changed = await ekv.scan("sessions", {
  modifiedFrom: "2026-12-04T00:00:00Z",
  attributeName: "host",
  attributeValue: "laptop",
  sortColumn: SCAN_BY_MODIFIED,
  sortDirection: "desc",
});
```

The filters narrow what comes back, not what is read: the table is walked whatever they say, so they save
bandwidth rather than work, and `total` stays the table's item count. An attribute named without an operator
is compared with `SORT_EQ`; a filter the server would refuse - an operator with no attribute, `SORT_BETWEEN`
without both bounds - throws before the request is sent.

## What EAP covers

`session.eap()` answers with the application client. Every action is administrator-only server-side;
`session.isAdmin` says whether the logged-in user is one.

| Method | Action |
| --- | --- |
| `createApplication`, `updateApplication`, `copyApplication`, `redeployApplication`, `deleteApplication` | deploying |
| `startApplication`, `stopApplication`, `restartApplication`, `rebalanceApplication`, `scaleApplication`, `listApplications`, `getApplication` | running - `listApplications(prefix, matchType)` matching the ID by prefix, suffix, substring or expression |
| `applyInfrastructure`, `planInfrastructure` | making the installation match the application's own declaration, or seeing what that would do |
| `listPlatforms`, `getPlatform`, `applyPlatform`, `planPlatform` | the shared infrastructure nobody's application owns |
| `setApplicationLimits` | what one instance of an application may use |
| `listJobRuns`, `deleteJobRun`, `clearJobHistory` | when a job ran, how long it took and how it ended |
| `setLogLevel`, `resetLogLevel` | what one application logs, without restarting it |
| `reportLoad` | an application telling euclid how busy it is, which is what the autoscaler acts on |
| `acquireEgressPermit`, `releaseEgressPermit`, `reportEgressThrottled` | an application pacing its calls to an outside site, across all of its instances |
| `setEgressLimit`, `deleteEgressLimit`, `deleteEgressSite`, `listEgressSites` | how fast each application may call each outside site, and how it stands |
| `listNodes`, `getNode`, `drainNode`, `resumeNode`, `deleteNode` | the worker nodes applications are placed on |
| `metrics` | EAP's own metrics |
| `call(action, payload)` | anything the server gained that this SDK has not wrapped yet |

An application is deployed from an artifact already in a bucket - ESM puts it there, EAP names it:

```ts
import { RUNTIME_JAVA } from "euclid-ndk";

await esm.uploadFile(bucketErn, "order-service-1.4.0.jar", "target/order-service.jar");
await eap.createApplication("order-service", RUNTIME_JAVA, "artifacts", "order-service-1.4.0.jar", {
  queues: ["orders"],
  minInstances: 2,
  maxInstances: 5,
});
await eap.startApplication("order-service");
```

`RUNTIME_RUST` is the same process shape as `RUNTIME_BINARY` - a compiled executable, no interpreter -
and exists so an application says what it is written in, which is what a console lists and what a log
channel is named after.

A runtime is matched exactly and in upper case. `RUNTIME_JAVA` is whichever java the host calls java, which
is what every application deployed before the versioned runtimes existed says; `RUNTIME_JAVA21` and
`RUNTIME_JAVA25` name a version and start under the executable that host has configured for it. A jar built
for 25 does not start on 21, and leaving it to whichever java resolved first made the version an accident of
the manager's `PATH` - so a versioned runtime is the one to name when the artifact needs one.

The deployment says which buckets, queues, topics and secrets the application may reach, and euclid grants
those to the identity it runs as: a technical principal it creates unless one is named, with no password, no
login and one access key, so that nothing an application leaks is a person's credential. Those names are
resolved in the session's namespace, so a deployment cannot grant itself another namespace's bucket by
naming it.

A deployment naming none of the four says nothing about what it needs, and euclid reads that the only way it
safely can: the application role with `resources: ["*"]` - every resource in the namespace. Naming the lists
is how an application is held to what it actually uses.

**On an update, the four go together.** The server rebuilds the whole resource list from whatever the request
carries, so naming `buckets` and `queues` on an application that also holds topics or secrets **revokes those**.
Pass every list the application should end up with, or none of them:

```ts
await eap.updateApplication("order-service", {
  buckets: ["artifacts"],
  queues: ["orders"],
  topics: ["order-events"],   // leaving these two out would revoke them
  secrets: ["db-password"],
});
```

An application ID is unique within an account and namespace, not across the installation - so `namespace` is
the other half of what identifies one, and `runtimeName` is what everything on the host is actually called:
its directory, its socket, its log channel and the principal named after it (`app-<runtimeName>`). The server
issues that name at deployment and keeps it afterwards, including across a move. For an application deployed
before the field existed it is the bare application ID.

`updateApplication({ namespace })` is that move: the ERN is rebuilt, the row moves, and the technical
principal's grant follows - while the runtime name stays, so nothing shifts underneath a running instance on
the host. An empty string moves the application back to the account root, and a namespace that already has an
application of this ID refuses the move with HTTP 409.

Starting asks rather than waits. `desiredState` is what somebody asked for and `state` is what is
actually answering, so a freshly started application usually comes back `RUNNING`/`STOPPED` - the two
differing is an application starting up, and the two differing for long is one that cannot.

`updateApplication` sends only the fields it is given, because that is the distinction the server draws,
as in ESS and EAG below:
leaving `command` out keeps the stored command, while passing `""` clears it and hands the artifact back
to the runtime's own interpreter. `buckets`, `queues`, `topics` and `secrets` are re-resolved together
whenever any one of them is named - so pass all four or none, since naming one revokes what the others
granted. For a new build of the
same application, `redeployApplication` is the call; one that would change neither the version nor the
checksum is refused, which usually means the new artifact never reached the bucket.

### Jobs and schedules

An application is a `PROCESS` or a `JOB`, and the difference is what finishing means:

```ts
import { TYPE_JOB } from "euclid-ndk";

await eap.createApplication("nightly-import", RUNTIME_JAVA, "artifacts", "import-1.0.0.jar", {
  type: TYPE_JOB,
  schedule: "0 2 * * *",   // UTC; "@daily" works too
});
```

A `PROCESS` is started and kept up: an exit is a fault, the slot is filled again, and the pool is held at
its instance count. That is what everything euclid ran before this field existed is, and what an
application with no type stored still reads as - including against a euclid too old to report one.

A `JOB` runs to completion. Exit 0 is success rather than a crash to back off from, the slot is not
refilled, and the autoscaler leaves it alone, since a backlog says nothing about how many copies of a
one-shot task to run. A nightly import deployed as a `PROCESS` is restarted forever, every completed run
recorded as a crash - which is the mistake the type exists to make impossible to express.

A `schedule` is only valid on a `JOB`, and the server refuses one on a `PROCESS` rather than storing a cron
expression that will never fire. An expression that does not parse is refused at the moment it is set, not
hours later when it was due. `Application.nextRunAt` is when it fires next, computed server-side when the
schedule was set - and **empty when there is no schedule**, rather than the epoch, which would read as a job
fifty years overdue. An empty `schedule` unschedules, putting a job back to running on demand.

Changing a job back into a process has to clear the schedule in the same `updateApplication` call: the
server checks the pair once both have been applied, so this is refused rather than left as a schedule that
silently stopped firing.

```ts
await eap.updateApplication("nightly-import", { type: TYPE_PROCESS, schedule: "" });
```

### Job history

Every firing of a job leaves a row: when the process started, where it ran, how long it took and how it
ended.

```ts
const history = await eap.listJobRuns("nightly-import");           // newest first, 50 at a time
const [latest] = history.runs;
console.log(latest?.state, latest?.elapsedMs, latest?.exit);       // "COMPLETED", 271000, "exit code 0"

await eap.listJobRuns("nightly-import", { pageSize: 100, pageIndex: 1 });
await eap.listJobRuns("nightly-import", { pageSize: 0 });          // every run on record
```

`total` is every run on record whatever the page, so paging through does not need a second call to know how
far it goes. `pageSize: 0` is no limit, which on a job firing every minute is a large answer.

History is kept for a `JOB` and not for a `PROCESS`, which is why `type` comes back with it: an empty `runs`
on a `PROCESS` means the history is not kept for that kind of application rather than that it never started.
Rows are removed after the installation's retention window, ninety days by default - so a history reaching
back no further than that was not cleared.

`runId` is what names one row, and the only field that does: a job that failed and was retried has several
runs sharing one `instanceId`, since each attempt ran in the same slot. It is also what `deleteJobRun` takes.

A run still going reads `state: "RUNNING"` with an **empty `endedAt`** - rather than a time nobody can read -
and `elapsedMs` is then how long it has been running so far rather than how long it took. `exit` is the
worker's own words for how the process ended (`"exit code 0"`, `"signal 9 - the kernel's OOM killer"`), empty
while it runs and empty from a worker too old to send it. `pid` is `-1` when the worker did not say, which is
not a process whose id was zero. The states after `RUNNING` are `COMPLETED` (exited 0), `CRASHED` (exited
otherwise), `OOM_KILLED`, `STOPPED` (stopped on request) and `LOST` - a row still open when the same slot
reported a new start, so how that run went was never heard of.

```ts
await eap.deleteJobRun("nightly-import", latest.runId);
const { removed } = await eap.clearJobHistory("nightly-import");
```

Both keep a run that has **not ended**: its row is what the worker's report of the end will close. So
`deleteJobRun` on one still going is refused with HTTP 409 - it is deletable once it has finished - and
`clearJobHistory` on a job firing right now leaves that one behind, which is what the `removed` count says.
Neither touches the application or its schedule.

### Worker nodes

An application runs on the manager's own host unless it asks for somewhere else. `nodeLabels` is that ask -
`{ os: "windows" }`, `{ gpu: "true" }` - matched against the labels a worker node registered with. An empty
set, which is the default, hands the application back to the manager.

Nodes register themselves and renew a lease; nothing here configures one. What an operator does is read the
fleet, empty a host, and forget it once it is gone:

```ts
const nodes = await eap.listNodes();          // live or not: a node that stopped renewing reads live: false
const node = await eap.getNode("worker-01");  // and what it is holding slots for
```

`getNode` is the only one that answers `applications`, each entry saying how many slots this node holds and
how many are actually serving out of them - a node holding four and running none is the state worth seeing.
Working that out means walking every pool, which is why a listing does not.

**A name alone is not one node.** Two accounts each have a `worker-1`, and one host runs a worker for dev and
another for prod under the host's own name - so a node carries its whole identity, and `id` is the four parts
of it written out:

```ts
const node = (await eap.listNodes())[0];
node.id;         // "eu-central-1/000000000000/*/worker-01"
node.region;     // "eu-central-1"
node.accountId;  // "000000000000"
node.namespace;  // "" - every namespace of the account, which the id writes as "*"
```

An **empty `namespace` means every namespace of the account**, which is the ordinary fleet-wide worker rather
than a node with nowhere to run. A node registered before nodes had a region has none of the four and an `id`
that is just its name, which is how it was written then.

`getNode`, `drainNode` and `deleteNode` take **either a name or an id**. The name is what an operator has in
hand and is enough whenever it is one node's; where it is not, the server refuses with HTTP 409 and lists the
ids to choose from rather than picking one:

```
Several nodes are called 'worker-1'; name one by its id: eu-central-1/111/*/worker-1, eu-central-1/222/*/worker-1
```

A node in a namespace the caller cannot reach is not among them, and is a 404 the way a listing would not have
shown it. `drainNode` and `deleteNode` answer with the node's bare `name` whichever of the two was sent, so a
caller that addresses nodes by id keeps its own rather than reading one back.

`drainNode` stops new instances being placed on a node and lets the ones it has leave as they are replaced.
It is **not** a stop: the node keeps running what it has and keeps renewing, because a node that downed
tools on being drained would make draining an outage. Taking a host out of service is `drainNode`, then
stopping the worker, then `deleteNode` - in that order. `deleteNode` alone does not stop anything; a worker
still running re-registers on its next renewal.

Every node action is open to any authenticated caller except `deleteNode`, which needs an administrator:
a node's name is bound to the principal that registered it, and freeing the name is what would let another
principal claim it along with its assignments and its applications' credentials.

### Reporting load

An application tells euclid how busy it is, and the autoscaler acts on that:

```ts
await eap.reportLoad(process.env.EUCLID_INSTANCE_ID, 72, { backlog: 120, active: 3 });
```

The instance id is the one euclid handed the process in `EUCLID_INSTANCE_ID`. A report that cannot say which
slot of which pool it came from is refused rather than attributed to the wrong one. An application running as
its own `app-<runtimeName>` principal already says which pool it is; one deployed with a *named* user passes
`applicationId` as well, and has to be the identity that application runs as.

`active` - work started and not finished - is not a load signal. It says "do not stop me", not "start
another one": scale-down passes over an instance reporting any, because work in flight is work a second
instance cannot take over. The call answers with what the server stored, so a client reporting 150 learns
that euclid recorded 100.

This is not a metric. Push the same numbers to `session.emo().pushMetrics` as well if you want the history -
that path aggregates into five-minute buckets, which is right for a graph and five minutes too slow for a
control loop.

### Limits and placement

`setApplicationLimits` sets what one *instance* may use: `memoryLimitMb` and `cpuLimit`, where zero
removes a limit and a field left out stays as it is. A memory limit is **admitted against the account's
nodes** - the server adds up what every running application has committed and refuses with 409 a limit
the fleet could not keep, rather than letting it be found out when an instance has nowhere to be placed.
`node.memoryMb` is what it measures against: what a node offers applications, which is less than the
machine's memory.

`rebalanceApplication` is to a changed *fleet* what `restartApplication` is to a changed definition. A
node that was added, drained or relabelled leaves a pool sitting where it was placed, since nothing moves
an instance that is running happily; this cycles them so the manager chooses again, one per reconcile
tick.

### Egress

An application that calls the outside world can ask first:

```ts
const permit = await eap.acquireEgressPermit(applicationId, "downloads.example.com");
if (!permit.granted) await delay(permit.retryAfterMs);   // a refusal is an answer, not an error
else
  try {
    await fetch("https://downloads.example.com/...");
  } finally {
    await eap.releaseEgressPermit(applicationId, "downloads.example.com", permit.permitId);
  }
```

**`granted: false` comes back 200**, with `reason` - which limit stood in the way - and `retryAfterMs`.
That is what makes this a rate limiter rather than a failure, and a caller that treats a refusal as an
exception has turned a queue into an outage. A granted permit has a lease and expires on its own, so an
application that dies holding one does not hold it forever; releasing it early is what frees the slot for
the next call. `released: false` is not a failure either - it means the lease had already run out.

`reportEgressThrottled` is what to do with a 429: the site is blocked for the period given and every
permit for it is refused until then, **including the ones other instances of the same application would
have taken**, which is the point of reporting it centrally rather than backing off alone.

Operators set the limits with `setEgressLimit`, per site or - with `EGRESS_ALL_SITES` - as the
application's own default. `burst` above `requestsPerSecond` lets an application that has been quiet spend
a backlog at once; `concurrent` caps how many permits may be out whatever the rate. `listEgressSites`
shows each site's limits and `limitsSet` says whether they are its own or inherited, with `tokens`,
`inFlight` and `blockedUntil` as of *now* rather than as of the last write. `deleteEgressLimit` leaves the
site and takes away its limits, so it inherits again; `deleteEgressSite` forgets it entirely.

### Platforms

A platform is the shared infrastructure nobody's application owns - the queues, topics and buckets several
applications use, declared in one place instead of claimed by whichever happened to be deployed first.
Applications then reach its objects through their own declaration's `uses`.

```ts
const planned = await eap.planPlatform(declaration);     // what it would do
const applied = await eap.applyPlatform(declaration, { name: "shared" });
```

It goes through the same engine an application's declaration does, with three differences: the declaration
is handed over rather than read from beside an artifact, since a platform has none; it only ever *owns*,
because there is no principal to grant to, so a declaration with `uses` is refused; and what it creates is
recorded against the platform. A declaration naming an `applicationId` is refused too - that folder is
that application's.

### Infrastructure declarations

An application can carry its own infrastructure: a `<applicationId>.euclid.json` file stored beside its
artifact in the bucket it deploys from, naming under `creates` the queues, topics and buckets it owns, and
under `uses` the ones belonging to others that it reaches, with the `access` it needs and the `owner` that
has it. euclid applies it whenever the application is created, updated or redeployed; `applyInfrastructure`
is how to reconcile without a deploy:

```ts
const applied = await eap.applyInfrastructure("order-service");
if (!applied.declared) console.log("no declaration stored - nothing to reconcile");
for (const gone of applied.deleted) console.log(`removed ${gone}`);
```

`planInfrastructure` is the dry run, and the call to make first: `deleted` is what a reconcile would
remove with everything in it, and `kept` is what it would leave behind and why - a queue with messages on
it, a bucket holding objects. It can also plan against a declaration that has not been stored yet, which
is how a folder is checked before it is uploaded. It is a separate action rather than a `dryRun` flag
deliberately: an older euclid ignores a field it does not know, so a flag sent to one would be applied for
real, removals included, where an action it does not know it refuses.

An apply creates what is missing with the settings the declaration names, brings what exists into line
(`updated`, with what changed on each), adopts an untagged object of the right name (`adopted` - nothing was
made, and what was there is untouched), and makes the access grants exactly the ones asked for.

Three things to know before trusting one:

* **Removal is only of what is empty.** A resource this application owned and the declaration no longer
  names is deleted when it holds nothing; one with messages, items or objects in it is in `kept` with the
  reason - `no longer declared, but it still holds 3 message(s)` - and stays owned, so the next apply offers
  it again. A line removed from a file is not a decision to destroy what is in the queue. `prune: false`
  keeps even the empty ones.
* **`declared: false` is not a failure.** It means no declaration is stored; the lists are empty and nothing
  happened. An application that provisions by hand reads this way every time.
* **Grants are made to match, not replaced.** What the declaration asks for and already has is left alone,
  so a re-apply that changes nothing reports nothing in `granted` or `revoked`, and a grant an operator made
  by hand survives.

Applying changes nothing about the running instances - the modification date is deliberately not stamped, so
the manager does not read it as a new revision and cycle the pool. A declaration that cannot be applied
throws with HTTP 400 rather than being half applied: one naming a resource that belongs to another
application, or using one that does not exist. During a *deploy* the same failure is only logged, because refusing there would stop a
release over a JSON typo; asked for directly, it is an error.

## What ESS covers

`session.ess()` answers with the secret store.

| Method | Action |
| --- | --- |
| `createSecret`, `getSecret`, `existsSecret`, `listSecrets`, `deleteSecret` | secrets - `listSecrets` takes a `matchType` |
| `rotateSecret`, `updateSecret` | replacing a value, a description, or the key it is under |
| `addSecretTag`, `deleteSecretTag` | tags |
| `metrics` | ESS's own metrics |
| `call(action, payload)` | anything the server gained that this SDK has not wrapped yet |

A value is encrypted with EKM before it is stored, so a secret's life is tied to a key's: deleting that key
there is what makes the value unrecoverable, whatever ESS still says about it.

```ts
const ess = session.ess();
await ess.createSecret("db-password", "hunter2", { description: "the reporting database" });

const password = (await ess.getSecret("db-password")).value;
```

`existsSecret` asks the listing rather than `getSecret`, deliberately: asking for the value to find out
whether a name is taken would need `ess:get-secret` rather than `ess:list-secrets`, decrypt the secret,
carry the plaintext back, and leave an audit entry indistinguishable from somebody actually reading it.

`getSecret` is the only call that answers with a value, and so the only point at which one enters the
process - everything else answers with metadata alone, so a listing, a rotation and a tag change can be
logged and printed without being the thing that leaks it. `rotateSecret` is `updateSecret` with a value:
what bumps `version` and sets `rotated`, which together are what an audit of "has this been rotated since
the incident" actually reads.

`updateSecret` sends only what it names, with the same empty-string rule as EAP: leaving `description` out
keeps the stored one, `""` clears it, and an empty `value` stores an empty value because that is a value
somebody may legitimately have. Naming a `keyErn` re-encrypts the value under that key, which is how a
secret is moved off a key that is being retired.

## What EAG covers

`session.eag()` answers with the API gateway client. Every action is administrator-only server-side.

| Method | Action |
| --- | --- |
| `createRoute`, `createModuleRoute`, `createUploadRoute`, `updateRoute`, `getRoute`, `listRoutes`, `deleteRoute` | published paths |
| `copyRoute`, `renameRoute`, `getRouteCount` | a new route made from another with a few fields changed; another name for one; how many there are |
| `listAllowedSources`, `addAllowedSource`, `removeAllowedSource` | which addresses may reach a route |
| `setRouteActive` | taking one out of service, and putting it back |
| `listListeners` | the ports the gateway answers on, and whether it is answering |
| `metrics` | EAG's own metrics |
| `call(action, payload)` | anything the server gained that this SDK has not wrapped yet |

A route publishes a path prefix and says where everything beneath it goes: to an application euclid runs,
or to one action of a euclid module. It is one or the other - never both, never neither - and this client
refuses the other two before the round trip:

```ts
import { ROUTE_AUTH_EUCLID } from "euclid-ndk";

await eag.createRoute("orders", "/api/orders", {
  applicationId: "order-service",
  methods: ["GET", "POST"],          // none means every method
  authentication: ROUTE_AUTH_EUCLID, // or ROUTE_AUTH_NONE, or ROUTE_AUTH_BASIC
});
await eag.createModuleRoute("login", "/euclid/login", "eam", "login");
```

Module routes are the way in for something outside euclid that needs euclid itself - a browser that has to
log in before it can call anything. Without one, a front end would talk to the API gateway for the
application and to euclid's own gateway for its credentials: two ports, two origins, and CORS between them.

`namespace` and `region` are left out of the request entirely unless named, because this server reads an
empty namespace as *the empty namespace* rather than as "unspecified" - sending one would scope the route
to nothing. `setRouteActive` is how something stops being exposed in a hurry: the route stays exactly as it
was and comes back the same, which deleting and recreating it would not guarantee.

`timeout` is how long the gateway waits for a route's target, in seconds, up to `MAX_ROUTE_TIMEOUT` (an
hour); `GATEWAY_DEFAULT_TIMEOUT`, zero, follows the gateway's own setting as that changes. The server refuses
a value out of range rather than clamping it, and so does this client, before the round trip. On
`updateRoute` a zero is sent rather than left out, since there it is the instruction to go back to the
default.

`copyRoute` applies its changes exactly as `updateRoute` does, so a copy is held to the same rules; without a
`newRouteId` it keeps the source's, which works only into another `namespace`. `renameRoute` changes the name
and the ERN made from it and nothing else, and is refused with 409 for a route an application's `euclid/`
folder declares - rename it there and apply the application. `listRoutes(pathPrefix, matchType)` matches the
path, literally unless `matchType` is `REGEX`.

### Upload routes

A route with no backend: the gateway is the endpoint, and what it does with the body is write it into a
bucket.

```ts
await eag.createUploadRoute("inbox", "/upload", bucketErn, {
  keyPrefix: "incoming/",             // prefixed to the key, which is otherwise the path below the route
  maxBytes: 100 * 1024 * 1024,        // 0, the default, accepts any size
  contentTypes: ["text/csv"],         // empty, the default, accepts any type
  authentication: ROUTE_AUTH_EUCLID,  // the default; ROUTE_AUTH_NONE is refused
});
```

An upload route has to authenticate: one with `ROUTE_AUTH_NONE` would be a public write endpoint into
somebody's bucket, so the server refuses it and this client defaults to `ROUTE_AUTH_EUCLID` instead.

The difference from a proxy route is not which backend but **who reads the body**: a proxied request is
buffered whole and handed on, while an upload is streamed into ESM in parts and never held in memory. That
is why it is a type on the route rather than another field on the one behaviour - the two cannot share a
request path - and why an upload route naming an application or a module is refused: naming one says the
author expected the request to be forwarded, and it will not be.

`maxBytes` and `contentTypes` are both answered *before* a byte of the body is read, which is the point of
matching the route first: a caller sending something this route will not take is told so now - 413 or 415 -
rather than after spending however long it takes to send it. A `Content-Length` over the limit is refused on
the header, and a body that turns out longer than it claimed is cut off at the same limit, because the
header is a claim and the limit is what holds when the claim was a lie.

Keys are checked rather than trusted: an empty path segment, a `.` or `..` segment, or a null byte is
refused, so a caller cannot climb out of the prefix it was given. A route stored before the type existed
reads as `ROUTE_PROXY`, which is what it is.

### Who may reach a route

A route is reachable from **every** address until somebody restricts it, which is the thing to get the
right way round:

```ts
await eag.addAllowedSource("orders", ["10.0.0.0/8", "192.0.2.7"]);   // the first one closes the route
const sources = await eag.listAllowedSources("orders");
if (!sources.restricted) console.log("open to every address");
```

`restricted` is the field to read, not the length of `allowedSources`: an empty list means every address,
not none, and a caller treating it as "nothing may reach this" would have it exactly backwards. Sources
are IP addresses or CIDR networks, normalised by the server, and one it cannot read refuses the request
rather than being skipped. Adding an address the route already has is not an error and comes back with an
empty `added` - the route ends up as the caller asked, which is the point of the call.

**Removing the last source opens the route to everything**, so the server refuses that unless
`removeAllowedSource(routeId, sources, true)` says so. The refusal is the feature: a list emptied one
entry at a time would otherwise end in the opposite of what somebody maintaining it meant. An address the
route does not have is a 404 naming it rather than a success that removed nothing, because a typo in an
address is the likeliest way to think a route was narrowed when it was not.

`createRoute` and `createUploadRoute` take `allowedSources` too, left out of the request entirely unless
named, since an absent list leaves the route open. On an update it is a replacement, and `[]` is a value
there rather than an omission: it opens the route to every address again.

`getRouteCount` is the number of matching routes on its own - `listRoutes` is not paged, so counting
through it means fetching every route to measure an array - and it echoes the filter back, because a bare
number does not say what it counted. It takes the same `matchType` a listing does.

`listListeners` answers with a page of listeners plus `serving`, which says whether the gateway's ports are
bound at all. A listener whose port was taken, or whose certificate could not be loaded, is still listed -
it is the one somebody is looking for. An HTTPS listener's certificate arrives flat, as a dozen
`certificate*` fields, and is gathered back into one `certificate` object here; it is `null` for a plain
HTTP listener and for an HTTPS one the server found none for.

## What ETS covers

`session.ets()` answers with the transfer client. Every action is administrator-only server-side.

| Method | Action |
| --- | --- |
| `createServer`, `updateServer`, `getServer`, `listServers`, `deleteServer` | transfer servers - `listServers(prefix, matchType)` |
| `startServer`, `stopServer` | putting one in service, and taking it out |
| `metrics` | ETS's own metrics |
| `call(action, payload)` | anything the server gained that this SDK has not wrapped yet |

A transfer server is an FTP or SFTP listener in front of a bucket: what a client uploads becomes an object,
and what is in the bucket is what a client lists. A partner who will only ever send files by SFTP needs no
euclid client, and what they send arrives where the rest of euclid can reach it - a bucket subscription
fires, an application consumes it, the usual machinery.

```ts
import { PROTOCOL_SFTP } from "euclid-ndk";

const ets = session.ets();
await ets.createServer("drop-box", "incoming", 2222, {
  protocol: PROTOCOL_SFTP,          // or PROTOCOL_FTP
  userIds: ["jens"],                 // and/or userGroups, who may log in
  homeDirectory: "partners/acme",   // the key prefix a session starts in
  directories: ["inbox", "outbox"], // what a client sees whether or not anything is stored there
});
await ets.startServer("drop-box");
```

`directories` is the one thing that has no equivalent in the bucket: a bucket has no directories, keys merely
share a prefix, so a client that expects to change into one before uploading has to be told they exist.

Creating is refused with HTTP 409 if the ID is taken or if another server on the host already holds the port
- a TCP port is not partitioned by account or namespace, so that check crosses both - and with 404 if the
bucket is not there, since the bucket is resolved at creation rather than at start-up. A port outside
1…`MAX_PORT` is refused here before the round trip.

Starting asks rather than waits, as in EAP: `desiredState` is what was asked for and `state` what the host
reports, so a freshly started server often reads `RUNNING`/`STOPPED` for a moment. `updateServer` sends only
what it names, and a server picks a change up when it is next started rather than moving a listener out from
under a client mid-session.

## What EMO covers

`session.emo()` answers with the monitoring client.

| Method | Action |
| --- | --- |
| `pushMetrics` | adding an application's own measurements to the installation's |
| `registry` | meters that accumulate in the process and publish on a step |
| `listMetrics`, `average`, `listMetricCatalog` | reading the rows back, and what metrics exist at all (administrator-only) |
| `createAlertRule`, `updateAlertRule`, `deleteAlertRule`, `listAlertRules` | thresholds on a metric |
| `listAlerts`, `listAlertHistory` | where every watched series stands, and what changed when |
| `saveDashboard`, `getDashboard`, `listDashboards`, `deleteDashboard` | layouts, per user |
| `call(action, payload)` | anything the server gained that this SDK has not wrapped yet |

euclid's own modules push their samples here rather than being polled, because a module the autoscaler is
tearing down cannot answer a poll - it simply stops pushing. An application is in the same position, and what
it pushes lands in the same rows EMO's collectors write: the same rollups, the same retention, the same graphs
as CPU, memory and the module gauges.

### Meters, and what a step means

`pushMetrics` takes numbers that are already final. An application that wants to count and time things wants a
registry, which is what euclid-jdk does with Micrometer and euclid-pdk with its own:

```ts
const metrics = session.emo().registry("invoice-parser", { commonLabels: { host } });
const parsed = metrics.counter("invoices.parsed");
const failed = metrics.counter("invoices.parsed", { outcome: "failed" });
const duration = metrics.timer("invoice.parse");
metrics.gaugeFrom("queue.depth", () => queue.length);

try {
  for (const invoice of incoming) {
    await duration.time(async () => ((await parse(invoice)) ? parsed : failed).increment());
  }
} finally {
  await metrics.close();     // publishes the step in hand
}
```

A counter and a timer report what accumulated since the last publish and start again, which is what makes them
rates to EMO - the thing a rollup sums. A gauge reports what it reads at the moment of publishing and is not
reset. Every registered meter is published every step, including the ones that did not move: a zero is a fact,
and a gap in a graph is not. The step defaults to `DEFAULT_STEP_MS` (a minute, as in euclid-jdk); `stepMs: 0`
starts no timer at all and leaves publishing to `publish()`, which is what an application with a loop of its
own wants, and what a test wants.

A timer is given durations in **seconds** and publishes them in **milliseconds**, as `<name>.count` and
`<name>.total` (rates) and `<name>.max` (a gauge) - the names euclid-jdk's registry uses, so the same operation
graphs beside a Java one's. There are no percentiles: EMO stores one value per series per interval, so a p99
would have to be computed here and pushed as a series of its own.

Three things are worth knowing before this runs in anger:

* **Labels are series.** Every meter is one stored row per step, forever, so the number of label combinations
  is the number of series - a label carrying a request ID is how a monitoring database is filled up.
* **A failed push is counted, not retried.** `publishes` and `failedPublishes` say whether the monitoring is
  working, which nothing else can: a metric about pushing metrics cannot be pushed. A rate sent twice is
  counted twice, and a monitoring system that lies about throughput is worse than one with a gap.
* **The publish timer is unref'd**, so it never keeps a process alive. Call `close()` in a `finally`: the last
  step is usually the interesting one and the one a process that simply exits would drop.

`NaN` and infinities are skipped rather than pushed - they are what a gauge over an empty collection reads, and
they would poison every rollup that averaged them.

### Reading it back

`listMetrics` and `average` are administrator-only: publishing your own numbers needs no special rights,
reading everybody's is a different question. A query narrows by name, labels, a window and a resolution, and
anything it does not name is left out of the request entirely rather than sent empty.

```ts
import { RESOLUTION_HOUR } from "euclid-ndk";

const rows = await emo.listMetrics({ name: "invoices.parsed", since, resolution: RESOLUTION_HOUR });
const mean = await emo.average({ name: "invoice.parse.total" });
```

### Alerts

A rule is a threshold on one metric, judged against the raw tier:

```ts
import { COMPARISON_ABOVE, STATISTIC_MAX } from "euclid-ndk";

await emo.createAlertRule("worker-load", "node.load", {
  labels: { node: "worker-01" },   // empty watches every series of the metric
  statistic: STATISTIC_MAX,        // the highest reading in the step, not the mean
  comparison: COMPARISON_ABOVE,
  warning: 4,
  critical: 8,
  forPeriods: 3,                   // three consecutive breaches before it fires
  description: "see runbook/node-load",
});
```

At least one of `warning` and `critical` is required, and given both they have to be the right way round
for the comparison - a rule whose levels crossed would fire critical before warning. `forPeriods` is what
keeps one bad reading from waking anybody, and `clearPeriods` the same on the way back. A rule only ever
judges `RAW`: one on the hourly or daily rollup would be judging a figure computed long after the fact,
which is a report rather than an alert, and the server refuses it.

**`null` is not zero** on a threshold. A rule carries one, the other or both, and `null` means "not this
one" - a rule alerting above 0 is a different thing from a rule with no warning level. On an update,
`null` *removes* a threshold where leaving the field out keeps it, which is the one place absent and null
differ.

`listAlerts` says where every watched **series** stands, not every rule: a rule with no labels watches
each series of its metric separately. `since` is when a series entered its state, which tells an alert
that has been firing for an hour from one that fired a moment ago, and `severity` is the server's own
ordering of the states - worth sorting on rather than deriving, so a client and the server agree about
what is worse. `active: true` leaves out the series that are `OK`, which is what a status page wants.
`NODATA` is its own state: a series that stopped reporting is a different problem from one reporting a
figure nobody minds.

A rule on a *rate* - a count per period - is judged on the empty periods too: a rate writes no row when
nothing happened, and that absence is a zero rather than silence. So a rule on `instance-restarts` above 0
fires on the period an instance died and clears on its own afterwards. That series is EAP's, labelled
`application` with the application ID, and counts the instances that ended without being asked to -
including one killed for its memory and not started again. A few gauges worth a rule of their own:
`disk-used-percent` (labelled `path`), which fits volumes of any size where a byte threshold does not, and
`database-replica-healthy` and `database-replica-lag-seconds` (labelled `member`), where `noDataAfterPeriods`
turns a member that left the replica set entirely into `NODATA`.

`listAlertHistory` is the shape of an incident rather than a graph - one entry per move between states,
with the reading and the threshold that caused it. `threshold` is `null` for a move no threshold caused,
such as a series going quiet.

### Dashboards and the catalog

`saveDashboard` stores a layout under a name for the session's user, and the layout is **opaque** to
euclid and to this SDK: whatever object goes in comes back. `listDashboards` answers names and dates
without the panels, because a picker needs the names and sending every panel of every dashboard to draw
one list would not. Re-saving keeps the original `created`, so an edited dashboard does not read as new.

`listMetricCatalog` answers what metrics exist rather than what they read: one entry per name, with how
many series it has, which labels those are made of, and when it was last written. That series count is
the number to watch - every series is its own stored row per step, forever, so a label carrying a request
ID shows up here as a metric with thousands of them.

A row's `value` is the mean for a gauge and the sum for a rate - `type` says which, in upper case, where a push
spells it in lower - and `minValue`/`maxValue` survive a rollup, so an hourly row still knows the worst five
minutes inside it.

## What EMM covers

`session.emm()` answers with the module manager. Every action is administrator-only server-side, and more
plainly so than elsewhere: between them they expose every module's live process pool and every module's raw
collections.

| Method | Action |
| --- | --- |
| `listModules`, `findModule` | every module the manager runs, and the processes in each |
| `setInstances`, `setThreads` | how many instances a pool may run, and how many threads each runs |
| `setLogLevel`, `resetLogLevel` | what one module logs, without restarting it |
| `stopModule`, `startModule`, `restartModule` | taking a module out of service, and cycling one |
| `exportArchive`, `importArchive` | the module collections as documents, out of the database and back in |
| `listBackups`, `createBackup` | the backups the server writes for itself, and one started now |
| `call(action, payload)` | anything the server gained that this SDK has not wrapped yet |

Two unrelated jobs live here, together because both are about the installation rather than anything stored
in it: the module pools, and export/import.

### The pools

```ts
const emm = session.emm();

for (const module of await emm.listModules()) {
  const running = module.instances.filter((instance) => instance.state === MODULE_RUNNING).length;
  console.log(`${module.name}  ${running}/${module.instances.length} running`);
}
```

This is the only view in euclid that shows a process: pids, hosts, ports, restart counts, and what each
instance last reported about its own load. "Module" is wider here than the twelve this SDK has clients for -
an application pool and a transfer server are modules to the manager too - which is what `module.core` says,
and `listModules` is not scoped by namespace, since these are the installation's processes rather than
anybody's resources. `findModule` filters that listing client-side, because EMM has no per-module read.

**Nothing here acts immediately.** EMM runs in its own process while the pools live in the manager's, so
every control action records what was asked for and the manager picks it up on its next reconcile, within a
second or so. That is also why these survive a restart: they are written on the module document, and
start-up applies them over `euclid.json`. Every result's `runningInstances` is therefore the pool *before*
the manager has acted - a measure of what the change will cost rather than of what it has done.

**-1 means "nothing was said", and is not zero.** `desiredMinInstances`, `desiredMaxInstances` and
`desiredThreads` are the limits asked for and not yet reconciled, `-1` when nothing is pending - which is
why a caller adjusting a limit twice in quick succession can see the second change for what it is. On an
instance, `utilisation` and `backlog` are `-1` when it has never reported: a module that does not report, an
SDK too old to know how, or a call being refused. A pool whose floor reads `0` has been asked to scale away
when idle; one that reads `-1` has been asked nothing.

`stopModule` and `startModule` are for core modules only - an application's desired state belongs to EAP and
a transfer server's to ETS, and anything recorded here for them would be undone within seconds, so the
server refuses it and says which call to use. `emm` cannot stop itself either: every other module can be
brought back with the call this is, and that one could not. `restartModule` *is* allowed for applications and
transfer servers, because it changes no desired state - the same instances come straight back, one per
reconcile tick, so the module keeps serving out of the ones not yet reached. A module that is stopped is
refused: there is nothing to restart, and honouring it would start what somebody asked to have stopped.

`setThreads` is the one change that cannot be applied to a running process - a thread count is fixed when
one starts - so the manager cycles the instances for it. `setLogLevel` needs no restart at all.

### Export and import

The module collections as documents: a backup, a copy of one installation into another, and the one way to
look at what euclid stores without a database client. It is the same file `euclid-cli emm export` writes, and
either tool reads the other's.

```ts
const archive = await emm.exportArchive({ modules: ["esm", "eqs"], full: true, passphrase });
await writeFile("backup.json", JSON.stringify(archive));

const result = await emm.importArchive(JSON.parse(await readFile("backup.json", "utf8")), { passphrase });
for (const { collection, imported, failed } of result.imported) console.log(collection, imported, failed);
```

Exactly one of `all` and `modules` is required - "every module" and "these modules" are different enough
requests that the server will not guess between them. `full` adds the bulk child data (EQS and ENS messages,
ESM objects); without it an archive holds the resources and not their contents, which is usually what
somebody inspecting an installation wants and always much smaller.

**What an archive is worth.** It carries access-key secrets, and EKM's key material if `ekm` was asked for -
base64-encoded, not encrypted, because a key store restored without its keys restores nothing. So `ekm`
cannot be exported without a `passphrase`, and the server refuses it rather than writing one. A sealed
archive holds nothing worth anything without the passphrase; the envelope around it stays readable - which
modules, when, and how to derive the key - which is enough to tell what a file is and to ask for the right
passphrase. What that protects is the file and not the action: anybody who may call this may call it again
without a passphrase.

A sealed export of named modules is **one request per module**, every frame sealed under one key, which is
why the archive carries `frames` rather than a single payload - a file holding ten modules is then not also
one response holding them. `exportArchive` does that loop and the salt-sharing itself; `all` stays a single
request, since there is nothing to tie together.

`listBackups` and `createBackup` are the server's *own* backups rather than this call's: euclid writes
them on a schedule into a directory of its own, and the listing answers that configuration - the schedule,
how many are kept, whether backups are enabled at all - beside the files, because a caller asking what
backups exist usually wants to know whether backups are happening. Each file's `complete` is worth reading:
a backup is written by a detached thread, so a server that went down mid-write leaves a payload behind and
the listing shows it rather than hiding it. `createBackup` answers 202 before anything is written, so the
name it gives is something to look for in a later listing; a second one while the first is running is 409.
The files stay on the server's filesystem - `exportArchive` is how an archive comes off it through this SDK.

An import upserts each document by its `_id`, replacing the whole document rather than merging fields, so
what lands matches the export exactly. A wrong passphrase and an altered file fail the same way and nothing
is written when they do - the archive is authenticated as it is opened, so a half-imported archive is not a
state this can leave behind. Read `result.skipped` rather than the absence of an error: a collection this
installation does not recognise is reported rather than refused, so an import that wrote nothing at all
still succeeds.

## What EDS covers

`session.eds()` answers with the DNS client.

| Method | Action |
| --- | --- |
| `createZone`, `getZone`, `listZones`, `updateZone`, `deleteZone` | the domains this account answers for |
| `putRecord`, `updateRecord`, `listRecords`, `deleteRecord` | the records in them - a whole set, or part of one |
| `getAnswer` | what EDS would answer a query with, without a DNS client |
| `metrics` | EDS's own metrics |
| `call(action, payload)` | anything the server gained that this SDK has not wrapped yet |

EDS is two servers in one process, and only one of them is here. This client manages zones and records
with the usual credentials and grants; the DNS side listens on a UDP and a TCP port and answers anybody
who asks, because DNS has no credentials. It serves these zones, the names euclid gives what it runs, and
forwards everything else upstream for the networks allowed to recurse.

```ts
import { RECORD_A, RECORD_MX, ZONE_APEX } from "euclid-ndk";

const zone = await eds.createZone("example.com", { description: "the public zone" });
await eds.putRecord("example.com", "www", RECORD_A, ["192.0.2.10", "192.0.2.11"]);
await eds.putRecord("example.com", ZONE_APEX, RECORD_MX, ["10 mail.example.com"]);
```

**A record is a set, not a row.** Three A values at one name are one answer with three addresses, so
`putRecord` replaces every value at that name and type - a caller adding an address sends the whole
list, and one sending a single value where three were stored is left with one. An empty list is refused
rather than read as a delete; `deleteRecord` is that, and needs the type, because a name usually holds
more than one and a delete taking a name alone would remove more than whoever wrote it meant.

`updateRecord` is the other way to change a set: it removes and adds single values, or changes the
TTL, without resending the rest. Removals come first, so one call swaps an address - and is the only
way to repoint a CNAME, which always has exactly one value. A value to remove has to be there, or
nothing changes and the call is refused: a typo that removed nothing and reported success would leave
the address somebody meant to take out still being served. `updateZone` changes a zone's TTL or
description, only what it is given; its TTL of 0 is refused rather than read as the default, which is
what 0 means to `createZone`.

Names are completed with the zone: `www` in `example.com` becomes `www.example.com`, a qualified name
outside the zone is refused rather than silently re-homed, and `ZONE_APEX` - or an empty name - is the
zone itself. What comes back is always the qualified form, so a caller comparing what it wrote with what
was stored compares against that. A zone's own SOA and NS records live at the apex and are the server's,
which is why a CNAME there is refused: it would make the zone unanswerable.

A zone is normalised - lower-cased, trailing dot dropped - and a zone inside the installation's service
domain (`euclid.internal` unless it was changed) is refused: those names are answered from what the
manager is running, and a zone over them would shadow the thing it is named after. `deleteZone` takes
the records with it and answers how many went; there is no "only if empty".

### Reading an answer back

```ts
const answer = await eds.getAnswer("www.example.com");
```

`getAnswer` reads **the catalogue the DNS side serves from**, not the database - which is what makes it
the way to check that a change has landed. The DNS side never reads the database on a query, so a record
written through this client is answered within a moment on the instance that took the write and within
the installation's `euclid.modules.eds.refresh-seconds` on any other.

It is also how to read what is not stored anywhere: a zone's SOA and NS records, and the names euclid
gives what it runs. Nothing is forwarded upstream here, so the two kinds of nothing are worth telling
apart - `authoritative: false` with `REFUSED` means the name is in no zone of this account's, where the
DNS port would have forwarded it, while `NXDOMAIN` means the zone is ours and the name in it does not
exist. An answer's records are one value each, where a stored set holds them together.

## What EES covers

`session.ees()` answers with the event client: a way to be a consumer of euclid's own events without
being a euclid module.

| Method | Action |
| --- | --- |
| `subscribeEvents`, `listSubscriptions`, `unsubscribeEvents` | what a subscriber watches |
| `receiveEvents`, `ackEvents` | taking events, and saying they are done with |
| `metrics` | EES's own metrics |
| `call(action, payload)` | anything the server gained that this SDK has not wrapped yet |

Everything euclid's modules publish already goes onto an internal bus that persists each delivery, hands
it to one consumer at a time and keeps it until that consumer says it is done. This is how to be one of
those consumers from outside:

```ts
await ees.subscribeEvents("reporting", ["esm.object.created"], { filter: { bucketName: "reports" } });

const received = await ees.receiveEvents("reporting", { waitTime: 20 });
for (const event of received.events) await handle(event);
await ees.ackEvents("reporting", received.events.map((event) => event.eventId));
```

**A subscriber is a name, not a connection.** Two instances of one application share a name and so share
one backlog - exactly one of them gets each event - while two applications watching the same thing use
two names and each get their own copy. Nothing has to be created per bucket or per topic to arrange
that, because the bus already fans out per subscriber.

Delivery is at-least-once and unordered, the same guarantees a queue gives. A received event is claimed
rather than consumed: invisible to other claimers until its lease expires, back in the backlog if it is
never acknowledged, gone when it is - so `ackEvents` belongs after the work, not before it. An event's
`attempts` above 1 is the one thing that tells a redelivery from a first delivery, and watching it is how
a consumer finds the work it cannot finish instead of retrying it forever. An event nobody claims is
expired by the bus after its retention period, so a consumer that never comes back cannot fill the
database.

`receiveEvents` long-polls: `waitTime` up to 20 seconds, and the wait is a wake-up rather than a poll -
the bus hands over the moment an event is published. The bound is there because the wait holds a gateway
worker thread, and the number of waiting requests is capped for the same reason, so clients waiting can
never take the last thread from a client with something to do. `total` is how many events the answer
carries, not how many wait; `listSubscriptions` counts the backlog, and is the only call that does -
counting is a scan of it, so acknowledging, the hottest call a busy consumer makes, deliberately does
not pay for it.

Acknowledging fewer events than were named is not an error: a redelivery acknowledged twice and an event
whose retention ran out both end the same way, and both mean the same thing to the caller. An event's
`payload` is the publishing module's own object, untouched - `parseBucketEvent` reads an ESM one.

`DELIVERY_LIVE` is the other mode: the event is handed over only while the subscriber is actually
receiving and dropped otherwise, which is what something watching rather than processing - a console, a
tail - wants, and what keeps a backlog nobody drains from costing anything.

This is not the same as a bucket or topic subscription. `esm.subscribe` and its ENS sibling deliver into
a queue or a topic, which is what an application that already consumes one wants; this hands the event
straight to a client, with nothing created in EQS or ENS to carry it.

## What EAD covers

`session.ead()` answers with the audit client.

| Method | Action |
| --- | --- |
| `listEvents`, `countEvents` | what was run, by whom, and how it was answered |
| `purgeEvents` | pruning the trail |
| `metrics` | EAD's own metrics |
| `call(action, payload)` | anything the server gained that this SDK has not wrapped yet |

**EAD only reads.** Every module records its own commands as it answers them, and that split is
deliberate: an audit whose write path ran through a separate module would be missing entries exactly
when that module was down - the likeliest moment for something worth auditing, and the easiest thing for
somebody to arrange.

```ts
const page = await ead.listEvents({ module: "esm", command: "delete-bucket", pageSize: 50 });
if (!page.totalExact) console.log(`at least ${page.total} matches`);
```

An entry holds the account, namespace, user, module and command, the parameters it carried and the
status it was answered with. Parameters have their sensitive values replaced **on the writing side**, so
there is no path by which a password reaches the collection at all.

**A listing's `total` is capped**, and `totalExact` is what makes it honest rather than wrong: false
means there are *at least* that many, which is all a pager needs to know there is a next page. An exact
count reads an index entry per match, which on a trail of tens of millions is seconds of database time
spent beside a page of fifty - and paid again on every page somebody turns. `countEvents` is the exact
figure, worth asking once for a number somebody will read.

What the trail leaves out is worth knowing before reading a gap as a missing entry. Successful **reads**
are not recorded unless `euclid.modules.ead.audit-reads` asks for them: on a working installation they
outnumber everything else by orders of magnitude and bury what the trail was kept for. Nor is what flows
*through* a resource rather than being one - a message, an object, an item, an event, a part - when the
command succeeded, because the trail is about the things somebody manages ("admin deleted queue X")
while the traffic through them arrives in tens of thousands. A **failure** is recorded whatever it was
acting on.

`purgeEvents(olderThanDays)` is the one call here that writes, and it is **installation-wide** rather
than scoped to the caller's account the way the reads are. A window is required and must be positive -
the server refuses a purge with none rather than reading it as "everything". The purge is itself
audited: a command that removes audit records is exactly the kind of thing an audit is kept for, and its
entry lands in the trail it just pruned.

## Development

```bash
npm install
npm test          # compiles src and test into build/, then runs node --test
npm run build     # compiles src into dist/ with its .d.ts, which is what npm publishes
```

The suite runs against a fake euclid gateway (`test/fake-gateway.ts`) that authenticates requests
with the same rules `Core::HttpActionServer::Authenticate` applies, so a client that signs one thing
and sends another fails there rather than in production. The SigV4 canonicalisation is additionally
pinned by AWS's own published test vectors, which is what makes this SDK, euclid's C++, euclid-jdk
and euclid-pdk agree rather than merely each agree with itself.

Behind that gateway sit two stand-ins that implement rather than stub the parts a client can get
wrong. `test/fake-storage.ts` assembles what it is sent: an upload's parts are joined in part order and
a download hands back the byte range asked for, so a client that numbers its parts wrongly, sizes them
inconsistently or reassembles them out of order fails there rather than by writing a corrupt object to
a real server. `test/fake-queues.ts` really leases messages out and either honours a long poll or
declines it, which is what makes "took a message twice" and "abandoned a poll the server was still
serving" visible to a test at all.

Tests are compiled rather than run through a loader or node's type stripping, so `npm test` behaves
the same on every supported node.

### Releasing

A release says its version in three places, and `.github/workflows/publish.yml` refuses to publish
unless all three agree: the tag, `version` in `package.json` (which names the tarball), and `VERSION`
in `src/index.ts` (which is what an application asking this SDK its own version is told - checked
against the built `dist`, since that is what ships). So bump the two files, then tag and push:

```bash
npm version 0.2.0 --no-git-tag-version     # package.json
$EDITOR src/index.ts                       # VERSION
git commit -am "chore: release 0.2.0"
git tag -a v0.2.0 -m "euclid-ndk 0.2.0"
git push origin main v0.2.0
```

The tag runs the tests again (the test workflow triggers on branches, so a tag push would otherwise
run nothing), checks the three versions, builds `dist`, packs the tarball and publishes it to npm with
a provenance attestation - a signed statement of which workflow, at which commit, built what was
published. `workflow_dispatch` does the same for whatever `main` says, which is what a version whose
tag predates this workflow needs; it checks the two files against each other but has no tag to
compare.

Publishing authenticates as this repository rather than as somebody: npm is configured with a trusted
publisher for `jensvogt/euclid-ndk` and `publish.yml`, and mints a short-lived token from the workflow's
own OIDC identity - the same identity that signs the provenance attestation. No token is configured in
the workflow, so that exchange is the only way in and a run that cannot make it fails instead of falling
back to a secret.

If a release ever has to go out on a token again, `NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}` on the
publish step is the whole change. Be ready for `E403 ... You may not perform that action with these
credentials`, which is the registry's one answer for a read-only token, a granular token not scoped to
this package, and a token npm no longer accepts for direct publishing - it does not say which.

## Licence

Apache License 2.0.

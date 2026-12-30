/**
 * Login and EAM operations, end to end against a fake euclid server.
 *
 * These are the tests that would catch a client that signs one thing and sends another: the gateway
 * verifies every signed request with the same rules euclid's `HttpActionServer` applies, so a
 * mismatch between the Host header a signature covers and the one that goes on the wire fails here
 * rather than in production.
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { RFC9421 } from "../src/index.js";
import { save } from "../src/credentials.js";
import { Euclid } from "../src/index.js";
import {
  AUTH_BEARER,
  AUTH_SIGNATURE,
  ENDS_WITH,
  REGEX,
  ROLE_OPERATOR,
  VERIFICATION_CODE_GONE,
  VERIFICATION_NOT_SENT,
  VERIFICATION_REQUIRED,
  VERIFICATION_TOO_SOON,
  VERIFICATION_WRONG_CODE,
} from "../src/index.js";
import { EuclidAuthenticationError, EuclidServiceError } from "../src/errors.js";
import { ACCESS_KEY_ID, FakeGateway, prepareLogin, token, type RecordedRequest } from "./fake-gateway.js";

let gateway: FakeGateway;
let credentialsFile = "";
let previous: string | undefined;

beforeEach(async () => {
  gateway = await new FakeGateway().start();
  // Every test gets its own credentials file, without exception: logging in writes the cache as a
  // side effect, and a test that forgot this would overwrite the credentials of whoever ran the
  // suite - on the machine of the person least expecting it.
  previous = process.env["EUCLID_CREDENTIALS_FILE"];
  credentialsFile = join(await mkdtemp(join(tmpdir(), "euclid-ndk-")), "credentials");
  process.env["EUCLID_CREDENTIALS_FILE"] = credentialsFile;
});

afterEach(async () => {
  await gateway.stop();
  if (previous === undefined) delete process.env["EUCLID_CREDENTIALS_FILE"];
  else process.env["EUCLID_CREDENTIALS_FILE"] = previous;
});

/** A gateway that answers login and knows the credentials that login hands out. */
function prepared(options: { withKey?: boolean; theToken?: string } = {}): string {
  return prepareLogin(gateway, { withKey: options.withKey, token: options.theToken });
}

// -- login -------------------------------------------------------------------------------------

describe("login", () => {
  it("sends one identifier and answers with a session", async () => {
    prepared();

    const session = await Euclid.forServer(gateway.baseUrl).access().credentials("jens", "secret").login();

    assert.deepEqual(gateway.last().json(), { userId: "jens", password: "secret", email: "", verificationCode: "" });
    assert.equal(gateway.last().headers["x-euclid-target"], "eam");
    assert.equal(gateway.last().headers["x-euclid-action"], "login");
    assert.deepEqual([session.userId, session.accountId, session.region], ["jens", "000000000000", "eu-central-1"]);
    assert.equal(session.accessKeyId, ACCESS_KEY_ID);
    assert.equal(session.isAdmin, true);
    session.close();
  });

  it("sends the email instead when there is no user ID", async () => {
    // The server resolves by user ID first, so sending both would silently ignore the email.
    prepared();

    const session = await Euclid.forServer(gateway.baseUrl).access().email("jens@example.com").password("s").login();

    assert.deepEqual(gateway.last().json(), { userId: "", password: "s", email: "jens@example.com", verificationCode: "" });
    session.close();
  });

  it("is unauthenticated, as it has to be: it is where the credentials come from", async () => {
    prepared();

    (await Euclid.forServer(gateway.baseUrl).login("jens", "secret")).close();

    assert.equal(gateway.last().headers["authorization"], undefined);
    assert.equal(gateway.last().headers["signature"], undefined);
  });

  it("throws with the server's reason when it is refused", async () => {
    gateway.answer("eam", "login", { error: "Invalid password" }, 401);

    await assert.rejects(
      () => Euclid.forServer(gateway.baseUrl).login("jens", "wrong"),
      (error: EuclidAuthenticationError) => {
        assert.equal(error.status, 401);
        assert.equal(error.reason, "Invalid password");
        return true;
      },
    );
  });

  it("says what is missing before making any request", async () => {
    await assert.rejects(() => Euclid.forServer(gateway.baseUrl).access().login(), /username or email/);
    await assert.rejects(() => Euclid.forServer(gateway.baseUrl).access().username("jens").login(), /password/);
    assert.equal(gateway.requests.length, 0);
  });

  it("asks for a verification code on a first login, and takes it on the next", async () => {
    // 428 is not a refusal of the password: the address has to be verified, and a code has just been
    // emailed. There is no action to ask for one - logging in without a code is what sends it.
    gateway.answer(
      "eam",
      "login",
      { error: "Email verification required: a code was sent to your email address, pass it as verificationCode" },
      VERIFICATION_REQUIRED,
    );

    const builder = Euclid.forServer(gateway.baseUrl).access().credentials("jens", "secret").useCache(false);

    await assert.rejects(
      () => builder.login(),
      (error: EuclidAuthenticationError) => {
        assert.equal(error.status, VERIFICATION_REQUIRED);
        return true;
      },
    );

    prepared();
    const session = await builder.verificationCode("17390428").login();

    assert.deepEqual(gateway.last().json(), {
      userId: "jens",
      password: "secret",
      email: "",
      verificationCode: "17390428",
    });
    session.close();
  });

  it("takes the code through the shorthand too, not only the builder", async () => {
    prepared();

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret", {
      verificationCode: "17390428",
      useCache: false,
    });

    assert.equal((gateway.last().json() as Record<string, unknown>)["verificationCode"], "17390428");
    session.close();
  });

  it("tells a wrong code from a used-up one, which take different things next", async () => {
    // Another try is allowed on 422; on 410 there is nothing left to compare with and a new code has
    // to be sent - which is this same login without one.
    gateway.answer("eam", "login", { error: "Wrong verification code" }, VERIFICATION_WRONG_CODE);
    const builder = Euclid.forServer(gateway.baseUrl).access().credentials("jens", "secret").useCache(false);

    await assert.rejects(
      () => builder.verificationCode("00000000").login(),
      (error: EuclidAuthenticationError) => {
        assert.deepEqual([error.status, error.reason], [VERIFICATION_WRONG_CODE, "Wrong verification code"]);
        return true;
      },
    );

    gateway.answer("eam", "login", { error: "No valid verification code: it expired, was used or was tried too often" }, VERIFICATION_CODE_GONE);
    await assert.rejects(
      () => builder.verificationCode("17390428").login(),
      (error: EuclidAuthenticationError) => {
        assert.equal(error.status, VERIFICATION_CODE_GONE);
        return true;
      },
    );
  });
});

// -- the credentials cache ------------------------------------------------------------------------

describe("the credentials cache", () => {
  it("reuses a cached login rather than authenticating again", async () => {
    prepared();
    const server = Euclid.forServer(gateway.baseUrl);

    (await server.access().credentials("jens", "secret").login()).close();
    assert.equal(gateway.requests.length, 1);

    // No second login request: the cached token is still valid, so there is nothing to ask.
    const second = await server.access().login();
    assert.equal(gateway.requests.length, 1);
    assert.equal(second.userId, "jens");
    assert.equal(second.accessKeyId, ACCESS_KEY_ID);
    second.close();

    const cached = JSON.parse(await readFile(credentialsFile, "utf8")) as Record<string, unknown>;
    assert.equal(cached["baseUrl"], gateway.baseUrl);
  });

  it("does not reuse an expired cached token", async () => {
    prepared({ theToken: token(3600) });
    const server = Euclid.forServer(gateway.baseUrl);
    (await server.access().credentials("jens", "secret").login()).close();

    await save({
      token: token(-10),
      userId: "",
      accountId: "",
      region: "",
      accessKeyId: "",
      secretAccessKey: "",
      isAdmin: false,
      baseUrl: gateway.baseUrl,
      namespace: "",
      raw: {},
    });

    (await server.access().credentials("jens", "secret").login()).close();
    assert.equal(gateway.requests.length, 2);
  });

  it("neither reads nor writes the cache when told not to", async () => {
    prepared();
    const server = Euclid.forServer(gateway.baseUrl);

    (await server.access().credentials("jens", "secret").useCache(false).login()).close();
    await assert.rejects(() => readFile(credentialsFile, "utf8"));

    (await server.access().credentials("jens", "secret").useCache(false).login()).close();
    assert.equal(gateway.requests.length, 2);
  });
});

// -- authentication of session calls ---------------------------------------------------------------

describe("how a session authenticates", () => {
  it("signs with SigV4 by default", async () => {
    prepared();
    gateway.answer("eam", "list-users", { users: [], total: 0 });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    await session.listUsers();
    session.close();

    const request = gateway.last();
    assert.equal(request.auth, "sigv4");
    assert.equal(request.subject, "jens");
    assert.ok(request.headers["authorization"]?.startsWith("AWS4-HMAC-SHA256 "));
  });

  it("signs with RFC 9421 when asked to", async () => {
    prepared();
    gateway.answer("eam", "list-users", { users: [], total: 0 });

    const session = await Euclid.forServer(gateway.baseUrl)
      .access()
      .credentials("jens", "secret")
      .signingScheme(RFC9421)
      .login();
    await session.listUsers();
    session.close();

    const request = gateway.last();
    assert.equal(request.auth, "rfc9421");
    assert.equal(request.subject, "jens");
    // The two schemes do not collide: this one leaves Authorization alone.
    assert.equal(request.headers["authorization"], undefined);
    assert.ok(request.headers["signature-input"]);
    assert.ok(request.headers["content-digest"]);
  });

  it("falls back to the bearer token when the login returned no access key", async () => {
    prepared({ withKey: false });
    gateway.answer("eam", "list-users", { users: [], total: 0 });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    await session.listUsers();
    session.close();

    assert.equal(gateway.last().auth, "bearer");
  });

  it("presents the token when asked to, even with a key available", async () => {
    prepared();
    gateway.answer("eam", "list-users", { users: [], total: 0 });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret", { auth: AUTH_BEARER });
    await session.listUsers();
    session.close();

    assert.equal(gateway.last().auth, "bearer");
  });

  it("fails loudly when signatures were asked for and there is no key", async () => {
    // Rather than quietly sending a token, which is not what the caller asked for.
    prepared({ withKey: false });
    gateway.answer("eam", "list-users", { users: [], total: 0 });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret", { auth: AUTH_SIGNATURE });
    await assert.rejects(() => session.listUsers(), /no access key/);
    session.close();
  });

  it("is rejected by the server when the body is changed after signing", async () => {
    // Proof the signature covers the body: re-sending a signed request with a different body must
    // not authenticate, or none of the rest of this means anything.
    prepared();
    gateway.answer("eam", "list-users", { users: [], total: 0 });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    await session.listUsers();
    session.close();
    const signed = gateway.last();

    const headers: Record<string, string> = { ...signed.headers };
    delete headers["content-length"];
    const response = await fetch(`${gateway.baseUrl}/`, {
      method: "POST",
      headers,
      body: '{"prefix":"pwned","pageSize":10,"pageIndex":0,"sortColumn":"userId","sortDirection":"asc"}',
    });

    assert.equal(response.status, 403);
  });
});

// -- operations -------------------------------------------------------------------------------------

describe("operations", () => {
  it("parses a page of users", async () => {
    prepared();
    gateway.answer("eam", "list-users", {
      total: 2,
      users: [
        {
          userId: "jens",
          ern: "ern:eam:user/jens",
          email: "jens@example.com",
          accountId: "000000000000",
          region: "eu-central-1",
          created: "2026-01-01",
        },
        { userId: "alice" },
      ],
    });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const result = await session.listUsers({ prefix: "j", pageSize: 25, pageIndex: 1, sortDirection: "desc" });
    session.close();

    assert.deepEqual(gateway.last().json(), {
      prefix: "j",
      pageSize: 25,
      pageIndex: 1,
      sortColumn: "userId",
      sortDirection: "desc",
    });
    assert.equal(result.total, 2);
    assert.deepEqual(result.items.map((user) => user.userId), ["jens", "alice"]);
    // A field the server did not send reads as empty rather than throwing.
    assert.equal(result.items[1]?.email, "");
    // Except emailVerified, which is true when absent: an installation older than the field would
    // otherwise report everybody on it as waiting on a code nothing is going to ask them for.
    assert.equal(result.items[0]?.emailVerified, true);
    assert.equal(result.items[1]?.emailVerified, true);
  });

  it("reads a user who has still to verify their email address", async () => {
    prepared();
    gateway.answer("eam", "list-users", {
      total: 2,
      users: [
        { userId: "jens", email: "jens@example.com", emailVerified: true },
        { userId: "jane", email: "jane@example.com", emailVerified: false },
      ],
    });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const result = await session.listUsers();
    session.close();

    // The one thing this field is for: telling a user who cannot log in yet from one who simply has not.
    assert.deepEqual(
      result.items.filter((user) => !user.emailVerified).map((user) => user.userId),
      ["jane"],
    );
  });

  it("gets one user by id, in the shape a listing uses", async () => {
    prepared();
    const document = {
      userId: "jens",
      ern: "ern:eam:user/jens",
      email: "jens@example.com",
      accountId: "000000000000",
      region: "eu-central-1",
      created: "2026-01-01",
    };
    gateway.answer("eam", "get-user", { user: document });
    gateway.answer("eam", "list-users", { total: 1, users: [document] });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const fetched = await session.getUser("jens");
    assert.deepEqual(gateway.last().json(), { userId: "jens" });
    assert.equal(fetched.email, "jens@example.com");

    // One parser behind both, so a field added to the user is picked up by both or by neither.
    assert.deepEqual((await session.listUsers()).items[0], fetched);
    session.close();
  });

  it("gets one account by id, in the shape a listing uses", async () => {
    prepared();
    const document = { accountId: "111", name: "acme", ern: "ern:eam:account/111", description: "an account" };
    gateway.answer("eam", "get-account", { account: document });
    gateway.answer("eam", "list-accounts", { accounts: [document], total: 1 });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const fetched = await session.getAccount("111");
    assert.deepEqual(gateway.last().json(), { accountId: "111" });
    assert.equal(fetched.name, "acme");

    // One parser behind both, so a field added to the account is picked up by both or by neither.
    assert.deepEqual((await session.listAccounts()).items[0], fetched);
    session.close();
  });

  it("gets an account by ERN when given one", async () => {
    prepared();
    gateway.answer("eam", "get-account", { account: { accountId: "111" } });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    await session.getAccount("ern:eam:eu-central-1:111::account:111");
    session.close();

    assert.deepEqual(gateway.last().json(), { ern: "ern:eam:eu-central-1:111::account:111" });
  });

  it("gets one user group by name, with its members", async () => {
    prepared();
    gateway.answer("eam", "get-user-group", {
      userGroup: { name: "ops", ern: "ern:eam:user-group/ops", description: "operations", userIds: ["jens", "alice"] },
    });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const group = await session.getUserGroup("ops");
    session.close();

    assert.deepEqual(gateway.last().json(), { name: "ops" });
    assert.equal(group.name, "ops");
    assert.deepEqual(group.userIds, ["jens", "alice"]);
  });

  it("gets a user group by ERN when given one", async () => {
    prepared();
    gateway.answer("eam", "get-user-group", { userGroup: { name: "ops" } });

    // A name and an ERN are told apart here rather than by the caller, so one method serves both -
    // the ERN being what a grant's principal carries.
    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    await session.getUserGroup("ern:eam:eu-central-1:1:dev:user-group:ops");
    session.close();

    assert.deepEqual(gateway.last().json(), { ern: "ern:eam:eu-central-1:1:dev:user-group:ops" });
  });

  it("round-trips accounts, groups and namespaces", async () => {
    prepared();
    gateway.answer("eam", "create-account", { account: { accountId: "111", name: "acme", ern: "ern:eam:account/111" } });
    gateway.answer("eam", "create-namespace", { namespace: { accountId: "111", name: "prod" } });
    gateway.answer("eam", "create-user-group", { userGroup: { name: "ops", userIds: ["jens"] } });
    gateway.answer("eam", "list-accounts", { accounts: [{ accountId: "111" }], total: 1 });
    gateway.answer("eam", "list-namespaces", { namespaces: [{ name: "prod" }], total: 1 });
    gateway.answer("eam", "list-user-groups", { userGroups: [{ name: "ops" }], total: 1 });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    assert.equal((await session.createAccount("111", "acme", "an account")).accountId, "111");
    assert.equal((await session.createNamespace("111", "prod")).name, "prod");
    assert.deepEqual((await session.createUserGroup("ops", "operations")).userIds, ["jens"]);
    assert.equal((await session.listAccounts()).total, 1);
    assert.equal((await session.listNamespaces("111")).items[0]?.name, "prod");
    assert.equal((await session.listUserGroups()).items[0]?.name, "ops");
    session.close();
  });

  it("creates, lists and deletes access keys", async () => {
    prepared();
    gateway.answer("eam", "create-access-key", {
      accessKeyId: "AKIANEW",
      secretAccessKey: "s3cret",
      createdAt: "2026-09-10",
    });
    gateway.answer("eam", "list-access-keys", { accessKeys: [{ accessKeyId: "AKIANEW", active: true }] });
    gateway.answer("eam", "delete-access-key", {});

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const created = await session.createAccessKey();
    assert.deepEqual([created.accessKeyId, created.secretAccessKey], ["AKIANEW", "s3cret"]);
    assert.deepEqual((await session.listAccessKeys()).map((key) => key.accessKeyId), ["AKIANEW"]);
    await session.deleteAccessKey("AKIANEW");
    session.close();

    assert.deepEqual(gateway.last().json(), { accessKeyId: "AKIANEW" });
  });

  it("changes your own password without naming anybody", async () => {
    prepared();
    gateway.answer("eam", "change-password", {});

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    await session.changePassword("old-one", "new-one");
    session.close();

    // No userId at all: an absent one is what tells the server this is the change, not the reset.
    assert.deepEqual(gateway.last().json(), { oldPassword: "old-one", newPassword: "new-one" });
  });

  it("resets somebody else's password by naming them, and sends no old one", async () => {
    prepared();
    gateway.answer("eam", "change-password", {});

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    await session.resetPassword("jill", "new-one");
    session.close();

    assert.deepEqual(gateway.last().json(), { userId: "jill", newPassword: "new-one" });
  });

  // The server reads a request naming yourself as the change, and would refuse this one for the
  // old password it did not get - a confusing way to learn you wanted the other method.
  it("refuses to reset your own password before anything is sent", async () => {
    prepared();
    gateway.answer("eam", "change-password", {});

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    await assert.rejects(() => session.resetPassword(session.userId, "new-one"), /another user's password/);
    session.close();

    assert.equal(gateway.last().action, "login");
  });

  // 403 rather than 401, so a typo does not read as an expired session.
  it("reports a wrong old password as a service error", async () => {
    prepared();
    gateway.answer("eam", "change-password", { error: "The old password is not correct" }, 403);

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    await assert.rejects(
      () => session.changePassword("wrong", "new-one"),
      (error: EuclidServiceError) => {
        assert.deepEqual([error.target, error.action, error.status], ["eam", "change-password", 403]);
        assert.equal(error.reason, "The old password is not correct");
        return true;
      },
    );
    session.close();
  });

  it("checks the status even of the actions that answer with nothing", async () => {
    prepared();
    gateway.answer("eam", "delete-user", { error: "User not found" }, 404);

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    await assert.rejects(
      () => session.deleteUser("nobody"),
      (error: EuclidServiceError) => {
        assert.deepEqual([error.target, error.action, error.status], ["eam", "delete-user", 404]);
        assert.equal(error.reason, "User not found");
        return true;
      },
    );
    session.close();
  });

  it("renames a user by naming both ids, and answers with the user as renamed", async () => {
    prepared();
    gateway.answer("eam", "change-userid", { user: { userId: "jill.doe", ern: "ern:eam:user/jill.doe" } });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const renamed = await session.changeUserId("jill", "jill.doe");
    session.close();

    // Both, always: a rename that could mean the caller by leaving one out is one keystroke from
    // renaming the wrong account.
    assert.deepEqual(gateway.last().json(), { userId: "jill", newUserId: "jill.doe" });
    assert.equal(renamed.userId, "jill.doe");
  });

  it("refuses to rename the identity an application runs as", async () => {
    prepared();
    gateway.answer(
      "eam",
      "change-userid",
      { error: "User 'app-reports' is the identity application 'reports' runs as." },
      409,
    );

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    await assert.rejects(
      () => session.changeUserId("app-reports", "reports"),
      (error: EuclidServiceError) => {
        assert.deepEqual([error.action, error.status], ["change-userid", 409]);
        return true;
      },
    );
    session.close();
  });

  it("gives a user another email address", async () => {
    prepared();
    gateway.answer("eam", "change-email", { user: { userId: "jill", email: "jill@example.com" } });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const changed = await session.changeEmail("jill", "jill@example.com");
    session.close();

    assert.deepEqual(gateway.last().json(), { userId: "jill", email: "jill@example.com" });
    assert.deepEqual([changed.userId, changed.email], ["jill", "jill@example.com"]);
  });

  it("copies a user, standing and all, with an id, password and email of their own", async () => {
    prepared();
    gateway.answer("eam", "copy-user", {
      user: { userId: "jill", email: "jill@example.com" },
      copiedFrom: "jens",
      grants: 3,
      groups: 2,
    });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const copy = await session.copyUser("jens", "jill", "s3cret", "jill@example.com");

    assert.deepEqual(gateway.last().json(), {
      userId: "jens",
      newUserId: "jill",
      password: "s3cret",
      email: "jill@example.com",
    });
    assert.deepEqual([copy.user.userId, copy.copiedFrom, copy.grants, copy.groups], ["jill", "jens", 3, 2]);

    // Each refused by the server too; refused here before the round trip.
    const requests = gateway.requests.length;
    await assert.rejects(() => session.copyUser("jens", "jill", "", "jill@example.com"), /password/);
    await assert.rejects(() => session.copyUser("jens", "jill", "s3cret", ""), /email/);
    await assert.rejects(() => session.copyUser("jens", "jens", "s3cret", "jill@example.com"), /being copied/);
    assert.equal(gateway.requests.length, requests);
    session.close();
  });

  it("copies a user group by name, refusing an ERN for the new one", async () => {
    prepared();
    gateway.answer("eam", "copy-user-group", {
      userGroup: { name: "operators-eu", members: ["jens", "jill"] },
      copiedFrom: "operators",
      members: 2,
      grants: 4,
    });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const copy = await session.copyUserGroup("operators", "operators-eu");

    assert.deepEqual(gateway.last().json(), { name: "operators", newName: "operators-eu" });
    assert.deepEqual([copy.userGroup.name, copy.copiedFrom, copy.members, copy.grants], ["operators-eu", "operators", 2, 4]);

    await assert.rejects(() => session.copyUserGroup("operators", "ern:eam:group/x"), /not an ERN/);
    session.close();
  });

  it("searches every EAM listing by a match type", async () => {
    prepared();
    gateway.answer("eam", "list-users", { users: [], total: 0 });
    gateway.answer("eam", "list-user-groups", { userGroups: [], total: 0 });
    gateway.answer("eam", "list-accounts", { accounts: [], total: 0 });
    gateway.answer("eam", "list-namespaces", { namespaces: [], total: 0 });
    gateway.answer("eam", "list-roles", { roles: [], total: 0 });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");

    await session.listUsers({ prefix: "^j.*s$", matchType: REGEX });
    assert.equal(gateway.last().json()["matchType"], "regex");
    await session.listUserGroups({ prefix: "-eu", matchType: ENDS_WITH });
    assert.equal(gateway.last().json()["matchType"], "endsWith");
    await session.listAccounts({ prefix: "acme", matchType: REGEX });
    assert.equal(gateway.last().json()["matchType"], "regex");
    await session.listNamespaces("000000000000", { prefix: "dev", matchType: ENDS_WITH });
    assert.equal(gateway.last().json()["matchType"], "endsWith");
    await session.listRoles({ prefix: "op", matchType: REGEX });
    assert.equal(gateway.last().json()["matchType"], "regex");

    // The default is left out, so the request is the one an older server already understood.
    await session.listUsers({ prefix: "j" });
    assert.equal("matchType" in gateway.last().json(), false);
    session.close();
  });
});

// -- session refresh ----------------------------------------------------------------------------------

describe("registering a user", () => {
  const REGISTERED = {
    userId: "alice",
    ern: "ern:eam:user/alice",
    email: "alice@example.com",
    accountId: "000000000000",
    region: "eu-central-1",
  };

  it("defaults the account and region to the session's own, and sends no code", async () => {
    prepared();
    gateway.answer("eam", "register", { user: REGISTERED });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const user = await session.register("alice", "s3cret", { email: "alice@example.com" });

    // No code is the ordinary registration: it is emailed to the user, so whoever registers them
    // rarely has one. They are asked for it on their first login.
    assert.deepEqual(gateway.last().json(), {
      userId: "alice",
      password: "s3cret",
      email: "alice@example.com",
      accountId: "000000000000",
      region: "eu-central-1",
      isAdmin: false,
      verificationCode: "",
    });
    assert.deepEqual([user.userId, user.email], ["alice", "alice@example.com"]);
    session.close();
  });

  it("passes a code that verified the address beforehand", async () => {
    prepared();
    gateway.answer("eam", "send-registration-code", {
      userId: "alice",
      email: "alice@example.com",
      expiresIn: 600,
    });
    gateway.answer("eam", "register", { user: REGISTERED });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const sent = await session.sendRegistrationCode("alice", "alice@example.com");

    assert.deepEqual(gateway.last().json(), { userId: "alice", email: "alice@example.com" });
    // Never the code: having received the email is the whole of what it proves.
    assert.deepEqual([sent.userId, sent.email, sent.expiresIn], ["alice", "alice@example.com", 600]);

    await session.register("alice", "s3cret", {
      email: "alice@example.com",
      verificationCode: "17390428",
      isAdmin: true,
    });

    // The same address the code was sent to: the code is for the pair, not for the user alone.
    assert.deepEqual(gateway.last().json(), {
      userId: "alice",
      password: "s3cret",
      email: "alice@example.com",
      accountId: "000000000000",
      region: "eu-central-1",
      isAdmin: true,
      verificationCode: "17390428",
    });
    session.close();
  });

  it("registers into another account and region when told to", async () => {
    prepared();
    gateway.answer("eam", "register", { user: { ...REGISTERED, accountId: "111", region: "us-east-1" } });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    await session.register("alice", "s3cret", { accountId: "111", region: "us-east-1" });

    const sent = gateway.last().json() as Record<string, unknown>;
    assert.deepEqual([sent["accountId"], sent["region"]], ["111", "us-east-1"]);
    session.close();
  });

  it("surfaces each verification refusal as its own status", async () => {
    prepared();
    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");

    // A code sent recently still stands, so the answer is to use that one rather than ask again.
    gateway.answer("eam", "send-registration-code", { error: "A code was sent to this address less than 60 seconds ago and is still valid" }, VERIFICATION_TOO_SOON);
    await assert.rejects(
      () => session.sendRegistrationCode("alice", "alice@example.com"),
      (error: EuclidServiceError) => {
        assert.deepEqual([error.action, error.status], ["send-registration-code", VERIFICATION_TOO_SOON]);
        return true;
      },
    );

    // Nothing is wrong with the request here - it is the mail server, which is an operator's problem.
    gateway.answer("eam", "send-registration-code", { error: "Verification code could not be sent: connection refused" }, VERIFICATION_NOT_SENT);
    await assert.rejects(
      () => session.sendRegistrationCode("alice", "alice@example.com"),
      (error: EuclidServiceError) => {
        assert.equal(error.status, VERIFICATION_NOT_SENT);
        return true;
      },
    );

    // register refuses a wrong code and a used-up one apart, exactly as login does.
    gateway.answer("eam", "register", { error: "Wrong verification code" }, VERIFICATION_WRONG_CODE);
    await assert.rejects(
      () => session.register("alice", "s3cret", { email: "alice@example.com", verificationCode: "00000000" }),
      (error: EuclidServiceError) => {
        assert.deepEqual([error.action, error.status], ["register", VERIFICATION_WRONG_CODE]);
        return true;
      },
    );

    gateway.answer("eam", "register", { error: "No valid verification code for this user and email" }, VERIFICATION_CODE_GONE);
    await assert.rejects(
      () => session.register("alice", "s3cret", { email: "alice@example.com", verificationCode: "17390428" }),
      (error: EuclidServiceError) => {
        assert.equal(error.status, VERIFICATION_CODE_GONE);
        return true;
      },
    );
    session.close();
  });
});

describe("session refresh", () => {
  it("presents the fresh token from then on, and caches it", async () => {
    prepared({ theToken: token(60) });
    const fresh = token(3600);
    gateway.tokens.set(fresh, "jens");
    gateway.answer("eam", "refresh-session", { token: fresh, metadata: { user: "jens" } });
    gateway.answer("eam", "list-users", { users: [], total: 0 });

    const session = await Euclid.forServer(gateway.baseUrl).access().credentials("jens", "secret").auth(AUTH_BEARER).login();
    assert.equal(await session.refreshSession(), session);
    assert.equal(gateway.last().action, "refresh-session");

    await session.listUsers();
    session.close();

    assert.equal(session.token, fresh);
    assert.equal(gateway.last().headers["authorization"], `Bearer ${fresh}`);
    const cached = JSON.parse(await readFile(credentialsFile, "utf8")) as Record<string, unknown>;
    assert.equal(cached["token"], fresh);
  });

  it("leaves another user's cached login alone", async () => {
    // The file holds one login; a long-running process must not overwrite one somebody has since made
    // as somebody else.
    prepared();
    gateway.answer("eam", "refresh-session", { token: token(3600) });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const theirs = token(1800);
    await save({
      token: theirs,
      userId: "jill",
      accountId: "000000000000",
      region: "eu-central-1",
      accessKeyId: "",
      secretAccessKey: "",
      isAdmin: false,
      baseUrl: gateway.baseUrl,
      namespace: "",
      raw: {},
    });

    await session.refreshSession();
    session.close();

    const cached = JSON.parse(await readFile(credentialsFile, "utf8")) as Record<string, unknown>;
    assert.equal(cached["token"], theirs);
  });

  it("is refused once the token has expired, as every other action is", async () => {
    prepared();
    gateway.answer("eam", "refresh-session", { error: "Token expired" }, 401);

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const before = session.token;
    await assert.rejects(() => session.refreshSession(), EuclidServiceError);
    session.close();

    assert.equal(session.token, before);
  });
});

// -- namespace scoping --------------------------------------------------------------------------------

describe("namespaces", () => {
  it("reads one by account and name, or by its ERN", async () => {
    prepared();
    gateway.answer("eam", "get-namespace", {
      namespace: {
        accountId: "000000000000",
        name: "development",
        ern: "ern:eam:namespace/development",
        description: "the development namespace",
      },
    });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");

    const byName = await session.getNamespace("000000000000", "development");
    assert.deepEqual(gateway.last().json(), { accountId: "000000000000", name: "development" });
    assert.equal(byName.description, "the development namespace");

    // Either the pair or the ERN, never a mixture: an accountId with no name is the server's mistake
    // to refuse rather than this client's to guess at.
    await session.getNamespace("ern:eam:namespace/development");
    assert.deepEqual(gateway.last().json(), { ern: "ern:eam:namespace/development" });
    session.close();
  });

  it("answers a namespace the caller may not see as a miss", async () => {
    // Deliberately the same answer as one that does not exist, so that asking cannot be used to find
    // out which namespaces an account has.
    prepared();
    gateway.answer("eam", "get-namespace", { error: "Namespace not found, ern: ern:eam:namespace/theirs" }, 404);

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    await assert.rejects(
      () => session.getNamespace("ern:eam:namespace/theirs"),
      (error: EuclidServiceError) => {
        assert.deepEqual([error.action, error.status], ["get-namespace", 404]);
        return true;
      },
    );
    session.close();
  });
});

describe("identities and accounts", () => {
  it("renames a user, and leaves the application refusal to the server", async () => {
    prepared();
    gateway.answer("eam", "change-userid", { user: { userId: "jens.vogt", email: "jens@example.com" } });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const renamed = await session.changeUserId("jens", "jens.vogt");

    assert.deepEqual(gateway.last().json(), { userId: "jens", newUserId: "jens.vogt" });
    assert.equal(renamed.userId, "jens.vogt");

    // A rename that would leave an application authenticating as nobody is refused, naming it - the
    // grant, the audit column and the application's identity all move with the id, or none of it does.
    gateway.answer(
      "eam",
      "change-userid",
      { error: "User 'app-parser' is the identity application 'parser' runs as." },
      409,
    );
    await assert.rejects(
      () => session.changeUserId("app-parser", "parser-identity"),
      (error: EuclidServiceError) => {
        assert.deepEqual([error.action, error.status], ["change-userid", 409]);
        return true;
      },
    );
    session.close();
  });

  it("changes an email address", async () => {
    prepared();
    gateway.answer("eam", "change-email", { user: { userId: "jens", email: "jens.vogt@example.com" } });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const changed = await session.changeEmail("jens", "jens.vogt@example.com");

    assert.deepEqual(gateway.last().json(), { userId: "jens", email: "jens.vogt@example.com" });
    assert.equal(changed.email, "jens.vogt@example.com");
    session.close();
  });

  it("lists the accounts a user may work in, and which is their own", async () => {
    prepared();
    gateway.answer("eam", "list-my-accounts", {
      homeAccountId: "000000000000",
      total: 2,
      accounts: [
        { accountId: "000000000000", name: "acme" },
        // An account whose record has gone is named after its own id rather than left blank.
        { accountId: "111111111111", name: "111111111111" },
      ],
    });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const mine = await session.listMyAccounts();

    assert.equal(mine.homeAccountId, "000000000000");
    assert.deepEqual(mine.accounts.map((account) => account.name), ["acme", "111111111111"]);
    // Always among the accounts, which is what makes it the one to select by default.
    assert.ok(mine.accounts.some((account) => account.accountId === mine.homeAccountId));
    session.close();
  });

  it("adopts the token a refresh hands back", async () => {
    prepared();
    // A token the gateway will actually accept afterwards, so the next request can be checked.
    // A longer expiry than the login's, so it is a different token as well as an acceptable one.
    const refreshed = token(7200);
    gateway.tokens.set(refreshed, "jens");
    gateway.answer("eam", "refresh-session", {
      token: refreshed,
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: "secret",
      isAdmin: true,
    });

    // A bearer session, so that the token is what the next request actually carries.
    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret", { auth: AUTH_BEARER });
    const before = session.token;

    const result = await session.refreshSession();

    // The point of refreshing is that this session goes on working, so it takes the new token itself.
    assert.notEqual(session.token, before);
    assert.equal(session.token, refreshed);
    assert.equal(result.token, refreshed);

    gateway.answer("eam", "list-users", { total: 0, users: [] });
    await session.listUsers();
    assert.equal(gateway.last().headers["authorization"], `Bearer ${refreshed}`);
    session.close();
  });
});

describe("namespace scoping", () => {
  it("scopes later calls and keeps the cache in step", async () => {
    prepared();
    gateway.answer("eam", "change-namespace", {});
    gateway.answer("eam", "list-users", { users: [], total: 0 });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    assert.equal(gateway.last().headers["x-euclid-namespace"], undefined);

    await session.changeNamespace("development");
    await session.listUsers();
    session.close();

    assert.equal(gateway.last().headers["x-euclid-namespace"], "development");
    const cached = JSON.parse(await readFile(credentialsFile, "utf8")) as Record<string, unknown>;
    assert.equal(cached["namespace"], "development");
  });

  it("applies a namespace asked for at login to a cached session", async () => {
    // A cached session may predate the namespace being asked for, or be scoped to another.
    prepared();
    gateway.answer("eam", "change-namespace", {});
    const server = Euclid.forServer(gateway.baseUrl);

    (await server.access().credentials("jens", "secret").login()).close();
    const session = await server.access().namespace("production").login();

    assert.equal(session.namespace, "production");
    assert.equal(gateway.last().action, "change-namespace");
    assert.deepEqual(gateway.last().json(), { namespace: "production" });
    session.close();
  });
});

// -- credential refresh ---------------------------------------------------------------------------------

describe("credential refresh", () => {
  it("retries an expired token once with a fresh one", async () => {
    // A long-lived process holds credentials that do not: one round trip turns a 401 that says
    // "expired" into the answer the request would have got a moment earlier.
    const stale = token();
    prepared({ withKey: false, theToken: stale });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    gateway.answer("eam", "list-users", { users: [], total: 0 });

    // The server forgets the token the session is holding, then a rotation hands out a new one.
    gateway.tokens.delete(stale);
    const refreshed = token(7200);
    gateway.tokens.set(refreshed, "jens");

    // Stands in for a credentials file that gets rewritten between the two attempts, which is what
    // euclid actually does to an application's token.
    const rotating = [stale, refreshed];
    session.tokenProvider = () => rotating.shift() ?? refreshed;

    assert.equal((await session.listUsers()).total, 0);
    session.close();

    // Two attempts for the one call: the rejected one, then the one that carried the new token.
    const attempts = gateway.requests.filter((request: RecordedRequest) => request.action === "list-users");
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0]?.auth, "");
    assert.equal(attempts[1]?.auth, "bearer");
  });

  it("does not retry a rejection that is not an expiry", async () => {
    // Narrow on purpose: a wrong password or a missing permission is answered once, as before.
    prepared();
    gateway.answer("eam", "list-users", { error: "Not authorized for this namespace" }, 401);

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    await assert.rejects(() => session.listUsers(), EuclidServiceError);
    session.close();

    assert.equal(gateway.requests.filter((request) => request.action === "list-users").length, 1);
  });
});

// -- escape hatch ----------------------------------------------------------------------------------------

describe("call", () => {
  it("reaches an action this SDK does not wrap", async () => {
    prepared();
    gateway.answer("eam", "some-future-action", { ok: true });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    assert.deepEqual(await session.call("some-future-action", { x: 1 }), { ok: true });
    session.close();

    assert.deepEqual(gateway.last().json(), { x: 1 });
    assert.equal(gateway.last().auth, "sigv4");
  });
});

// -- roles and grants ----------------------------------------------------------------------------
//
// What a user may do used to arrive on the user, as an `accountGrants` array. It is its own record
// now, so the SDK asks for it separately - and the call that grants one says what the principal may
// do as well as where, which `grantNamespaceAccess` never did.

describe("roles", () => {
  const ROLE = {
    name: "reporting",
    ern: "ern:eam:role/reporting",
    accountId: "000000000000",
    region: "eu-central-1",
    description: "reads the reports bucket",
    permissions: ["esm:list-objects", "esm:get-object"],
    builtin: false,
    created: "2026-01-01",
    modified: "2026-01-01",
  };

  it("defines a role of the account's own", async () => {
    prepared();
    gateway.answer("eam", "create-role", { role: ROLE });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const role = await session.createRole("reporting", ROLE.permissions, "reads the reports bucket");
    session.close();

    assert.deepEqual(gateway.last().json(), {
      name: "reporting",
      description: "reads the reports bucket",
      permissions: ["esm:list-objects", "esm:get-object"],
    });
    assert.deepEqual([role.name, role.builtin], ["reporting", false]);
    assert.deepEqual(role.permissions, ["esm:list-objects", "esm:get-object"]);
  });

  it("replaces the permission list on an update rather than adding to it", async () => {
    prepared();
    gateway.answer("eam", "update-role", { role: { ...ROLE, permissions: ["esm:*"] } });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const role = await session.updateRole("reporting", ["esm:*"]);
    session.close();

    assert.deepEqual(gateway.last().json(), { name: "reporting", description: "", permissions: ["esm:*"] });
    assert.deepEqual(role.permissions, ["esm:*"]);
  });

  it("refuses a role with no permissions before the round trip", async () => {
    // A role that grants nothing is a name that looks like access and is not, which the server refuses too.
    prepared();

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    await assert.rejects(() => session.createRole("empty", []), /at least one/);
    await assert.rejects(() => session.updateRole("empty", []), /at least one/);
    session.close();

    assert.deepEqual(gateway.requests.filter((request) => request.action.endsWith("-role")), []);
  });

  it("reads one back, and lists the account's own without euclid's", async () => {
    prepared();
    gateway.answer("eam", "get-role", { role: ROLE });
    gateway.answer("eam", "list-roles", {
      total: 2,
      roles: [ROLE, { name: "operator", builtin: true, description: "everything but the destructive actions" }],
    });
    gateway.answer("eam", "delete-role", {});

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");

    assert.equal((await session.getRole("reporting")).description, "reads the reports bucket");
    assert.deepEqual(gateway.last().json(), { name: "reporting" });

    const listed = await session.listRoles({ pageSize: 25, includeBuiltin: true });
    assert.deepEqual(gateway.last().json(), {
      prefix: "",
      pageSize: 25,
      pageIndex: 0,
      sortColumn: "name",
      sortDirection: "asc",
      includeBuiltin: true,
    });
    assert.equal(listed.total, 2);
    assert.deepEqual(listed.items.map((role) => role.name), ["reporting", "operator"]);
    // Which roles a caller may change: euclid's own are computed rather than stored.
    assert.deepEqual(listed.items.map((role) => role.builtin), [false, true]);
    // A field the server did not send reads as empty rather than throwing.
    assert.deepEqual(listed.items[1]?.permissions, []);

    await session.deleteRole("reporting");
    assert.deepEqual(gateway.last().json(), { name: "reporting" });
    session.close();
  });

  it("leaves the built-in roles to the server to refuse", async () => {
    prepared();
    gateway.answer("eam", "create-role", { error: "'operator' is a built-in role and cannot be redefined" }, 409);

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    await assert.rejects(
      () => session.createRole(ROLE_OPERATOR, ["esm:*"]),
      (error: EuclidServiceError) => {
        assert.equal(error.status, 409);
        assert.ok(error.reason.includes("built-in role"));
        return true;
      },
    );
    session.close();
  });
});

describe("roles and grants", () => {
  it("answers a grant with the id that revokes it", async () => {
    prepared();
    gateway.answer("eam", "grant-role", {
      grant: { grantId: "g-1", role: "operator", principal: "ern:...:user/jens", namespaces: ["production"] },
    });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const grant = await session.grantRole("operator", "ern:...:user/jens", { namespaces: ["production"] });
    session.close();

    assert.deepEqual(gateway.last().json(), {
      role: "operator",
      principal: "ern:...:user/jens",
      accountId: "",
      namespaces: ["production"],
      resources: ["*"],
    });
    assert.equal(grant.grantId, "g-1");
    assert.deepEqual(grant.namespaces, ["production"]);
  });

  it("grants everywhere and on everything unless told otherwise", async () => {
    prepared();
    gateway.answer("eam", "grant-role", { grant: { grantId: "g-2" } });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    await session.grantRole("reader", "ern:...:usergroup/auditors");
    session.close();

    assert.deepEqual(gateway.last().json()["namespaces"], ["*"]);
    assert.deepEqual(gateway.last().json()["resources"], ["*"]);
  });

  it("revokes by the grant's own id", async () => {
    prepared();
    gateway.answer("eam", "revoke-role", {});

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    await session.revokeRole("g-1");
    session.close();

    assert.deepEqual(gateway.last().json(), { grantId: "g-1" });
  });

  // The third question - what is granted here at all - which one request per user would otherwise
  // cost.
  it("asks for the whole account when given neither principal nor role", async () => {
    prepared();
    gateway.answer("eam", "list-grants", {
      grants: [{ grantId: "g-1", role: "operator", principal: "ern:...:user/jens", namespaces: ["production"] }],
      total: 1,
    });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const result = await session.listGrants();
    session.close();

    // A page size of zero is every grant, which is what this call returned before paging existed.
    assert.deepEqual(gateway.last().json(), {
      principal: "",
      role: "",
      accountId: "",
      pageSize: 0,
      pageIndex: 0,
      sortColumn: "principal",
      sortDirection: "asc",
    });
    assert.equal(result.total, 1);
    assert.equal(result.items[0]?.role, "operator");
    assert.equal(result.items[0]?.grantId, "g-1");
  });

  it("pages grants and reports the unpaged total", async () => {
    prepared();
    gateway.answer("eam", "list-grants", { grants: [{ grantId: "g-1", role: "operator" }], total: 57 });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const result = await session.listGrants({ pageSize: 25, pageIndex: 2, sortColumn: "created", sortDirection: "desc" });
    session.close();

    assert.deepEqual(gateway.last().json(), {
      principal: "",
      role: "",
      accountId: "",
      pageSize: 25,
      pageIndex: 2,
      sortColumn: "created",
      sortDirection: "desc",
    });
    // The total counts every grant matching the filter, not the page - which is what says there is
    // another page to ask for.
    assert.equal(result.total, 57);
    assert.equal(result.items.length, 1);
  });

  it("says why a permission check answered the way it did", async () => {
    prepared();
    gateway.answer("eam", "check-permission", {
      allowed: false,
      reason: "no role granted here holds 'ens:publish-message'",
      role: "",
    });

    const session = await Euclid.forServer(gateway.baseUrl).login("jens", "secret");
    const answer = await session.checkPermission("order-service", "ens", "publish-message", { namespace: "production" });
    session.close();

    assert.equal(answer.allowed, false);
    assert.match(answer.reason, /ens:publish-message/);
  });
});

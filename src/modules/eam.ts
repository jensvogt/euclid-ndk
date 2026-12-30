/**
 * EAM - euclid's access management module: login, users, groups, accounts, namespaces, keys.
 *
 * Two objects. {@link EuclidEam} is the login builder: it collects the server, the credentials and
 * the options, and hands back a session. {@link EuclidSession} is that session - the authenticated
 * client every other call goes through, and the thing that holds the token and the access key the
 * login produced.
 *
 * The split exists because logging in and being logged in need different arguments. A builder that
 * also carried the operations would let a caller write `.listUsers()` on an object that has not
 * authenticated yet, and a session that also carried the login options would have a namespace field
 * that means one thing before login and another after.
 */

import { SIGV4, SignableRequest, type SigningScheme } from "../auth/index.js";
import {
  type CachedCredentials,
  emptyCredentials,
  isTokenValid,
  load as loadCredentials,
  save as saveCredentials,
  updateNamespace as updateCachedNamespace,
  updateToken as updateCachedToken,
} from "../credentials.js";
import {
  type Account,
  type AccessKey,
  type CopyUserGroupResult,
  type CopyUserResult,
  type CreateAccessKeyResult,
  type MyAccounts,
  type Namespace,
  type Grant,
  type Role,
  type Page,
  toAccessKey,
  toAccount,
  toCopyUserGroupResult,
  toCopyUserResult,
  toCreateAccessKeyResult,
  toMyAccounts,
  toLoginResult,
  toNamespace,
  toGrant,
  toRole,
  toPage,
  toRegistrationCode,
  toUser,
  toUserGroup,
  type RegistrationCode,
  type User,
  type UserGroup,
} from "../dto/eam.js";
import { EuclidAuthenticationError, EuclidServiceError } from "../errors.js";
import { DEFAULT_CA_CERT_PATH, DEFAULT_TIMEOUT_MS, EuclidHttpClient, type HeaderFactory } from "../http/client.js";
import { authorityOf, hostHeaderOf, schemeOf, stripTrailingSlash } from "../url.js";
import { listPayload, type ListOptions, type ModuleClient } from "./base.js";
// This module imports the clients and they import nothing of it but its types, which is what keeps the
// two-way relationship - a client needs the session it authenticates as, a session hands out the
// clients - out of the runtime module graph. See EuclidSession.alwaysSigns for the one place that
// would otherwise have put it back.
import { EuclidEag } from "./eag.js";
import { EuclidEap } from "./eap.js";
import { EuclidEkm } from "./ekm.js";
import { EuclidEkv } from "./ekv.js";
import { EuclidEad } from "./ead.js";
import { EuclidEds } from "./eds.js";
import { EuclidEes } from "./ees.js";
import { EuclidEmm } from "./emm.js";
import { EuclidEmo } from "./emo.js";
import { EuclidEns } from "./ens.js";
import { EuclidEqs } from "./eqs.js";
import { EuclidEsm } from "./esm.js";
import { EuclidEss } from "./ess.js";
import { EuclidEts } from "./ets.js";

export type { ListOptions } from "./base.js";

export const TARGET = "eam";

/** How a role is scoped when it is granted. Both default to everything. */
export interface GrantOptions {
  /** Namespaces of the account it applies in; `["*"]` means every one of them. */
  namespaces?: string[];
  /** ERN patterns it applies to, each exact or ending in `*`; `["*"]` means every resource. */
  resources?: string[];
  /** The account to grant in, the caller's own unless given. Naming another needs admin rights on it. */
  accountId?: string;
}

/** Everything a registration says beyond the user id and the password. */
export interface RegisterOptions {
  /**
   * The address to reach them at - and, on an installation that verifies addresses, the one a code is sent
   * to. Required there, and refused with HTTP 400 when it is not a valid address.
   */
  email?: string;
  /** The account to register into, this session's own unless given. */
  accountId?: string;
  /** The region to register in, this session's own unless given. */
  region?: string;
  /**
   * Whether to make the new user an administrator - which is membership in the `administrator` group rather
   * than a flag on the user. Ignored unless the caller is an administrator themselves, and implied for the
   * very first user an installation has.
   */
  isAdmin?: boolean;
  /**
   * A code from {@link EuclidSession.sendRegistrationCode}, to verify the address before the user exists.
   *
   * Left out - the ordinary case - the user is emailed one and asked for it on their first login. See
   * {@link EuclidSession.register}.
   */
  verificationCode?: string;
}

/** How a role listing is paged, and whether euclid's own roles are in it. */
export interface ListRolesOptions extends ListOptions {
  includeBuiltin?: boolean;
}

/**
 * Which grants to list, and how to page them. Giving none asks for everything granted in the
 * account.
 *
 * `pageSize` defaults to 0, which is every matching grant - not to a page, because that is what
 * this listing returned before paging existed. The account-wide listing is the one that grows: it
 * is one row per principal per role.
 */
export interface ListGrantsOptions {
  principal?: string;
  role?: string;
  accountId?: string;
  pageSize?: number;
  pageIndex?: number;
  sortColumn?: string;
  sortDirection?: string;
}

/** What {@link EuclidSession.checkPermission} answers: the verdict, and what decided it. */
export interface PermissionCheck {
  allowed: boolean;
  reason: string;
  /** The role whose grant allowed it, when one did. Empty on a refusal. */
  role: string;
}

/**
 * euclid's own roles: computed rather than stored, so they can be granted in any account, stay current with
 * whatever actions the installation has, and cannot be changed or deleted.
 *
 * There is deliberately no installation-administrator role among them. Roles are per account, and an
 * installation administrator is by definition not - that is membership of the `administrator` user group,
 * which is what {@link EuclidSession.isAdmin} reports.
 */
export const ROLE_ACCOUNT_ADMINISTRATOR = "account-administrator";
/** Every action except the destructive ones and access management. */
export const ROLE_OPERATOR = "operator";
/** Every action that only reads. */
export const ROLE_READER = "reader";
/** Send to a queue, publish to a topic, and resolve the two by name. */
export const ROLE_PUBLISHER = "publisher";
/** Take messages off a queue, and manage a topic subscription. */
export const ROLE_CONSUMER = "consumer";
/** What a deployed application needs of the modules it was granted. */
export const ROLE_APPLICATION = "application";
/** What a transfer server needs of the bucket it serves. */
export const ROLE_TRANSFER = "transfer";

/**
 * The permission that grants every action of every module a role can reach.
 *
 * Which is not every module: euclid keeps some unbindable, so this is the strongest thing a role can say and
 * is still not installation administration. `<module>:*` grants one module's lot.
 */
export const EVERY_PERMISSION = "*:*";

/**
 * Authenticate with a signature when there is an access key to sign with, and with the bearer token
 * otherwise. euclid accepts either for every action (`HttpActionServer::Authenticate`).
 */
export const AUTH_AUTO = "auto";
/**
 * Always sign. Fails loudly if the session has no access key, rather than quietly falling back to a
 * token - which is what a caller who asked for signatures wants to know about.
 */
export const AUTH_SIGNATURE = "signature";
/** Always present the bearer token, even when an access key is available. */
export const AUTH_BEARER = "bearer";

/**
 * How many digits are in a verification code, which is what an installation that verifies email
 * addresses emails a user before their first login.
 */
export const VERIFICATION_CODE_DIGITS = 8;

/**
 * The statuses the email-verification flow refuses with, each meaning a different thing for a client to
 * do next - which is why they are statuses rather than one 400.
 *
 * {@link VERIFICATION_REQUIRED} is a first login on an installation that verifies addresses, made without a
 * code: **a code has just been emailed**, and the same login with {@link EuclidEam.verificationCode} set is
 * what finishes it. It comes from `login` only; there is nobody signed in yet to ask any other way, which is
 * also why logging in again without a code is how to have another sent.
 */
export const VERIFICATION_REQUIRED = 428;
/** Not the code that was sent, and another try is allowed. From `login` and from `register`. */
export const VERIFICATION_WRONG_CODE = 422;
/**
 * Nothing left to compare with: the code expired, was used, or was tried more times than the installation
 * allows. A new one has to be sent - by logging in without a code, or with
 * {@link EuclidEam.sendRegistrationCode} before the user exists.
 */
export const VERIFICATION_CODE_GONE = 410;
/**
 * A code was asked for less than the installation's resend interval ago and the one already sent still
 * stands - so the answer is to use that one rather than to ask again. From `send-registration-code`.
 */
export const VERIFICATION_TOO_SOON = 429;
/**
 * The code could not be emailed: the mail server refused it or could not be reached. Nothing is wrong with
 * the credentials, and nothing was used up, so this is worth telling an operator about rather than the user.
 */
export const VERIFICATION_NOT_SENT = 502;

/** How a session authenticates: {@link AUTH_AUTO}, {@link AUTH_SIGNATURE} or {@link AUTH_BEARER}. */
export type AuthMode = typeof AUTH_AUTO | typeof AUTH_SIGNATURE | typeof AUTH_BEARER;

/** Everything {@link EuclidSession} needs to exist, which is what a login produces. */
export interface SessionOptions {
  baseUrl: string;
  token: string;
  userId: string;
  accountId: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  isAdmin: boolean;
  namespace: string;
  raw: Record<string, unknown>;
  caCertPath: string | null;
  verify: boolean;
  timeoutMs: number;
  signingScheme: SigningScheme;
  auth: AuthMode;
  cache: boolean;
}

/**
 * Builder for authenticating against a euclid server.
 *
 * ```ts
 * const session = await EuclidEam.forServer("https://euclid.example.com")
 *   .credentials("jens", "secret")
 *   .login();
 * ```
 */
export class EuclidEam {
  readonly #baseUrl: string;
  #loginPath = "/";
  #username: string | null = null;
  #email: string | null = null;
  #password: string | null = null;
  #verificationCode: string | null = null;
  #namespace: string | null = null;
  // Applied only when the file is actually there, so this default is a no-op on a machine with no
  // euclid deployment and the right thing on one that has.
  #caCertPath: string | null = DEFAULT_CA_CERT_PATH;
  #verify = true;
  #timeoutMs = DEFAULT_TIMEOUT_MS;
  #signingScheme: SigningScheme = SIGV4;
  #auth: AuthMode = AUTH_AUTO;
  #useCache = true;

  constructor(baseUrl: string) {
    this.#baseUrl = stripTrailingSlash(baseUrl);
  }

  /** Targets a euclid server, e.g. `https://euclid.example.com`. */
  static forServer(baseUrl: string): EuclidEam {
    if (!baseUrl) throw new Error("baseUrl must not be empty");
    return new EuclidEam(baseUrl);
  }

  // -- builder ---------------------------------------------------------------------------------

  /** The user ID to log in as. */
  username(username: string): this {
    this.#username = username;
    return this;
  }

  /**
   * The email address to log in with, when there is no user ID.
   *
   * The server resolves the user by ID first and only falls back to the email, so setting both
   * silently ignores the email; {@link login} sends whichever one identifies the account.
   */
  email(email: string): this {
    this.#email = email;
    return this;
  }

  /** The password. */
  password(password: string): this {
    this.#password = password;
    return this;
  }

  /** User ID and password together. */
  credentials(username: string, password: string): this {
    return this.username(username).password(password);
  }

  /**
   * The code emailed to the user, for a first login on an installation that verifies email addresses.
   *
   * Only ever needed once per user: the address is marked verified by the login that gets it right, and
   * every login after that is the password alone. A code set here is simply ignored by an installation that
   * does not verify addresses, and by a user whose address is already verified - so a client that always
   * passes one when it has one does not have to know which installation it is talking to.
   *
   * There is no action to request a code and no session to request it from: a login with no code is what has
   * one sent, which is deliberate, since nobody is authenticated at that point and anybody who could ask
   * would be able to have euclid email anybody. The sequence is therefore:
   *
   * ```ts
   * try {
   *   session = await builder.login();
   * } catch (error) {
   *   if (error instanceof EuclidAuthenticationError && error.status === VERIFICATION_REQUIRED) {
   *     // A code has just been emailed - ask the user for it and log in again.
   *     session = await builder.verificationCode(await askTheUser()).login();
   *   } else throw error;
   * }
   * ```
   *
   * A wrong code is {@link VERIFICATION_WRONG_CODE} and another try is allowed;
   * {@link VERIFICATION_CODE_GONE} means the code expired, was used or was tried too often, and logging in
   * without one again is what sends a new one.
   */
  verificationCode(code: string): this {
    this.#verificationCode = code;
    return this;
  }

  /**
   * The namespace to make active once login succeeds.
   *
   * Applied with a follow-up `change-namespace` call, mirroring euclid-cli's `eam login
   * --namespace`, and applied whether the login was fresh or served from the cache - a cached
   * session may have been established before this was ever asked for, or scoped to another
   * namespace.
   */
  namespace(namespace: string): this {
    this.#namespace = namespace;
    return this;
  }

  /** The path to post the login to. `/` unless a deployment puts the gateway elsewhere. */
  loginPath(path: string): this {
    this.#loginPath = path.startsWith("/") ? path : `/${path}`;
    return this;
  }

  /** A PEM CA certificate to trust alongside the system store, or null for the store alone. */
  caCertPath(path: string | null): this {
    this.#caCertPath = path;
    return this;
  }

  /** Whether to verify the server's certificate. Turn it off for development servers only. */
  verify(verify: boolean): this {
    this.#verify = verify;
    return this;
  }

  /** How long to wait for a response, in milliseconds. */
  timeout(milliseconds: number): this {
    this.#timeoutMs = milliseconds;
    return this;
  }

  /**
   * Which signing scheme the session signs with. SigV4 unless told otherwise, as euclid's server
   * has understood that one from the start.
   */
  signingScheme(scheme: SigningScheme): this {
    this.#signingScheme = scheme;
    return this;
  }

  /** How the session authenticates: {@link AUTH_AUTO}, {@link AUTH_SIGNATURE} or {@link AUTH_BEARER}. */
  auth(mode: AuthMode): this {
    if (mode !== AUTH_AUTO && mode !== AUTH_SIGNATURE && mode !== AUTH_BEARER) {
      throw new Error(`auth must be one of "${AUTH_AUTO}", "${AUTH_SIGNATURE}", "${AUTH_BEARER}"`);
    }
    this.#auth = mode;
    return this;
  }

  /**
   * Whether `~/.euclid/credentials` may be read and written. On by default, which is what makes a
   * login shared with euclid-cli, euclid-jdk and euclid-pdk.
   */
  useCache(useCache: boolean): this {
    this.#useCache = useCache;
    return this;
  }

  // -- login -----------------------------------------------------------------------------------

  /**
   * Authenticates, and answers with the session every other call goes through.
   *
   * A still-valid cached session for this server is reused rather than re-authenticating, so
   * calling this repeatedly costs nothing after the first time. Pass `useCache(false)` to force a
   * fresh login.
   *
   * @throws {EuclidAuthenticationError} if the server refuses the credentials - including
   *   {@link VERIFICATION_REQUIRED}, which is not a refusal of the password but a first login on an
   *   installation that verifies email addresses: a code has just been emailed, and
   *   {@link verificationCode} is what to log in again with. Check `error.status` before treating one of
   *   these as a bad password.
   * @throws {Error} if no password, or neither a username nor an email, was set and there is no
   *   cached session to fall back on.
   */
  async login(): Promise<EuclidSession> {
    const cached = await this.#cachedSession();
    if (cached !== null) {
      if (this.#namespace !== null && this.#namespace !== cached.namespace) {
        await cached.changeNamespace(this.#namespace);
      }
      return cached;
    }

    if (!this.#username && !this.#email) throw new Error("username or email must be set before calling login()");
    if (this.#password === null) throw new Error("password must be set before calling login()");

    // Only one identifier goes out: the server takes the user ID when it is present and only falls
    // back to the email, so sending both would silently ignore the email.
    const body = JSON.stringify({
      userId: this.#username ?? "",
      password: this.#password,
      email: this.#username ? "" : (this.#email ?? ""),
      // Empty unless a code was set, which is what the server reads as "none given" and answers with
      // VERIFICATION_REQUIRED to on a first login - having emailed one. An installation that does not
      // verify addresses ignores the field.
      verificationCode: this.#verificationCode ?? "",
    });

    const client = new EuclidHttpClient({
      caCertPath: this.#caCertPath,
      timeoutMs: this.#timeoutMs,
      verify: this.#verify,
    });
    let response;
    try {
      response = await client.post(this.#baseUrl + this.#loginPath, body, TARGET, "login", {
        "content-type": "application/json",
        host: hostHeaderOf(this.#baseUrl),
      });
    } finally {
      client.close();
    }

    if (!response.ok) throw new EuclidAuthenticationError(response.status, response.text);

    const result = toLoginResult(response.json());
    const session = new EuclidSession({
      baseUrl: this.#baseUrl,
      token: result.token,
      userId: result.metadata.user,
      accountId: result.metadata.accountId,
      region: result.metadata.region,
      accessKeyId: result.accessKeyId,
      secretAccessKey: result.secretAccessKey,
      isAdmin: result.isAdmin,
      namespace: "",
      raw: result.raw,
      caCertPath: this.#caCertPath,
      verify: this.#verify,
      timeoutMs: this.#timeoutMs,
      signingScheme: this.#signingScheme,
      auth: this.#auth,
      cache: this.#useCache,
    });

    if (this.#namespace) await session.changeNamespace(this.#namespace);
    if (this.#useCache) await saveCredentials(session.toCachedCredentials());
    return session;
  }

  /**
   * A session rebuilt from `~/.euclid/credentials`, if one is cached for this server and its token
   * has not expired.
   */
  async #cachedSession(): Promise<EuclidSession | null> {
    if (!this.#useCache) return null;
    const cached = await loadCredentials();
    if (!cached?.token || cached.baseUrl !== this.#baseUrl) return null;
    if (!isTokenValid(cached.token)) return null;

    return new EuclidSession({
      baseUrl: this.#baseUrl,
      token: cached.token,
      userId: cached.userId,
      accountId: cached.accountId,
      region: cached.region,
      accessKeyId: cached.accessKeyId,
      secretAccessKey: cached.secretAccessKey,
      isAdmin: cached.isAdmin,
      namespace: cached.namespace,
      raw: cached.raw,
      caCertPath: this.#caCertPath,
      verify: this.#verify,
      timeoutMs: this.#timeoutMs,
      signingScheme: this.#signingScheme,
      auth: this.#auth,
      cache: this.#useCache,
    });
  }
}

/**
 * An authenticated session, and every EAM operation that needs one.
 *
 * Holds two credentials, because the server accepts two. The bearer token is what a login always
 * produces; the access key and secret are what it produces when the user has one, and they are what
 * a signature is made with. Which of the two a request presents is decided per session by
 * {@link EuclidSession.auth} - see {@link AUTH_AUTO}.
 *
 * Sessions are mutable: {@link EuclidSession.changeNamespace} changes this session rather than
 * answering with a new one, since the namespace is a property of what the caller is doing next
 * rather than of the login.
 */
export class EuclidSession {
  readonly baseUrl: string;
  token: string;
  readonly userId: string;
  readonly accountId: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly isAdmin: boolean;
  namespace: string;
  readonly raw: Record<string, unknown>;
  signingScheme: SigningScheme;
  readonly auth: AuthMode;

  /**
   * Where the bearer token comes from, when it does not simply come from {@link EuclidSession.token}.
   *
   * A process that runs for days holds a token that does not last that long. euclid rewrites an
   * application's credentials file before the token in it expires, so an application that cached the
   * first token it saw would start collecting 401s about an hour in. Setting this to something that
   * re-reads that file makes the session follow the rotation, and is what the retry on "credentials
   * expired" then has something new to retry with.
   */
  tokenProvider: (() => string) | null = null;

  readonly #cache: boolean;
  readonly #hostHeader: string;
  readonly #scheme: string;
  // Kept so that a module client this session hands out reaches the same server on the same terms,
  // rather than having to be told the connection settings again.
  readonly #connection: { caCertPath: string | null; timeoutMs: number; verify: boolean };
  readonly #modules = new Map<string, ModuleClient>();
  readonly #client: EuclidHttpClient;

  constructor(options: SessionOptions) {
    this.baseUrl = options.baseUrl;
    this.token = options.token;
    this.userId = options.userId;
    this.accountId = options.accountId;
    this.region = options.region;
    this.accessKeyId = options.accessKeyId;
    this.secretAccessKey = options.secretAccessKey;
    this.isAdmin = options.isAdmin;
    this.namespace = options.namespace;
    this.raw = options.raw;
    this.signingScheme = options.signingScheme;
    this.auth = options.auth;

    this.#cache = options.cache;
    this.#hostHeader = hostHeaderOf(options.baseUrl);
    this.#scheme = schemeOf(options.baseUrl);
    this.#connection = { caCertPath: options.caCertPath, timeoutMs: options.timeoutMs, verify: options.verify };
    this.#client = this.newClient((action, body) => this.authHeaders(TARGET, action, body));
  }

  // -- identity --------------------------------------------------------------------------------

  /** This session in the shape `~/.euclid/credentials` holds it. */
  toCachedCredentials(): CachedCredentials {
    return {
      ...emptyCredentials(),
      token: this.token,
      userId: this.userId,
      accountId: this.accountId,
      region: this.region,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      isAdmin: this.isAdmin,
      baseUrl: this.baseUrl,
      namespace: this.namespace || "",
    };
  }

  /** The `@authority` this session's signatures are made over, for diagnostics. */
  get authority(): string {
    return authorityOf(this.baseUrl);
  }

  /**
   * Whether this session signs even the requests that would otherwise present the token.
   *
   * What {@link AUTH_SIGNATURE} means to a module whose action carries raw bytes: those present the
   * token by default, and a session that asked for signatures gets them anyway. Asked of the session
   * rather than read off {@link auth} by each module client, so that "what this mode means" is decided
   * in one place - and so that a module client needs no value out of this module at all, which is what
   * keeps the import between the two one-directional.
   */
  get alwaysSigns(): boolean {
    return this.auth === AUTH_SIGNATURE;
  }

  /** Releases the connections this session was holding, its module clients' included. */
  close(): void {
    this.#client.close();
    for (const module of this.#modules.values()) module.close();
    this.#modules.clear();
  }

  // -- the other modules -----------------------------------------------------------------------

  /**
   * ESM - euclid's storage module - on this session's credentials.
   *
   * The same client each time, so an application that reaches for this inside a loop pays for one
   * connection rather than one per iteration. It follows this session: a {@link changeNamespace}
   * between two calls scopes the second one, and a {@link tokenProvider} set here is the token it
   * presents.
   */
  esm(): EuclidEsm {
    return this.#module("esm", () => new EuclidEsm(this));
  }

  /** EQS - euclid's queue module - on this session's credentials. */
  eqs(): EuclidEqs {
    return this.#module("eqs", () => new EuclidEqs(this));
  }

  /** ENS - euclid's notification module - on this session's credentials. */
  ens(): EuclidEns {
    return this.#module("ens", () => new EuclidEns(this));
  }

  /** EKM - euclid's key management module - on this session's credentials. */
  ekm(): EuclidEkm {
    return this.#module("ekm", () => new EuclidEkm(this));
  }

  /** EKV - euclid's key-value store - on this session's credentials. */
  ekv(): EuclidEkv {
    return this.#module("ekv", () => new EuclidEkv(this));
  }

  /** EAP - euclid's application platform - on this session's credentials. */
  eap(): EuclidEap {
    return this.#module("eap", () => new EuclidEap(this));
  }

  /** ESS - euclid's secret store - on this session's credentials. */
  ess(): EuclidEss {
    return this.#module("ess", () => new EuclidEss(this));
  }

  /** EAG - euclid's API gateway - on this session's credentials. */
  eag(): EuclidEag {
    return this.#module("eag", () => new EuclidEag(this));
  }

  /** ETS - euclid's transfer module - on this session's credentials. */
  ets(): EuclidEts {
    return this.#module("ets", () => new EuclidEts(this));
  }

  /** EMO - euclid's monitoring module - on this session's credentials. */
  emo(): EuclidEmo {
    return this.#module("emo", () => new EuclidEmo(this));
  }

  /** EMM - euclid's module manager - on this session's credentials. */
  emm(): EuclidEmm {
    return this.#module("emm", () => new EuclidEmm(this));
  }

  /** EDS - euclid's domain name service - on this session's credentials. */
  eds(): EuclidEds {
    return this.#module("eds", () => new EuclidEds(this));
  }

  /** EES - euclid's event service - on this session's credentials. */
  ees(): EuclidEes {
    return this.#module("ees", () => new EuclidEes(this));
  }

  /** EAD - euclid's audit module - on this session's credentials. */
  ead(): EuclidEad {
    return this.#module("ead", () => new EuclidEad(this));
  }

  /** One client per module rather than one per call, built the first time it is asked for. */
  #module<T extends ModuleClient>(name: string, factory: () => T): T {
    const existing = this.#modules.get(name);
    if (existing !== undefined) return existing as T;
    const client = factory();
    this.#modules.set(name, client);
    return client;
  }

  // -- users -----------------------------------------------------------------------------------

  /** One page of users, and how many exist in total. */
  async listUsers(options: ListOptions = {}): Promise<Page<User>> {
    return toPage(await this.call("list-users", listPayload(options, "userId")), "users", toUser);
  }

  /**
   * Creates a user. `accountId` and `region` default to this session's own.
   *
   * Administrator-only, with one exception the server makes on purpose: when the user store is **completely
   * empty** the call goes through unauthenticated and the new user is made an administrator, so that an
   * installation can always be bootstrapped. That first user's address is never verified either - nobody
   * could have made sending email work yet.
   *
   * On an installation that verifies email addresses, every other registration needs a valid `email`, and
   * what happens next depends on whether a code is passed:
   *
   * - **Without one** - the usual case, since the code is emailed to the user and an administrator does not
   *   have it - the user is created unverified and a code is emailed to them. They are asked for it on their
   *   first login; see {@link EuclidEam.verificationCode}. A mail server that will not take it does not undo
   *   the registration: the first login sends a code of its own.
   * - **With one**, from {@link sendRegistrationCode}, the address is verified before the user exists and
   *   their first login is the password alone. It has to be the code sent for this exact user and address.
   *
   * An address under `.invalid` is registered without a code whatever the installation says: the domain is
   * reserved for addresses that do not exist (RFC 2606), it is what a worker node's principal is registered
   * with, and no code could reach it.
   *
   * One field of the answer is worth not trusting: `register` builds its user field by field and never sets
   * {@link User.emailVerified}, so it comes back `true` even for a user who was just created unverified and
   * emailed a code. {@link listUsers} and {@link getUser} report it from what was stored and are right. Read
   * it from one of those, not from here, until the server fills it in.
   *
   * @throws {EuclidServiceError} HTTP 409 if the user already exists, {@link VERIFICATION_WRONG_CODE} if the
   *   code is not the one that was sent, {@link VERIFICATION_CODE_GONE} if it expired, was used or was tried
   *   too often - and 400 if verification is on and `email` is not a valid address.
   */
  async register(
    userId: string,
    password: string,
    options: RegisterOptions = {},
  ): Promise<User> {
    const response = await this.call("register", {
      userId,
      password,
      email: options.email ?? "",
      accountId: options.accountId || this.accountId,
      region: options.region || this.region,
      isAdmin: options.isAdmin ?? false,
      // Empty is "none given", which is the ordinary registration: the code is emailed to the user, so
      // the administrator registering them rarely has one to pass.
      verificationCode: options.verificationCode ?? "",
    });
    return toUser((response as { user?: unknown }).user);
  }

  /**
   * Emails a verification code to somebody about to be registered, so their address is verified before
   * {@link register} rather than on their first login.
   *
   * Only worth calling when whoever registers the user can also get the code to them - an operator setting
   * up an account while the person is on the phone. Left out, the ordinary flow does the same work with
   * nobody holding a code: the user is emailed one when they are registered and asked for it when they first
   * log in.
   *
   * Administrator-only, as registering is: anything less would let anybody have euclid send email to
   * anybody. The code is for **this user and this address together**, and `register` has to be given the
   * same `email`.
   *
   * The answer says the address and how long the code is good for ({@link RegistrationCode.expiresIn}
   * seconds) - never the code itself, since having received the email is the whole of what it proves.
   *
   * @throws {EuclidServiceError} 400 if the installation does not verify addresses at all, or the address is
   *   under `.invalid` and so is registered without a code; 409 if the user already exists - a code is for
   *   registering, not for an address change; {@link VERIFICATION_TOO_SOON} if one was sent recently and
   *   still stands; {@link VERIFICATION_NOT_SENT} if the mail server would not take it.
   */
  async sendRegistrationCode(userId: string, email: string): Promise<RegistrationCode> {
    return toRegistrationCode(await this.call("send-registration-code", { userId, email }));
  }

  /**
   * One user, by the id they are known by.
   *
   * What comes back is exactly what {@link listUsers} describes each of its own with, so this is
   * the single-user form of a listing rather than another view of one.
   *
   * The id rather than the ERN, because that is what everything else names a user with: a grant's
   * principal, an application's technical identity, the audit trail's `userId` column. A user of
   * another account is a 404, the way a listing would not have shown them.
   */
  async getUser(userId: string): Promise<User> {
    return toUser(((await this.call("get-user", { userId })) as { user?: unknown }).user);
  }

  /** Deletes a user. */
  async deleteUser(userId: string): Promise<void> {
    await this.call("delete-user", { userId });
  }

  /**
   * Gives a user a different user ID. Administrator only.
   *
   * Both ids are named outright, unlike {@link changePassword}: a rename that could mean the caller by
   * saying nothing is one keystroke from renaming the wrong account. The user's grants and group
   * memberships move with the name.
   *
   * Refused with HTTP 409 when the new id is taken, and when an application runs as this user anywhere in
   * the installation - renamed underneath it, the application would keep running and be refused everything
   * it calls. Point it at another user with {@link import("./eap.js").EuclidEap.updateApplication} first.
   * Naming the id the user already has is a 400 rather than a success that changed nothing.
   *
   * A session already open as that user keeps working until its token expires, and then cannot be
   * refreshed, because its subject no longer resolves.
   */
  async changeUserId(userId: string, newUserId: string): Promise<User> {
    return toUser(((await this.call("change-userid", { userId, newUserId })) as { user?: unknown }).user);
  }

  /**
   * Gives a user a different email address. Administrator only, because an address is a way in: login
   * accepts it in place of the user id.
   *
   * There is no clearing one - an empty address is refused, as is something plainly not an address, the
   * address the user already has (400), and one another user holds (409). Nothing else about the user
   * changes, and the user id goes on working for login as it always did.
   */
  async changeEmail(userId: string, email: string): Promise<User> {
    return toUser(((await this.call("change-email", { userId, email })) as { user?: unknown }).user);
  }

  /**
   * Makes a new user who stands where an existing one stands. Administrator only.
   *
   * The account, region and login switch come along, and so do the original's grants and group
   * memberships - which is {@link register} plus every grant and group-add the original ever had, in one
   * call, and why it is an administrator's. The id, password and email are the new user's own. Access
   * keys, a federated identity and sessions stay with the original, since each of them is a way of
   * *being* the original.
   *
   * Refused with HTTP 404 when there is no such user, and 409 when the new id or the email is already
   * somebody's.
   *
   * @param email required, because an email is unique across users - the original's cannot be shared,
   *   and an empty one collides with the next empty one.
   * @throws {Error} if the password or email is empty, or the new id is the original's - each refused by
   *   the server too.
   */
  async copyUser(userId: string, newUserId: string, password: string, email: string): Promise<CopyUserResult> {
    if (!newUserId) throw new Error("newUserId is required");
    if (!password) throw new Error("the new user needs a password of their own");
    if (!email) throw new Error("the new user needs an email of their own: an email is unique across users");
    if (userId === newUserId) throw new Error(`newUserId is the id of the user being copied: ${userId}`);
    return toCopyUserResult(await this.call("copy-user", { userId, newUserId, password, email }));
  }

  // -- passwords -------------------------------------------------------------------------------
  //
  // One server action ("change-password") behind two methods, because it does two things and which
  // of them it does is decided by whether a user is named. Wrapped as two so that neither can be
  // reached by accident: a reset is not a change with the old password left out, and a change is
  // not a reset aimed at yourself.

  /**
   * Changes this session's own password.
   *
   * The old password is what proves the change may be made - a token alone is not enough, so one
   * left behind cannot be turned into the account itself.
   *
   * This session keeps working: its bearer token is verified against the server's signing secret
   * rather than against the password, so it stays valid until it expires, and the new password is
   * what the next login wants. Access keys are untouched.
   *
   * @throws {EuclidServiceError} if the old password is wrong (403), or if this user does not log
   * in with a password at all (409) - a federated identity or an application's technical principal.
   */
  async changePassword(oldPassword: string, newPassword: string): Promise<void> {
    // No userId: the server reads an absent one as "mine", which is all this method means.
    await this.call("change-password", { oldPassword, newPassword });
  }

  /**
   * Resets another user's password. Administrator only.
   *
   * No old password, because an administrator is not supposed to know one; being an administrator
   * is the proof instead.
   *
   * Aiming this at yourself throws rather than reaching the server, which reads a request naming
   * yourself as the *change* and would refuse it for the old password it did not get - a confusing
   * way to learn you wanted {@link changePassword}.
   *
   * @throws {Error} if `userId` names this session's own user.
   */
  async resetPassword(userId: string, newPassword: string): Promise<void> {
    if (userId === this.userId) {
      throw new Error(
        "resetPassword() is for another user's password; use changePassword(oldPassword, newPassword) for your own",
      );
    }
    await this.call("change-password", { userId, newPassword });
  }

  // -- session lifetime ------------------------------------------------------------------------

  /**
   * Extends this session: the server answers with a fresh token, which this session presents from here
   * on - and which `~/.euclid/credentials` is brought up to date with, when it holds this user's login on
   * this server.
   *
   * Not a way back in. The request authenticates like any other, so it has to be made *before* the token
   * expires; an expired one is refused here as everywhere else, and only {@link EuclidEam.login} gets a
   * session back from that. A process that stays up for longer than a session lasts calls this on a timer
   * well inside the hour.
   *
   * The access key is the one the session already had - the server reuses rather than reissues it - so a
   * session that signs its requests carries on unchanged. With a {@link tokenProvider} set, the provider's
   * token is still the one presented; this only replaces {@link token}.
   *
   * Answers with this session, as {@link changeNamespace} does.
   */
  async refreshSession(): Promise<this> {
    const token = toLoginResult(await this.call("refresh-session")).token;
    if (!token) return this;
    this.token = token;
    if (this.#cache) await updateCachedToken(this.baseUrl, this.userId, token);
    return this;
  }

  /**
   * The accounts this session's user may work in, and which of them is their own.
   *
   * What a client with an account picker asks for. `homeAccountId` is the user's own account and is always
   * among the accounts, so it is what to select when the user has not chosen - an administrator sees every
   * account of the installation, anybody else sees the accounts their grants name.
   *
   * De-duplicated and ordered by the server, so a user with several grants in one account sees it once and
   * the order does not depend on which grant was written first. An account whose record has gone is still
   * listed, named after its own ID rather than left blank: a row showing the ID it is about to send beats
   * a row showing nothing.
   */
  async listMyAccounts(): Promise<MyAccounts> {
    return toMyAccounts(await this.call("list-my-accounts"));
  }

  // -- namespace scoping -----------------------------------------------------------------------

  /**
   * Switches the namespace every namespace-scoped call is restricted to, until changed again.
   *
   * The server validates it against the current account and the caller's grants, so this is a round
   * trip rather than a local assignment. An empty string clears the scope.
   *
   * Answers with this session, so it can be chained onto a login.
   */
  async changeNamespace(namespace: string): Promise<this> {
    await this.call("change-namespace", { namespace });
    this.namespace = namespace;
    if (this.#cache) await updateCachedNamespace(this.baseUrl, namespace);
    return this;
  }

  // -- access keys -----------------------------------------------------------------------------

  /**
   * Creates an access key for this session's user.
   *
   * The secret comes back here and nowhere else - {@link listAccessKeys} will never show it again -
   * so a caller that does not store it has to create another key.
   */
  async createAccessKey(): Promise<CreateAccessKeyResult> {
    return toCreateAccessKeyResult(await this.call("create-access-key"));
  }

  /** This user's own access keys, without their secrets. */
  async listAccessKeys(): Promise<AccessKey[]> {
    const response = await this.call("list-access-keys");
    const keys = (response as { accessKeys?: unknown }).accessKeys;
    return Array.isArray(keys) ? keys.map(toAccessKey) : [];
  }

  /** Deletes one of this user's own access keys. */
  async deleteAccessKey(accessKeyId: string): Promise<void> {
    await this.call("delete-access-key", { accessKeyId });
  }

  // -- user groups -----------------------------------------------------------------------------

  /** Creates an empty user group. Administrator only. */
  async createUserGroup(name: string, description = ""): Promise<UserGroup> {
    const response = await this.call("create-user-group", { name, description });
    return toUserGroup((response as { userGroup?: unknown }).userGroup);
  }

  /**
   * Makes a new user group that is everything an existing one is. Administrator only.
   *
   * Every member and every grant of the original comes along. What does not is what a *name* means: a
   * copy of the administrators group has its members and grants, and makes nobody an administrator,
   * because administrator status is membership of the group called that.
   *
   * Refused with HTTP 404 when there is no such group, and 409 when the new name is taken.
   *
   * @param nameOrErn the group to copy, by name or by ERN.
   * @param newName a name, not an ERN - the ERN is made from it.
   * @throws {Error} if `newName` is empty or an ERN.
   */
  async copyUserGroup(nameOrErn: string, newName: string): Promise<CopyUserGroupResult> {
    if (!newName) throw new Error("newName is required");
    if (newName.startsWith("ern:")) throw new Error("newName is a name, not an ERN - the ERN is built from it");
    return toCopyUserGroupResult(await this.call("copy-user-group", { name: nameOrErn, newName }));
  }

  /** One page of user groups, and how many exist in total. */
  async listUserGroups(options: ListOptions = {}): Promise<Page<UserGroup>> {
    return toPage(await this.call("list-user-groups", listPayload(options, "name")), "userGroups", toUserGroup);
  }

  /**
   * One user group, by name or by ERN, with its members.
   *
   * What comes back is exactly what {@link listUserGroups} describes each of its own with, member
   * ids included, so this is the single-group form of a listing rather than another view of one.
   *
   * A value starting with `ern:` is taken as an ERN; anything else is a name. Groups are
   * installation-wide rather than scoped to an account, so a name identifies one without further
   * qualification, and the ERN is accepted only because that is what a grant's principal carries.
   */
  async getUserGroup(nameOrErn: string): Promise<UserGroup> {
    const payload = nameOrErn.startsWith("ern:") ? { ern: nameOrErn } : { name: nameOrErn };
    const response = await this.call("get-user-group", payload);
    return toUserGroup((response as { userGroup?: unknown }).userGroup);
  }

  /** Adds a user to a group. Both are ERNs. */
  async addUserToUserGroup(userGroup: string, user: string): Promise<void> {
    await this.call("user-group-add-user", { userGroup, user });
  }

  /** Removes a user from a group. Both are ERNs. */
  async removeUserFromUserGroup(userGroup: string, user: string): Promise<void> {
    await this.call("user-group-remove-user", { userGroup, user });
  }

  /** Deletes a user group. Administrator only. */
  async deleteUserGroup(name: string): Promise<void> {
    await this.call("delete-user-group", { name });
  }

  // -- accounts --------------------------------------------------------------------------------

  /**
   * Creates an account. Administrator only - account creation is platform-level and is not
   * delegated to account owners.
   */
  async createAccount(accountId: string, name: string, description = ""): Promise<Account> {
    const response = await this.call("create-account", { accountId, name, description });
    return toAccount((response as { account?: unknown }).account);
  }

  /** One page of accounts, and how many exist in total. */
  async listAccounts(options: ListOptions = {}): Promise<Page<Account>> {
    return toPage(await this.call("list-accounts", listPayload(options, "accountId")), "accounts", toAccount);
  }

  /**
   * One account, by account ID or by ERN.
   *
   * What comes back is exactly what {@link listAccounts} describes each of its own with, so this is
   * the single-account form of a listing rather than another view of one.
   *
   * An account is named by its ID rather than by its name: the ID is what an ERN's fourth field
   * carries and what every resource in the installation is scoped by, while the name is descriptive
   * and addresses nothing. A value starting with `ern:` is taken as an ERN and names the same
   * account. Administrator only.
   */
  async getAccount(accountIdOrErn: string): Promise<Account> {
    const payload = accountIdOrErn.startsWith("ern:") ? { ern: accountIdOrErn } : { accountId: accountIdOrErn };
    return toAccount(((await this.call("get-account", payload)) as { account?: unknown }).account);
  }

  /** Deletes an account. Administrator only, and it must have no namespaces or grants left. */
  async deleteAccount(accountId: string): Promise<void> {
    await this.call("delete-account", { accountId });
  }

  // -- namespaces ------------------------------------------------------------------------------

  /** Creates a namespace under an account. Requires admin rights on that account. */
  async createNamespace(accountId: string, name: string, description = ""): Promise<Namespace> {
    const response = await this.call("create-namespace", { accountId, name, description });
    return toNamespace((response as { namespace?: unknown }).namespace);
  }

  /**
   * One namespace, by its account and name or by its ERN.
   *
   * A namespace the caller may not see is answered exactly like one that does not exist, so that asking
   * cannot be used to find out which namespaces an account has - the 404 is the whole answer either way,
   * and tells a missing namespace from one somebody else's grants cover.
   *
   * @param accountIdOrErn the account the namespace belongs to, or - with no `name` - the namespace's
   *   own ERN
   * @param name the namespace's name, required when an account was named and refused without one
   */
  async getNamespace(accountIdOrErn: string, name = ""): Promise<Namespace> {
    // Either pair or the ERN, never a mixture: the server reads an accountId without a name as a
    // mistake rather than guessing which namespace of that account was meant.
    const payload = name ? { accountId: accountIdOrErn, name } : { ern: accountIdOrErn };
    const response = await this.call("get-namespace", payload);
    return toNamespace((response as { namespace?: unknown }).namespace);
  }

  /** One page of an account's namespaces, and how many exist in total. */
  async listNamespaces(accountId: string, options: ListOptions = {}): Promise<Page<Namespace>> {
    const payload = { accountId, ...listPayload(options, "name") };
    return toPage(await this.call("list-namespaces", payload), "namespaces", toNamespace);
  }

  /** Deletes a namespace. Requires admin rights on the account, and no grants may remain. */
  async deleteNamespace(accountId: string, name: string): Promise<void> {
    await this.call("delete-namespace", { accountId, name });
  }

  // -- roles and grants ------------------------------------------------------------------------

  /**
   * Defines a role of this account: a name, and the permissions it carries.
   *
   * A permission is `<module>:<action>`, with `<module>:*` for every action of one module and
   * {@link EVERY_PERMISSION} for the lot - {@link listPermissions} is the vocabulary this server answers,
   * and a permission outside it is refused with HTTP 400 naming the one it did not know.
   *
   * Administrator only. Refused with 409 if the account already has a role of that name or if the name is one
   * of euclid's own - see {@link ROLE_OPERATOR} and its siblings, which every account can already grant.
   *
   * @param permissions at least one: a role with none grants nothing, and the server says so rather than
   *   storing it. Refused here before the round trip.
   */
  async createRole(name: string, permissions: readonly string[], description = ""): Promise<Role> {
    requirePermissions(permissions);
    const payload = { name, description, permissions: [...permissions] };
    return toRole((await this.call("create-role", payload))["role"]);
  }

  /**
   * Redefines a role of this account. The permission list replaces the stored one rather than adding to it,
   * so a caller changing one entry sends the whole list.
   *
   * Administrator only, and refused with 403 for a built-in role: those are computed rather than stored, and
   * an account that needs a variation of one defines its own.
   */
  async updateRole(name: string, permissions: readonly string[], description = ""): Promise<Role> {
    requirePermissions(permissions);
    const payload = { name, description, permissions: [...permissions] };
    return toRole((await this.call("update-role", payload))["role"]);
  }

  /** One role by name, of this account or one of euclid's own. Administrator only. */
  async getRole(name: string): Promise<Role> {
    return toRole((await this.call("get-role", { name }))["role"]);
  }

  /**
   * One page of roles, and how many exist in total.
   *
   * The account's own unless `includeBuiltin` asks for euclid's as well - which are the same seven in every
   * account, so a listing leaves them out by default rather than repeating them to everybody.
   */
  async listRoles(options: ListRolesOptions = {}): Promise<Page<Role>> {
    const payload = { ...listPayload(options, "name"), includeBuiltin: options.includeBuiltin ?? false };
    return toPage(await this.call("list-roles", payload), "roles", toRole);
  }

  /**
   * Deletes a role of this account.
   *
   * Administrator only, refused with 403 for a built-in one, and with 409 while anybody still holds it - the
   * grants have to go first, which is what makes this safe to do in the wrong order.
   */
  async deleteRole(name: string): Promise<void> {
    await this.call("delete-role", { name });
  }

  /**
   * Gives a role to a user or a user group, scoped.
   *
   * Replaced `grantNamespaceAccess`: access to a namespace is now a role granted in it, so the same
   * call says *what* the principal may do there as well as *where*.
   *
   * @param role a role of the account, or one of the built-ins - `account-administrator`,
   *   `operator`, `reader`, `publisher`, `consumer`, `application`.
   * @param principal a user ERN or a user-group ERN. One argument for both, because the ERN says which.
   * @returns the grant, whose `grantId` is what {@link revokeRole} takes.
   */
  async grantRole(role: string, principal: string, options: GrantOptions = {}): Promise<Grant> {
    const response = await this.call("grant-role", {
      role,
      principal,
      accountId: options.accountId ?? "",
      namespaces: options.namespaces ?? ["*"],
      resources: options.resources ?? ["*"],
    });
    return toGrant((response as { grant?: unknown }).grant);
  }

  /**
   * Removes one grant, by its own id.
   *
   * Not by role and principal: the same role may be granted to the same principal twice with
   * different scope, and revoking has to say which. {@link listGrants} shows the ids.
   */
  async revokeRole(grantId: string): Promise<void> {
    await this.call("revoke-role", { grantId });
  }

  /**
   * Lists grants: by principal, by role, or - giving neither - a whole account.
   *
   * The two questions this model exists to answer are "what may they do" and "who can do this";
   * giving neither answers a third, "what is granted here at all", which is what an overview wants
   * and what one request per user would otherwise cost.
   *
   * Note that `principal` shows that principal's *own* grants and not those of the groups it
   * belongs to, which is a different question - {@link checkPermission} answers the combined one.
   *
   * Paged with `pageSize`, which defaults to 0 and returns everything. The page's `total` is how
   * many grants match the filter rather than how many the page holds, so it is what says whether
   * there is another page. Results are ordered whether or not they are paged, because paging an
   * unordered collection can show the same grant on two pages and never show another.
   */
  async listGrants(options: ListGrantsOptions = {}): Promise<Page<Grant>> {
    const response = await this.call("list-grants", {
      principal: options.principal ?? "",
      role: options.role ?? "",
      accountId: options.accountId ?? "",
      pageSize: options.pageSize ?? 0,
      pageIndex: options.pageIndex ?? 0,
      sortColumn: options.sortColumn ?? "principal",
      sortDirection: options.sortDirection ?? "asc",
    });
    return toPage(response, "grants", toGrant);
  }

  /**
   * Asks whether a user would be allowed to do something, and says why.
   *
   * Answers the verdict, what decided it, and the role whose grant did - counting the grants of
   * every group the user belongs to, the way a real request would.
   */
  async checkPermission(userId: string, target: string, action: string,
                        options: { namespace?: string; resourceErn?: string } = {}): Promise<PermissionCheck> {
    const response = await this.call("check-permission", {
      userId,
      target,
      action,
      namespace: options.namespace ?? "",
      resourceErn: options.resourceErn ?? "",
    });
    return {
      allowed: response["allowed"] === true,
      reason: typeof response["reason"] === "string" ? response["reason"] : "",
      role: typeof response["role"] === "string" ? response["role"] : "",
    };
  }

  /**
   * Every permission a role can hold, as `<module>:<action>`.
   *
   * Generated from what the modules actually dispatch, so it is exactly what can be granted - and
   * the two modules that are never grantable, `emd` and `emm`, are named separately rather than
   * silently missing.
   */
  async listPermissions(): Promise<Record<string, unknown>> {
    return this.call("list-permissions");
  }

  // -- monitoring ------------------------------------------------------------------------------

  /**
   * EAM's own metrics, as the server collects them. Answered unparsed - the shape belongs to the
   * monitoring module rather than to EAM.
   */
  async metrics(): Promise<Record<string, unknown>> {
    return this.call("get-metrics");
  }

  // -- transport -------------------------------------------------------------------------------

  /**
   * Sends any EAM action, for one this SDK does not wrap yet.
   *
   * Public on purpose: a server that gains an action should be reachable without waiting for a
   * release here.
   */
  async call(
    action: string,
    payload: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    const response = await this.#client.post(
      `${this.baseUrl}/`,
      body,
      TARGET,
      action,
      this.requestHeaders(TARGET, action, body),
      timeoutMs,
    );
    if (!response.ok) throw new EuclidServiceError(TARGET, action, response.status, response.text);

    const result = response.json();
    return result !== null && typeof result === "object" && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : { result };
  }

  /**
   * Every header a request to one of this session's modules goes out with, signature included.
   *
   * Takes the target rather than assuming EAM because the target is signed: a client for another
   * module has to sign for *its* module, and signing here rather than in each module client is what
   * keeps one implementation of how this session authenticates.
   */
  requestHeaders(target: string, action: string, body: Buffer): Record<string, string> {
    return { ...this.routingHeaders(), ...this.authHeaders(target, action, body) };
  }

  /** Who is asking and what they are scoped to. Signed, apart from the namespace. */
  routingHeaders(): Record<string, string> {
    const headers: Record<string, string> = { "content-type": "application/json", host: this.#hostHeader };
    if (this.region) headers["x-euclid-region"] = this.region;
    if (this.accountId) headers["x-euclid-account-id"] = this.accountId;
    if (this.userId) headers["x-euclid-user-id"] = this.userId;
    // Not covered by either signature scheme - see the note in auth/rfc9421.ts.
    if (this.namespace) headers["x-euclid-namespace"] = this.namespace;
    return headers;
  }

  /**
   * The authentication headers alone, rebuilt per request.
   *
   * Rebuilt rather than cached because a signature is only valid around the moment it was made, and
   * because this is what the client calls again when the server says the credentials it just
   * presented had expired.
   */
  authHeaders(target: string, action: string, body: Buffer): Record<string, string> {
    if (!this.#shouldSign()) return this.bearerHeaders();

    const request = new SignableRequest("POST", "/");
    request.headersFrom(this.routingHeaders());
    request.header("x-euclid-target", target);
    request.header("x-euclid-action", action);
    request.setBody(body);
    request.setScheme(this.#scheme);
    this.signingScheme.sign(request, this.accessKeyId, this.secretAccessKey, this.region, target);

    const headers: Record<string, string> = {};
    for (const name of this.signingScheme.signatureHeaderNames()) headers[name] = request.get(name);
    return headers;
  }

  /**
   * The bearer token, presented as an `Authorization` header.
   *
   * Its own method because a request is not always free to sign: a module whose action carries raw
   * bytes presents the token whatever this session would otherwise do.
   */
  bearerHeaders(): Record<string, string> {
    return { authorization: `Bearer ${this.currentToken()}` };
  }

  /** The bearer token to present now - {@link tokenProvider}'s, or {@link token}. */
  currentToken(): string {
    return this.tokenProvider === null ? this.token : this.tokenProvider();
  }

  /**
   * A connection to this session's server, on the TLS and timeout settings it logged in with.
   *
   * The factory is what a request whose credentials expired in flight is rebuilt with, so a module
   * client passes the one that rebuilds *its* headers - see {@link authHeaders}.
   */
  newClient(headerFactory: HeaderFactory): EuclidHttpClient {
    return new EuclidHttpClient(this.#connection).headerFactory(headerFactory);
  }

  #shouldSign(): boolean {
    const hasKey = Boolean(this.accessKeyId && this.secretAccessKey);
    if (this.auth === AUTH_BEARER) return false;
    if (this.auth === AUTH_SIGNATURE) {
      if (!hasKey) {
        throw new Error(
          "auth='signature' was requested but this session has no access key - the login returned none, " +
            "so there is nothing to sign with",
        );
      }
      return true;
    }
    return hasKey;
  }
}

/**
 * Refused here rather than on arrival: a role with no permissions grants nothing, so storing one would be a
 * name that looks like access and is not.
 */
function requirePermissions(permissions: readonly string[]): void {
  if (permissions.length === 0) {
    throw new Error("a role with no permissions grants nothing; give it at least one");
  }
}

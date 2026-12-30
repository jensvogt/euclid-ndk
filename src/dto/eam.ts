/**
 * The shapes EAM sends back.
 *
 * Interfaces and the functions that parse them, rather than untyped objects, so a typo in a field
 * name is a compile error here instead of an `undefined` that travels. Each parse is defensive -
 * see {@link import("./json.js")}.
 *
 * Field names are the server's (`dto/include/euclid/dto/eam`), converted to camelCase where they
 * differ; where they do not, the JSON name is the one on the wire.
 */

import { documents, flag, number, object, strings, text } from "./json.js";

/** The caller identity a response echoes back, from the server's `BaseDto`. */
export interface Metadata {
  region: string;
  accountId: string;
  user: string;
}

/** A signing credential. The secret is returned once, at creation, and never again. */
export interface AccessKey {
  accessKeyId: string;
  active: boolean;
  createdAt: string;
}

/**
 * One role, given to one principal, somewhere.
 *
 * The only thing that grants anything, and the only thing that carries scope. Replaced the per-user
 * `accountGrants`/`resourceGrants` lists: what a user may do is the union of the grants held by
 * them and by every group they belong to.
 *
 * `grantId` is what {@link import("../modules/eam.js").EuclidSession.revokeRole} takes - not the
 * (role, principal) pair, since the same role may be granted to the same principal twice with
 * different scope and revoking has to say which.
 */
export interface Grant {
  grantId: string;
  role: string;
  principal: string;
  accountId: string;
  namespaces: string[];
  resources: string[];
  granted: string;
  grantedBy: string;
}

/**
 * A named set of permissions, belonging to one account.
 *
 * A permission is `<module>:<action>` - `esm:put-object` - with `<module>:*` for every action of one module
 * and {@link import("../modules/eam.js").EVERY_PERMISSION} for the lot;
 * {@link import("../modules/eam.js").EuclidSession.listPermissions} is the vocabulary a server answers.
 *
 * `builtin` says which roles can be changed at all: euclid's own are computed rather than stored, so they are
 * referenceable from every account, current with whatever actions the installation has, and writable nowhere.
 */
export interface Role {
  name: string;
  ern: string;
  accountId: string;
  region: string;
  description: string;
  permissions: string[];
  builtin: boolean;
  created: string;
  modified: string;
}

/**
 * That a verification code was emailed, and how long it is good for.
 *
 * **Never the code itself**: having received the email is the whole of what it proves, so a caller that
 * could read the code here would be a caller that did not need the email.
 *
 * `expiresIn` is seconds from when the answer was sent, not an instant, since it is the installation's
 * setting rather than a deadline computed per code - ten minutes unless configured otherwise.
 */
export interface RegistrationCode {
  userId: string;
  /** The address it went to, which is also the one `register` has to be given. */
  email: string;
  expiresIn: number;
}

/** A user. `password` is a hash when the server sends one at all - never the plaintext. */
export interface User {
  userId: string;
  ern: string;
  password: string;
  email: string;
  /**
   * Whether this user has shown that they can read the address above.
   *
   * False only between registering on an installation that verifies email addresses and the first login,
   * which takes the emailed code - so this is what says that a user cannot log in yet, and why. Their
   * password alone gets them nowhere until then: no token, no access key, and HTTP Basic, FTP and SFTP
   * refuse them too.
   *
   * **True when the server does not send it**, which is what an installation older than the field means by
   * saying nothing - see {@link import("../modules/eam.js").EuclidEam.sendRegistrationCode}. Reading an
   * absent field as false would report every user of such an installation as waiting on a code that
   * nothing is going to ask them for.
   */
  emailVerified: boolean;
  accountId: string;
  region: string;
  created: string;
  modified: string;
}

/** A named set of users. Membership in the `administrator` group is what makes an admin. */
export interface UserGroup {
  name: string;
  ern: string;
  accountId: string;
  region: string;
  description: string;
  userIds: string[];
  created: string;
  modified: string;
}

/** A tenant. Namespaces live under it, and everything else is scoped by the pair. */
export interface Account {
  accountId: string;
  name: string;
  ern: string;
  description: string;
  created: string;
  modified: string;
}

/** A namespace within an account, unique by name within it. */
export interface Namespace {
  accountId: string;
  name: string;
  ern: string;
  description: string;
  created: string;
  modified: string;
}

/** What `login` answers with: a bearer token and, usually, an access key to sign with. */
export interface LoginResult {
  token: string;
  accessKeyId: string;
  secretAccessKey: string;
  createdAt: string;
  isAdmin: boolean;
  metadata: Metadata;
  /** The response as it arrived, for anything a later euclid added that this does not name. */
  raw: Record<string, unknown>;
}

/**
 * The accounts a user may work in, and which of them is their own.
 *
 * `homeAccountId` is always among `accounts`, and is what a client with an account picker should select
 * when the user has not chosen. An administrator sees every account of the installation; anybody else sees
 * the accounts their grants name.
 */
export interface MyAccounts {
  homeAccountId: string;
  total: number;
  accounts: Account[];
}

/**
 * The user a copy made, and how much of the original's standing came with them.
 *
 * `grants` is the grants copied to the new user and `groups` the user groups they were added to - the two
 * things that make a user stand where another stands.
 */
export interface CopyUserResult {
  user: User;
  /** The user id of the original. */
  copiedFrom: string;
  grants: number;
  groups: number;
}

/** The user group a copy made, members included, and how much of the original came with it. */
export interface CopyUserGroupResult {
  userGroup: UserGroup;
  /** The name of the original. */
  copiedFrom: string;
  members: number;
  grants: number;
}

/** One page of something, and how many exist in total. */
export interface Page<T> {
  total: number;
  items: T[];
}

/** A newly created access key. This is the only time the secret is ever returned. */
export interface CreateAccessKeyResult {
  accessKeyId: string;
  secretAccessKey: string;
  createdAt: string;
  metadata: Metadata;
}

export function toMetadata(document: unknown): Metadata {
  return { region: text(document, "region"), accountId: text(document, "accountId"), user: text(document, "user") };
}

export function toAccessKey(document: unknown): AccessKey {
  return {
    accessKeyId: text(document, "accessKeyId"),
    active: flag(document, "active", true),
    createdAt: text(document, "createdAt"),
  };
}

export function toGrant(document: unknown): Grant {
  return {
    grantId: text(document, "grantId"),
    role: text(document, "role"),
    principal: text(document, "principal"),
    accountId: text(document, "accountId"),
    namespaces: strings(document, "namespaces"),
    resources: strings(document, "resources"),
    granted: text(document, "granted"),
    grantedBy: text(document, "grantedBy"),
  };
}

export function toRole(document: unknown): Role {
  return {
    name: text(document, "name"),
    ern: text(document, "ern"),
    accountId: text(document, "accountId"),
    region: text(document, "region"),
    description: text(document, "description"),
    permissions: strings(document, "permissions"),
    builtin: flag(document, "builtin"),
    created: text(document, "created"),
    modified: text(document, "modified"),
  };
}

export function toUser(document: unknown): User {
  return {
    userId: text(document, "userId"),
    ern: text(document, "ern"),
    password: text(document, "password"),
    email: text(document, "email"),
    // True when absent, as the server's own DTO defaults it: see the field.
    emailVerified: flag(document, "emailVerified", true),
    accountId: text(document, "accountId"),
    region: text(document, "region"),
    created: text(document, "created"),
    modified: text(document, "modified"),
  };
}

export function toRegistrationCode(document: unknown): RegistrationCode {
  return {
    userId: text(document, "userId"),
    email: text(document, "email"),
    expiresIn: number(document, "expiresIn"),
  };
}

export function toUserGroup(document: unknown): UserGroup {
  return {
    name: text(document, "name"),
    ern: text(document, "ern"),
    accountId: text(document, "accountId"),
    region: text(document, "region"),
    description: text(document, "description"),
    userIds: strings(document, "userIds"),
    created: text(document, "created"),
    modified: text(document, "modified"),
  };
}

export function toAccount(document: unknown): Account {
  return {
    accountId: text(document, "accountId"),
    name: text(document, "name"),
    ern: text(document, "ern"),
    description: text(document, "description"),
    created: text(document, "created"),
    modified: text(document, "modified"),
  };
}

export function toMyAccounts(document: unknown): MyAccounts {
  return {
    homeAccountId: text(document, "homeAccountId"),
    total: number(document, "total"),
    accounts: documents(document, "accounts").map(toAccount),
  };
}

export function toCopyUserResult(document: unknown): CopyUserResult {
  return {
    user: toUser(object(document)["user"]),
    copiedFrom: text(document, "copiedFrom"),
    grants: number(document, "grants"),
    groups: number(document, "groups"),
  };
}

export function toCopyUserGroupResult(document: unknown): CopyUserGroupResult {
  return {
    userGroup: toUserGroup(object(document)["userGroup"]),
    copiedFrom: text(document, "copiedFrom"),
    members: number(document, "members"),
    grants: number(document, "grants"),
  };
}

export function toNamespace(document: unknown): Namespace {
  return {
    accountId: text(document, "accountId"),
    name: text(document, "name"),
    ern: text(document, "ern"),
    description: text(document, "description"),
    created: text(document, "created"),
    modified: text(document, "modified"),
  };
}

export function toLoginResult(document: unknown): LoginResult {
  return {
    token: text(document, "token"),
    accessKeyId: text(document, "accessKeyId"),
    secretAccessKey: text(document, "secretAccessKey"),
    createdAt: text(document, "createdAt"),
    isAdmin: flag(document, "isAdmin"),
    metadata: toMetadata(object(document)["metadata"]),
    raw: object(document),
  };
}

export function toCreateAccessKeyResult(document: unknown): CreateAccessKeyResult {
  return {
    accessKeyId: text(document, "accessKeyId"),
    secretAccessKey: text(document, "secretAccessKey"),
    createdAt: text(document, "createdAt"),
    metadata: toMetadata(object(document)["metadata"]),
  };
}

/** One page of whatever a listing returns, under the field the server puts it in. */
export function toPage<T>(document: unknown, field: string, parse: (entry: unknown) => T): Page<T> {
  return { total: number(document, "total"), items: documents(document, field).map(parse) };
}

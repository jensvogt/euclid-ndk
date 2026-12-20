/**
 * EAG - euclid's API gateway: the paths it publishes, and the ports it publishes them on.
 *
 * One object, {@link EuclidEag}, built from a session that has already logged in:
 *
 * ```ts
 * const eag = session.eag();
 *
 * await eag.createRoute("orders", "/api/orders", { applicationId: "order-service" });
 * await eag.createModuleRoute("login", "/euclid/login", "eam", "login");
 * ```
 *
 * A route publishes a path prefix and says where everything beneath it goes: to an application euclid runs,
 * or to one action of a euclid module. It is one or the other, never both and never neither - those are
 * reached in entirely different ways, and a route that named both would leave which one wins up to the
 * proxy.
 *
 * An **upload** route is the exception, and the difference is not which backend but who reads the body: a
 * proxied request is buffered whole and handed on, while an upload is streamed straight into ESM in parts
 * and never held in memory. So it forwards to nothing and names a bucket instead of a backend - see
 * {@link EuclidEag.createUploadRoute}.
 *
 * Module routes are the way in for something outside euclid that needs euclid itself - a browser that has to
 * log in before it can call anything. Without one, a front end would talk to the API gateway for the
 * application and to euclid's own gateway for its credentials: two ports, two origins, and CORS between
 * them.
 *
 * Every action here is administrator-only, server-side. {@link EuclidSession.isAdmin} says whether the
 * logged-in user is one, though the server enforces it regardless.
 */

import {
  toAllowedSources,
  toListListenersResult,
  toRoute,
  toRouteCount,
  type AllowedSources,
  type ListListenersResult,
  type Route,
  type RouteCount,
} from "../dto/eag.js";
import { withMatch, type MatchType } from "../match.js";
import { ModuleClient } from "./base.js";
import type { EuclidSession } from "./eam.js";

export const TARGET = "eag";

/** Proxied as it arrives: whatever the application requires, it enforces itself. */
export const ROUTE_AUTH_NONE = "NONE";
/**
 * A euclid credential is required and verified before anything is forwarded - whatever euclid's own gateway
 * accepts, which is a bearer token, an RFC 9421 signature or SigV4.
 */
export const ROUTE_AUTH_EUCLID = "EUCLID";
/**
 * HTTP Basic against a euclid user's password, for the callers a euclid credential does not suit: a browser,
 * which prompts when it is answered with `WWW-Authenticate`, and a script with nothing but curl.
 */
export const ROUTE_AUTH_BASIC = "BASIC";

/**
 * What the gateway does with a request a route matches.
 *
 * {@link ROUTE_PROXY} forwards it, which is what almost every route is and what a route with no type
 * stored still is. {@link ROUTE_UPLOAD} terminates it here and writes the body into a bucket.
 */
export const ROUTE_PROXY = "PROXY";
export const ROUTE_UPLOAD = "UPLOAD";

/**
 * The longest a route may wait for its target, in seconds - one hour. Past that a request is a job rather
 * than a request: it ties up a connection to the caller and one to the instance for the whole of it, and is
 * better started asynchronously and polled for.
 */
export const MAX_ROUTE_TIMEOUT = 3600;

/**
 * What a route's timeout of zero means - the gateway's own configured default, followed as that changes
 * rather than frozen at whatever it says today.
 */
export const GATEWAY_DEFAULT_TIMEOUT = 0;

/** What a listener speaks, as {@link import("../dto/eag.js").Listener} reports it. */
export const PROTOCOL_HTTP = "http";
export const PROTOCOL_HTTPS = "https";

/** Where a route sends what it carries, and on what terms. */
export interface CreateRouteOptions {
  /** The application requests are sent to, which has to exist already. */
  applicationId?: string;
  /**
   * The euclid module to reach instead, e.g. `"eam"` - see {@link EuclidEag.createModuleRoute}, which is
   * this with the pair spelled out.
   */
  moduleTarget?: string;
  /** The one action that module answers for on this route. */
  moduleAction?: string;
  /** The HTTP methods this route answers for; none means every method. */
  methods?: Iterable<string>;
  /** {@link ROUTE_AUTH_NONE}, {@link ROUTE_AUTH_EUCLID} or {@link ROUTE_AUTH_BASIC}. */
  authentication?: string;
  /** Whether the gateway serves it from the start. */
  active?: boolean;
  /**
   * The namespace requests carried by this route act in. Left empty, the session's own - which is almost
   * always what is meant, and nameable because it is not always: a route published for one namespace should
   * not act in another just because an administrator of the first happened to configure it.
   */
  namespace?: string;
  /** Likewise, defaulting to the session's. */
  region?: string;
  /**
   * How long to wait for this route's target, in seconds, up to {@link MAX_ROUTE_TIMEOUT}.
   * {@link GATEWAY_DEFAULT_TIMEOUT}, the default, follows the gateway's own setting as that changes. The
   * server refuses a value out of range rather than clamping it - a route cut off sooner than its author was
   * told is worse than a refused create.
   */
  timeout?: number;
  /**
   * The addresses and CIDR networks that may reach it - `["10.0.0.0/8", "192.0.2.7"]`.
   *
   * **Empty, the default, means every address.** A route is open until somebody restricts it, which is why
   * {@link EuclidEag.removeAllowedSource} will not remove the last entry without being told to.
   */
  allowedSources?: readonly string[];
}

/** How much a part of a streamed upload is, unless the route says otherwise. */
export const DEFAULT_UPLOAD_PART_SIZE = 5 * 1024 * 1024;

/** What an upload route accepts, beyond the bucket it writes into. */
export interface CreateUploadRouteOptions extends Omit<CreateRouteOptions, "applicationId" | "moduleTarget" | "moduleAction"> {
  /**
   * Prefixed to the key every upload is stored under, which is otherwise the path below the route. A
   * trailing slash is added if it is missing and leading ones are dropped, so `"inbox"` and `"/inbox/"`
   * name the same prefix.
   */
  keyPrefix?: string;
  /**
   * The largest body this route accepts, in bytes; zero - the default - accepts any size. A
   * `Content-Length` over it is refused with 413 before a byte of the body is read, and a body that turns
   * out to be longer than it claimed is cut off at the same limit: the header is a claim, and the limit is
   * what holds when the claim was a lie.
   */
  maxBytes?: number;
  /**
   * How much of the body is buffered before each part goes to ESM. Defaults to
   * {@link DEFAULT_UPLOAD_PART_SIZE}, and has to be greater than zero.
   */
  partSize?: number;
  /**
   * The content types this route accepts - `["image/png", "application/pdf"]`. Empty, the default, accepts
   * any. Matched case-insensitively with parameters stripped, so `text/csv; charset=utf-8` matches
   * `"text/csv"`, and anything else is refused with 415 before the body is read.
   */
  contentTypes?: readonly string[];
}

/** The same, minus the pair {@link EuclidEag.createModuleRoute} supplies itself. */
export type CreateModuleRouteOptions = Omit<CreateRouteOptions, "applicationId" | "moduleTarget" | "moduleAction">;

/**
 * What an update changes - and only what it names.
 *
 * The distinction the server draws is between a field being sent and not being sent, rather than between its
 * values, so leaving `path` out leaves the stored path alone. Moving a route to an application clears its
 * module target and the other way round, since leaving both set would make which one wins depend on the
 * proxy.
 */
export interface UpdateRouteChanges {
  path?: string;
  applicationId?: string;
  moduleTarget?: string;
  moduleAction?: string;
  methods?: Iterable<string>;
  authentication?: string;
  active?: boolean;
  /** {@link ROUTE_PROXY} or {@link ROUTE_UPLOAD}. Turning a route into one clears what the other needed. */
  type?: string;
  /** The bucket an upload route writes into, by ERN. Only meaningful on an upload route. */
  bucket?: string;
  keyPrefix?: string;
  maxBytes?: number;
  partSize?: number;
  contentTypes?: readonly string[];
  namespace?: string;
  region?: string;
  /**
   * Sent even as zero, because here zero is the instruction to go back to the gateway's default rather than
   * "nothing to say" - see {@link CreateRouteOptions.timeout}.
   */
  timeout?: number;
  /**
   * Replaces the whole list of addresses that may reach the route. `[]` is a value here, not an omission:
   * it opens the route to every address again.
   */
  allowedSources?: readonly string[];
}

/**
 * What a copy changes on the way - {@link UpdateRouteChanges}, applied exactly as an update applies them
 * and held to the same rules, plus the copy's own name.
 */
export interface CopyRouteChanges extends UpdateRouteChanges {
  /**
   * The copy's route ID. Left out, it keeps the source's, which works only together with another
   * `namespace`: a route ID is unique within a namespace, so a copy into the same one under the same name
   * is refused with HTTP 409.
   */
  newRouteId?: string;
}

/** The fields an update sends when - and only when - it was given them. */
const UPDATABLE = [
  "path",
  "applicationId",
  "moduleTarget",
  "moduleAction",
  "methods",
  "authentication",
  "active",
  "type",
  "bucket",
  "keyPrefix",
  "maxBytes",
  "partSize",
  "contentTypes",
  "namespace",
  "region",
  "timeout",
  "allowedSources",
] as const satisfies readonly (keyof UpdateRouteChanges)[];

/**
 * EAG's operations, on the credentials of the session that created it.
 *
 * Built by {@link EuclidSession.eag} rather than directly, so that it shares that session's identity,
 * namespace and connection settings - and follows them as they change.
 */
/** Refuses a timeout the server would refuse, before the round trip. */
function checkTimeout(timeout: number | undefined): void {
  if (timeout === undefined) return;
  if (!Number.isInteger(timeout) || timeout < 0 || timeout > MAX_ROUTE_TIMEOUT) {
    throw new RangeError(
      `timeout must be a whole number of seconds from 0 to ${MAX_ROUTE_TIMEOUT}, 0 being the gateway's default`,
    );
  }
}

/** The fields an update or a copy names, each sent only when it was given. */
function routeChanges(payload: Record<string, unknown>, changes: UpdateRouteChanges): Record<string, unknown> {
  checkTimeout(changes.timeout);
  for (const field of UPDATABLE) {
    const value = changes[field];
    if (value === undefined) continue;
    payload[field] = field === "methods" || field === "contentTypes" ? [...(value as Iterable<string>)] : value;
  }
  return payload;
}

export class EuclidEag extends ModuleClient {
  constructor(session: EuclidSession) {
    super(session, { target: TARGET });
  }

  // -- routes ----------------------------------------------------------------------------------

  /**
   * Publishes a path, and sends everything beneath it to an application or to a module.
   *
   * Refused with HTTP 409 if this account and namespace already use the route ID, or if another route already
   * answers for this path and one of these methods. An application that does not exist is refused with 404 rather than becoming a
   * route that answers 503 for every request - which looks like an application that is down rather than one
   * that was never deployed.
   *
   * @param routeId the name to manage this route under, unique within this account and namespace.
   * @param path the path prefix to publish, which has to start with `/`.
   * @param options request options
   * @throws {Error} if neither an application nor a module was named, or both were. The server refuses that
   *   too; this just says so before the round trip.
   */
  async createRoute(routeId: string, path: string, options: CreateRouteOptions = {}): Promise<Route> {
    const applicationId = options.applicationId ?? "";
    const moduleTarget = options.moduleTarget ?? "";
    // The server's rule for a proxy route, checked here to save the round trip. An upload route names
    // neither of these - see createUploadRoute, which is why this is not simply always required.
    if (Boolean(applicationId) === Boolean(moduleTarget)) {
      throw new Error("name either an applicationId or a moduleTarget, not both and not neither");
    }
    if (moduleTarget && !options.moduleAction) {
      throw new Error("moduleAction is required when a moduleTarget is named");
    }
    checkTimeout(options.timeout);

    const payload: Record<string, unknown> = {
      routeId,
      path,
      methods: [...(options.methods ?? [])],
      authentication: options.authentication ?? ROUTE_AUTH_NONE,
      active: options.active ?? true,
    };
    // Only when the caller named one: the server reads an empty string as the empty namespace rather than
    // as "unspecified", so sending one would scope the route to nothing.
    if (applicationId) payload["applicationId"] = applicationId;
    if (moduleTarget) {
      payload["moduleTarget"] = moduleTarget;
      payload["moduleAction"] = options.moduleAction;
    }
    if (options.namespace) payload["namespace"] = options.namespace;
    if (options.region) payload["region"] = options.region;
    if (options.timeout) payload["timeout"] = options.timeout;
    // Left out unless named: an absent list leaves the route open to every address, so sending an
    // empty one would be saying something the caller did not say.
    if (options.allowedSources !== undefined) payload["allowedSources"] = [...options.allowedSources];
    return toRoute(await this.call("create-route", payload));
  }

  /**
   * Publishes a path that reaches one action of a euclid module rather than an application.
   *
   * The same call as {@link createRoute} with the module pair required rather than optional, because that
   * pair is what makes a module route: a target with no action gives the gateway nothing to dispatch on, and
   * would answer 400 for every request the route ever carries.
   */
  async createModuleRoute(
    routeId: string,
    path: string,
    moduleTarget: string,
    moduleAction: string,
    options: CreateModuleRouteOptions = {},
  ): Promise<Route> {
    return this.createRoute(routeId, path, { ...options, moduleTarget, moduleAction });
  }

  /**
   * Publishes a path that writes what it receives into a bucket, instead of forwarding it anywhere.
   *
   * The gateway is the endpoint here. A request's body is streamed into ESM in parts as it arrives and is
   * never held whole in memory, which is what makes an upload a route *type* rather than another field on
   * the proxy behaviour - the two cannot share a request path. So this names a bucket and no backend, and
   * the server refuses an upload route that names an application or a module: naming one says the author
   * expected the request to be forwarded, and it will not be.
   *
   * The key an upload lands under is the path below the route, with `keyPrefix` in front of it. Keys are
   * checked rather than trusted - an empty path segment, a `.` or `..` segment, or a null byte is refused -
   * so a caller cannot climb out of the prefix it was given.
   *
   * `maxBytes` and `contentTypes` are both answered *before* the body is read, which is the point of having
   * matched the route first: a caller sending something this route will not take is told so now rather than
   * after spending however long it takes to send it.
   *
   * @param routeId the route's own ID, unique within the account and namespace
   * @param path the path prefix it publishes; it has to start with `/`
   * @param bucketErn the bucket to write into, by ERN - it has to exist already, since a route to a bucket
   *   that is not there accepts a whole upload before discovering it has nowhere to put it
   * @param options the limits and the key prefix. `authentication` defaults to {@link ROUTE_AUTH_EUCLID}
   *   and cannot be {@link ROUTE_AUTH_NONE}: that would be a public write endpoint into somebody's bucket, and
   *   the server refuses it rather than defaulting to it
   * @throws {Error} for {@link ROUTE_AUTH_NONE}, a part size that is not positive, a negative `maxBytes` or a
   *   timeout out of range - each refused by the server too
   */
  async createUploadRoute(
    routeId: string,
    path: string,
    bucketErn: string,
    options: CreateUploadRouteOptions = {},
  ): Promise<Route> {
    const authentication = options.authentication ?? ROUTE_AUTH_EUCLID;
    if (authentication === ROUTE_AUTH_NONE) {
      throw new Error("an upload route must authenticate: use ROUTE_AUTH_EUCLID or ROUTE_AUTH_BASIC");
    }
    const partSize = options.partSize ?? DEFAULT_UPLOAD_PART_SIZE;
    if (partSize <= 0) throw new RangeError("partSize must be greater than zero");
    if ((options.maxBytes ?? 0) < 0) throw new RangeError("maxBytes cannot be negative; 0 means no limit");
    checkTimeout(options.timeout);
    const payload: Record<string, unknown> = {
      routeId,
      path,
      type: ROUTE_UPLOAD,
      bucket: bucketErn,
      methods: [...(options.methods ?? [])],
      authentication,
      active: options.active ?? true,
      keyPrefix: options.keyPrefix ?? "",
      maxBytes: options.maxBytes ?? 0,
      partSize,
      contentTypes: [...(options.contentTypes ?? [])],
    };
    if (options.namespace) payload["namespace"] = options.namespace;
    if (options.region) payload["region"] = options.region;
    if (options.timeout) payload["timeout"] = options.timeout;
    // Left out unless named: an absent list leaves the route open to every address, so sending an
    // empty one would be saying something the caller did not say.
    if (options.allowedSources !== undefined) payload["allowedSources"] = [...options.allowedSources];
    return toRoute(await this.call("create-route", payload));
  }

  /**
   * Changes a route that already exists. Only what `changes` names changes - see
   * {@link UpdateRouteChanges}.
   *
   * The server judges the route the change produces rather than each field on its own, so a route turned
   * into an upload route has to end up with a bucket and an authentication, and lose its application or
   * module, in the same call.
   */
  async updateRoute(routeId: string, changes: UpdateRouteChanges = {}): Promise<Route> {
    return toRoute(await this.call("update-route", routeChanges({ routeId }, changes)));
  }

  /**
   * A new route made from an existing one, with the fields `changes` names changed.
   *
   * For a route that differs from another in one or two settings - the same path for another namespace,
   * another method on the same backend - without restating the rest, and without the copy mistyping one of
   * them. The changes are applied exactly as {@link updateRoute} applies them, and held to the same rules:
   * the copy is judged as a whole, its path and methods may not collide with a route already there, and an
   * application it names has to exist in the namespace the copy ends up in.
   *
   * Refused with HTTP 404 when there is no such route, and 409 when the copy's name is taken.
   */
  async copyRoute(routeId: string, changes: CopyRouteChanges = {}): Promise<Route> {
    const { newRouteId, ...rest } = changes;
    const payload: Record<string, unknown> = { routeId };
    if (newRouteId) payload["newRouteId"] = newRouteId;
    return toRoute(await this.call("copy-route", routeChanges(payload, rest)));
  }

  /**
   * Gives a route another name, and nothing else.
   *
   * Path, backend, authentication, state and namespace stay as they are, and so does what the gateway
   * serves: the change is one write, so its next refresh sees the route under the new name and never twice
   * or not at all. The ERN moves with the name, since it is made from it.
   *
   * Refused with HTTP 409 when the new name is taken, and when the route is declared by an application's
   * `euclid/` folder - EAP finds it there by name, so it is renamed there and the application applied,
   * rather than here.
   *
   * @throws {Error} if `newRouteId` is empty or the route's current name - both refused by the server too.
   */
  async renameRoute(routeId: string, newRouteId: string): Promise<Route> {
    if (!newRouteId) throw new Error("newRouteId is required");
    if (newRouteId === routeId) throw new Error("newRouteId is the route's current name");
    return toRoute(await this.call("rename-route", { routeId, newRouteId }));
  }

  /**
   * Takes a route out of service, or puts it back, without changing anything else about it.
   *
   * This is how something stops being exposed in a hurry: the route stays exactly as it was and comes back
   * the same when it is reactivated, which deleting and recreating it would not guarantee.
   */
  async setRouteActive(routeId: string, active: boolean): Promise<Route> {
    return this.updateRoute(routeId, { active });
  }

  /**
   * The routes whose path starts with a prefix - what somebody asking "what is published under `/api`"
   * wants. An empty prefix lists them all.
   *
   * The text filters on the path rather than on the route ID, and is matched literally unless `matchType`
   * is {@link import("../match.js").REGEX}, so `/api/v1.0` does not also match `/api/v1X0`. `matchType`
   * says what the text is - see {@link import("../match.js")}.
   *
   * The session's own account and namespace, as {@link getRoute}, {@link updateRoute} and
   * {@link deleteRoute} are - so this lists what the session can then address rather than everything the
   * gateway serves. The proxy itself routes across every namespace; this is the management view of it.
   */
  async listRoutes(pathPrefix = "", matchType?: MatchType): Promise<Route[]> {
    const response = await this.call("list-routes", withMatch({ prefix: pathPrefix }, matchType));
    const routes = response["routes"];
    return Array.isArray(routes) ? routes.map(toRoute) : [];
  }

  /**
   * How many routes match, without listing them.
   *
   * {@link listRoutes} is not paged, so counting through it means fetching every route to measure the
   * length of an array. This is the figure on its own, read the same way a listing reads it - so a count
   * and the list it stands for agree. The answer echoes the filter back, because a bare number does not
   * say what it counted.
   *
   * @param pathPrefix the text to match route IDs against; empty counts every route in the namespace
   * @param matchType what that text is - see {@link import("../match.js")}
   */
  async getRouteCount(pathPrefix = "", matchType?: MatchType): Promise<RouteCount> {
    const payload = pathPrefix ? withMatch({ prefix: pathPrefix }, matchType) : {};
    return toRouteCount(await this.call("get-route-count", payload));
  }

  /** One route, by its ID. */
  async getRoute(routeId: string): Promise<Route> {
    return toRoute(await this.call("get-route", { routeId }));
  }

  // -- who may reach a route -------------------------------------------------------------------

  /**
   * The addresses a route accepts.
   *
   * Read `restricted` rather than the length of `allowedSources`: **an empty list means every address**,
   * not none, and that is how a route nobody has restricted answers.
   */
  async listAllowedSources(routeId: string): Promise<AllowedSources> {
    return toAllowedSources(await this.call("list-allowed-sources", { routeId }));
  }

  /**
   * Lets these addresses reach a route.
   *
   * **The first one closes the route to everything else.** A route with no allowed sources accepts every
   * address, so adding one turns it from open to restricted - which is the change worth knowing about,
   * and the server logs it as such.
   *
   * Sources are IP addresses or CIDR networks, normalised by the server; one it cannot read refuses the
   * request rather than being skipped. Adding an address the route already has is not an error and is
   * left out of `added`: the route ends up as the caller asked, which is what the call is for.
   */
  async addAllowedSource(routeId: string, sources: readonly string[]): Promise<AllowedSources> {
    return toAllowedSources(await this.call("add-allowed-source", { routeId, sources: [...sources] }));
  }

  /**
   * Takes addresses off a route's list.
   *
   * **Removing the last one opens the route to every address**, which is why the server refuses to do it
   * unless `open` says so. That refusal is the point: a list emptied one entry at a time would otherwise
   * end in the opposite of what somebody maintaining it meant.
   *
   * An address the route does not have is HTTP 404 naming it, rather than a success that removed nothing
   * - a typo in an address is the likeliest way to think a route was narrowed when it was not.
   *
   * @param routeId the route
   * @param sources the addresses to remove, as they are stored
   * @param open true to allow emptying the list, which opens the route to everything
   */
  async removeAllowedSource(routeId: string, sources: readonly string[], open = false): Promise<AllowedSources> {
    const payload: Record<string, unknown> = { routeId, sources: [...sources] };
    if (open) payload["open"] = true;
    return toAllowedSources(await this.call("remove-allowed-source", payload));
  }

  /**
   * Deletes a route, which stops the gateway serving its path.
   *
   * Deleting is not how something is taken out of service temporarily - see {@link setRouteActive}, which
   * leaves the route as it was so it returns exactly the same.
   */
  async deleteRoute(routeId: string): Promise<void> {
    await this.call("delete-route", { routeId });
  }

  // -- listeners -------------------------------------------------------------------------------

  /**
   * The ports the gateway was configured to answer on, and whether it is answering.
   *
   * A listener whose port was taken, or whose certificate could not be loaded, is still listed - it is the
   * one somebody is looking for - and `serving` is what says whether anything is bound. For an HTTPS
   * listener the certificate comes with it, including whether euclid minted it itself.
   */
  async listListeners(): Promise<ListListenersResult> {
    return toListListenersResult(await this.call("list-listeners"));
  }

  // -- monitoring ------------------------------------------------------------------------------

  /**
   * EAG's own metrics, as the server collects them. Answered unparsed - the shape belongs to the monitoring
   * module rather than to EAG.
   */
  async metrics(): Promise<Record<string, unknown>> {
    return this.call("get-metrics");
  }
}

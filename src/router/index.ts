import { parse } from "regexparam";
import Context from "../context/index.js";
import { currentContext, getContext, runInContext } from "../context/store.js";
import { createStatic } from "./static/index.js";
import { isWebRequest } from "./utils.js";
import { createDispatch } from "./dispatch.js";
import {
  ANY,
  DISPATCH,
  type Handler,
  type Next,
  type RouterInstance,
  StaticConfig,
  StaticHandler,
  type Dispatch,
  type Layer,
} from "./types.js";

/**
 * A router. With `basePath`, it only handles paths under it and sees them with the prefix
 * removed: `new Router("/api")` + `get("/users")` answers `/api/users`. Requests outside the
 * prefix are not handled (`fetch` resolves to `undefined`, and nothing, including middleware,
 * runs). When the router is mounted with `use(path, router)`, the base path comes after the
 * mount path.
 */
export class Router implements RouterInstance {
  readonly [DISPATCH]: Dispatch;
  readonly #layers: Layer[] = [];
  // Order of calls: static first, then use, then everything else.
  // layers: [static | middleware | use-mounted routers | routes]
  #staticCount = 0;
  #middlewareCount = 0;
  #mountCount = 0;

  constructor(basePath?: string) {
    const base = basePath?.replace(/^\/+|\/+$/g, "");
    const basePattern = base ? parse("/" + base, true) : null;
    const inner = createDispatch(this.#layers);
    this[DISPATCH] = basePattern
      ? (ctx, path, mountBase, baseParams, tail) => {
          const m = basePattern.pattern.exec(path);
          if (!m) return tail();
          const params = { ...baseParams };
          try {
            basePattern.keys.forEach((k, i) => {
              if (m[i + 1] !== undefined)
                params[k] = decodeURIComponent(m[i + 1]);
            });
          } catch (error) {
            if (error instanceof URIError)
              return Promise.resolve(
                new Response("Bad Request", { status: 400 }),
              );
            throw error;
          }
          const rest = path.slice(m[0].length);
          return inner(
            ctx,
            rest.startsWith("/") ? rest : "/" + rest,
            mountBase + m[0],
            params,
            tail,
          );
        }
      : inner;
  }

  #add(
    method: string | null,
    path: string | null,
    handler: Handler | RouterInstance,
    loose: boolean,
  ) {
    const mount: Dispatch | undefined =
      typeof handler === "function" ? undefined : (handler as any)?.[DISPATCH];
    if (typeof handler !== "function" && typeof mount !== "function") {
      throw new TypeError("Expected a handler function or a Router");
    }
    if (handler === (this as unknown))
      throw new Error("A router cannot be mounted on itself");
    const h = typeof handler === "function" ? handler : undefined;
    let layer: Layer;
    if (path === null) {
      layer = { method, keys: [], pattern: ANY, handler: h, mount };
    } else {
      // a mounted Router matches by prefix
      const { keys, pattern } = parse(path, loose || !!mount);
      layer = { method, keys, pattern, handler: h, mount };
    }
    // After static layers, use() always runs before routes, wherever it is declared:
    //   2. middleware: use(fn) / use(path, fn)
    //   3. mounted routers: use(router) / use(path, router)
    //   4. routes: get / post / ... / all, and verb-mounted routers
    // Each group keeps declaration order.
    const layers = this.#layers;
    if (method === null && h)
      layers.splice(this.#staticCount + this.#middlewareCount++, 0, layer);
    else if (method === null)
      layers.splice(
        this.#staticCount + this.#middlewareCount + this.#mountCount++,
        0,
        layer,
      );
    else layers.push(layer);
  }

  use(handler: Handler | RouterInstance): this;
  use(path: string, handler: Handler | RouterInstance): this;
  use(
    a: string | Handler | RouterInstance,
    b?: Handler | RouterInstance,
  ): this {
    typeof a === "string"
      ? this.#add(null, a, b as Handler | RouterInstance, true)
      : this.#add(null, null, a, true);
    return this;
  }

  get(path: string, handler: Handler | RouterInstance): this {
    this.#add("GET", path, handler, false);
    return this;
  }
  post(path: string, handler: Handler | RouterInstance): this {
    this.#add("POST", path, handler, false);
    return this;
  }
  put(path: string, handler: Handler | RouterInstance): this {
    this.#add("PUT", path, handler, false);
    return this;
  }
  patch(path: string, handler: Handler | RouterInstance): this {
    this.#add("PATCH", path, handler, false);
    return this;
  }
  delete(path: string, handler: Handler | RouterInstance): this {
    this.#add("DELETE", path, handler, false);
    return this;
  }
  head(path: string, handler: Handler | RouterInstance): this {
    this.#add("HEAD", path, handler, false);
    return this;
  }
  options(path: string, handler: Handler | RouterInstance): this {
    this.#add("OPTIONS", path, handler, false);
    return this;
  }
  all(path: string, handler: Handler | RouterInstance): this {
    this.#add("*", path, handler, false);
    return this;
  }

  // static(path, config) | static(path, handler) | static(handler)
  static(path: string, config: StaticConfig): this;
  static(path: string, handler: StaticHandler): this;
  static(handler: StaticHandler): this;
  static(a: string | StaticHandler, b?: StaticConfig | StaticHandler): this {
    let path: string | null = null;
    let staticHandler: StaticHandler;
    if (typeof a === "function") {
      staticHandler = a;
    } else if (typeof a === "string") {
      if (typeof b === "function") staticHandler = b;
      else if (b && typeof b === "object") staticHandler = createStatic(b);
      else
        throw new TypeError(
          "static(path, ...) needs a config object ({ dir }) or a handler function",
        );
      const p = "/" + a.replace(/^\/+|\/+$/g, "");
      path = p === "/" ? null : p;
    } else {
      throw new TypeError(
        "static(...) takes (path, config), (path, handler) or (handler)",
      );
    }
    const { keys, pattern } =
      path === null
        ? { keys: [] as string[], pattern: ANY }
        : parse(path, true);
    // GET only (HEAD falls through to GET); static layers always come first
    this.#layers.splice(this.#staticCount++, 0, {
      method: "GET",
      keys,
      pattern,
      staticHandler,
    });
    return this;
  }

  /** Context of the request currently being handled (safe under concurrency). */
  context = currentContext;

  /**
   * Dispatch an existing `Context` through this router without creating or finalizing it.
   * Uses the active request context when `ctx` is omitted.
   */
  dispatch(next?: Next): Promise<Response | undefined>;
  dispatch(ctx: Context, next?: Next): Promise<Response | undefined>;
  dispatch(
    ctxOrNext?: Context | Next,
    maybeNext?: Next,
  ): Promise<Response | undefined> {
    if (
      ctxOrNext !== undefined &&
      typeof ctxOrNext !== "function" &&
      !(
        ctxOrNext instanceof Context ||
        (typeof ctxOrNext === "object" &&
          ctxOrNext !== null &&
          isWebRequest((ctxOrNext as Context).request) &&
          typeof (ctxOrNext as Context).pathname === "string" &&
          (ctxOrNext as Context).params instanceof Map)
      )
    ) {
      throw new TypeError("xanout: dispatch() expected a Context or next function.");
    }

    const hasCtx = typeof ctxOrNext === "object" && ctxOrNext !== null;
    const ctx = hasCtx ? (ctxOrNext as Context) : currentContext();
    const tail =
      (hasCtx ? maybeNext : (ctxOrNext as Next | undefined)) ??
      (async () => undefined);

    const run = () =>
      this[DISPATCH](
        ctx,
        ctx.pathname,
        ctx.basePath,
        Object.fromEntries(ctx.params),
        tail,
      );

    return getContext() === ctx ? run() : runInContext(ctx, run);
  }

  /**
   * Handle a request. Resolves to a web Response, or to undefined when nothing handled it.
   * Takes a web Request only. For a Node-style request (http, Express, Fastify, Koa, ...) convert
   * it first with `toRequest(req)`. Throws a TypeError for anything that isn't a web Request.
   * An arrow property, so `const { fetch } = route` and `export default route` keep working.
   */
  fetch = async (request: Request): Promise<Response | undefined> => {
    if (!isWebRequest(request))
      throw new TypeError(
        "xanout: fetch() takes a web Request. Convert Node-style requests with toRequest(req) first.",
      );
    const ctx = new Context(request);
    const pathname = ctx.pathname;
    try {
      return await runInContext(ctx, async () => {
        const res = await this[DISPATCH](
          ctx,
          pathname,
          "",
          {},
          async () => undefined,
        );
        return res ? ctx.finalize(res) : undefined;
      });
    } catch (err) {
      console.error(err);
      return new Response("Internal Server Error", { status: 500 });
    }
  };
}

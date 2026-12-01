import { parse } from "regexparam";
import Context from "../context/index.js";
import { currentContext, runInContext } from "../context/store.js";
import { createStatic } from "./static/index.js";
import { isWebRequest } from "./utils.js";
import { createDispatch } from "./dispatch.js";
import {
  ANY,
  DISPATCH,
  Handler,
  type RouterInstance,
  StaticConfig,
  StaticHandler,
  type Dispatch,
  type Layer,
} from "./types.js";

/**
 * Create a router. With `basePath`, the router only handles paths under it and sees them with
 * the prefix removed: `Router("/api")` + `get("/users")` answers `/api/users`. Requests outside
 * the prefix are not handled (`fetch` resolves to `undefined`, and nothing, including
 * middleware, runs). When the router is mounted with `use(path, router)`, the base path comes
 * after the mount path.
 */
export function Router(basePath?: string) {
  const base = basePath?.replace(/^\/+|\/+$/g, "");
  const basePattern = base ? parse("/" + base, true) : null;
  const layers: Layer[] = [];
  // Order of calls: static first, then use, then everything else.
  // layers: [static | middleware | use-mounted routers | routes]
  let staticCount = 0;
  let middlewareCount = 0;
  let mountCount = 0;

  const add = (
    method: string | null,
    path: string | null,
    handler: Handler | RouterInstance,
    loose: boolean,
  ) => {
    const mount: Dispatch | undefined =
      typeof handler === "function" ? undefined : (handler as any)?.[DISPATCH];
    if (typeof handler !== "function" && typeof mount !== "function") {
      throw new TypeError("Expected a handler function or a Router");
    }
    if (handler === (router as unknown))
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
    if (method === null && h)
      layers.splice(staticCount + middlewareCount++, 0, layer);
    else if (method === null)
      layers.splice(staticCount + middlewareCount + mountCount++, 0, layer);
    else layers.push(layer);
  };

  const router = {} as RouterInstance;

  router.use = ((
    a: string | Handler | RouterInstance,
    b?: Handler | RouterInstance,
  ) => {
    typeof a === "string"
      ? add(null, a, b as Handler | RouterInstance, true)
      : add(null, null, a, true);
    return router;
  }) as RouterInstance["use"];

  const verb =
    (m: string) => (path: string, handler: Handler | RouterInstance) => {
      add(m, path, handler, false);
      return router;
    };
  router.get = verb("GET");
  router.post = verb("POST");
  router.put = verb("PUT");
  router.patch = verb("PATCH");
  router.delete = verb("DELETE");
  router.head = verb("HEAD");
  router.options = verb("OPTIONS");
  router.all = (path, handler) => (add("*", path, handler, false), router);

  // static(path, config) | static(path, handler) | static(handler)
  router.static = ((
    a: string | StaticHandler,
    b?: StaticConfig | StaticHandler,
  ) => {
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
    layers.splice(staticCount++, 0, {
      method: "GET",
      keys,
      pattern,
      staticHandler,
    });
    return router;
  }) as RouterInstance["static"];

  router.context = currentContext;

  const inner = createDispatch(layers);
  const dispatch: Dispatch = basePattern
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
  (router as any)[DISPATCH] = dispatch;

  router.fetch = async (request) => {
    if (!isWebRequest(request))
      throw new TypeError(
        "xanout: fetch() takes a web Request. Convert Node-style requests with toRequest(req) first.",
      );
    const ctx = new Context(request);
    const pathname = ctx.pathname;
    try {
      return await runInContext(ctx, async () => {
        const res = await dispatch(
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

  return router;
}

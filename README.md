# xanout

**A tiny, lightweight router built on the Web-standard `Request` and `Response` APIs.**

[Website](https://xanout.devnax.com) · [npm](https://www.npmjs.com/package/xanout) · [Documentation](https://xanout.devnax.com/docs)

---

## Features

- **Lightweight** — Minimal footprint with just one dependency.
- **Web Standards** — Built around native `Request`, `Response`, and `Headers`.
- **Middleware** — Flexible middleware with `next()` support.
- **Sub-routers** — Mount routers with path prefixes.
- **Request Context** — Access request-scoped context from anywhere.
- **Cookies** — Built-in cookie management and serialization.
- **Static Files** — Serve static assets with caching support.
- **Framework Adapters** — Integrate with Express, Fastify, Koa, Hono, and more.
- **Multi-runtime** — Node.js, Bun, Deno, and Cloudflare Workers (`nodejs_compat`).

## Installation

```bash
npm install xanout
```

## Quick Start

```ts
import { Router } from "xanout";

const route = Router();

// Middleware
route.use((next) => {
  console.log("Request received");
  return next();
});

// Routes
route.get("/", () => {
  return new Response("Hello World");
});

route.get("/users/:id", () => {
  const { params } = route.context();

  return Response.json({ id: params.id });
});

// Handle requests
const response = await route.fetch(
  new Request("http://localhost/users/42")
);
```

## Dynamic Sub-routers (`dispatch`)

Unlike `router.fetch(request)`, which creates a new `Context` and finalizes headers/cookies on the returned `Response`, `router.dispatch()` runs an existing `Context` through a router without recreating or finalizing it. This makes it ideal for dynamically selecting sub-routers at request time while keeping `ctx.states`, `ctx.cookies`, `ctx.params`, and `router.context()` intact.

### Signatures

```ts
router.dispatch(next?: Next): Promise<Response | undefined>;
router.dispatch(ctx: Context, next?: Next): Promise<Response | undefined>;
```

- **`router.dispatch(next?)`** — Dispatches using the currently active request context (`router.context()`). If no route matches, calls `next()` (if provided) or resolves to `undefined`.
- **`router.dispatch(ctx, next?)`** — Dispatches using the provided `Context` instance. Automatically binds `ctx` in `AsyncLocalStorage` if it is not already the active context.

### Example

```ts
import { Router, Context } from "xanout";

const admin = new Router();
admin.get("/", () => new Response("Admin Dashboard"));

const publicApp = new Router();
publicApp.get("/", () => new Response("Public Home"));
publicApp.get("/login", () => new Response("Login Page"));

const main = new Router();

main.all("*", (next) => {
  const ctx = main.context();
  const isAdmin = ctx.headers.get("x-role") === "admin";

  const base = new Router();
  if (isAdmin) base.use(admin);
  base.use(publicApp);

  // Preserves ctx (states, cookies, params) and falls through to `next` if unmatched
  return base.dispatch(ctx, next);
});

main.all("*", () => new Response("Not Found", { status: 404 }));

// Standalone dispatch with a custom Context
const ctx = new Context(new Request("http://localhost/login"));
const res = await publicApp.dispatch(ctx);
```

> **Note:** `dispatch()` does not finalize the `Response`, so when calling it standalone outside of `router.fetch()`, queued cookies or context headers on `ctx` are not automatically merged into the returned `Response`.

## Documentation

Explore the documentation for installation guides, API references, middleware, adapters, examples, and advanced usage.

**[Read the Documentation →](https://xanout.devnax.com/docs)**

## License

MIT
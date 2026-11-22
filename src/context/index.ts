import { createCookies, type CookieJar } from "../cookies/index.js";
import { mergeIntoResponse } from "./finalize.js";
import { createHeaders, type HeaderJarInternal } from "./headers.js";
import { Cookies } from "../cookies/types.js";
import { HeaderJar } from "./types.js";
import { ReplyInit } from "../router/types.js";

const JSON_TYPE = "application/json; charset=utf-8";
const NO_BODY = new Set([204, 205, 304]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Any async iterable (Node `Readable`, async generators, ...) as a web stream. No Node imports. */
function toStream(source: AsyncIterable<Uint8Array | string>): ReadableStream {
  const it = source[Symbol.asyncIterator]();
  const encoder = new TextEncoder();
  return new ReadableStream({
    async pull(controller) {
      const { value, done } = await it.next();
      if (done) controller.close();
      else
        controller.enqueue(
          typeof value === "string" ? encoder.encode(value) : value,
        );
    },
    async cancel(reason) {
      await it.return?.(reason);
    },
  });
}

/** Everything about the request being handled. Get it anywhere with `route.context()`. */
export default class Context {
  readonly request: Request;
  readonly method: string;
  readonly url: URL;
  readonly query: URLSearchParams;
  readonly states: Map<string, unknown> = new Map();
  readonly headers: HeaderJar;
  readonly cookies: Cookies;
  readonly params: Map<string, string> = new Map();
  readonly #jar: CookieJar;
  readonly #headers: HeaderJarInternal;
  pathname: string;
  basePath = "";

  constructor(request: Request) {
    this.request = request;
    this.method = request.method.toUpperCase();
    this.url = new URL(request.url);
    this.query = this.url.searchParams;
    this.pathname = this.url.pathname;
    this.#jar = createCookies(request.headers.get("cookie"));
    this.#headers = createHeaders(request.headers);
    this.cookies = this.#jar;
    this.headers = this.#headers;
  }

  /**
   * Read the request body. It can be read only once: a second call throws a TypeError.
   * Parsed by `Content-Type`:
   * - JSON (`application/json`, `*+json`): the parsed value (throws SyntaxError on invalid JSON)
   * - `application/x-www-form-urlencoded`: a plain object (repeated keys become arrays)
   * - `multipart/form-data`: `FormData`
   * - text (`text/*`, xml, javascript, no Content-Type): a string
   * - anything else: an `ArrayBuffer`
   * No body: `undefined`.
   */
  body<T = any>(): Promise<T>;
  async body(): Promise<any> {
    const req = this.request;
    if (req.body === null) return undefined;
    const type = (req.headers.get("content-type") ?? "")
      .split(";", 1)[0]
      .trim()
      .toLowerCase();
    if (type === "application/json" || type.endsWith("+json")) {
      const text = await req.text();
      return text === "" ? undefined : JSON.parse(text);
    }
    if (type === "application/x-www-form-urlencoded") {
      const out: Record<string, string | string[]> = {};
      new URLSearchParams(await req.text()).forEach((v, k) => {
        const prev = out[k];
        out[k] =
          prev === undefined
            ? v
            : Array.isArray(prev)
              ? [...prev, v]
              : [prev, v];
      });
      return out;
    }
    if (type === "multipart/form-data") return req.formData();
    if (
      type === "" ||
      type.startsWith("text/") ||
      type.endsWith("xml") ||
      type.endsWith("javascript")
    )
      return req.text();
    return req.arrayBuffer();
  }

  /**
   * Send anything. The body decides the response; `init` is a status code or a ResponseInit.
   *
   * - `Response`: returned as is (with `init` applied when given)
   * - `null` / `undefined`: empty body, status 204 unless you give one
   * - `Error`: like `error(message)`, status 500 unless you give one
   * - string: HTML if it starts with `<`, otherwise plain text
   * - number, boolean, array, object (anything `JSON.stringify` takes): JSON
   * - `ReadableStream`, async iterable (Node `Readable`, async generator), `Blob`, `ArrayBuffer`, typed array / `Buffer`: sent as is
   *   (`application/octet-stream`, or the Blob's own type)
   * - `FormData`, `URLSearchParams`: sent as is (the Content-Type is set for you)
   *
   * A `Content-Type` in `init.headers` always wins. Functions and symbols throw a TypeError.
   */
  send(body?: unknown, init?: ReplyInit): Response {
    if (body instanceof Response) {
      if (init === undefined) return body;
      const o = this.#init(init, body.status);
      const headers = new Headers(body.headers);
      new Headers(o.headers).forEach((v, k) => headers.set(k, v));
      o.headers = headers;
      if (!o.statusText && o.status === body.status)
        o.statusText = body.statusText;
      return new Response(NO_BODY.has(o.status!) ? null : body.body, o);
    }
    if (body === undefined || body === null)
      return this.#reply(null, "", init, 204);
    if (body instanceof Error) return this.error(body.message, init);
    switch (typeof body) {
      case "string":
        return this.#reply(
          body,
          body.trimStart().startsWith("<")
            ? "text/html; charset=utf-8"
            : "text/plain; charset=utf-8",
          init,
        );
      case "bigint":
        return this.#reply(body.toString(), "text/plain; charset=utf-8", init);
      case "function":
      case "symbol":
        throw new TypeError(`send(): cannot send a ${typeof body}`);
      case "number":
      case "boolean":
        return this.#reply(JSON.stringify(body), JSON_TYPE, init);
    }
    if (body instanceof Blob)
      return this.#reply(body, body.type || "application/octet-stream", init);
    if (body instanceof FormData || body instanceof URLSearchParams)
      return this.#reply(body, "", init);
    if (body instanceof ReadableStream)
      return this.#reply(body, "application/octet-stream", init);
    if (Symbol.asyncIterator in (body as object))
      return this.#reply(
        toStream(body as AsyncIterable<Uint8Array | string>),
        "application/octet-stream",
        init,
      );
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body))
      return this.#reply(body as BodyInit, "application/octet-stream", init);
    return this.#reply(JSON.stringify(body) ?? "null", JSON_TYPE, init);
  }

  /** Redirect to a path or URL. Status 301, 302 (default), 303, 307 or 308. */
  redirect(url: string | URL, status = 302): Response {
    if (!REDIRECTS.has(status))
      throw new RangeError(`Invalid redirect status: ${status}`);
    return new Response(null, {
      status,
      headers: { Location: String(url) },
    });
  }

  /** JSON `{ success: true, data }` (`data` is left out when undefined). Default status 200. */
  success(data?: unknown, init?: ReplyInit): Response {
    return this.send({ success: true, data }, init);
  }

  /** JSON `{ success: false, error: message }`. Default status 500. */
  error(message = "Internal Server Error", init?: ReplyInit): Response {
    return this.#reply(
      JSON.stringify({ success: false, error: message }),
      JSON_TYPE,
      init,
      500,
    );
  }

  /** @internal Merge `headers` and queued cookies into the final response. */
  finalize(res: Response): Response {
    return mergeIntoResponse(res, this.#headers._out(), this.#jar._out());
  }

  #init(init: ReplyInit | undefined, defaultStatus: number): ResponseInit {
    const o: ResponseInit =
      typeof init === "number" ? { status: init } : { ...init };
    o.status ??= defaultStatus;
    return o;
  }

  #reply(
    body: BodyInit | null,
    type: string,
    init?: ReplyInit,
    defaultStatus = 200,
  ): Response {
    const o = this.#init(init, defaultStatus);
    const headers = new Headers(o.headers);
    if (type && body !== null && !headers.has("content-type"))
      headers.set("content-type", type);
    o.headers = headers;
    return new Response(NO_BODY.has(o.status!) ? null : body, o);
  }
}

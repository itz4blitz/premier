// SPDX-License-Identifier: MIT OR Apache-2.0
export type AppHandler<Env, Context> =
  | ((request: Request, env: Env, ctx: Context) => Response | Promise<Response>)
  | { fetch(request: Request, env: Env, ctx: Context): Response | Promise<Response> };

interface AppOptions<Env, Context> {
  premier: AppHandler<Env, Context>;
  uploads?: AppHandler<Env, Context>;
  routes?: Readonly<Record<string, AppHandler<Env, Context>>>;
  fallback?: AppHandler<Env, Context>;
}
const matches = (path: string, prefix: string) => path === prefix || path.startsWith(prefix + "/");
const reserved = ["/__premier", "/_premier"];

/** Delegate to authenticated handlers before attempting static files or the read-only SSR fallback. */
export function createAppRouter<Env extends Record<string, unknown> = Record<string, unknown>, Context = unknown>(
  options: AppOptions<Env, Context>,
) {
  const routes = Object.entries(options.routes ?? {}).sort(([a], [b]) => b.length - a.length);
  for (const [prefix] of routes) {
    if (!/^([/][A-Za-z0-9_-]+)+$/.test(prefix) || reserved.some(r => matches(prefix,r))) {
      throw new TypeError("Invalid or reserved application prefix " + prefix);
    }
  }
  const prefixes = [...reserved, "/__premier/upload", "/__premier/download", "/api", "/webhooks", ...routes.map(([key]) => key)]
    .sort((a, b) => b.length - a.length);
  const routeFor = (p: string) => prefixes.find(key => matches(p, key));
  return {
    async fetch(request: Request, env: Env, ctx?: Context): Promise<Response> {
      const { pathname } = new URL(request.url);
      const send = (handler: AppHandler<Env, Context>) => typeof handler === "function"
        ? handler(request, env, ctx as Context) : handler.fetch(request, env, ctx as Context);
      let decoded: string;
      try { decoded = decodeURIComponent(pathname); }
      catch { return new Response(null, {status: 400}); }
      if (/%(?:2f|5c|00|25)/i.test(pathname) || (decoded !== pathname && routeFor(decoded) !== routeFor(pathname)))
        return new Response(null, {status: 400});
      if (options.uploads && (matches(pathname, "/__premier/upload") || matches(pathname, "/__premier/download")))
        return send(options.uploads);
      if (reserved.some(r => matches(pathname, r))) return send(options.premier);
      for (const [prefix, handler] of routes) if (matches(pathname, prefix)) return send(handler);
      if (routeFor(pathname) || !["GET", "HEAD"].includes(request.method) || request.headers.has("upgrade"))
        return new Response(null, {status: 404});
      const assets = env.ASSETS as { fetch(r: Request): Promise<Response> } | undefined;
      if (assets) {
        const file = await assets.fetch(request);
        if (file.status !== 404 || !options.fallback) return file;
        await file.body?.cancel();
      }
      return options.fallback ? send(options.fallback) : new Response(null, {status:404});
    },
  };
}

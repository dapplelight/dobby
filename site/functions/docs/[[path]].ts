// /docs/*: `Accept: text/markdown` returns the page's .md copy (see theme/functions/negotiate.ts).
// Bare /docs and /docs/ have no page of their own: send them to the first docs page (same as site.docs in facts.ts; not imported, it pulls in src/).
import { negotiate } from "../../theme/functions/negotiate.ts"

type Ctx = { request: Request; env: { ASSETS: { fetch(req: Request | string): Promise<Response> } }; next(): Promise<Response> }
export const onRequest = (ctx: Ctx) => {
  const url = new URL(ctx.request.url)
  if (url.pathname === "/docs" || url.pathname === "/docs/") return Response.redirect(new URL("/docs/install/", url).href, 302)
  return negotiate(ctx.request, ctx.env.ASSETS, () => ctx.next())
}

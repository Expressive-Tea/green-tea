import type { AppLink, Link, RequestAbort } from './link';
import type { RequestEnvelope, RouteEntry } from './protocol';
import type { ResponseShape, StreamResult } from '../pipeline';
import { MESH_REQUEST_ABORT } from '../http/core';

/**
 * Local proxy for a remote scope: runs the RPC and returns its token→value binding.
 *
 * @experimental Part of the mesh, which needs `createApp({ experimental: true })`: outside the
 * API freeze, so it may change in any release.
 */
export interface RemoteScopeNode {
  name: string;
  run: (ctx: any) => Promise<Record<string, unknown>>;
  /** The teapot marked it `guard: true`, so it guards here too. */
  guard?: boolean;
}
/**
 * Local proxy for a remote route: forwards the request envelope over the link.
 *
 * @experimental Part of the mesh, which needs `createApp({ experimental: true })`: outside the
 * API freeze, so it may change in any release.
 */
export interface RemoteRoute extends RouteEntry {
  handler: (req: RequestEnvelope, signal?: AbortSignal) => Promise<ResponseShape | StreamResult>;
}

/**
 * Extract a {@link RequestEnvelope} from a local request context for transmission over the mesh.
 *
 * `url` and `correlation` are read off `ctx.req`, the handler argument the pipeline seeds the
 * context with — so a request that crosses to a teapot arrives carrying the id it already had,
 * and its events on the far side join the same trace instead of starting a new one.
 *
 * @experimental Part of the mesh, which needs `createApp({ experimental: true })`: outside the
 * API freeze, so it may change in any release.
 */
export function envelopeFrom(ctx: any): RequestEnvelope {
  const req = ctx?.req;
  const correlation = { requestId: req?.requestId, traceId: req?.traceId };

  return {
    method: req?.method ?? ctx?.method ?? 'GET',
    params: ctx?.params ?? {},
    query: ctx?.query ?? {},
    body: ctx?.body,
    headers: ctx?.headers ?? {},
    url: req?.url,
    // omitted rather than sent empty: an envelope with no identity should look like one
    ...(correlation.requestId || correlation.traceId ? { correlation } : {}),
  };
}

/**
 * Turn a link's manifest into local proxy nodes: lazy request-scope steps, and routes.
 *
 * @experimental Part of the mesh, which needs `createApp({ experimental: true })`: outside the
 * API freeze, so it may change in any release.
 */
export function buildRemote(link: Link): { steps: RemoteScopeNode[]; routes: RemoteRoute[] } {
  return bindRemote(link, (ctx): AbortSignal | undefined => ctx?.abort);
}

export type AppRemoteRoute = Omit<RemoteRoute, 'handler'> & {
  handler: (req: RequestEnvelope, abort?: RequestAbort) => Promise<ResponseShape | StreamResult>;
};

export function buildAppRemote(link: AppLink): { steps: RemoteScopeNode[]; routes: AppRemoteRoute[] } {
  return bindRemote(link, (ctx): RequestAbort | undefined => ctx?.abort ?? ctx?.req?.[MESH_REQUEST_ABORT]);
}

type RemoteContext = { abort?: AbortSignal; req?: { [MESH_REQUEST_ABORT]?: RequestAbort } };

function bindRemote<Abort extends RequestAbort>(
  link: Pick<Link, 'manifest'> & {
    rpc(kind: 'scope' | 'route', name: string, ctx: RequestEnvelope, abort?: Abort): Promise<unknown>;
  },
  abortFor: (ctx: RemoteContext | undefined) => Abort | undefined,
) {
  const steps: RemoteScopeNode[] = link.manifest.steps.map((token) => ({
    name: token,
    guard: link.manifest.guards?.includes(token),
    run: async (ctx: RemoteContext | undefined) => ({
      [token]: await link.rpc('scope', token, envelopeFrom(ctx), abortFor(ctx)),
    }),
  }));

  const routes = link.manifest.routes.map((route) => ({
    method: route.method,
    pattern: route.pattern,
    ...(route.transport && { transport: route.transport }),
    handler: async (req: RequestEnvelope, abort?: Abort) =>
      (await link.rpc('route', route.pattern, req, abort)) as ResponseShape | StreamResult,
  }));

  return { steps, routes };
}

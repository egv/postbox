import type { FastifyInstance, HTTPMethods } from 'fastify';
import { newId } from '../../src/domain/ids';

const routes = new Map<string, (request: Request) => Promise<Response>>();
let previousFetch: typeof fetch | undefined;
const dispatch: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  const route = routes.get(new URL(request.url).origin);
  if (!route) throw new Error('Unexpected in-process fixture request: ' + request.url);
  return route(request);
};

/** Unique origins let several fixtures share fetch without opening listeners. */
export function inProcessFetch(route: (request: Request) => Promise<Response>) {
  const origin = `https://fixture-${newId().toLowerCase()}.invalid`;
  if (!routes.size) {
    previousFetch = globalThis.fetch;
    globalThis.fetch = dispatch;
  }
  routes.set(origin, route);
  return {
    origin,
    close() {
      routes.delete(origin);
      if (!routes.size && previousFetch) {
        if (globalThis.fetch === dispatch) globalThis.fetch = previousFetch;
        previousFetch = undefined;
      }
    },
  };
}

export function inProcessApp(app: FastifyInstance) {
  return inProcessFetch(async (request) => {
    const url = new URL(request.url);
    const response = await app.inject({
      method: request.method as HTTPMethods,
      url: url.pathname + url.search,
      headers: Object.fromEntries(request.headers),
      payload: (await request.text()) || undefined,
    });
    const headers = new Headers();
    for (const [name, value] of Object.entries(response.headers)) {
      if (value !== undefined)
        headers.set(name, Array.isArray(value) ? value.join(', ') : String(value));
    }
    return new Response(response.payload, { status: response.statusCode, headers });
  });
}

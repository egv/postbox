import type { FastifyReply, FastifyRequest } from 'fastify';

export const PRIVATE_NO_STORE_HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
} as const;

/** Apply at the route's existing lifecycle point so early errors stay private. */
export function applyPrivateNoStoreHeaders(
  reply: FastifyReply,
  options?: { nosniff?: boolean },
): FastifyReply {
  reply.headers(PRIVATE_NO_STORE_HEADERS);
  if (options?.nosniff) reply.header('X-Content-Type-Options', 'nosniff');
  return reply;
}

/** Ignore malformed pairs without discarding other cookies in the header. */
export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = Object.create(null);
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      // Bad percent-encoding invalidates only this pair.
    }
  }
  return cookies;
}

export function readCookieToken(
  request: Pick<FastifyRequest, 'headers'>,
  cookieName: string,
): string | undefined {
  const header = request.headers.cookie;
  const token = parseCookieHeader(typeof header === 'string' ? header : undefined)[cookieName];
  return token || undefined;
}

export function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

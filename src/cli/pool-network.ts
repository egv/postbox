export function poolHttpUrl(value: string): URL {
  const url = new URL(value);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('Expected HTTPS or loopback HTTP without embedded credentials');
  return url;
}

export async function readPoolJson(
  response: Response,
  maxBytes = 1024 * 1024,
  parse: (body: string) => unknown = JSON.parse,
): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing response body');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) throw new Error('Response exceeds byte limit');
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel();
  }
  return parse(Buffer.concat(chunks).toString('utf8'));
}

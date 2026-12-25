export const sha256 = (b: Uint8Array): Promise<ArrayBuffer> => crypto.subtle.digest('SHA-256', b as BufferSource);
export const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');

/** 128 бит SHA-256 в base64url: 22 символа вместо 64, индекс получается компактнее. */
export async function hashOf(b: ArrayBuffer): Promise<string> {
  const d = new Uint8Array(await sha256(new Uint8Array(b))).subarray(0, 16);
  return btoa(String.fromCharCode(...d)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

export async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0, failed: unknown, bad = false;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length && !bad) {
      const x = items[i++];
      try { await fn(x); } catch (e) { if (!bad) { bad = true; failed = e; } }
    }
  }));
  if (bad) throw failed;
}

const through = (b: BufferSource, s: any) => new Response(new Blob([b]).stream().pipeThrough(s)).arrayBuffer();

export async function pack(text: string): Promise<ArrayBuffer> {
  const raw = new TextEncoder().encode(text);
  return typeof CompressionStream === 'undefined' ? raw.buffer as ArrayBuffer : through(raw, new CompressionStream('gzip'));
}

export async function unpack(b: ArrayBuffer): Promise<string> {
  const u = new Uint8Array(b);
  return new TextDecoder().decode(u[0] === 0x1f && u[1] === 0x8b ? await through(b, new DecompressionStream('gzip')) : b);
}

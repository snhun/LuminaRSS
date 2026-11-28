/**
 * Feed download helpers: bounded streaming reads and charset detection.
 *
 * Kept free of WebExtension APIs so the fiddly parts (BOM / HTTP header / XML prolog /
 * HTML meta precedence, and the byte ceiling) can be unit tested in plain Node.
 */

/** Hard ceiling on a single feed download (compressed bodies are decoded first). */
export const MAX_FEED_BYTES = 5 * 1024 * 1024;

/**
 * Decode a response body using, in order: BOM, HTTP `Content-Type` charset,
 * XML prolog `encoding=`, HTML `<meta charset>`, strict UTF-8, then GB18030.
 */
export function decodeResponseBytes(bytes, contentType = '') {
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes);
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes);
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes);
  }

  let charset = '';
  const ctMatch = String(contentType).match(/charset\s*=\s*["']?([^"';\s]+)/i);
  if (ctMatch) charset = ctMatch[1].trim();

  if (!charset) {
    // Encoding declarations are ASCII-compatible, so a byte-wise scan stays valid.
    const headView = bytes.subarray(0, Math.min(bytes.byteLength, 1024));
    const headAscii = new TextDecoder('ascii', { fatal: false }).decode(headView);
    const xmlEnc = headAscii.match(/<\?xml[^>]+encoding\s*=\s*["']([^"']+)["']/i);
    if (xmlEnc) {
      charset = xmlEnc[1].trim();
    } else {
      const metaEnc = headAscii.match(/<meta[^>]+charset\s*=\s*["']?([^"';\s/>]+)/i);
      if (metaEnc) charset = metaEnc[1].trim();
    }
  }

  if (charset) {
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch (_) {
      // Unsupported charset label -> fall back to the heuristics below.
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (_) {
    try {
      return new TextDecoder('gb18030').decode(bytes);
    } catch (_2) {
      return new TextDecoder('utf-8').decode(bytes);
    }
  }
}

/**
 * Read a response body without ever buffering more than `maxBytes`.
 * Aborts the request as soon as the ceiling is crossed.
 */
export async function readResponseWithLimit(res, controller = null, maxBytes = MAX_FEED_BYTES) {
  const tooLarge = () => new Error('Feed too large (>5MB)');

  if (!res.body || typeof res.body.getReader !== 'function') {
    const buffer = await res.arrayBuffer();
    if (buffer.byteLength > maxBytes) {
      controller?.abort?.();
      throw tooLarge();
    }
    return new Uint8Array(buffer);
  }

  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        reader.cancel().catch(() => {});
        controller?.abort?.();
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

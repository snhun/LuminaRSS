/**
 * Feed download helpers: bounded streaming reads and charset detection.
 *
 * Kept free of WebExtension APIs so the fiddly parts (BOM / HTTP header / XML prolog /
 * HTML meta precedence, and the byte ceiling) can be unit tested in plain Node.
 */

/** Hard ceiling on a single feed download (compressed bodies are decoded first). */
export const MAX_FEED_BYTES = 5 * 1024 * 1024;

/**
 * Decode with `label`, or fall back to UTF-8 when the runtime does not know that label.
 * `new TextDecoder('utf-16be')` throws a RangeError on a runtime without that encoding,
 * which would have failed the whole feed instead of merely mis-decoding one odd byte order.
 */
function decodeOr(bytes, label) {
  try {
    return new TextDecoder(label).decode(bytes);
  } catch (_) {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

/**
 * Decode a response body using, in order: BOM, HTTP `Content-Type` charset,
 * XML prolog `encoding=`, HTML `<meta charset>`, strict UTF-8, then GB18030.
 */
export function decodeResponseBytes(bytes, contentType = '') {
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return decodeOr(bytes, 'utf-8');
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return decodeOr(bytes, 'utf-16le');
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return decodeOr(bytes, 'utf-16be');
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
 * Read a response body without ever buffering more than `maxBytes`, aborting the request as
 * soon as the ceiling is crossed.
 *
 * A response without a readable stream (a degraded runtime or a test double) can only be
 * read whole, so the ceiling is enforced right after the buffer arrives — later than ideal,
 * and the reason callers also check `Content-Length` before reading.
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

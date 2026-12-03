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

  // BOM-less UTF-16 with no declared charset.
  //
  // The head sniff below is an ASCII scan, so a UTF-16 body's NUL bytes break up `<?xml` and it
  // finds no declaration; the strict-UTF-8 pass then *succeeds* on the ASCII half (every byte is
  // < 0x80) and the document decodes to "<\0?\0x\0m\0l\0…" — 126 NULs, so `parseFeed` throws
  // "Unsupported feed format" and a perfectly valid feed reads as unsupported. The same document
  // with `charset=utf-16le` in the header already worked, so only this gap was broken.
  const nulProbe = bytes.subarray(0, Math.min(bytes.byteLength, 64));
  if (nulProbe.includes(0)) {
    let oddNul = 0;
    let evenNul = 0;
    for (let i = 0; i < nulProbe.length; i += 1) {
      if (nulProbe[i] !== 0) continue;
      if (i % 2 === 1) oddNul += 1;
      else evenNul += 1;
    }
    const half = nulProbe.length / 4;
    if (oddNul > half) return decodeOr(bytes, 'utf-16le');
    if (evenNul > half) return decodeOr(bytes, 'utf-16be');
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

  // A declared charset is a *claim*, and servers get it wrong constantly — the classic being a
  // GBK body served as `charset=utf-8`. `new TextDecoder('utf-8')` is not fatal, so it never
  // throws: the declared label used to be applied unconditionally and the document was silently
  // mojibaked ("中文标题" → "���ı���", six U+FFFD, and `parseFeed` still succeeded, so nothing
  // reported it). The reverse — a UTF-8 body served as `charset=gbk` — was worse: "涓枃鏍囬" with
  // *zero* replacement characters, invisible to any heuristic based on them.
  //
  // So: a body that is already valid UTF-8 *is* UTF-8, whatever the header says. Only when it is
  // not do we try the declared label, and then require the label to decode it cleanly (`fatal`),
  // falling through to the heuristics below if it cannot.
  //
  // The NUL test keeps UTF-16 out of this: its ASCII range is interleaved with zero bytes, which
  // happens to be valid UTF-8, so a BOM-less UTF-16 body would otherwise "succeed" as garbage.
  const headForNul = bytes.subarray(0, Math.min(bytes.byteLength, 64));
  if (!headForNul.includes(0)) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (_) {
      // Not UTF-8: the declared label gets its turn.
    }
  }
  if (charset) {
    try {
      return new TextDecoder(charset, { fatal: true }).decode(bytes);
    } catch (_) {
      // Either an unsupported label or a label this body does not satisfy -> heuristics below.
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (_) {
    // Strict UTF-8 rejects the whole document over one bad byte, and GB18030 accepts almost
    // any byte stream — so a single stray Windows-1252 byte (0x92 in a hand-edited feed) used
    // to re-decode a perfectly good UTF-8 document as GB18030 and turn every Chinese character
    // into mojibake. Decode both leniently and keep GB18030 only when it is clearly the better
    // fit; on a tie the document was UTF-8 with a few bad bytes.
    const lenient = new TextDecoder('utf-8').decode(bytes);
    let gbText;
    try {
      gbText = new TextDecoder('gb18030').decode(bytes);
    } catch (_2) {
      return lenient;
    }
    // A real GBK/GB18030 body read as UTF-8 loses most of its non-ASCII characters (CJK is
    // ~2 bytes per character), so the improvement is large. But counting replacement characters
    // alone is not enough: GB18030 pairs a high byte with the *next* byte, so a Latin-1 word
    // ("Président") decodes to CJK that swallows the following letter — two "errors" for the
    // price of zero U+FFFD. That made `0 * 2 < 1` true and handed back "Pr閟ident de la soci閠",
    // which is strictly worse than the one replacement character lenient UTF-8 produces.
    //
    // So a GB18030 reading is refused when its CJK characters are *glued* into Latin words: a
    // genuine Chinese body has its CJK in runs, not one character spliced between ASCII letters.
    if (countReplacementChars(gbText) * 2 >= countReplacementChars(lenient)) return lenient;
    return gluedCjkRatio(gbText) >= 0.5 ? lenient : gbText;
  }
}

/**
 * Share of a decoded text's CJK characters that sit inside a Latin word.
 *
 * "Pr閟ident" scores 1.0 (one CJK, one Latin neighbour on each side); "中文标题" and
 * "RSS 订阅中文新闻" score 0. This is what distinguishes a real GB18030 body from Latin-1 text
 * that GB18030 happened to pair into characters.
 *
 * @param {string} text
 * @returns {number} 0..1
 */
function gluedCjkRatio(text) {
  const isCjk = (code) => code >= 0x4e00 && code <= 0x9fff;
  const isLatin = (code) => (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
  let cjk = 0;
  let glued = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (!isCjk(code)) continue;
    cjk += 1;
    const prev = i > 0 ? text.charCodeAt(i - 1) : 0;
    const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
    // "The word continues": a letter, a space, end of text, or a byte GB18030 could not map.
    // The replacement character counts because a mis-paired Latin-1 byte usually leaves one
    // right after the CJK it produced ("Pr閟ident de la soci閠�"), and treating that as a word
    // boundary let the ratio land exactly on the threshold.
    const continues = isLatin(next) || next === 0x20 || next === 0 || next === 0xfffd;
    if (isLatin(prev) && continues) glued += 1;
  }
  return cjk === 0 ? 0 : glued / cjk;
}

/** U+FFFD count: the number of byte sequences a decoder could not map. */
function countReplacementChars(text) {
  let bad = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 0xfffd) bad += 1;
  }
  return bad;
}

/**
 * Read a response body without ever buffering more than `maxBytes`, aborting the request as
 * soon as the ceiling is crossed.
 *
 * A response without a readable stream (a degraded runtime or a test double) can only be
 * read whole, so the ceiling is enforced right after the buffer arrives — later than ideal,
 * and the reason callers also check `Content-Length` before reading.
 */
export async function readResponseWithLimit(res, controller = null, maxBytes = MAX_FEED_BYTES, onProgress = null) {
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
      // The caller's deadline is an *idle* one: every chunk that arrives proves the connection is
      // alive, so it re-arms. Without this the ceiling was a fixed 90 s for the whole body, which
      // killed a healthy 5 MB download on a ~400 kbit/s link at 88% and reported it as a
      // connection timeout (and, after five of those, put the feed in a 90-minute cool-down).
      onProgress?.();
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

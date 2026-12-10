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
 * XML prolog `encoding=`, HTML `<meta charset>`, strict UTF-8, then the *damaged* reading —
 * a declared multi-byte label or GB18030, decided by the byte-level evidence below.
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
  //
  // The probe is *relative*, and it looks at 512 bytes rather than 64.
  //
  // The old test was `oddNul > probe.length / 4` over the first 64 bytes, i.e. "more than 16 odd
  // NULs". Every UTF-16 code unit contributes exactly one NUL at an odd index in UTF-16LE (the high
  // byte of an ASCII *or* CJK character), so 64 bytes of UTF-16 hold at most 32 — but the count
  // lands on 16 exactly as soon as the ASCII part of the opening is short enough, and 16 > 16 is
  // false. Measured on `<rss><title>中文标题很长很长的标题内容在这里</title></rss>`: 16 odd NULs in
  // the first 64 bytes (26 in the whole 84-byte string), so the probe missed, strict UTF-8 accepted
  // the ASCII half, and `parseFeed` reported "不支持的格式" for a valid feed. The other prefixes
  // cleared the bar by luck: `<?xml version="1.0"?>…` and `<rss><channel>…` measure 32 and 30.
  //
  // Parity against parity was the next attempt, and it is wrong in the same direction: it assumes
  // the even count is 0 in UTF-16LE. It is not. Every BMP character `U+xx00` stores its zero *low*
  // byte at an even index, and those characters are ordinary Chinese: 一 U+4E00, 需 U+9700,
  // 退 U+9000, 最 U+6700. A measured 92-character Chinese sentence contained 9 of them (9.8%), so
  // the ratio fell to 72:18 = 4.0:1 and `odd > even * 4` was false. The same sentence at twice the
  // length measured 3.28:1 and failed too, while a shorter copy (6.56:1) passed — the same feed
  // decoded or did not depending only on how much prose it carried. No count-based threshold can
  // be right here, because the ratio is a property of the *text*, not of the encoding.
  //
  // So the byte statistics are no longer the decision. They only decide *whether to try*: a NUL in
  // the window is the one thing UTF-16 always has and ASCII-compatible encodings essentially never
  // do (GBK, Big5, Shift_JIS and UTF-8 cannot produce 0x00 from a non-NUL character). The verdict
  // is then the encoding's own answer: a byte order is UTF-16 only if it decodes these bytes
  // *cleanly* (`fatal` — no lone surrogate, no odd length) into text that actually contains a
  // markup start (`<` for RSS/Atom, `{` for JSON Feed). That is a structural test, not a
  // statistical one, so it cannot be tipped by how much CJK a document happens to hold.
  //
  // The `<` requirement is also what keeps stray-NUL bodies out. A UTF-8/ASCII body with one
  // embedded NUL usually *does* decode "cleanly" as UTF-16 — its ASCII bytes pair up into
  // plausible BMP characters — but those pairs are CJK-range code points, never `<` (0x003C needs
  // a 0x3C byte followed by a 0x00 byte). Measured on `<rss><channel><title>A</title>…` with byte
  // 10 zeroed: UTF-16LE yields `眀攀氀㸀…`, no `<`, so the body stays on the normal path.
  //
  // Both orders are tried in full rather than on the 512-byte window: a window can cut a surrogate
  // pair in half, and the resulting lone high surrogate would make the `fatal` decode throw and
  // hide a genuine UTF-16 body. The extra cost is paid only when a NUL is present, which is the
  // rare case this branch exists for.
  const nulProbe = bytes.subarray(0, Math.min(bytes.byteLength, 512));
  if (nulProbe.includes(0)) {
    for (const order of ['utf-16le', 'utf-16be']) {
      let text;
      try {
        text = new TextDecoder(order, { fatal: true }).decode(bytes);
      } catch (_) {
        continue; // Not a valid code-unit stream in this order.
      }
      // `{` is not required to be first: a JSON Feed body may carry a leading BOM-derived
      // character or whitespace, and the decode already proved the byte order.
      if (text.includes('<') || text.includes('{')) return decodeOr(bytes, order);
    }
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
  // Everything below is the *damage* path: strict UTF-8 did not return above (it was refused by
  // the bytes, or kept out of the way by the NUL probe), and the declared label — when there was
  // one — could not decode these bytes cleanly either.
  const lenient = new TextDecoder('utf-8').decode(bytes);

  // 1. A byte-level UTF-8 profile decides whether this is UTF-8 *with damage*.
  //
  // The old code decided that from the decoded text, and only for bodies whose damage looked like
  // a Latin-1 byte: one stray 0x92 in a Chinese feed costs zero U+FFFD under GB18030 (it re-pairs
  // the 3-byte UTF-8 CJK into 2-byte GBK characters, swallowing the extra byte), and `gluedCjkRatio`
  // looks for CJK glued into *Latin* words — a CJK document has none. So a truncated download or
  // one bad byte re-decoded the whole document: `<rss><channel><title>中文标题</title>` came back
  // as `<rss><chan抏l><title>涓枃鏍囬…`. The bytes themselves say which encoding they are: a real
  // GBK / GB18030 / Big5 / Shift_JIS / EUC-KR / Windows-1251 body contains essentially *no* valid
  // multi-byte UTF-8 sequences (measured: 9 valid against 48 invalid for 151 bytes of GBK, 4/23
  // for Shift_JIS, 0/24 for Windows-1251, 1/6 for the eight bytes of 中文标题), while a damaged
  // UTF-8 document is almost all valid sequences with one or two breaks (17/1 with one stray byte,
  // 16/1 cut inside a character). Comparing the two counts — not a threshold on either — is what
  // keeps both sides working: `valid >= invalid` means the bytes are UTF-8 and only the stragglers
  // are broken.
  //
  // The count alone is not enough, though, and this is the part that stayed broken: a GBK pair
  // whose lead byte falls in 0xC2–0xDF and whose trail byte falls in 0x80–0xBF *is* a valid
  // two-byte UTF-8 sequence. 1 920 of GBK's 23 940 two-byte characters (8.0%) are in that region,
  // and they are not obscure ones — 一 为 之 说 也 时 要 去 十 然 小 同 么 学 前 只 没 实 are all
  // there. A short GBK title built from them measures `valid >= invalid` and was handed back as
  // mojibake with *zero* replacement characters, so no later heuristic could notice: measured
  // "小学同学" → "Сѧͬѧ" and "一同前去学校" → "һͬǰȥѧУ", both with `parseFeed` succeeding.
  //
  // What separates the two is not a ratio but a *structure*: the valid sequences of a real UTF-8
  // body that carries CJK are three-byte sequences (CJK starts at U+0800, and U+4E00–U+9FFF needs
  // three bytes). A GBK pair can only ever satisfy a *two*-byte sequence, because it has exactly
  // one trail byte; reaching three bytes would need the next GBK character's lead byte to be a
  // continuation byte, which does not happen in runs. So `multibyteCjk > 0` is the positive
  // evidence that these bytes are genuinely UTF-8 CJK. Without it the body is ambiguous — a GBK
  // title made of the 8% lucky characters and a *damaged UTF-8 Latin* body look the same at this
  // level — and it falls through to the contest below, which can tell them apart.
  //
  // That fall-through is why the contest's tie-break is fixed in the same change: `gbBad * 2 >=
  // lenientBad` refused GB18030 whenever lenient UTF-8 had no replacement character at all
  // (`0 * 2 >= 0` is true), which is exactly the ambiguous case being routed into it. Requiring
  // `gbBad > lenientBad` to give up keeps the original intent — do not trade one replacement
  // character for zero but garbage — without excluding the clean-but-wrong reading.
  const damage = utf8ByteProfile(bytes);
  if (damage.valid >= damage.invalid && damage.multibyteCjk > 0) return lenient;

  let gbText;
  try {
    gbText = new TextDecoder('gb18030').decode(bytes);
  } catch (_2) {
    return lenient;
  }
  const lenientBad = countReplacementChars(lenient);
  const gbBad = countReplacementChars(gbText);

  // 2. A declared multi-byte label beats the GB18030 contest.
  //
  // The declared label only reaches this line when its *fatal* decode failed, which is exactly what
  // a body cut inside a character does: `charset=shift_jis` with the last ス truncated threw, and
  // the contest then picked a reading with no replacement characters at all — `<rss><title>僥僗�`
  // instead of `テス�`. A label that names a CJK multi-byte encoding and decodes these bytes at
  // least as cleanly as GB18030 does (`declaredBad <= gbBad`) and better than lenient UTF-8
  // (`declaredBad < lenientBad`) is the declaration finally agreeing with the bytes, so it wins.
  // Deliberately *not* extended to single-byte labels: a `windows-1252` declaration over a real
  // GBK body always decodes "cleanly" (every byte maps), and letting it win would hand back
  // `ÖÐÎÄ±êÌâ` for `中文标题` — that case has to keep going through the contest below.
  const declared = declaredMultibyteReading(bytes, charset);
  if (declared && declared.bad <= gbBad && declared.bad < lenientBad) return declared.text;

  // 3. The GB18030 contest. Strict UTF-8 rejects the whole document over one bad byte, and GB18030
  //    accepts almost any byte stream — so a single stray Windows-1252 byte (0x92 in a hand-edited
  //    feed) used to re-decode a perfectly good UTF-8 document as GB18030 and turn every Chinese
  //    character into mojibake. Decode both leniently and keep GB18030 only when it is clearly the
  //    better fit; on a tie the document was UTF-8 with a few bad bytes.
  //
  // A real GBK/GB18030 body read as UTF-8 loses most of its non-ASCII characters (CJK is ~2 bytes
  // per character), so the improvement is large. But counting replacement characters alone is not
  // enough: GB18030 pairs a high byte with the *next* byte, so a Latin-1 word ("Président")
  // decodes to CJK that swallows the following letter — two "errors" for the price of zero U+FFFD.
  // That made `0 * 2 < 1` true and handed back "Pr閟ident de la soci閠", which is strictly worse
  // than the one replacement character lenient UTF-8 produces.
  //
  // So a GB18030 reading is refused when its CJK characters are *glued* into Latin words: a
  // genuine Chinese body has its CJK in runs, not one character spliced between ASCII letters.
  //
  // The comparison is `>` rather than `>=` because the `>=` form also rejected GB18030 when
  // `lenientBad` was 0 — and a body reaching this line with no replacement characters under
  // lenient UTF-8 is exactly the ambiguous one the profile above routes here (a GBK title built
  // from the 8% of characters that pair into valid UTF-8). `0 * 2 >= 0` is true, so GB18030 was
  // excluded before `gluedCjkRatio` ever ran; that function is the one that can actually tell
  // "Сѧͬѧ" (GBK read as UTF-8, CJK-free, so the GB18030 reading is the right one) from
  // "Pr閟ident" (Latin-1 text GB18030 happened to pair, CJK glued into a word). A GB18030 reading
  // that is strictly *dirtier* than lenient UTF-8 still loses, which is the case the old
  // comparison was written for.
  if (gbBad > lenientBad) return lenient;
  return gluedCjkRatio(gbText) >= 0.5 ? lenient : gbText;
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
 * Count valid multi-byte UTF-8 sequences and invalid ones in one forward scan.
 *
 * This is the byte-level half of "is a body that failed strict UTF-8 *UTF-8 with damage*, or a
 * different encoding altogether". The decoder cannot answer that: it rejects the document at the
 * first bad byte and says nothing about the other 99.99%. Counting sequences (not bytes) is what
 * makes the comparison meaningful, and the scan consumes each byte once, so it is linear.
 *
 * `invalid` counts bytes that cannot start a valid sequence (`0x80`–`0xC1`, `0xF5`–`0xFF` and a
 * lone continuation byte) plus valid leads whose continuations do not follow the UTF-8 ranges —
 * including an over-long form, a surrogate, and a sequence truncated by the end of the body, which
 * is exactly the shape a cut download takes. A byte that failed as a continuation is re-examined
 * as a possible lead, so one stray byte costs one error instead of derailing the rest of the scan.
 *
 * ASCII bytes (and NUL) are neither valid nor invalid here: they mean the same thing in every
 * encoding this module considers.
 *
 * `multibyteCjk` counts the valid sequences that are three bytes or longer. That is the
 * positive evidence for "these bytes really are UTF-8 CJK": CJK lives at U+0800 and above, which
 * only a three-byte sequence can encode, while a two-byte sequence stops at U+07FF. A GBK pair
 * has exactly one trail byte, so it can satisfy a two-byte sequence but not a three-byte one —
 * which is what lets the caller separate a GBK title made of the 8% of characters that pair
 * into valid UTF-8 from a damaged UTF-8 body.
 *
 * @param {Uint8Array} bytes
 * @returns {{valid: number, invalid: number, multibyteCjk: number}} sequence counts
 */
function utf8ByteProfile(bytes) {
  let valid = 0;
  let invalid = 0;
  let multibyteCjk = 0;
  const length = bytes.byteLength;
  let i = 0;
  while (i < length) {
    const lead = bytes[i];
    if (lead < 0x80) {
      i += 1;
      continue;
    }
    // Sequence length, plus the tighter range the first continuation must obey: 0xE0/0xF0
    // exclude over-long forms, 0xED excludes UTF-16 surrogates and 0xF4 stops at U+10FFFF.
    let need;
    let low = 0x80;
    let high = 0xbf;
    if (lead >= 0xc2 && lead <= 0xdf) {
      need = 1;
    } else if (lead >= 0xe0 && lead <= 0xef) {
      need = 2;
      if (lead === 0xe0) low = 0xa0;
      else if (lead === 0xed) high = 0x9f;
    } else if (lead >= 0xf0 && lead <= 0xf4) {
      need = 3;
      if (lead === 0xf0) low = 0x90;
      else if (lead === 0xf4) high = 0x8f;
    } else {
      invalid += 1;
      i += 1;
      continue;
    }
    let complete = true;
    for (let k = 1; k <= need; k += 1) {
      const next = i + k < length ? bytes[i + k] : -1;
      const min = k === 1 ? low : 0x80;
      const max = k === 1 ? high : 0xbf;
      if (next < min || next > max) {
        complete = false;
        break;
      }
    }
    if (complete) {
      valid += 1;
      if (need >= 2) multibyteCjk += 1;
      i += need + 1;
    } else {
      invalid += 1;
      i += 1;
    }
  }
  return { valid, invalid, multibyteCjk };
}

/**
 * Canonical `TextDecoder` names of the multi-byte CJK encodings a feed plausibly declares.
 *
 * Canonical, not as written: `gb2312`, `GBK` and `x-gbk` all canonicalise to `gbk`, and `sjis` to
 * `shift_jis`, so the test has to run on `new TextDecoder(label).encoding` rather than on the
 * spelling a server happened to use.
 */
const MULTIBYTE_LABELS = new Set([
  'gbk', 'gb18030', 'big5', 'shift_jis', 'euc-kr', 'euc-jp', 'iso-2022-jp',
]);

/**
 * Lenient reading of `bytes` through a declared *multi-byte* label, with its U+FFFD count.
 *
 * `null` when nothing was declared, when the label is not one of the multi-byte CJK encodings, or
 * when the runtime does not know it. Only those labels are trusted against the GB18030 contest
 * (step 2 of `decodeResponseBytes`): a single-byte label decodes *anything* without a replacement
 * character, so it could never lose that comparison on merit.
 *
 * @param {Uint8Array} bytes
 * @param {string} charset the declared label, as written
 * @returns {{text: string, bad: number}|null}
 */
function declaredMultibyteReading(bytes, charset) {
  if (!charset) return null;
  let encoding;
  try {
    encoding = new TextDecoder(charset).encoding;
  } catch (_) {
    return null;
  }
  if (!MULTIBYTE_LABELS.has(encoding)) return null;
  let text;
  try {
    text = new TextDecoder(encoding).decode(bytes);
  } catch (_) {
    return null;
  }
  return { text, bad: countReplacementChars(text) };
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

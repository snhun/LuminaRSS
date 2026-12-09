/**
 * Minimal DOM/browser shim used to execute the reader bundle in Node.
 * Not a full DOM: only the APIs reader.js/popup.js actually touch.
 */

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

/**
 * Elements the HTML tokenizer fills with *text* rather than markup.
 *
 * `<script>`, `<style>`, `<textarea>`, `<title>`, `<xmp>`, `<iframe>`, `<noembed>` and
 * `<noframes>` are raw-text / RCDATA: everything up to the matching close tag is one text node, so
 * a `<b>` inside one is *not* an element and a `</div>` inside one closes nothing. Parsing that
 * content as markup (what this shim used to do) invented nodes a browser never creates — and for a
 * sanitizer test that is the one direction that matters: content the reader's DOM pass would have
 * deleted showed up as mounted children. `<plaintext>` is the same family with no close tag at all:
 * it runs to the end of the input.
 *
 * `<noscript>` is deliberately *not* here. Its content is raw text only when scripting is enabled;
 * every document this shim builds comes from `DOMParser` or `document`, where a browser has
 * scripting disabled and parses `<noscript>` content as ordinary markup.
 */
const RAW_TEXT_TAGS = new Set([
  'script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes',
]);

/** One close-tag matcher per raw-text element name (the names are literals from this module). */
const RAW_TEXT_CLOSE_RES = new Map();

function rawTextCloseRe(name) {
  let re = RAW_TEXT_CLOSE_RES.get(name);
  if (!re) {
    // `[\s/>]` after the name, like the sanitizer: `</script >` and `</script/>` both close it.
    re = new RegExp(`</${name}(?=[\\s/>])`, 'gi');
    RAW_TEXT_CLOSE_RES.set(name, re);
  }
  return re;
}

export const NODE = { ELEMENT_NODE: 1, TEXT_NODE: 3, COMMENT_NODE: 8, DOCUMENT_FRAGMENT_NODE: 11 };

function kebabToCamel(name) {
  return name.replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
}

function camelToKebab(name) {
  return name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

class ClassList {
  constructor(el) { this.el = el; }

  _list() {
    return (this.el.getAttribute('class') || '').split(/\s+/).filter(Boolean);
  }

  _write(list) {
    this.el.setAttribute('class', [...new Set(list)].join(' '));
  }

  add(...names) { const list = this._list(); for (const n of names) if (n) list.push(n); this._write(list); }
  remove(...names) { this._write(this._list().filter((c) => !names.includes(c))); }

  toggle(name, force) {
    const has = this.contains(name);
    const next = force === undefined ? !has : Boolean(force);
    if (next && !has) this.add(name);
    if (!next && has) this.remove(name);
    return next;
  }

  contains(name) { return this._list().includes(name); }
}

class Style {
  constructor() { this.props = new Map(); }
  setProperty(name, value) { this.props.set(name, value); }
  getPropertyValue(name) { return this.props.get(name) || ''; }
}

export class Element {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName).toUpperCase();
    this.nodeType = NODE.ELEMENT_NODE;
    this.ownerDocument = ownerDocument;
    this.childNodes = [];
    this.parentNode = null;
    // A real `element.attributes` is a NamedNodeMap of Attr objects (`{name, value}`), and it
    // is iterable. Keeping a bare Map here meant `Array.from(el.attributes)` yielded
    // `[name, value]` pairs, so `attr.name` was undefined and the reader's DOM scrubber threw
    // on the first element — the second sanitising pass was never actually exercised.
    const attrMap = new Map();
    this.attributes = {
      get size() { return attrMap.size; },
      has: (name) => attrMap.has(name),
      get: (name) => attrMap.get(name),
      set: (name, value) => attrMap.set(name, value),
      delete: (name) => attrMap.delete(name),
      keys: () => attrMap.keys(),
      values: () => attrMap.values(),
      entries: () => attrMap.entries(),
      forEach: (fn) => attrMap.forEach(fn),
      [Symbol.iterator]: () => [...attrMap.entries()]
        .map(([name, value]) => ({ name, value }))
        [Symbol.iterator](),
      item: (index) => [...attrMap.entries()].map(([name, value]) => ({ name, value }))[index] ?? null,
    };
    this.listeners = new Map();
    this.style = new Style();
    this.classList = new ClassList(this);
    this._text = '';
    this._value = undefined;
    this.checked = false;
    this.files = undefined;
    this.dataset = new Proxy({}, {
      get: (_t, key) => this.getAttribute(`data-${camelToKebab(String(key))}`) ?? undefined,
      set: (_t, key, value) => { this.setAttribute(`data-${camelToKebab(String(key))}`, String(value)); return true; },
      has: (_t, key) => this.attributes.has(`data-${camelToKebab(String(key))}`),
      deleteProperty: (_t, key) => { this.attributes.delete(`data-${camelToKebab(String(key))}`); return true; },
    });
  }

  // `disabled` is reflected to the attribute, as in a browser: `hasAttribute('disabled')`,
  // `:disabled` and `[disabled]` all have to agree with the property.
  get disabled() { return this.hasAttribute('disabled'); }
  set disabled(value) {
    if (value) this.setAttribute('disabled', '');
    else this.removeAttribute('disabled');
  }

  // Form-control value: an explicit assignment wins, otherwise the `value` attribute is what a
  // browser reports. The attribute fallback matters for `<option value="30">`, which the HTML
  // parser only records as an attribute — without it every option read back as '' and
  // `syncIntervalOptions()` kept appending a "custom" duplicate of the value it was looking at.
  get value() {
    return this._value !== undefined ? this._value : (this.getAttribute('value') ?? '');
  }

  set value(next) { this._value = String(next ?? ''); }

  get id() { return this.getAttribute('id') || ''; }
  set id(v) { this.setAttribute('id', v); }
  get className() { return this.getAttribute('class') || ''; }
  set className(v) { this.setAttribute('class', v); }
  get type() { return this.getAttribute('type') || ''; }
  set type(v) { this.setAttribute('type', v); }
  get title() { return this.getAttribute('title') || ''; }
  set title(v) { this.setAttribute('title', v); }
  get src() { return this.getAttribute('src') || ''; }
  set src(v) { this.setAttribute('src', v); }
  get href() { return this.getAttribute('href') || ''; }
  set href(v) { this.setAttribute('href', v); }
  get alt() { return this.getAttribute('alt') || ''; }
  set alt(v) { this.setAttribute('alt', v); }
  get loading() { return this.getAttribute('loading') || ''; }
  set loading(v) { this.setAttribute('loading', v); }
  get decoding() { return this.getAttribute('decoding') || ''; }
  set decoding(v) { this.setAttribute('decoding', v); }
  get referrerPolicy() { return this.getAttribute('referrerpolicy') || ''; }
  set referrerPolicy(v) { this.setAttribute('referrerpolicy', v); }
  get ariaExpanded() { return this.getAttribute('aria-expanded'); }

  // `hidden` reflects the attribute, exactly like the real DOM: a dialog declared as
  // `<div hidden>` is closed at boot, and `el.hidden = false` is what opens it.
  get hidden() { return this.hasAttribute('hidden'); }
  set hidden(value) {
    if (value) this.setAttribute('hidden', '');
    else this.removeAttribute('hidden');
  }

  // Tab order is an attribute in the real DOM; rule rows and popup items set it as a property.
  get tabIndex() {
    const raw = this.getAttribute('tabindex');
    return raw === null ? -1 : Number(raw);
  }
  set tabIndex(value) { this.setAttribute('tabindex', String(value)); }

  get firstChild() { return this.childNodes[0] || null; }
  get isContentEditable() { return false; }
  get options() { return this.childNodes.filter((n) => n.tagName === 'OPTION'); }
  get tag() { return this.tagName; }

  get textContent() {
    if (this.childNodes.length === 0) return this._text;
    return this._text + this.childNodes.map((c) => c.textContent).join('');
  }

  set textContent(value) {
    this._text = String(value ?? '');
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
  }

  setAttribute(name, value) { this.attributes.set(String(name).toLowerCase(), String(value)); }
  getAttribute(name) { return this.attributes.has(String(name).toLowerCase()) ? this.attributes.get(String(name).toLowerCase()) : null; }
  hasAttribute(name) { return this.attributes.has(String(name).toLowerCase()); }
  removeAttribute(name) { this.attributes.delete(String(name).toLowerCase()); }

  appendChild(node) {
    if (!node) return node;
    if (node.nodeType === NODE.DOCUMENT_FRAGMENT_NODE) {
      // Flatten the fragment's children into this node. A fragment appended *to* a fragment
      // used to recurse into this same branch and grow the array without bound ("Invalid array
      // length") — `mountSafeArticleHtml` does exactly that: it builds a fragment, then
      // `replaceChildren(frag)` appends it to another one.
      for (const child of [...node.childNodes]) {
        child.parentNode = this;
        this.childNodes.push(child);
      }
      node.childNodes.length = 0;
      return node;
    }
    // Appending a node that already has a parent *moves* it, exactly like the DOM: without
    // this, `while (parent.firstChild) frag.appendChild(parent.firstChild)` re-appended the
    // same node forever and grew the array until it threw.
    if (node.parentNode && node.parentNode !== this) {
      node.parentNode.removeChild(node);
    }
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }

  append(...nodes) { for (const n of nodes) this.appendChild(n); }
  prepend(...nodes) {
    for (const n of nodes.reverse()) {
      if (!n) continue;
      n.parentNode = this;
      this.childNodes.unshift(n);
    }
  }

  insertBefore(node, ref) {
    const idx = this.childNodes.indexOf(ref);
    node.parentNode = this;
    if (idx < 0) this.childNodes.push(node);
    else this.childNodes.splice(idx, 0, node);
    return node;
  }

  removeChild(node) {
    const idx = this.childNodes.indexOf(node);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    node.parentNode = null;
    return node;
  }

  remove() { this.parentNode?.removeChild(this); }

  replaceChildren(...nodes) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    this._text = '';
    this.append(...nodes);
  }

  // --- traversal ------------------------------------------------------
  *descendants() {
    for (const child of this.childNodes) {
      yield child;
      yield* child.descendants();
    }
  }

  matches(selector) { return matchesSimple(this, selector); }

  querySelectorAll(selector) {
    const groups = String(selector).split(',').map((s) => s.trim()).filter(Boolean);
    const out = [];
    for (const node of this.descendants()) {
      if (groups.some((g) => matchesComplex(node, g, this))) out.push(node);
    }
    return out;
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }

  closest(selector) {
    let node = this;
    while (node && node.nodeType === NODE.ELEMENT_NODE) {
      if (matchesSimple(node, selector)) return node;
      node = node.parentNode;
    }
    return null;
  }

  // --- events ---------------------------------------------------------
  addEventListener(type, handler, options) {
    const list = this.listeners.get(type) || [];
    list.push({ handler, options });
    this.listeners.set(type, list);
  }

  removeEventListener(type, handler) {
    const list = this.listeners.get(type) || [];
    this.listeners.set(type, list.filter((l) => l.handler !== handler));
  }

  dispatchEvent(event) {
    // `preventDefault` has to be observable.
    //
    // The shim used to install a no-op over whatever the caller passed and never expose
    // `defaultPrevented`, so deleting `e.preventDefault()` from a submit handler — which makes
    // the browser navigate away from the popup mid-request — could not fail a single test.
    const evt = {
      ...event,
      target: event.target || this,
      defaultPrevented: Boolean(event.defaultPrevented),
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
    };
    let node = this;
    const path = [];
    while (node) { path.push(node); node = node.parentNode; }
    for (const current of path) {
      const list = current.listeners.get(evt.type) || [];
      // Every listener sees the *same* event object (a browser does too), so a
      // `preventDefault()` inside a handler is visible to the caller — that is what
      // `dispatchEvent()` returns and what a test asserts. Spreading a copy per listener made
      // `defaultPrevented` a property of a throwaway object.
      evt.currentTarget = current;
      for (const { handler } of [...list]) handler.call(current, evt);
      if (evt.type === 'error') break;
    }
    return evt;
  }

  click() {
    // A disabled control dispatches no click in a real browser, and a submit button submits its
    // form. Both were silently absent here, so "the browser refuses the click" could only ever
    // be tested as "our own `if (btn.disabled) return` works".
    if (this.disabled) return;
    this.dispatchEvent({ type: 'click' });
    if (this.type === 'submit') {
      const form = this.closest?.('form');
      if (form) form.dispatchEvent({ type: 'submit', target: form });
    }
  }
  focus() { this.ownerDocument.activeElement = this; }
  blur() { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null; }
  scrollIntoView() {}
  setPointerCapture() {}
  releasePointerCapture() {}
  getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0 }; }
}

function parseSelectorPart(part) {
  // `*` (the universal selector) is supported as a tag name meaning "any element"; without it
  // `querySelectorAll('*')` parsed to a null tag and silently matched nothing, so a test could
  // not see the elements a pane actually contained.
  const m = String(part).match(/^(\*|[a-zA-Z][a-zA-Z0-9-]*)?((?:[.#][\w-]+|\[[^\]]+\])*)$/);
  if (!m) return null;
  const out = { tag: m[1] && m[1] !== '*' ? m[1].toUpperCase() : null, classes: [], id: null, attrs: [] };
  for (const token of m[2].match(/[.#][\w-]+|\[[^\]]+\]/g) || []) {
    if (token.startsWith('.')) out.classes.push(token.slice(1));
    else if (token.startsWith('#')) out.id = token.slice(1);
    else {
      // Supports [attr], [attr=value] and the [attr~=value] / [attr^=] / [attr$=] /
      // [attr*=] forms the code base actually uses.
      const attr = token.slice(1, -1).trim();
      const parsed = attr.match(/^([\w-]+)\s*(?:([~^$*|]?=)\s*(.*))?$/);
      if (!parsed) continue;
      out.attrs.push({
        name: parsed[1].toLowerCase(),
        op: parsed[2] || null,
        value: parsed[3] === undefined ? null : parsed[3].trim().replace(/^["']|["']$/g, ''),
      });
    }
  }
  return out;
}

function matchesSimple(el, selector) {
  const part = parseSelectorPart(selector);
  if (!part || el.nodeType !== NODE.ELEMENT_NODE) return false;
  if (part.tag && el.tagName !== part.tag) return false;
  if (part.id && el.id !== part.id) return false;
  if (part.classes.some((c) => !el.classList.contains(c))) return false;
  for (const attr of part.attrs) {
    if (!el.hasAttribute(attr.name)) return false;
    if (attr.value === null) continue;
    const actual = el.getAttribute(attr.name) || '';
    switch (attr.op) {
      case '~=':
        if (!actual.split(/\s+/).includes(attr.value)) return false;
        break;
      case '^=':
        if (!actual.startsWith(attr.value)) return false;
        break;
      case '$=':
        if (!actual.endsWith(attr.value)) return false;
        break;
      case '*=':
        if (!actual.includes(attr.value)) return false;
        break;
      default:
        if (actual !== attr.value) return false;
    }
  }
  return true;
}

function matchesComplex(el, selector, scope) {
  const parts = selector.trim().split(/\s+(?![^\[]*\])/);
  if (parts.length === 1) return matchesSimple(el, parts[0]);
  // Only simple descendant chains are needed by this code base.
  if (!matchesSimple(el, parts[parts.length - 1])) return false;
  let node = el.parentNode;
  let idx = parts.length - 2;
  while (node && idx >= 0) {
    if (node.nodeType === NODE.ELEMENT_NODE && matchesSimple(node, parts[idx])) idx -= 1;
    node = node.parentNode;
  }
  return idx < 0;
}

export class DocumentFragment extends Element {
  constructor(doc) { super('#fragment', doc); this.nodeType = NODE.DOCUMENT_FRAGMENT_NODE; }
}

export function createDocument(htmlString, url = 'chrome-extension://test/reader.html') {
  const doc = {
    nodeType: 9,
    activeElement: null,
    visibilityState: 'visible',
    title: '',
    documentElement: null,
    body: null,
    listeners: new Map(),
    url,
  };

  const byId = new Map();

  doc.createElement = (tag) => new Element(tag, doc);
  doc.createElementNS = (_ns, tag) => new Element(tag, doc);
  doc.createDocumentFragment = () => new DocumentFragment(doc);
  doc.createTextNode = (text) => {
    const node = new Element('#text', doc);
    node.nodeType = NODE.TEXT_NODE;
    node._text = String(text);
    return node;
  };
  doc.getElementById = (id) => byId.get(id) || null;
  doc.querySelectorAll = (sel) => doc.documentElement.querySelectorAll(sel);
  doc.querySelector = (sel) => doc.documentElement.querySelector(sel);
  doc.adoptNode = (node) => node;
  doc.addEventListener = (type, handler) => {
    const list = doc.listeners.get(type) || [];
    list.push(handler);
    doc.listeners.set(type, list);
  };
  doc.removeEventListener = () => {};
  doc.dispatchEvent = (event) => {
    const evt = { ...event, preventDefault() {}, stopPropagation() {} };
    for (const handler of [...(doc.listeners.get(evt.type) || [])]) handler.call(doc, evt);
    return true;
  };

  // --- tiny HTML parser ----------------------------------------------
  const root = new Element('html', doc);
  doc.documentElement = root;
  const stack = [root];
  const tagRe = /<!--[\s\S]*?-->|<!DOCTYPE[^>]*>|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/gi;
  let match;
  // Text between tags. Without this every element's `textContent` was empty, so assertions
  // about what a pane actually says ("the body text is mounted", "text after a raw-text tag
  // survives") could only ever compare against "".
  let textCursor = 0;
  const appendText = (raw, parent = stack[stack.length - 1]) => {
    if (!raw) return;
    parent.appendChild(doc.createTextNode(raw));
  };

  /**
   * Read a start tag's attributes onto `el`, keeping the **first** value of a duplicated name.
   *
   * That is what a browser does (the later copies are parse errors and are dropped), and the shim
   * had it backwards: last-wins. The difference is not academic — it is the exact rule the
   * sanitizer's link policy now depends on. `<a href="https://evil.test/x" href="#f">` is an
   * off-site link to a browser, and a shim that reports `#f` would let a test "prove" the safe
   * behaviour of a tag whose real first attribute is the dangerous one.
   */
  const readAttributes = (text, el) => {
    const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    let attr;
    while ((attr = attrRe.exec(text)) !== null) {
      const name = attr[1].toLowerCase();
      if (el.hasAttribute(name)) continue;
      el.setAttribute(name, attr[2] ?? attr[3] ?? attr[4] ?? '');
    }
    return el;
  };

  /**
   * Index of the close tag that ends a raw-text element's content, or the end of the input.
   *
   * An unclosed `<script>` runs to EOF (a browser's tokenizer has no other way to end it), and
   * `<plaintext>` has no close tag at all. The "no close tag at or after P" memo is the same trick
   * the sanitizer uses: without it, a document with many unclosed raw-text tags rescans the tail
   * once per tag.
   */
  const rawTextMiss = new Map();
  const findRawTextClose = (name, from) => {
    if (name === 'plaintext') return htmlString.length;
    const missedAt = rawTextMiss.get(name);
    if (missedAt !== undefined && from >= missedAt) return htmlString.length;
    const re = rawTextCloseRe(name);
    re.lastIndex = from;
    const found = re.exec(htmlString);
    if (!found) {
      rawTextMiss.set(name, from);
      return htmlString.length;
    }
    return found.index;
  };

  while ((match = tagRe.exec(htmlString)) !== null) {
    appendText(htmlString.slice(textCursor, match.index));
    textCursor = match.index + match[0].length;
    if (!match[2]) continue; // comments / doctype
    const isClose = match[1] === '/';
    const tag = match[2].toLowerCase();
    if (isClose) {
      // `</body>` / `</html>` close nothing in a browser: the tree keeps its single html and body
      // elements and content after them is still inserted into the body. Popping here (what the
      // shim did) moved that content *out* of the element the reader adopts, i.e. silently dropped
      // it — `<p>before</p></body><p>after</p>` mounted "before" only.
      if (tag === 'body' || tag === 'html') continue;
      // Pop to the matching element if present.
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tagName === tag.toUpperCase()) { stack.length = i; break; }
      }
      continue;
    }
    // A repeated `<html>` / `<body>` start tag merges its attributes into the element that already
    // exists and creates nothing: a document has exactly one of each. The shim nested a second
    // body, and since `doc.body` then pointed at *that* one, `mountSafeArticleHtml` — which adopts
    // the body's children — mounted `<p>after</p>` alone for
    // `<p>before</p><body class="wrap"><p>after</p>`, dropping the text before it.
    if (tag === 'html' || tag === 'body') {
      const existing = tag === 'html' ? root : doc.body;
      if (existing) {
        readAttributes(match[3] || '', existing);
        if (existing.id) byId.set(existing.id, existing);
        continue;
      }
    }
    const el = readAttributes(match[3] || '', new Element(tag, doc));
    stack[stack.length - 1].appendChild(el);
    if (el.id) byId.set(el.id, el);
    // Raw text: content is one text node up to the matching close tag, and the element is closed by
    // it — not pushed, so the `</script>` token found next is a no-op on the stack. The self-closing
    // slash does not make it empty: a browser ignores it on a non-void HTML element and still reads
    // the content as text until the close tag (or EOF).
    if (RAW_TEXT_TAGS.has(tag) || tag === 'plaintext') {
      const close = findRawTextClose(tag, textCursor);
      appendText(htmlString.slice(textCursor, close), el);
      textCursor = close;
      tagRe.lastIndex = close;
      continue;
    }
    if (!VOID_TAGS.has(tag) && !match[4]) stack.push(el);
    if (tag === 'body') doc.body = el;
  }
  // Trailing text after the last tag.
  appendText(htmlString.slice(textCursor));

  if (!doc.body) doc.body = doc.querySelector('body') || root;
  // A real document exposes both of these, and code depends on them: `popup.js` sets
  // `document.title`, and `browser-api.js` resolves discovered feed hrefs against
  // `document.baseURI`. Leaving them empty meant a test had to inject the values by hand, so the
  // popup's own `<title>` and any base-URI regression were invisible.
  const titleEl = doc.querySelector('title');
  if (titleEl && !doc.title) doc.title = titleEl.textContent.trim();
  const baseEl = doc.querySelector('base[href]');
  doc.baseURI = baseEl ? new URL(baseEl.getAttribute('href'), url).href : url;
  return doc;
}

/** Build the globals a browser page would provide. */
export function installGlobals({ html, url, windowExtras = {} }) {
  const doc = createDocument(html, url);
  const win = {
    innerWidth: 1440,
    location: { search: url.includes('?') ? `?${url.split('?')[1]}` : '', href: url },
    addEventListener(type, handler) { doc.addEventListener(type, handler); },
    removeEventListener() {},
    requestAnimationFrame(cb) { setTimeout(cb, 0); return 1; },
    cancelAnimationFrame() {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    open: () => null,
    confirm: () => true,
    close() {},
    ...windowExtras,
  };

  globalThis.window = win;
  globalThis.document = doc;
  // Browsers expose these as globals, not just as window members.
  globalThis.requestAnimationFrame = win.requestAnimationFrame;
  globalThis.cancelAnimationFrame = win.cancelAnimationFrame;
  globalThis.location = win.location;
  globalThis.Node = NODE;
  globalThis.CSS = { escape: (s) => String(s).replace(/[^\w-]/g, (c) => `\\${c}`) };
  globalThis.DOMParser = class {
    /**
     * Parse `html` into a detached document.
     *
     * This used to return an empty body, which quietly made every assertion about mounted
     * article HTML meaningless: `mountSafeArticleHtml` ran `scrubDomSubtree` over nothing and
     * the reading pane stayed blank, so the reader's second sanitising pass (and the body
     * cache) were never exercised. The shim already has an HTML parser for the page itself;
     * reusing it is what makes those paths testable.
     */
    parseFromString(html) {
      return createDocument(`<html><body>${String(html ?? '')}</body></html>`);
    }
  };
  globalThis.HTMLImageElement = class {};
  try {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText: async () => {} } },
    });
  } catch (_) {
    // Node exposes a read-only navigator; clipboard access is not exercised here.
  }
  return { doc, win };
}

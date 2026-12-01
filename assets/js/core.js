/* ==========================================================================
   KAALVOET KAOS MERCH — shared core
   Cart state, formatting, product loading, placeholder art, toasts.
   Loaded on every page. Depends on config.js.
   ========================================================================== */

(function () {
  'use strict';

  const CFG = window.KK_CONFIG;
  const CART_KEY = 'kk_cart_v1';
  const BUYER_KEY = 'kk_buyer_v1';

  /* --- Utilities --------------------------------------------------------- */

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));

  const esc = (s) =>
    String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  const money = (n) =>
    CFG.shop.currencySymbol + Number(n || 0).toLocaleString('en-ZA', {
      minimumFractionDigits: 0, maximumFractionDigits: 2,
    });

  const debounce = (fn, ms) => {
    let t;
    return function () {
      const args = arguments, self = this;
      clearTimeout(t);
      t = setTimeout(() => fn.apply(self, args), ms || 200);
    };
  };

  /** Deterministic 0..1 pseudo-random from a string seed. */
  function seeded(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return function () {
      h += 0x6d2b79f5;
      let t = h;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /* --- Storage (safe against private mode / blocked storage) ------------- */

  const store = {
    get(key, fallback) {
      try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch (e) { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem(key, JSON.stringify(value)); return true; }
      catch (e) { return false; }
    },
    del(key) {
      try { localStorage.removeItem(key); } catch (e) { /* ignore */ }
    },
  };

  /* --- Placeholder disc art ---------------------------------------------
     Any product with no photo gets a generated, brand-consistent graphic
     rather than a grey box. Deterministic per SKU, so it never flickers.  */

  function discArt(product) {
    const c1 = (product.colors && product.colors[0]) || '#ff4d2e';
    const c2 = (product.colors && product.colors[1]) || '#13161b';
    const rand = seeded(product.sku || product.id || product.name || 'kk');
    const rot = Math.floor(rand() * 360);
    const rings = 3 + Math.floor(rand() * 3);
    const isFlat = product.category !== 'discs';

    let inner = '';
    if (isFlat) {
      // Apparel / accessories: bold diagonal stripe field.
      const bars = 5 + Math.floor(rand() * 4);
      for (let i = 0; i < bars; i++) {
        const y = (i / bars) * 560 - 120;
        inner += `<rect x="-120" y="${y.toFixed(1)}" width="740" height="${(14 + rand() * 26).toFixed(1)}" fill="${c1}" opacity="${(0.12 + rand() * 0.3).toFixed(2)}"/>`;
      }
      inner = `<g transform="rotate(-24 200 200)">${inner}</g>`;
      inner += `<circle cx="200" cy="200" r="74" fill="none" stroke="${c1}" stroke-width="8" opacity=".85"/>`;
      inner += `<circle cx="200" cy="200" r="24" fill="${c1}"/>`;
    } else {
      // Discs: concentric flight rings with a rim highlight.
      inner += `<circle cx="200" cy="200" r="168" fill="${c1}"/>`;
      inner += `<circle cx="200" cy="200" r="168" fill="none" stroke="rgba(0,0,0,.30)" stroke-width="14"/>`;
      for (let i = 0; i < rings; i++) {
        const r = 142 - i * (20 + rand() * 16);
        if (r < 26) break;
        inner += `<circle cx="200" cy="200" r="${r.toFixed(1)}" fill="none" stroke="rgba(0,0,0,${(0.10 + rand() * 0.14).toFixed(2)})" stroke-width="${(3 + rand() * 7).toFixed(1)}"/>`;
      }
      inner += `<circle cx="200" cy="200" r="52" fill="rgba(0,0,0,.22)"/>`;
      inner += `<path d="M200 46 A154 154 0 0 1 340 152" fill="none" stroke="rgba(255,255,255,.34)" stroke-width="12" stroke-linecap="round"/>`;
      inner = `<g transform="rotate(${rot} 200 200)">${inner}</g>`;
      // Stamp text stays upright.
      inner += `<text x="200" y="207" text-anchor="middle" font-family="Anton, Impact, sans-serif" font-size="34" letter-spacing="3" fill="rgba(255,255,255,.82)">KK</text>`;
    }

    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400" width="400" height="400" role="img" aria-label="${esc(product.name)}">` +
      `<rect width="400" height="400" fill="${c2}"/>` +
      inner +
      `</svg>`;

    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  /**
   * Photo filenames never change -- KK-D01-1.jpg stays KK-D01-1.jpg when its
   * contents are replaced -- so browsers and the CDN happily serve the old
   * picture forever. Tagging the URL with the catalogue's save timestamp
   * makes an updated photo a new URL, so everyone sees it straight away.
   */
  function versioned(src) {
    if (!_version) return src;
    if (/^(data:|blob:|https?:)/.test(src)) return src;
    return src + (src.indexOf('?') > -1 ? '&' : '?') + 'v=' + encodeURIComponent(_version);
  }

  /** Resolve the image to show for a product (real photo wins, art fallback). */
  function imageFor(product, index) {
    const imgs = product.images || [];
    const i = index || 0;
    if (imgs.length && imgs[i]) return versioned(imgs[i]);
    if (imgs.length) return versioned(imgs[0]);
    return discArt(product);
  }

  function hasPhoto(product) {
    return !!(product.images && product.images.length);
  }

  /* --- Product loading --------------------------------------------------- */

  let _catalogue = null;
  let _version = '';        // bumped every save; busts image caches

  async function loadProducts() {
    if (_catalogue) return _catalogue;
    const res = await fetch(CFG.shop.productsUrl, { cache: 'no-cache' });
    if (!res.ok) throw new Error('Could not load ' + CFG.shop.productsUrl + ' (' + res.status + ')');
    const data = await res.json();
    _version = (data && data.updated) || '';
    _catalogue = Array.isArray(data) ? data : (data.products || []);
    // Normalise a few fields so the rest of the app can trust them.
    _catalogue.forEach((p) => {
      p.price = Number(p.price) || 0;
      p.stock = p.stock == null ? 1 : Number(p.stock);
      p.images = p.images || [];
      p.tags = p.tags || [];
      // What products.json says we started with, before anyone claimed any.
      p.baseStock = p.stock;
      p.claimed = 0;
      // Booking queue: who has their name on it, and how many have sold.
      p.line = [];
      p.soldQty = 0;
    });

    // Last known queue, so returning visitors see bookings immediately
    // instead of waiting on the endpoint.
    const cached = store.get(QUEUE_KEY, null);
    if (cached && cached.queue && Date.now() - cached.at < QUEUE_CACHE_MS) applyQueue(cached.queue);

    // Deliberately not awaited. The shop draws from products.json straight
    // away and the live claim counts fold in when they arrive, which is
    // typically a few seconds later. Blocking the first paint on a slow
    // endpoint would leave buyers looking at nothing.
    fetchClaims().then((claims) => {
      if (!claims) return;
      if (applyClaims(claims)) {
        document.dispatchEvent(new CustomEvent('stock:change', { detail: claims }));
      }
    });

    fetchQueue().then((queue) => {
      if (!queue) return;
      const first = !_queueFresh;
      _queueFresh = true;
      if (applyQueue(queue) || first) {
        document.dispatchEvent(new CustomEvent('stock:change', { detail: { queue: queue } }));
      }
    });

    return _catalogue;
  }

  /** Stock left to sell = starting stock - live claims - sold off the queue. */
  function recompute(p) {
    const base = p.baseStock == null ? p.stock : p.baseStock;
    p.stock = Math.max(0, base - (p.claimed || 0) - (p.soldQty || 0));
  }

  /* --- Live stock --------------------------------------------------------
     The shop is static, so products.json only knows the starting stock. The
     order endpoint keeps the running claim count. We fold the two together
     on load; if the endpoint is missing, slow or broken we simply show the
     products.json stock rather than blocking the page.                    */

  function stockEndpoint() {
    if (CFG.orders.liveStock === false) return '';
    return CFG.orders.stockUrl || CFG.orders.endpointUrl || '';
  }

  async function fetchClaims() {
    const url = stockEndpoint();
    if (!url) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CFG.orders.stockTimeoutMs || 4000);

    try {
      const sep = url.indexOf('?') > -1 ? '&' : '?';
      const res = await fetch(url + sep + 'stock=1&t=' + Date.now(), {
        signal: controller.signal,
        cache: 'no-store',
        redirect: 'follow',
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      return data && data.claimed ? data.claimed : null;
    } catch (err) {
      // Not fatal: the shop still works, it just cannot see other people's claims.
      console.warn('[KK] live stock unavailable, using products.json:', err.message);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Subtract claimed quantities from the starting stock. Returns how many
      products changed, so callers can re-render only when it matters. */
  function applyClaims(claims) {
    if (!claims || !_catalogue) return 0;
    let changed = 0;

    _catalogue.forEach((p) => {
      const claimed = Number(claims[p.sku]) || 0;
      const before = p.stock;
      const was = p.claimed;
      p.claimed = claimed;
      recompute(p);
      if (was !== claimed || p.stock !== before) changed++;
    });

    return changed;
  }

  /* --- Booking queue -----------------------------------------------------
     Everyone can see who has booked each disc and who is next in line. The
     order endpoint keeps the list (the Queue tab in the orders sheet) and
     hands out first name + surname initial only.                          */

  const QUEUE_KEY = 'kk_queue_v1';
  const QUEUE_CACHE_MS = 12 * 3600 * 1000;
  let _queueFresh = false;      // true once this page load has heard from the endpoint
  let _queueKnown = false;      // true once any queue (fresh or cached) is applied

  function queueEndpoint() {
    if (CFG.orders.showQueue === false) return '';
    return CFG.orders.endpointUrl || '';
  }

  async function fetchQueue() {
    const url = queueEndpoint();
    if (!url) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CFG.orders.stockTimeoutMs || 15000);

    try {
      // stock=1 as well: the current receiver answers ?queue with names, an
      // older one ignores it and answers ?stock with bare counts instead.
      const sep = url.indexOf('?') > -1 ? '&' : '?';
      const res = await fetch(url + sep + 'queue=1&stock=1&t=' + Date.now(), {
        signal: controller.signal,
        cache: 'no-store',
        redirect: 'follow',
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      let queue = null;
      if (data && data.queue && typeof data.queue === 'object') queue = data.queue;
      else if (data && data.claimed && typeof data.claimed === 'object') queue = claimsToQueue(data.claimed);
      if (!queue) return null;
      saveQueue(queue);
      return queue;
    } catch (err) {
      console.warn('[KK] booking queue unavailable:', err.message);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function saveQueue(queue) {
    store.set(QUEUE_KEY, { at: Date.now(), queue: queue });
  }

  /**
   * An older Apps Script only keeps a count per SKU. Turn that into a line
   * of anonymous bookings, so the shop can still say "Booked · 2 people"
   * until the script is updated and real names come through.
   */
  function claimsToQueue(claims) {
    const out = {};
    Object.keys(claims || {}).forEach((sku) => {
      const n = Math.min(50, Math.max(0, Math.floor(Number(claims[sku]) || 0)));
      if (!n) return;
      const line = [];
      for (let i = 0; i < n; i++) line.push({ name: '', qty: 1 });
      out[sku] = { sold: 0, line: line };
    });
    return out;
  }

  /** Fold { SKU: { sold, line: [{ name, qty }] } } into the catalogue. */
  function applyQueue(queue) {
    if (!queue || !_catalogue) return 0;
    _queueKnown = true;
    let changed = 0;

    _catalogue.forEach((p) => {
      const q = Object.prototype.hasOwnProperty.call(queue, p.sku) ? queue[p.sku] : null;
      const line = q && Array.isArray(q.line)
        ? q.line.map((x) => ({
            name: String((x && x.name) || '').slice(0, 30),   // '' = name not known
            qty: Math.max(1, Math.floor(Number(x && x.qty) || 1)),
          }))
        : [];
      const sold = Math.max(0, Math.floor(Number(q && q.sold) || 0));

      const before = JSON.stringify([p.line, p.soldQty, p.stock]);
      p.line = line;
      p.soldQty = sold;
      recompute(p);
      if (JSON.stringify([p.line, p.soldQty, p.stock]) !== before) changed++;
    });

    return changed;
  }

  /**
   * Where a product's queue stands.
   *   holders  -- entries that get one (their place fits within stock left)
   *   waiting  -- entries in line behind them
   *   nextPlace / nextBooked -- what happens to the next person who books
   */
  function queueOf(p) {
    const line = p.line || [];
    const holders = [];
    const waiting = [];
    let taken = 0;
    line.forEach((x) => {
      const entry = { name: x.name, qty: x.qty, place: taken + 1 };
      if (taken < p.stock) holders.push(entry); else waiting.push(entry);
      taken += x.qty;
    });
    return {
      known: _queueKnown,
      anonymous: line.length > 0 && line.every((x) => !x.name),
      line: line,
      holders: holders,
      waiting: waiting,
      taken: taken,
      free: Math.max(0, p.stock - taken),
      nextPlace: taken + 1,
      nextBooked: taken < p.stock,
    };
  }

  /** 1 -> "1st", 2 -> "2nd", 11 -> "11th" */
  function ordinal(n) {
    const s = ['th', 'st', 'nd', 'rd'];
    const v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  }

  /** Re-read live stock on demand — used right before an order is submitted. */
  async function refreshStock() {
    const claims = await fetchClaims();
    if (!claims) return { checked: false, changed: 0 };
    return { checked: true, changed: applyClaims(claims), claims: claims };
  }

  function findProduct(id) {
    return (_catalogue || []).find((p) => p.id === id);
  }

  /* --- Cart -------------------------------------------------------------- */
  /* A cart line is { id, qty, variant }. Product data is looked up live so
     price/stock edits in products.json always win over a stale cart.       */

  const cart = {
    items: store.get(CART_KEY, []),

    _save() {
      store.set(CART_KEY, this.items);
      document.dispatchEvent(new CustomEvent('cart:change', { detail: this.items }));
    },

    lineKey(id, variant) { return id + '::' + (variant || ''); },

    add(id, qty, variant) {
      qty = qty || 1;
      const key = this.lineKey(id, variant);
      const existing = this.items.find((l) => this.lineKey(l.id, l.variant) === key);
      const product = findProduct(id);
      const max = product ? product.stock : 99;

      if (existing) {
        existing.qty = Math.min(existing.qty + qty, max);
      } else {
        this.items.push({ id: id, qty: Math.min(qty, max), variant: variant || null });
      }
      this._save();
    },

    setQty(id, variant, qty) {
      const key = this.lineKey(id, variant);
      const line = this.items.find((l) => this.lineKey(l.id, l.variant) === key);
      if (!line) return;
      const product = findProduct(id);
      const max = product ? product.stock : 99;
      line.qty = Math.max(0, Math.min(qty, max));
      if (line.qty === 0) this.remove(id, variant);
      else this._save();
    },

    remove(id, variant) {
      const key = this.lineKey(id, variant);
      this.items = this.items.filter((l) => this.lineKey(l.id, l.variant) !== key);
      this._save();
    },

    clear() { this.items = []; this._save(); },

    has(id, variant) {
      const key = this.lineKey(id, variant);
      return this.items.some((l) => this.lineKey(l.id, l.variant) === key);
    },

    qtyOf(id) {
      return this.items.filter((l) => l.id === id).reduce((n, l) => n + l.qty, 0);
    },

    count() { return this.items.reduce((n, l) => n + l.qty, 0); },

    /** Cart lines joined to live product data. Drops items that vanished. */
    detailed() {
      return this.items
        .map((line) => {
          const p = findProduct(line.id);
          if (!p) return null;
          return {
            line: line,
            product: p,
            qty: line.qty,
            variant: line.variant,
            subtotal: p.price * line.qty,
          };
        })
        .filter(Boolean);
    },

    subtotal() { return this.detailed().reduce((n, d) => n + d.subtotal, 0); },

    /** Remove lines whose product disappeared or went out of stock. */
    reconcile() {
      const before = this.items.length;
      this.items = this.items.filter((line) => {
        const p = findProduct(line.id);
        if (!p || p.stock <= 0) return false;
        if (line.qty > p.stock) line.qty = p.stock;
        return true;
      });
      if (this.items.length !== before) this._save();
      return before - this.items.length;
    },
  };

  /* --- Buyer details (remembered between orders) ------------------------- */

  const buyer = {
    get() { return store.get(BUYER_KEY, {}); },
    save(data) { store.set(BUYER_KEY, data); },
    clear() { store.del(BUYER_KEY); },
  };

  /* --- Order reference ---------------------------------------------------- */

  function orderRef() {
    const d = new Date();
    const stamp =
      String(d.getFullYear()).slice(2) +
      String(d.getMonth() + 1).padStart(2, '0') +
      String(d.getDate()).padStart(2, '0');
    let tail = '';
    const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    for (let i = 0; i < 4; i++) tail += alphabet[Math.floor(Math.random() * alphabet.length)];
    return (CFG.orders.orderPrefix || 'KK') + '-' + stamp + '-' + tail;
  }

  /* --- Toasts ------------------------------------------------------------ */

  let toastHost = null;
  function toast(message, kind) {
    if (!toastHost) {
      toastHost = document.createElement('div');
      toastHost.className = 'toasts';
      toastHost.setAttribute('role', 'status');
      toastHost.setAttribute('aria-live', 'polite');
      document.body.appendChild(toastHost);
    }
    const el = document.createElement('div');
    el.className = 'toast' + (kind ? ' toast--' + kind : '');
    el.textContent = message;
    el.style.pointerEvents = 'auto';
    toastHost.appendChild(el);
    setTimeout(() => {
      el.classList.add('is-out');
      setTimeout(() => el.remove(), 260);
    }, 2600);
  }

  /* --- Full-size photo viewer -------------------------------------------
     Opened from the shop's quick view and from the stock manager, so it
     lives here rather than in either page's script.                      */

  let lightboxEl = null;
  let lightboxRevoke = null;

  function buildLightbox() {
    const el = document.createElement('div');
    el.className = 'lightbox';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-label', 'Full size photo');
    el.innerHTML =
      '<div class="lightbox__bar">' +
        '<span data-lb-caption></span>' +
        '<button class="lightbox__close" data-lb-close type="button" aria-label="Close">' +
          '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
          'stroke-width="2.2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>' +
        '</button>' +
      '</div>' +
      '<div class="lightbox__stage" data-lb-stage><img alt="" data-lb-img></div>' +
      '<div class="lightbox__hint">Click the photo to zoom · Esc to close</div>';
    document.body.appendChild(el);

    const stage = el.querySelector('[data-lb-stage]');
    stage.addEventListener('click', (e) => {
      if (e.target.matches('[data-lb-img]')) { stage.classList.toggle('is-zoomed'); return; }
      closeLightbox();
    });
    el.querySelector('[data-lb-close]').addEventListener('click', closeLightbox);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && el.classList.contains('is-open')) {
        e.stopPropagation();
        closeLightbox();
      }
    }, true);
    return el;
  }

  /**
   * @param {string|Blob} source  URL, data URL, or a Blob to show at full size
   * @param {string} caption      shown top-left
   */
  function lightbox(source, caption) {
    if (!lightboxEl) lightboxEl = buildLightbox();

    const img = lightboxEl.querySelector('[data-lb-img]');
    const stage = lightboxEl.querySelector('[data-lb-stage]');
    stage.classList.remove('is-zoomed');

    if (lightboxRevoke) { URL.revokeObjectURL(lightboxRevoke); lightboxRevoke = null; }
    if (source instanceof Blob) {
      lightboxRevoke = URL.createObjectURL(source);
      img.src = lightboxRevoke;
    } else {
      img.src = source;
    }

    const cap = lightboxEl.querySelector('[data-lb-caption]');
    img.onload = () => {
      cap.innerHTML = (caption ? '<strong>' + esc(caption) + '</strong>' : '') +
        ' <span>' + img.naturalWidth + ' x ' + img.naturalHeight + '</span>';
    };
    cap.innerHTML = caption ? '<strong>' + esc(caption) + '</strong>' : '';

    lightboxEl.classList.add('is-open');
    document.body.classList.add('is-locked');
    lightboxEl.querySelector('[data-lb-close]').focus();
  }

  function closeLightbox() {
    if (!lightboxEl) return;
    lightboxEl.classList.remove('is-open');
    lightboxEl.querySelector('[data-lb-img]').src = '';
    if (lightboxRevoke) { URL.revokeObjectURL(lightboxRevoke); lightboxRevoke = null; }
    // The drawer or the editor may still be open underneath.
    if (!document.querySelector('.drawer.is-open, .modal.is-open')) {
      document.body.classList.remove('is-locked');
    }
  }

  /* --- Clipboard --------------------------------------------------------- */

  async function copy(text, okMessage) {
    try {
      await navigator.clipboard.writeText(text);
      toast(okMessage || 'Copied');
      return true;
    } catch (e) {
      // Fallback for non-secure contexts (e.g. plain http on a LAN IP).
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
      ta.remove();
      toast(ok ? (okMessage || 'Copied') : 'Could not copy — select it manually', ok ? '' : 'bad');
      return ok;
    }
  }

  /* --- Shared chrome (header cart button, footer, announcement) ---------- */

  function renderChrome() {
    // Announcement bar
    const ann = $('[data-announce]');
    if (ann) {
      if (CFG.shop.announcement) ann.textContent = CFG.shop.announcement;
      else ann.remove();
    }

    // Brand names
    $$('[data-brand-name]').forEach((el) => { el.textContent = CFG.brand.name; });
    $$('[data-shop-name]').forEach((el) => { el.textContent = CFG.brand.shopName; });
    $$('[data-tagline]').forEach((el) => { el.textContent = CFG.brand.tagline; });
    $$('[data-blurb]').forEach((el) => { el.textContent = CFG.brand.blurb; });
    $$('[data-domain]').forEach((el) => { el.textContent = CFG.brand.domain; });
    $$('[data-year]').forEach((el) => { el.textContent = new Date().getFullYear(); });
    $$('[data-contact-email]').forEach((el) => {
      el.textContent = CFG.contact.email;
      if (el.tagName === 'A') el.href = 'mailto:' + CFG.contact.email;
    });
    $$('[data-contact-wa]').forEach((el) => {
      el.textContent = CFG.contact.whatsappDisplay;
      if (el.tagName === 'A') el.href = 'https://wa.me/' + CFG.contact.whatsapp;
    });
    $$('[data-instagram]').forEach((el) => {
      if (CFG.brand.instagram) el.href = CFG.brand.instagram;
      else el.closest('li') ? el.closest('li').remove() : el.remove();
    });
    $$('[data-main-site]').forEach((el) => {
      if (CFG.brand.mainSite) el.href = CFG.brand.mainSite;
      else el.closest('li') ? el.closest('li').remove() : el.remove();
    });

    updateCartButton();
  }

  function updateCartButton(animate) {
    const n = cart.count();
    $$('[data-cart-count]').forEach((el) => {
      el.textContent = n;
      el.classList.toggle('is-empty', n === 0);
      if (animate && n > 0) {
        el.classList.remove('bump');
        void el.offsetWidth;
        el.classList.add('bump');
      }
    });
  }

  document.addEventListener('cart:change', () => updateCartButton(true));

  /* --- Public API -------------------------------------------------------- */

  window.KK = {
    CFG, $, $$, esc, money, debounce, seeded,
    store, cart, buyer,
    loadProducts, findProduct, imageFor, hasPhoto, discArt, versioned,
    fetchClaims, applyClaims, refreshStock, stockEndpoint,
    fetchQueue, applyQueue, saveQueue, claimsToQueue, queueOf, ordinal,
    orderRef, toast, copy, renderChrome, updateCartButton,
    lightbox, closeLightbox,
    get catalogue() { return _catalogue || []; },
    set catalogue(v) { _catalogue = v; },
  };
})();

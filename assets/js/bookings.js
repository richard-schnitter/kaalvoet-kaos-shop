/* ==========================================================================
   KAALVOET KAOS MERCH — bookings admin (bookings.html)
   See who booked each disc, mark discs sold, drop people from the line.
   Talks to the same Apps Script endpoint as the order page, with an admin
   PIN. Not linked from the shop.
   ========================================================================== */

(function () {
  'use strict';

  const { $, $$, esc, money, store, CFG } = window.KK;

  const PIN_KEY = 'kk_admin_pin';
  const OK_KEY = 'kk_admin_endpoint_ok';

  const state = {
    pin: '',
    rows: [],
    filter: 'booked',
    find: '',
    showDropped: {},
  };

  let catalogue = [];
  let bySku = {};

  /* --- Boot --------------------------------------------------------------- */

  /** The emailed link carries the PIN in the #fragment, which never reaches
      a server. Keep it on this device and wipe it from the address bar. */
  function pinFromHash() {
    const m = /[#&]pin=([A-Za-z0-9]+)/.exec(location.hash || '');
    if (!m) return '';
    store.set(PIN_KEY, m[1].toUpperCase());
    history.replaceState(null, '', location.pathname + location.search);
    return m[1].toUpperCase();
  }

  async function init() {
    pinFromHash();
    state.pin = store.get(PIN_KEY, '') || '';
    // Link opened while this page is already open in the tab.
    window.addEventListener('hashchange', () => {
      const pin = pinFromHash();
      if (pin && catalogue.length) unlock(pin);
    });

    bind();

    try {
      catalogue = await window.KK.loadProducts();
    } catch (err) {
      showLock('Could not load the products: ' + err.message, 'bad');
      return;
    }
    bySku = {};
    catalogue.forEach((p) => { bySku[p.sku] = p; });

    if (!CFG.orders.endpointUrl) {
      showLock('There is no order endpoint in config.js, so there are no bookings to show.', 'bad');
      return;
    }

    if (state.pin) unlock(state.pin);
    else showLock();
  }

  /* --- Endpoint ------------------------------------------------------------ */

  /** The old Apps Script would log an admin call as an empty ORDER, so never
      POST until the endpoint says it understands admin calls. */
  async function endpointSupportsAdmin() {
    if (store.get(OK_KEY, false)) return true;
    const url = CFG.orders.endpointUrl;
    const res = await fetch(url + (url.indexOf('?') > -1 ? '&' : '?') + 't=' + Date.now(), {
      cache: 'no-store', redirect: 'follow',
    });
    const data = await res.json();
    const ok = !!(data && Array.isArray(data.features) && data.features.indexOf('admin') > -1);
    if (ok) store.set(OK_KEY, true);
    return ok;
  }

  async function api(body) {
    if (!(await endpointSupportsAdmin())) {
      const e = new Error('OLD_SCRIPT');
      e.oldScript = true;
      throw e;
    }
    const res = await fetch(CFG.orders.endpointUrl, {
      method: 'POST',
      // text/plain avoids a CORS preflight, which Apps Script cannot answer.
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(Object.assign({ admin: 1, pin: state.pin }, body)),
    });
    if (!res.ok) throw new Error('The endpoint returned ' + res.status);
    return res.json();
  }

  function oldScriptMessage() {
    return 'Your Google Apps Script is still the old version, so it cannot do bookings yet. ' +
      'Open the orders sheet > Extensions > Apps Script, paste in server/google-apps-script.gs, Save, ' +
      'then Deploy > Manage deployments > pencil > Version: New version > Deploy. Then reload this page.';
  }

  /* --- Lock screen ---------------------------------------------------------- */

  function showLock(message, kind) {
    $('[data-lock]').hidden = false;
    $('[data-app]').hidden = true;
    lockMsg(message || '', kind);
    setTimeout(() => { try { $('[data-pin]').focus(); } catch (e) { /* ignore */ } }, 50);
  }

  function lockMsg(text, kind) {
    const el = $('[data-lock-msg]');
    el.textContent = text || '';
    el.className = 'bk-msg' + (kind ? ' is-' + kind : '');
  }

  async function unlock(pin) {
    state.pin = String(pin || '').trim().toUpperCase();
    if (!state.pin) { showLock('Type the PIN first.', 'bad'); return; }

    $('[data-lock]').hidden = false;
    lockMsg('Checking…');
    try {
      const r = await api({ action: 'list' });
      if (!r.ok && r.reason === 'bad-pin') {
        store.del(PIN_KEY);
        showLock(r.hasPin
          ? 'That PIN is not right. Check the email, or tap the button below for a fresh copy.'
          : 'No PIN set up yet. Tap the button below and it will be emailed to you.', 'bad');
        return;
      }
      if (!r.ok) throw new Error(r.error || 'Something went wrong');
      store.set(PIN_KEY, state.pin);
      state.rows = r.rows || [];
      $('[data-lock]').hidden = true;
      $('[data-app]').hidden = false;
      render();
      syncShopCache();
    } catch (err) {
      showLock(err.oldScript ? oldScriptMessage() : 'Could not reach the endpoint: ' + err.message, 'bad');
    }
  }

  async function sendPin(btn) {
    btn.disabled = true;
    lockMsg('Sending…');
    try {
      const r = await api({ action: 'sendPin' });
      if (!r.ok) throw new Error(r.error || 'Something went wrong');
      lockMsg('Sent to ' + CFG.contact.email + '. Open the link in that email on this phone. ' +
        '(One email every 10 minutes at most.)', 'ok');
    } catch (err) {
      lockMsg(err.oldScript ? oldScriptMessage() : 'Could not send: ' + err.message, 'bad');
    } finally {
      btn.disabled = false;
    }
  }

  /* --- Data shaping ---------------------------------------------------------- */

  function qtySum(list) { return list.reduce((n, r) => n + (Number(r.qty) || 1), 0); }

  function rowsFor(sku) { return state.rows.filter((r) => r.sku === sku); }

  function infoFor(p) {
    const rows = rowsFor(p.sku);
    const sold = rows.filter((r) => r.status === 'SOLD');
    const booked = rows.filter((r) => r.status === 'BOOKED');
    const dropped = rows.filter((r) => r.status === 'DROPPED');
    const base = p.baseStock == null ? p.stock : p.baseStock;
    const soldQty = qtySum(sold);
    const left = Math.max(0, base - soldQty);
    const bookedQty = qtySum(booked);
    const status = left <= 0 ? 'sold' : bookedQty >= left ? 'booked' : bookedQty > 0 ? 'part' : 'free';
    return { rows, sold, booked, dropped, base, soldQty, left, bookedQty, status };
  }

  /** Same shape the shop reads from ?queue=1, so this phone's shop view updates at once. */
  function syncShopCache() {
    const q = {};
    state.rows.forEach((r) => {
      if (!r.sku || r.status === 'DROPPED') return;
      const e = q[r.sku] || (q[r.sku] = { sold: 0, line: [] });
      if (r.status === 'SOLD') e.sold += Number(r.qty) || 1;
      else e.line.push({ name: r.shownAs || 'Someone', qty: Number(r.qty) || 1 });
    });
    window.KK.saveQueue(q);
  }

  /* --- Rendering ---------------------------------------------------------- */

  const STATUS_LABEL = { free: 'Free', booked: 'Booked', part: 'Part booked', sold: 'Sold' };

  function matchesFind(p, info) {
    if (!state.find) return true;
    const hay = [p.name, p.sku].concat(info.rows.map((r) =>
      [r.fullName, r.shownAs, r.team, r.ref, r.cell].join(' '))).join(' ').toLowerCase();
    return hay.indexOf(state.find) > -1;
  }

  function matchesFilter(info) {
    switch (state.filter) {
      case 'booked': return info.bookedQty > 0 && info.left > 0;
      case 'free':   return info.left > 0 && info.bookedQty === 0;
      case 'sold':   return info.soldQty > 0;
      default:       return true;
    }
  }

  function render() {
    const infos = catalogue.map((p) => ({ p: p, info: infoFor(p) }));

    // Stats
    const count = (s) => infos.filter((x) => x.info.status === s).length;
    const people = state.rows.filter((r) => r.status === 'BOOKED' && bySku[r.sku]).length;
    $('[data-stats]').innerHTML = [
      [count('free'), 'Free'],
      [count('booked') + count('part'), 'Booked'],
      [count('sold'), 'Sold'],
      [people, 'Names in line'],
    ].map((s) => '<div class="bk-stat"><div class="bk-stat__n">' + s[0] + '</div><div class="bk-stat__k">' + s[1] + '</div></div>').join('');

    const shown = infos.filter((x) => matchesFilter(x.info) && matchesFind(x.p, x.info));
    $('[data-list]').innerHTML = shown.length
      ? shown.map((x) => discHtml(x.p, x.info)).join('')
      : '<div class="empty" style="padding:44px 16px"><h3>Nothing here</h3><p>' +
        (state.filter === 'booked' ? 'Nobody has booked anything yet.' : 'Try another filter.') + '</p></div>';

    renderUnmatched();
  }

  function discHtml(p, info) {
    const parts = [esc(p.sku), money(p.price)];
    if (info.base > 1) parts.push(info.left + ' of ' + info.base + ' left');

    let place = 0;
    const lineRows = []
      .concat(info.sold.map((r) => personHtml(p, r, { sold: true })))
      .concat(info.booked.map((r) => {
        const start = place + 1;
        place += Number(r.qty) || 1;
        return personHtml(p, r, { place: start, holder: start <= info.left });
      }))
      .concat(state.showDropped[p.sku] ? info.dropped.map((r) => personHtml(p, r, { dropped: true })) : []);

    return (
      '<article class="bk' + (info.status === 'sold' ? ' is-sold' : '') + '" data-sku="' + esc(p.sku) + '">' +
        '<div class="bk__head">' +
          '<img class="bk__img" src="' + esc(window.KK.imageFor(p)) + '" alt="" loading="lazy" data-zoom="' + esc(p.sku) + '">' +
          '<div class="bk__title">' +
            '<div class="bk__name">' + esc(p.name) + '</div>' +
            '<div class="bk__meta">' + parts.join(' · ') + '</div>' +
          '</div>' +
          '<span class="bk__status bk__status--' + info.status + '">' + STATUS_LABEL[info.status] + '</span>' +
        '</div>' +
        (lineRows.length ? '<ol class="bk__line">' + lineRows.join('') + '</ol>' : '') +
        '<div class="bk__foot">' +
          (info.left > 0
            ? '<button class="bk-btn" type="button" data-inperson="' + esc(p.sku) + '">Sold in person</button>' +
              (info.booked.length ? '' : '<span class="bk__note">Nobody has booked this yet.</span>')
            : '') +
          (info.dropped.length
            ? '<button class="bk__toggle" type="button" data-toggle-dropped="' + esc(p.sku) + '">' +
                (state.showDropped[p.sku] ? 'Hide removed' : 'Show removed (' + info.dropped.length + ')') + '</button>'
            : '') +
        '</div>' +
      '</article>'
    );
  }

  function whenText(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d)) return '';
    return d.toLocaleDateString('en-ZA', { day: 'numeric', month: 'short' }) + ' ' +
      d.toLocaleTimeString('en-ZA', { hour: '2-digit', minute: '2-digit' });
  }

  function waLink(r, discName) {
    let d = String(r.cell || '').replace(/\D/g, '');
    if (!d) return '';
    if (d.charAt(0) === '0') d = '27' + d.slice(1);
    const first = String(r.fullName || r.shownAs || '').split(' ')[0];
    const text = 'Hi ' + first + ', it’s ' + CFG.contact.contactName + ' from ' + CFG.brand.name +
      ' about the "' + discName + '" disc you booked' + (r.ref ? ' (order ' + r.ref + ')' : '') + '.';
    return 'https://wa.me/' + d + '?text=' + encodeURIComponent(text);
  }

  function personHtml(p, r, opt) {
    const cls = opt.sold ? ' is-sold' : opt.dropped ? ' is-dropped' : (opt.holder || opt.unmatched) ? ' is-holder' : '';
    const name = r.fullName || r.shownAs || 'Someone';
    const meta = [];
    if (r.team) meta.push(esc(r.team));
    if (r.received) meta.push(esc(whenText(r.received)));
    if (r.ref) meta.push(esc(r.ref));
    if (Number(r.qty) > 1) meta.push('×' + Number(r.qty));
    const wa = waLink(r, p.name);
    if (wa) meta.push('<a href="' + esc(wa) + '" target="_blank" rel="noopener">WhatsApp</a>');

    const key = ' data-row="' + esc(r.row) + '" data-sku="' + esc(r.sku) + '" data-ref="' + esc(r.ref) + '"';
    let acts;
    if (opt.sold) {
      acts = '<span class="bk-p__label">Sold</span>' +
        '<button class="bk-btn" type="button" data-set="' + (r.ref ? 'BOOKED' : 'DROPPED') + '"' + key + '>Undo</button>';
    } else if (opt.dropped) {
      acts = '<button class="bk-btn" type="button" data-set="BOOKED"' + key + '>Put back</button>';
    } else if (opt.unmatched) {
      acts = '<button class="bk-btn bk-btn--drop" type="button" data-set="DROPPED"' + key + '>Remove</button>';
    } else {
      acts = '<button class="bk-btn bk-btn--sold" type="button" data-set="SOLD"' + key + '>Sold</button>' +
        '<button class="bk-btn bk-btn--drop" type="button" data-set="DROPPED"' + key + '>Remove</button>';
    }

    return (
      '<li class="bk-p' + cls + '">' +
        '<span class="bk-p__place">' + (opt.sold ? '✓' : opt.dropped ? '–' : opt.place) + '</span>' +
        '<div class="bk-p__who">' +
          '<div class="bk-p__name">' + esc(name) +
            (r.shownAs && r.shownAs !== name ? ' <span class="bk-p__shown">shows as ' + esc(r.shownAs) + '</span>' : '') +
            (!opt.sold && !opt.dropped && !opt.holder && !opt.unmatched ? ' <span class="bk-p__shown">· ' + window.KK.ordinal(opt.place) + ' in line</span>' : '') +
          '</div>' +
          (meta.length ? '<div class="bk-p__meta">' + meta.join(' · ') + '</div>' : '') +
        '</div>' +
        '<div class="bk-p__acts">' + acts + '</div>' +
      '</li>'
    );
  }

  /** Bookings whose SKU is not in products.json: test orders, renamed discs. */
  function renderUnmatched() {
    const host = $('[data-unmatched]');
    const rows = state.rows.filter((r) => !bySku[r.sku] && r.status !== 'DROPPED');
    if (!rows.length) { host.innerHTML = ''; return; }
    const fake = { name: '', sku: '' };
    host.innerHTML =
      '<div class="bk-section-title">Not matched to a disc in the shop (' + rows.length + ')</div>' +
      '<p class="bk__note" style="margin:0 0 10px">Test orders, or items whose name changed. ' +
      'Remove the junk; fix a real one by typing the right SKU into the Queue sheet.</p>' +
      '<ol class="bk__line">' + rows.map((r) => {
        const item = Object.assign({}, fake, { name: r.disc || '(no name)' });
        return personHtml(item, Object.assign({}, r, {
          fullName: (r.fullName || r.shownAs || 'Someone') + ' — ' + (r.disc || '?') + (r.sku ? ' [' + r.sku + ']' : ''),
        }), { place: '?', unmatched: true });
      }).join('') + '</ol>';
  }

  /* --- Actions ------------------------------------------------------------- */

  const DONE = { SOLD: 'Marked sold — gone from the shop', DROPPED: 'Removed — next in line moves up', BOOKED: 'Put back in line' };

  async function act(btn, body, okMessage) {
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = '…';
    try {
      const r = await api(body);
      if (!r.ok && r.reason === 'bad-pin') { store.del(PIN_KEY); showLock('The PIN has changed. Enter the new one.', 'bad'); return; }
      if (!r.ok) throw new Error(r.error || 'Something went wrong');
      state.rows = r.rows || state.rows;
      render();
      syncShopCache();
      window.KK.toast(okMessage);
    } catch (err) {
      window.KK.toast(err.oldScript ? 'Update the Apps Script first' : err.message, 'bad');
      btn.disabled = false;
      btn.textContent = old;
    }
  }

  async function refresh(btn) {
    btn.disabled = true;
    appMsg('Refreshing…');
    try {
      const r = await api({ action: 'list' });
      if (!r.ok) throw new Error(r.error || r.reason || 'Something went wrong');
      state.rows = r.rows || [];
      render();
      syncShopCache();
      appMsg('');
    } catch (err) {
      appMsg('Could not refresh: ' + err.message, 'bad');
    } finally {
      btn.disabled = false;
    }
  }

  function appMsg(text, kind) {
    const el = $('[data-app-msg]');
    el.textContent = text || '';
    el.className = 'bk-msg' + (kind ? ' is-' + kind : '');
  }

  /* --- Events -------------------------------------------------------------- */

  function bind() {
    $('[data-lock-form]').addEventListener('submit', (e) => {
      e.preventDefault();
      unlock($('[data-pin]').value);
    });
    $('[data-send-pin]').addEventListener('click', (e) => sendPin(e.currentTarget));

    $('[data-filter]').addEventListener('click', (e) => {
      const b = e.target.closest('[data-f]');
      if (!b) return;
      state.filter = b.dataset.f;
      $$('[data-f]').forEach((x) => x.classList.toggle('is-active', x === b));
      render();
    });
    $('[data-find]').addEventListener('input', window.KK.debounce(function () {
      state.find = this.value.trim().toLowerCase();
      render();
    }, 150));
    $('[data-refresh]').addEventListener('click', (e) => refresh(e.currentTarget));
    $('[data-signout]').addEventListener('click', () => {
      store.del(PIN_KEY);
      state.pin = '';
      state.rows = [];
      $('[data-pin]').value = '';
      showLock('Locked. The PIN is no longer saved on this device.');
    });

    document.addEventListener('click', (e) => {
      const set = e.target.closest('[data-set]');
      if (set) {
        act(set, {
          action: 'status', status: set.dataset.set,
          row: Number(set.dataset.row), sku: set.dataset.sku, ref: set.dataset.ref,
        }, DONE[set.dataset.set]);
        return;
      }

      const inPerson = e.target.closest('[data-inperson]');
      if (inPerson) {
        const p = bySku[inPerson.dataset.inperson];
        const who = window.prompt('Sold "' + (p ? p.name : inPerson.dataset.inperson) +
          '" without a booking.\n\nWho bought it? (optional — leave blank and it just says Sold)', '');
        if (who === null) return;
        act(inPerson, { action: 'soldInPerson', sku: inPerson.dataset.inperson, disc: p ? p.name : '', name: who },
          'Marked sold — gone from the shop');
        return;
      }

      const tog = e.target.closest('[data-toggle-dropped]');
      if (tog) {
        const sku = tog.dataset.toggleDropped;
        state.showDropped[sku] = !state.showDropped[sku];
        render();
        return;
      }

      const zoom = e.target.closest('[data-zoom]');
      if (zoom) {
        const p = bySku[zoom.dataset.zoom];
        if (p) window.KK.lightbox(window.KK.imageFor(p), p.name);
      }
    });
  }

  document.addEventListener('DOMContentLoaded', init);
})();

/**
 * KAALVOET KAOS MERCH -- order receiver, booking queue and stock authority
 * ---------------------------------------------------------------------------
 * Does four jobs, all free, no server:
 *
 *   1. Logs every order into a Google Sheet.
 *   2. Saves each proof of payment into a Google Drive folder.
 *   3. Keeps the BOOKING QUEUE: who booked which disc, in what order. The
 *      shop shows it publicly ("Booked by Sarah K. - 2nd in line: Tom B.")
 *      so everyone can see what is taken and get in line behind them.
 *   4. Lets the shop owner mark discs SOLD (or drop someone from the line)
 *      from bookings.html on a phone, protected by an admin PIN.
 *
 * SETUP (about five minutes)
 *
 *  1. Go to https://sheets.new and make a new spreadsheet.
 *     Name it something like "Kaalvoet Kaos orders".
 *  2. Extensions > Apps Script. Delete whatever is in the editor.
 *  3. Paste this whole file in. Save.
 *  4. NOTIFY_EMAIL is already set to kaalvoetkaos@gmail.com. Nothing to edit.
 *  5. Deploy > New deployment > gear icon > Web app.
 *       Execute as:        Me
 *       Who has access:    Anyone
 *     Deploy. Approve the permissions it asks for (it needs Drive + Gmail
 *     because it saves files and emails you).
 *  6. Copy the /exec web app URL it gives you.
 *  7. In assets/js/config.js set:
 *       orders: { mode: 'both', endpointUrl: 'PASTE_THE_URL_HERE', ... }
 *  8. Commit and push. Orders now land in the sheet.
 *
 * UPDATING AN EXISTING SETUP (keeps the same URL)
 *
 *   Paste the new code over the old, Save, then
 *   Deploy > Manage deployments > pencil icon > Version: New version > Deploy.
 *   If you skip "New version" the old code keeps running.
 *
 * ---------------------------------------------------------------------------
 * THE QUEUE SHEET
 *
 * One row per disc per order. The first time the new code runs it builds the
 * sheet from the orders already in the Orders tab, so nobody loses their spot.
 *
 *   Status   BOOKED   in line for the disc (the default)
 *            SOLD     this person bought it -- the disc shows Sold in the shop
 *            DROPPED  removed from the line; everyone behind moves up
 *
 * You can type those straight into the Status column, or use
 * shop.kaalvoetkaos.co.za/bookings.html, which does the same thing with
 * buttons. "Shown as" is the name the public sees (first name + surname
 * initial) -- edit it freely.
 *
 * ADMIN PIN
 *
 * bookings.html asks for a PIN. Press "Email me the link" there and a link
 * with the PIN built in goes to NOTIFY_EMAIL. The PIN is kept in
 * Project Settings > Script properties > ADMIN_PIN; change it there any time.
 * ---------------------------------------------------------------------------
 */

var NOTIFY_EMAIL = 'kaalvoetkaos@gmail.com';   // every order is emailed here; blank disables it
var DRIVE_FOLDER = 'Kaalvoet Kaos POPs';  // Drive folder for proof-of-payment files
var SHEET_NAME   = 'Orders';
var STOCK_SHEET  = 'Stock';
var QUEUE_SHEET  = 'Queue';
var SHOP_URL     = 'https://shop.kaalvoetkaos.co.za';

// Hard limits, so a hostile or broken caller cannot fill your Drive.
var MAX_ITEMS     = 60;
var MAX_POP_CHARS = 14000000;   // ~10MB once base64 is decoded

var HEADERS = [
  'Received', 'Order ref', 'First name', 'Surname', 'Cell', 'Email',
  'Team', 'City', 'Province', 'Delivery method', 'Delivery fee', 'Address',
  'Items', 'Item count', 'Subtotal', 'Total', 'Notes', 'Newsletter',
  'POP file', 'Status',
];

var STOCK_HEADERS = ['SKU', 'Name', 'Claimed', 'Stock at order', 'Last claimed'];

var QUEUE_HEADERS = [
  'Received', 'SKU', 'Disc', 'Qty', 'Order ref', 'Shown as',
  'Full name', 'Cell', 'Team', 'Status', 'Changed',
];
// 1-based column numbers in the Queue sheet
var QC = { RECEIVED: 1, SKU: 2, DISC: 3, QTY: 4, REF: 5, SHOWN: 6,
           FULL: 7, CELL: 8, TEAM: 9, STATUS: 10, CHANGED: 11 };

/* ======================================================================
   Reading -- the shop asks on every page load
   ====================================================================== */

function doGet(e) {
  var p = (e && e.parameter) || {};
  if (p.queue) {
    ensureQueueSheet();
    return json({ ok: true, queue: publicQueue(), at: new Date().toISOString() });
  }
  if (p.stock) {
    return json({ ok: true, claimed: readClaims(), at: new Date().toISOString() });
  }
  return json({ ok: true, service: 'Kaalvoet Kaos order receiver', features: ['queue', 'admin'] });
}

/** { SKU: claimedQty } for everything with a claim against it. */
function readClaims() {
  var sheet = getStockSheet();
  var last = sheet.getLastRow();
  var out = {};
  if (last < 2) return out;

  var rows = sheet.getRange(2, 1, last - 1, 3).getValues();
  for (var i = 0; i < rows.length; i++) {
    var sku = String(rows[i][0] || '').trim();
    var claimed = Number(rows[i][2]) || 0;
    if (sku && claimed > 0) out[sku] = claimed;
  }
  return out;
}

/**
 * What the public shop sees. Names are the "Shown as" column only -- never a
 * surname, cell number or order reference.
 *   { SKU: { sold: 1, line: [ { name: 'Sarah K.', qty: 1 }, ... ] } }
 */
function publicQueue() {
  var rows = readQueue();
  var out = {};
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    if (!r.sku || r.status === 'DROPPED') continue;
    var q = out[r.sku] || (out[r.sku] = { sold: 0, line: [] });
    if (r.status === 'SOLD') q.sold += r.qty;
    else q.line.push({ name: r.shownAs || 'Someone', qty: r.qty });
  }
  return out;
}

/* ======================================================================
   Writing -- orders, and admin actions from bookings.html
   ====================================================================== */

function doPost(e) {
  var body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return json({ ok: false, error: 'bad request' });
  }
  if (body && body.admin) return handleAdmin(body);
  return handleOrder(body, e);
}

function handleOrder(order, e) {
  // One writer at a time, so two people cannot claim the last disc at once.
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    return json({ ok: false, error: 'busy, please try again' });
  }

  try {
    var items = order.items || [];

    // --- Cheap spam filters -------------------------------------------
    // The form carries a hidden field no person can see. If it came back
    // filled in, or the whole form was completed in under three seconds,
    // it was a bot. Answer as if it worked so it learns nothing.
    if (order.hp) return json({ ok: true, ref: order.ref });
    if (order.filledInMs && order.filledInMs < 3000) return json({ ok: true, ref: order.ref });

    // Refuse anything absurd before it reaches Drive or the sheet.
    if (items.length > MAX_ITEMS) return json({ ok: false, error: 'too many items' });
    if (order.popDataUrl && order.popDataUrl.length > MAX_POP_CHARS) {
      return json({ ok: false, error: 'proof of payment too large' });
    }

    // 1. Check every item is still available before anything is written.
    var claims = readClaims();
    var unavailable = [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var already = Number(claims[it.sku]) || 0;
      var capacity = Number(it.stock);
      // If the shop did not send a stock figure, do not block the order.
      if (!isNaN(capacity) && already + Number(it.qty || 1) > capacity) {
        unavailable.push({ sku: it.sku, name: it.name, left: Math.max(0, capacity - already) });
      }
    }

    if (unavailable.length) {
      return json({ ok: false, reason: 'unavailable', unavailable: unavailable, claimed: claims });
    }

    // 2. Save the proof of payment, if one came with the order.
    var popUrl = '';
    if (order.popDataUrl) {
      popUrl = savePop(order.popDataUrl, order.ref, order.pop && order.pop.name);
    }

    // Make sure the queue exists (and is back-filled from older orders)
    // BEFORE this order is logged, so it is not counted twice.
    getQueueSheet();

    // 3. Log the order.
    var sheet = getSheet();
    var itemText = items.map(function (it) {
      return it.qty + ' x ' + it.name + (it.variant ? ' (' + it.variant + ')' : '') + ' @ R' + it.unitPrice;
    }).join('\n');

    var c = order.customer || {};
    var d = order.delivery || {};
    var t = order.totals || {};

    sheet.appendRow([
      new Date(),
      order.ref || '',
      c.firstName || '', c.lastName || '', "'" + (c.cell || ''), c.email || '',
      c.team || '', c.city || '', c.province || '',
      d.method || '', d.fee || 0, d.address || '',
      itemText,
      items.reduce(function (n, it) { return n + Number(it.qty || 0); }, 0),
      t.subtotal || 0, t.total || 0,
      order.notes || '',
      order.marketingOptIn ? 'Yes' : 'No',
      popUrl || (order.pop ? order.pop.name + ' (not saved)' : 'None yet'),
      'NEW',
    ]);

    // 4. Claim the stock (a running tally of interest per SKU).
    claimItems(items);

    // 5. Put the buyer in line for each disc. The order is already safe in
    //    the sheet, so a problem here must not turn into an error reply.
    var placed = [];
    try {
      placed = addToQueue(order);
    } catch (qErr) {
      try { getSheet('Errors').appendRow([new Date(), 'queue: ' + String(qErr), order.ref || '']); } catch (ignored) {}
    }

    if (NOTIFY_EMAIL) {
      MailApp.sendEmail({
        to: NOTIFY_EMAIL,
        subject: 'New order ' + (order.ref || '') + ' -- R' + (t.total || 0),
        body: (order.summaryText || JSON.stringify(order, null, 2)).replace(/\*/g, '') +
              (popUrl ? '\n\nProof of payment: ' + popUrl : '\n\nNo proof of payment attached yet.') +
              '\n\nBookings: ' + SHOP_URL + '/bookings.html',
      });
    }

    var reply = { ok: true, ref: order.ref, claimed: readClaims(), placed: placed };
    try { reply.queue = publicQueue(); } catch (ignored) {}
    return json(reply);
  } catch (err) {
    // Never lose an order silently -- log the raw body so it can be recovered.
    try {
      getSheet('Errors').appendRow([new Date(), String(err), e && e.postData ? e.postData.contents : '']);
    } catch (ignored) { /* nothing more we can do */ }
    return json({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}

/** Add each ordered item to the Stock sheet's claim tally. */
function claimItems(items) {
  var sheet = getStockSheet();
  var last = sheet.getLastRow();
  var rows = last > 1 ? sheet.getRange(2, 1, last - 1, STOCK_HEADERS.length).getValues() : [];

  var index = {};
  for (var i = 0; i < rows.length; i++) {
    index[String(rows[i][0] || '').trim()] = i + 2;   // sheet row number
  }

  for (var j = 0; j < items.length; j++) {
    var it = items[j];
    if (!it.sku) continue;
    var qty = Number(it.qty || 1);
    var row = index[it.sku];

    if (row) {
      var current = Number(sheet.getRange(row, 3).getValue()) || 0;
      sheet.getRange(row, 3).setValue(current + qty);
      sheet.getRange(row, 5).setValue(new Date());
    } else {
      sheet.appendRow([it.sku, it.name || '', qty, it.stock == null ? '' : it.stock, new Date()]);
      index[it.sku] = sheet.getLastRow();
    }
  }
}

/* ======================================================================
   The booking queue
   ====================================================================== */

/**
 * Append one Queue row per item. Returns where the buyer landed:
 *   [ { sku, ahead, sold } ]  -- `ahead` = units already booked before them
 */
function addToQueue(order) {
  var c = order.customer || {};
  var items = order.items || [];
  var sheet = getQueueSheet();
  var now = new Date();
  var shown = publicName(c.firstName, c.lastName);
  var full = (clean(c.firstName) + ' ' + clean(c.lastName)).trim().slice(0, 80);
  var ref = clean(order.ref).slice(0, 30);
  var before = publicQueue();
  var placed = [];
  var rows = [];

  // Already in the sheet (e.g. picked up by the one-off back-fill)?
  var seen = {};
  readQueue().forEach(function (r) { if (r.ref) seen[r.sku + '|' + r.ref] = true; });

  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    var sku = clean(it.sku).slice(0, 40);
    if (!sku || (ref && seen[sku + '|' + ref])) continue;
    var qty = Math.max(1, Math.min(10, Math.floor(Number(it.qty) || 1)));
    var q = before[sku] || (before[sku] = { sold: 0, line: [] });
    var ahead = 0;
    for (var k = 0; k < q.line.length; k++) ahead += q.line[k].qty;
    placed.push({ sku: sku, ahead: ahead, sold: q.sold });
    q.line.push({ name: shown, qty: qty });   // a 2nd line of the same SKU counts this one

    rows.push([
      now, sku,
      clean(it.name).slice(0, 80) + (it.variant ? ' (' + clean(it.variant).slice(0, 20) + ')' : ''),
      qty, ref, shown, full,
      "'" + clean(c.cell).slice(0, 20), clean(c.team).slice(0, 40),
      'BOOKED', now,
    ]);
  }

  if (rows.length) {
    sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, QUEUE_HEADERS.length).setValues(rows);
  }
  return placed;
}

/** Every Queue row as an object, oldest booking first. */
function readQueue() {
  var sheet = getQueueSheet();
  var last = sheet.getLastRow();
  if (last < 2) return [];

  var values = sheet.getRange(2, 1, last - 1, QUEUE_HEADERS.length).getValues();
  var out = [];
  for (var i = 0; i < values.length; i++) {
    var v = values[i];
    var sku = String(v[QC.SKU - 1] || '').trim();
    var disc = String(v[QC.DISC - 1] || '').trim();
    if (!sku && !disc) continue;   // blank row
    var when = v[QC.RECEIVED - 1];
    var t = when instanceof Date ? when.getTime() : (Date.parse(when) || 0);
    out.push({
      row: i + 2,
      t: t,
      received: t ? new Date(t).toISOString() : '',
      sku: sku,
      disc: disc,
      qty: Math.max(1, Math.floor(Number(v[QC.QTY - 1]) || 1)),
      ref: String(v[QC.REF - 1] || '').trim(),
      shownAs: String(v[QC.SHOWN - 1] || '').trim(),
      fullName: String(v[QC.FULL - 1] || '').trim(),
      cell: String(v[QC.CELL - 1] || '').trim(),
      team: String(v[QC.TEAM - 1] || '').trim(),
      status: normStatus(v[QC.STATUS - 1]),
    });
  }
  out.sort(function (a, b) { return (a.t - b.t) || (a.row - b.row); });
  return out;
}

/** Forgiving about what gets typed into the Status column by hand. */
function normStatus(s) {
  s = String(s || '').trim().toUpperCase();
  if (/^(SOLD|PAID|DONE|COLLECTED|DELIVERED|COMPLETE)/.test(s)) return 'SOLD';
  if (/^(DROP|CANCEL|REMOVE|SPAM|TEST|VOID|REJECT|NO SHOW)/.test(s)) return 'DROPPED';
  return 'BOOKED';
}

/** "sarah-jane" "van der Merwe" -> "Sarah-jane V." */
function publicName(first, last) {
  var f = clean(first).split(/\s+/)[0] || '';
  var l = clean(last);
  f = f ? f.charAt(0).toUpperCase() + f.slice(1) : '';
  var initial = l ? l.charAt(0).toUpperCase() + '.' : '';
  return ((f + ' ' + initial).trim() || 'Someone').slice(0, 30);
}

/** Plain single-line text, no control characters. */
function clean(s) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * First-run creation under the script lock, for callers that do not already
 * hold it, so the back-fill never races an order arriving at the same time.
 */
function ensureQueueSheet() {
  if (SpreadsheetApp.getActiveSpreadsheet().getSheetByName(QUEUE_SHEET)) return;
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    return;   // someone else is busy creating it
  }
  try {
    getQueueSheet();
  } finally {
    lock.releaseLock();
  }
}

function getQueueSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(QUEUE_SHEET);
  if (sheet) return sheet;

  try {
    sheet = ss.insertSheet(QUEUE_SHEET);
  } catch (err) {
    // Another request created it a moment ago.
    sheet = ss.getSheetByName(QUEUE_SHEET);
    if (sheet) return sheet;
    throw err;
  }
  sheet.getRange(1, 1, 1, QUEUE_HEADERS.length).setValues([QUEUE_HEADERS]).setFontWeight('bold');
  sheet.setFrozenRows(1);
  sheet.setColumnWidth(QC.DISC, 260);

  var rows = backfillRows();
  if (rows.length) sheet.getRange(2, 1, rows.length, QUEUE_HEADERS.length).setValues(rows);
  return sheet;
}

/**
 * Build Queue rows from orders that arrived before the queue existed. The
 * Orders tab stores item names, not SKUs, so names are matched back to SKUs
 * through the Stock tab. Anything that does not match keeps an empty SKU and
 * shows up on bookings.html under "Could not match".
 */
function backfillRows() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var orders = ss.getSheetByName(SHEET_NAME);
  if (!orders || orders.getLastRow() < 2) return [];

  var nameToSku = {};
  var stock = ss.getSheetByName(STOCK_SHEET);
  if (stock && stock.getLastRow() > 1) {
    var st = stock.getRange(2, 1, stock.getLastRow() - 1, 2).getValues();
    for (var s = 0; s < st.length; s++) {
      var sk = String(st[s][0] || '').trim();
      var key = normName(st[s][1]);
      // Only sane-looking SKUs, and the first one seen wins, so a junk test
      // order cannot hijack a real disc's name.
      if (key && /^[A-Za-z0-9_-]{1,40}$/.test(sk) && !nameToSku[key]) nameToSku[key] = sk;
    }
  }

  var data = orders.getRange(2, 1, orders.getLastRow() - 1, HEADERS.length).getValues();
  var out = [];
  var now = new Date();

  for (var i = 0; i < data.length; i++) {
    var r = data[i];
    var received = r[0] instanceof Date ? r[0] : (Date.parse(r[0]) ? new Date(r[0]) : now);
    var lines = String(r[12] || '').split('\n');
    var status = normStatus(r[19]);

    for (var j = 0; j < lines.length; j++) {
      var m = /^\s*(\d+)\s*x\s*(.+?)\s*@\s*R[\d.,\s]*$/.exec(lines[j]);
      if (!m) continue;
      var name = m[2];
      var sku = nameToSku[normName(name)] || '';
      if (!sku) {
        // "Name (Variant)" -- try without the variant
        var bare = name.replace(/\s*\([^()]*\)\s*$/, '');
        sku = nameToSku[normName(bare)] || '';
      }
      out.push([
        received, sku, clean(name).slice(0, 80), Math.max(1, Number(m[1]) || 1),
        clean(r[1]), publicName(r[2], r[3]), (clean(r[2]) + ' ' + clean(r[3])).trim(),
        "'" + clean(r[4]).replace(/^'/, ''), clean(r[6]),
        status, now,
      ]);
    }
  }
  return out;
}

function normName(s) {
  return clean(s).toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/* ======================================================================
   Admin -- bookings.html
   ====================================================================== */

function handleAdmin(body) {
  var props = PropertiesService.getScriptProperties();
  var pin = props.getProperty('ADMIN_PIN');

  if (body.action === 'sendPin') {
    if (!pin) {
      pin = makePin();
      props.setProperty('ADMIN_PIN', pin);
    }
    // At most one email every ten minutes, however often the button is pressed.
    var cache = CacheService.getScriptCache();
    if (NOTIFY_EMAIL && !cache.get('pin-mailed')) {
      cache.put('pin-mailed', '1', 600);
      MailApp.sendEmail({
        to: NOTIFY_EMAIL,
        subject: 'Kaalvoet Kaos bookings -- your admin link',
        body: 'Open this on your phone to manage bookings and mark discs sold:\n\n' +
              SHOP_URL + '/bookings.html#pin=' + pin + '\n\n' +
              'Admin PIN: ' + pin + '\n\n' +
              'Keep this to yourself -- anyone with the PIN can change bookings.\n' +
              'To change it: Apps Script > Project Settings > Script properties > ADMIN_PIN.',
      });
    }
    return json({ ok: true, sent: true });
  }

  if (!pin || String(body.pin || '').trim().toUpperCase() !== String(pin).toUpperCase()) {
    Utilities.sleep(1200);   // slows down guessing
    return json({ ok: false, reason: 'bad-pin', hasPin: !!pin });
  }

  ensureQueueSheet();
  if (body.action === 'list') return adminList();

  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    return json({ ok: false, error: 'busy, please try again' });
  }

  try {
    var sheet = getQueueSheet();
    var now = new Date();

    if (body.action === 'status') {
      var status = normStatus(body.status);
      var row = findQueueRow(sheet, Number(body.row), String(body.sku || ''), String(body.ref || ''));
      if (!row) return json({ ok: false, error: 'That booking has moved or been deleted. Refresh and try again.' });
      sheet.getRange(row, QC.STATUS).setValue(status);
      sheet.getRange(row, QC.CHANGED).setValue(now);
    } else if (body.action === 'soldInPerson') {
      var sku = clean(body.sku).slice(0, 40);
      if (!sku) return json({ ok: false, error: 'no SKU' });
      var who = clean(body.name).slice(0, 30);
      sheet.appendRow([now, sku, clean(body.disc).slice(0, 80), 1, '', who || 'Sold in person', who, '', '', 'SOLD', now]);
    } else {
      return json({ ok: false, error: 'unknown action' });
    }
  } finally {
    lock.releaseLock();
  }

  return adminList();
}

function adminList() {
  var rows = readQueue().map(function (r) {
    return {
      row: r.row, received: r.received, sku: r.sku, disc: r.disc, qty: r.qty, ref: r.ref,
      shownAs: r.shownAs, fullName: r.fullName, cell: r.cell, team: r.team, status: r.status,
    };
  });
  return json({ ok: true, rows: rows, at: new Date().toISOString() });
}

/** The row the admin page meant, even if the sheet was edited since it loaded. */
function findQueueRow(sheet, row, sku, ref) {
  var last = sheet.getLastRow();
  if (row >= 2 && row <= last) {
    var v = sheet.getRange(row, 1, 1, QUEUE_HEADERS.length).getValues()[0];
    if (String(v[QC.SKU - 1]).trim() === sku && String(v[QC.REF - 1]).trim() === ref) return row;
  }
  if (!ref) return 0;   // in-person sales have no ref, so only the exact row will do
  if (last < 2) return 0;
  var all = sheet.getRange(2, 1, last - 1, QUEUE_HEADERS.length).getValues();
  for (var i = 0; i < all.length; i++) {
    if (String(all[i][QC.SKU - 1]).trim() === sku && String(all[i][QC.REF - 1]).trim() === ref) return i + 2;
  }
  return 0;
}

function makePin() {
  var alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  var out = '';
  for (var i = 0; i < 8; i++) out += alphabet.charAt(Math.floor(Math.random() * alphabet.length));
  return out;
}

/* ======================================================================
   Helpers
   ====================================================================== */

/** Decode a data: URL and drop the file into Drive, returning a link. */
function savePop(dataUrl, ref, originalName) {
  var match = /^data:([^;]+);base64,(.*)$/.exec(dataUrl);
  if (!match) return '';

  var mime = match[1];
  var bytes = Utilities.base64Decode(match[2]);
  var ext = mime === 'application/pdf' ? 'pdf' : (mime.split('/')[1] || 'jpg');
  var name = (ref || 'order') + '-POP.' + ext;

  var blob = Utilities.newBlob(bytes, mime, name);
  var file = getFolder(DRIVE_FOLDER).createFile(blob);
  if (originalName) file.setDescription('Original filename: ' + originalName);

  return file.getUrl();
}

function getFolder(name) {
  var it = DriveApp.getFoldersByName(name);
  return it.hasNext() ? it.next() : DriveApp.createFolder(name);
}

function getStockSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(STOCK_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(STOCK_SHEET);
    sheet.appendRow(STOCK_HEADERS);
    sheet.getRange(1, 1, 1, STOCK_HEADERS.length).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function getSheet(name) {
  name = name || SHEET_NAME;
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(name);

  if (!sheet) {
    sheet = ss.insertSheet(name);
    if (name === SHEET_NAME) {
      sheet.appendRow(HEADERS);
      sheet.getRange(1, 1, 1, HEADERS.length).setFontWeight('bold');
      sheet.setFrozenRows(1);
      sheet.setColumnWidth(13, 320);   // Items
      sheet.setColumnWidth(17, 240);   // Notes
    } else {
      sheet.appendRow(['When', 'Error', 'Raw payload']);
      sheet.getRange(1, 1, 1, 3).setFontWeight('bold');
      sheet.setFrozenRows(1);
    }
  }
  return sheet;
}

function json(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

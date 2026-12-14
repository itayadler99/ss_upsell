// Shipping labels for a pair that ships from Itay's home: a sender page (store logo) and a
// recipient page, as A4 PNGs his mother prints. The postal code is always filled: when the
// order has none it is looked up by street + number + city (b144 maps, which shows the
// Israel Post zip per house). A label without a house number or a zip is not sent to her -
// it goes to Itay to complete, since a wrong label means a lost parcel.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const OUT = path.join(process.env.HOME, 'home_labels');
const SENDER = {
  'sneakerstation1.com': path.join(__dirname, '..', 'labels', 'station_sender.png'),
  'sneakerstudio1.com': path.join(__dirname, '..', 'labels', 'studio_sender.png'),
};
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function phone(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.startsWith('972')) d = '0' + d.slice(3);
  return d.length === 10 ? `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}` : String(p || '');
}

function splitStreet(address1) {
  const m = String(address1 || '').trim().match(/^(.*?\D)\s*(\d+)\s*([א-ת]?)(?![א-ת])/);
  return m ? { street: m[1].trim().replace(/[,\s]+$/, ''), num: m[2], letter: m[3] } : null;
}

async function lookupZip(city, address1) {
  const s = splitStreet(address1);
  if (!s || !city) return null;
  const slug = (x) => encodeURIComponent(String(x).trim().replace(/\s+/g, '-'));
  for (const num of [s.num + s.letter, s.num]) {
    try {
      const r = await fetch(`https://www.b144.co.il/maps/${slug(city)}/${slug(s.street)}/${encodeURIComponent(num)}/`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/131 Safari/537.36' },
      });
      if (!r.ok) continue;
      const t = await r.text();
      const m = t.match(/"zipcodes":\["(\d{7})/) || t.match(/מיקוד:\s*(\d{7})/);
      if (m) return m[1];
    } catch (e) {
      /* try next */
    }
  }
  return null;
}

function recipientHtml(a, zip, orderName) {
  const name = [a.first_name, a.last_name].filter(Boolean).join(' ');
  const street = [a.address1, a.address2].filter(Boolean).join(', ');
  const row = (k, v) => `<div class="r"><b>${k}</b>${esc(v)}</div>`;
  return `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><style>html,body{margin:0;width:794px;height:1123px;background:#fff;font-family:Arial,"Arial Hebrew",sans-serif;color:#111}
.p{box-sizing:border-box;position:absolute;inset:40px;border:3px solid #111;border-radius:28px;padding:60px 56px;display:flex;flex-direction:column}
.tag{font-size:28px;font-weight:bold;color:#666;letter-spacing:2px}
.name{font-size:64px;font-weight:bold;margin:40px 0 50px}
.r{display:flex;border-bottom:2px solid #ccc;padding:26px 0;font-size:44px}
.r b{width:170px;flex:none;color:#666;font-size:30px;padding-top:10px}
.o{margin-top:auto;font-size:24px;color:#888}</style></head><body><div class="p"><div class="tag">נמען</div><div class="name">${esc(name)}</div>${row('כתובת', street)}${row('עיר', a.city)}${row('מיקוד', zip || '')}${row('טלפון', phone(a.phone))}<div class="o">הזמנה ${esc(orderName)}</div></div></body></html>`;
}

// Returns { files: [sender, recipient], complete, zip, missing: [...] }.
async function makeLabels(order, shopDomain) {
  fs.mkdirSync(OUT, { recursive: true });
  const a = order.shipping_address || {};
  const given = String(a.zip || '').replace(/\D/g, '');
  const zip = given.length === 7 ? given : await lookupZip(a.city, a.address1);
  const missing = [];
  if (!splitStreet(a.address1)) missing.push('מספר בית');
  if (!zip) missing.push('מיקוד');
  const base = String(order.name).replace('#', '');
  const html = path.join(OUT, `${base}_p2.html`);
  const png = path.join(OUT, `${base}_page2.png`);
  fs.writeFileSync(html, recipientHtml(a, zip, order.name));
  execFileSync(CHROME, [
    '--headless=new',
    `--user-data-dir=${path.join(OUT, '.chrome')}`,
    '--disable-gpu',
    '--hide-scrollbars',
    '--window-size=794,1123',
    `--screenshot=${png}`,
    `file://${html}`,
  ], { stdio: 'ignore', timeout: 60000 });
  return { files: [SENDER[shopDomain], png], complete: !missing.length, zip, missing, firstName: a.first_name, city: a.city };
}

module.exports = { makeLabels, lookupZip, splitStreet };

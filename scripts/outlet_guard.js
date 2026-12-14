// Stops one physical pair from being sold twice.
//
// The outlet listings carry no inventory count - the admin token has no inventory scope,
// so a listing can be bought over and over. The same pair also sits on the outlet page of
// both stores and inside the post-purchase offer, which is three ways to sell a shoe that
// exists once. This closes all three: the moment a pair is bought anywhere, that size is
// removed from both outlet listings (drafted if it was the last size) and the pair joins
// the shared sold list the offer screen reads.
//
// Polls rather than listens: a webhook would be faster, but registering one needs the app
// to be re-authorised, and a five minute window on a pair that sells a few times a month
// is not worth that. Runs from launchd every 5 minutes.
const fs = require('fs');
const path = require('path');
const stock = require('../lib/stock');
const { SHOPS, resolve } = require('../lib/shops');

const MAP = require('../lib/outlet_map.json');
const ME = '972542383620';
// Timi fulfils every regular order. A pair that ships from Itay's home must be pulled from
// her pick list, or the customer gets two identical shoes and we pay for one of them twice.
const TIMI = '78706030694569@lid';
const MEDIA = path.join(process.env.HOME, '.ss_outlet_guard_media');
// Itay's mother prints the labels for pairs shipped from home.
const MOM = '972544488190';
const { makeLabels } = require('./labels');
const LOOKBACK_HOURS = 6;
const MAX_LOOKBACK_DAYS = 7;
const STATE = path.join(process.env.HOME, '.ss_outlet_guard.json');

const variantIndex = new Map();
for (const pair of MAP) {
  for (const [shop, o] of Object.entries(pair.outlet)) variantIndex.set(String(o.variantId), { pair, shop });
}

async function recentOrders(cfg, sinceIso) {
  const r = await fetch(
    `https://${cfg.admin}/admin/api/2025-07/orders.json?status=any&limit=250` +
      `&created_at_min=${encodeURIComponent(sinceIso)}&fields=id,name,created_at,cancelled_at,line_items,customer,shipping_address`,
    { headers: { 'X-Shopify-Access-Token': process.env[cfg.tokenEnv] } }
  );
  if (!r.ok) throw new Error(`${cfg.admin} ${r.status}`);
  return ((await r.json()).orders || []).filter((o) => !o.cancelled_at);
}

async function draft(shopDomain, productId) {
  const cfg = resolve(shopDomain);
  const r = await fetch(`https://${cfg.admin}/admin/api/2024-01/products/${productId}.json`, {
    method: 'PUT',
    headers: { 'X-Shopify-Access-Token': process.env[cfg.tokenEnv], 'Content-Type': 'application/json' },
    // Status only. A partial `variants` array here would delete every variant not listed.
    body: JSON.stringify({ product: { id: productId, status: 'draft' } }),
  });
  if (!r.ok) throw new Error(`draft ${shopDomain} ${productId} ${r.status} ${await r.text()}`);
}

// One outlet listing can hold several sizes of the same model, each its own physical pair.
// Selling one size must not hide the others, so only the sold variant goes. Drafting the
// whole product is kept for the last size, since Shopify will not delete a product's only
// variant.
async function retire(shopDomain, productId, variantId) {
  const cfg = resolve(shopDomain);
  const headers = { 'X-Shopify-Access-Token': process.env[cfg.tokenEnv], 'Content-Type': 'application/json' };
  const base = `https://${cfg.admin}/admin/api/2024-01/products/${productId}`;
  const g = await fetch(`${base}/variants.json?fields=id`, { headers });
  if (!g.ok) throw new Error(`variants ${shopDomain} ${productId} ${g.status} ${await g.text()}`);
  const ids = ((await g.json()).variants || []).map((v) => String(v.id));
  if (!ids.includes(String(variantId))) return; // already removed on an earlier run
  if (ids.length <= 1) return draft(shopDomain, productId);
  const d = await fetch(`${base}/variants/${variantId}.json`, { method: 'DELETE', headers });
  if (!d.ok) throw new Error(`delete variant ${shopDomain} ${variantId} ${d.status} ${await d.text()}`);
}

async function tell(text, recipient = ME, mediaPath) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const body = { recipient, message: text };
      if (mediaPath) body.media_path = mediaPath;
      const r = await fetch('http://localhost:8080/api/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (r.ok) return true;
    } catch (e) {
      /* bridge may not be up yet */
    }
    await new Promise((s) => setTimeout(s, 10000 * (attempt + 1)));
  }
  return false;
}

(async () => {
  // Scan from the last successful run, not a fixed window: launchd does not run while the
  // Mac sleeps, so a sale during a long sleep fell outside the 6h window and was never retired
  // (#1322, 8.11). `handled` dedupes the overlap.
  const startedAt = Date.now();
  const saved = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {};
  const from = saved.lastOk
    ? Math.max(saved.lastOk - 3600 * 1000, startedAt - MAX_LOOKBACK_DAYS * 86400 * 1000)
    : startedAt - LOOKBACK_HOURS * 3600 * 1000;
  const since = new Date(from).toISOString();
  const already = new Set(await stock.soldIds());
  const handled = new Set(saved.handled || []);
  const timiSent = new Set(saved.timiSent || []);
  const labelsSent = new Set(saved.labelsSent || []);
  const save = () =>
    fs.writeFileSync(
      STATE,
      JSON.stringify({ handled: [...handled].slice(-500), timiSent: [...timiSent].slice(-500), labelsSent: [...labelsSent].slice(-500), lastOk: startedAt })
    );

  const found = [];
  for (const domain of Object.keys(SHOPS)) {
    const cfg = resolve(domain);
    for (const order of await recentOrders(cfg, since)) {
      for (const li of order.line_items || []) {
        const hit = variantIndex.get(String(li.variant_id));
        if (!hit) continue;
        const tag = `${domain}:${order.id}:${li.variant_id}`;
        // A handled pair comes back only while Timi has not been told yet (bridge was down).
        const fresh = !handled.has(tag);
        const ok = `${domain}:${order.id}`;
        if (!fresh && timiSent.has(ok) && labelsSent.has(ok)) continue;
        found.push({ ...hit, order, li, domain, tag, cfg, fresh });
      }
    }
  }

  if (!found.length) {
    save();
    console.log('no outlet sales since', since);
    return;
  }

  const lines = [];
  for (const f of found.filter((x) => x.fresh)) {
    // Both stores, always - including the one that just sold it, because the listing has
    // no stock count and would otherwise keep taking orders for a shoe that is gone.
    for (const [shop, o] of Object.entries(f.pair.outlet)) {
      try {
        await retire(shop, o.productId, o.variantId);
      } catch (e) {
        console.error('retire failed', shop, o.productId, String(e.message || e));
      }
    }
    if (!already.has(f.pair.id)) {
      await stock.markSold([
        {
          id: f.pair.id,
          title: f.pair.title,
          size: f.pair.size,
          shop: f.domain,
          order: f.order.name,
          soldAt: new Date().toISOString(),
          via: 'outlet',
        },
      ]);
      already.add(f.pair.id);
    }
    const addr = f.order.shipping_address || {};
    lines.push(
      `${f.pair.title} מידה ${f.li.variant_title || f.pair.size}\n` +
        `${f.cfg.name} הזמנה ${f.order.name}\n` +
        `${[addr.first_name, addr.last_name].filter(Boolean).join(' ')} · ${addr.phone || ''}\n` +
        `${[addr.address1, addr.city].filter(Boolean).join(', ')}`
    );
    handled.add(f.tag);
  }

  // One message per order to Timi: the shoe's picture + "don't send it", and whether the
  // rest of the order still ships from her. Retried next run until the bridge accepts it.
  const byOrder = new Map();
  for (const f of found) {
    const k = `${f.domain}:${f.order.id}`;
    if (timiSent.has(k)) continue;
    if (!byOrder.has(k)) byOrder.set(k, []);
    byOrder.get(k).push(f);
  }
  for (const [k, fs_] of byOrder) {
    const order = fs_[0].order;
    const homeVariants = new Set(
      (order.line_items || []).filter((li) => variantIndex.has(String(li.variant_id))).map((li) => String(li.variant_id))
    );
    const rest = (order.line_items || []).filter(
      (li) => !homeVariants.has(String(li.variant_id)) && li.requires_shipping !== false && !/ביטוח/.test(li.title || '')
    );
    const tail = rest.length
      ? 'Send the rest of the order as usual 🙏'
      : 'There is nothing else in this order, so please don’t send anything 🙏';
    let ok = true;
    for (let i = 0; i < fs_.length; i++) {
      const f = fs_[i];
      const size = f.li.variant_title || f.pair.size;
      let text = `Order ${order.name} - don’t send this one (${f.pair.title} size ${size}), I have it at home and I’m shipping it myself.`;
      if (i === fs_.length - 1) text += ` ${tail}`;
      let img;
      const url = (f.pair.outlet[Object.keys(f.pair.outlet).find((s) => resolve(s).domain === f.domain)] || {}).image;
      if (url) {
        try {
          fs.mkdirSync(MEDIA, { recursive: true });
          const r = await fetch(url);
          if (r.ok) {
            img = path.join(MEDIA, `${order.name.replace('#', '')}_${f.li.variant_id}.jpg`);
            fs.writeFileSync(img, Buffer.from(await r.arrayBuffer()));
          }
        } catch (e) {
          img = undefined;
        }
      }
      ok = (await tell(text, TIMI, img)) && ok;
    }
    if (ok) timiSent.add(k);
    console.log('timi', k, ok);
  }

  // Labels: once per order. Complete (house number + zip, looked up when the order has
  // none) -> straight to mom. Anything missing -> to Itay with what is missing.
  const labelOrders = new Map();
  for (const f of found) {
    const k = `${f.domain}:${f.order.id}`;
    if (!labelsSent.has(k) && !labelOrders.has(k)) labelOrders.set(k, f);
  }
  for (const [k, f] of labelOrders) {
    try {
      const L = await makeLabels(f.order, f.domain);
      let sent;
      if (L.complete) {
        sent = await tell(`אמא, עוד חבילה אחת (${L.firstName || ''}, ${L.city || ''}) - שני דפים 🙏`, MOM);
        for (const file of L.files) sent = (await tell('', MOM, file)) && sent;
      } else {
        sent = await tell(`מדבקות ${f.order.name} לא נשלחו לאמא - חסר ${L.missing.join(' + ')}. צריך להשלים מול הלקוח.`, ME);
        for (const file of L.files) sent = (await tell('', ME, file)) && sent;
      }
      if (sent) labelsSent.add(k);
      console.log('labels', k, L.complete ? 'mom' : 'itay', L.zip, sent);
    } catch (e) {
      console.error('labels failed', k, String(e.message || e));
    }
  }

  save();
  if (!lines.length) return;
  const text = `נמכר זוג מהבית - צריך לשלוח\n\n${lines.join('\n\n')}`;
  console.log(text);
  console.log('whatsapp:', await tell(text));
})().catch((e) => {
  fs.appendFileSync(
    `${process.env.HOME}/ss_outlet_guard_FAILED.txt`,
    `${new Date().toISOString()} ${String(e.stack || e)}\n`
  );
  console.error('FAILED', e);
  process.exit(1);
});

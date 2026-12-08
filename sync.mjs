// Aggiorna il metafield prodotto seo.indicizzato (true = indicizzato da Google).
// Il tema (sections/product-recommendations.liquid) linka nell'HTML solo i prodotti con valore diverso da true.
//
//   node sync-indicizzazione.mjs --source=api [--max=1800] [--apply]
//        Controllo URL via API di Search Console (serve SC_KEY_FILE = JSON account di servizio,
//        aggiunto come utente della proprietà https://righinicasalinghi.it/). Limite Google: 2000 al giorno.
//   node sync-indicizzazione.mjs --source=csv --file=non-indicizzate.csv [--apply]
//        Export di Search Console (Pagine > non indicizzate): ogni URL che compare = NON indicizzato, gli altri = indicizzati.
//        Dati in ritardo di giorni: usare solo se manca l'API.
// Senza --apply non scrive nulla (prova a vuoto).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const STORE = 'q60r1w-ge.myshopify.com';
const SITE = 'https://righinicasalinghi.it/';
const STATE = process.env.STATE_FILE || path.join(import.meta.dirname, 'indicizzazione-stato.json');
const arg = Object.fromEntries(process.argv.slice(2).map(a => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? true]));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-'));

let shopTok;
async function gql(query, variables, mutate = false) {
  // Cloud: Admin API diretta (SHOPIFY_ADMIN_TOKEN, oppure SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET). Locale: Shopify CLI.
  if (process.env.SHOPIFY_ADMIN_TOKEN || process.env.SHOPIFY_CLIENT_ID) {
    if (!shopTok) {
      if (process.env.SHOPIFY_ADMIN_TOKEN) shopTok = process.env.SHOPIFY_ADMIN_TOKEN.trim();
      else {
        const tr = await fetch(`https://${STORE}/admin/oauth/access_token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_id: process.env.SHOPIFY_CLIENT_ID.trim(), client_secret: process.env.SHOPIFY_CLIENT_SECRET.trim(), grant_type: 'client_credentials' }) });
        const tt = await tr.text();
        let tj; try { tj = JSON.parse(tt); } catch { throw new Error(`Shopify token: risposta non JSON (HTTP ${tr.status}, ${tr.headers.get('content-type')}): ${tt.replace(/\s+/g, ' ').slice(0, 200)}`); }
        if (!tj.access_token) throw new Error(`Shopify token: ${tt.slice(0, 200)}`);
        if (!tj.scope) throw new Error('Il token Shopify non ha permessi (scope vuoto): nella Dev Dashboard aggiungi read_products e write_products, rilascia la versione e installa la app sul negozio.');
        shopTok = tj.access_token;
      }
    }
    for (let t = 0; ; t++) {
      const r = await (await fetch(`https://${STORE}/admin/api/2025-10/graphql.json`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-shopify-access-token': shopTok }, body: JSON.stringify({ query, variables }) })).json();
      if (r.errors?.some(e => e.extensions?.code === 'THROTTLED') && t < 8) { await new Promise(ok => setTimeout(ok, 2000 * (t + 1))); continue; }
      if (r.errors) throw new Error(JSON.stringify(r.errors));
      return r.data;
    }
  }
  const q = path.join(tmp, 'q.graphql'), v = path.join(tmp, 'v.json');
  fs.writeFileSync(q, query);
  const args = ['store', 'execute', '--store', STORE, '--query-file', q];
  if (variables) { fs.writeFileSync(v, JSON.stringify(variables)); args.push('--variable-file', v); }
  if (mutate) args.push('--allow-mutations');
  const out = execFileSync('shopify', args, { shell: true, encoding: 'utf8', maxBuffer: 1 << 28 });
  return JSON.parse(out.slice(out.search(/^\{/m)));
}

async function products() {
  const all = []; let after = null;
  for (;;) {
    const r = await gql(`query($a:String){ products(first:250, after:$a, query:"status:active published_status:published"){
      nodes{ id onlineStoreUrl metafield(namespace:"seo", key:"indicizzato"){ value } } pageInfo{ hasNextPage endCursor } } }`, { a: after });
    all.push(...r.products.nodes.filter(p => p.onlineStoreUrl).map(p => ({ id: p.id, url: p.onlineStoreUrl.split('?')[0], cur: p.metafield?.value === 'true' })));
    if (!r.products.pageInfo.hasNextPage) return all;
    after = r.products.pageInfo.endCursor;
  }
}

async function token() {
  const k = JSON.parse(process.env.SC_KEY_JSON || fs.readFileSync(process.env.SC_KEY_FILE, 'utf8'));
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: k.client_email, scope: 'https://www.googleapis.com/auth/webmasters.readonly', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })}`;
  const jwt = `${body}.${crypto.sign('RSA-SHA256', Buffer.from(body), k.private_key).toString('base64url')}`;
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }) });
  return (await r.json()).access_token;
}

async function viaApi(list) {
  if (!process.env.SC_KEY_FILE && !process.env.SC_KEY_JSON) throw new Error('Imposta SC_KEY_FILE con il JSON dell\'account di servizio (vedi intestazione).');
  const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {};
  // prima i non ancora indicizzati, poi i controllati da più tempo
  const queue = [...list].sort((a, b) => (a.cur - b.cur) || ((state[a.url]?.t ?? 0) - (state[b.url]?.t ?? 0))).slice(0, Number(arg.max ?? 1800));
  const tk = await token(); let stop = false, i = 0, done = 0;
  const worker = async () => {
    while (!stop && i < queue.length) {
      const p = queue[i++];
      let r;
      try { r = await fetch('https://searchconsole.googleapis.com/v1/urlInspection/index:inspect', { method: 'POST', signal: AbortSignal.timeout(30000), headers: { authorization: `Bearer ${tk}`, 'content-type': 'application/json' }, body: JSON.stringify({ inspectionUrl: p.url, siteUrl: SITE }) }); }
      catch (e) { console.log('Timeout/errore rete', p.url); continue; }
      if (r.status === 429) { stop = true; console.log('Quota Google raggiunta, mi fermo.'); return; }
      if (!r.ok) { console.log('Errore', r.status, p.url); continue; }
      const v = (await r.json()).inspectionResult?.indexStatusResult?.verdict;
      state[p.url] = { indexed: v === 'PASS', t: Date.now() }; done++;
      if (done % 50 === 0) { console.log(`Controllati ${done}/${queue.length}`); fs.writeFileSync(STATE, JSON.stringify(state)); }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  fs.writeFileSync(STATE, JSON.stringify(state));
  console.log(`Controllati ${done} URL.`);
  return u => state[u]?.indexed;
}

function viaCsv() {
  const non = new Set([...fs.readFileSync(arg.file, 'utf8').matchAll(/https?:\/\/[^\s,"';]+/g)].map(m => m[0].split('?')[0].replace(/\/$/, '')));
  return u => !non.has(u.replace(/\/$/, ''));
}

const list = await products();
const verdict = arg.source === 'api' ? await viaApi(list) : arg.source === 'csv' ? viaCsv() : (() => { throw new Error('Usa --source=api oppure --source=csv --file=...'); })();
const changes = list.map(p => ({ ...p, now: verdict(p.url) })).filter(p => p.now !== undefined && p.now !== p.cur);
console.log(`${list.length} prodotti online; indicizzati ora: ${list.filter(p => (verdict(p.url) ?? p.cur)).length}; da aggiornare: ${changes.length} (${changes.filter(c => c.now).length} -> true, ${changes.filter(c => !c.now).length} -> false)`);
if (!arg.apply) { console.log('Prova a vuoto: aggiungi --apply per scrivere.'); process.exit(0); }
for (let i = 0; i < changes.length; i += 25) {
  const m = changes.slice(i, i + 25).map(c => ({ ownerId: c.id, namespace: 'seo', key: 'indicizzato', type: 'boolean', value: String(!!c.now) }));
  const r = await gql(`mutation($m:[MetafieldsSetInput!]!){ metafieldsSet(metafields:$m){ userErrors{ message } } }`, { m }, true);
  if (r.metafieldsSet.userErrors.length) console.log(r.metafieldsSet.userErrors);
}
console.log('Fatto.');

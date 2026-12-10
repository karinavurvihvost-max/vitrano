import pg from 'pg';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, createHash, scryptSync, timingSafeEqual } from 'node:crypto';

const { Pool } = pg;
const DATABASE_URL = process.env.DATABASE_URL || '';
const requestDatabase = new AsyncLocalStorage();
const localPool = DATABASE_URL ? new Pool({
  connectionString: DATABASE_URL,
  ssl: DATABASE_URL.includes('neon.tech') ? { rejectUnauthorized: false } : undefined,
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 8000
}) : null;

// Each Cloudflare request supplies its own pg.Client. Hyperdrive pools the
// underlying database connections; Render keeps using the regular pg.Pool.
const pool = {
  query(...args) {
    const databaseClient = requestDatabase.getStore() || localPool;
    if (!databaseClient) throw Object.assign(new Error('Database not configured'), { status: 503 });
    return databaseClient.query(...args);
  },
  async connect() {
    const requestClient = requestDatabase.getStore();
    if (requestClient) {
      return {
        query: requestClient.query.bind(requestClient),
        release() {}
      };
    }
    if (!localPool) throw Object.assign(new Error('Database not configured'), { status: 503 });
    return localPool.connect();
  }
};
const hasDatabase = () => Boolean(requestDatabase.getStore() || localPool);

let ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || 'https://vitrano-storefront.pages.dev';
let ALLOWED_ORIGINS = new Set([ALLOWED_ORIGIN, 'https://vitrano-storefront.onrender.com', 'https://front.onrender.com']);
let OPEN_ADMIN_ACCESS = process.env.OPEN_ADMIN_ACCESS === 'true';
let ADMIN_API_TOKEN = process.env.ADMIN_API_TOKEN || '';
let TELEGRAM_EVENTS = null;

export function configureRuntime(config = {}) {
  if (typeof config.allowedOrigin === 'string' && config.allowedOrigin.startsWith('https://')) {
    ALLOWED_ORIGIN = config.allowedOrigin;
    ALLOWED_ORIGINS = new Set([ALLOWED_ORIGIN, 'https://vitrano-storefront.onrender.com', 'https://front.onrender.com']);
  }
  if (typeof config.adminApiToken === 'string') ADMIN_API_TOKEN = config.adminApiToken;
  if (typeof config.openAdminAccess === 'boolean') OPEN_ADMIN_ACCESS = config.openAdminAccess;
  if (config.telegramEvents && typeof config.telegramEvents.put === 'function') TELEGRAM_EVENTS = config.telegramEvents;
}

const RATE_WINDOW_MS = 60_000, RATE_MAX = 12, requests = new Map();

const json = (res, status, body) => {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': res.__corsOrigin || ALLOWED_ORIGIN,
    'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
    'access-control-allow-headers': 'content-type,authorization',
    'vary': 'Origin'
  });
  res.end(JSON.stringify(body));
};
function rateLimited(req) {
  const key = req.socket.remoteAddress || 'unknown', now = Date.now();
  const recent = (requests.get(key) || []).filter(t => now - t < RATE_WINDOW_MS);
  recent.push(now); requests.set(key, recent);
  return recent.length > RATE_MAX;
}
async function readBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1800000) { const e = new Error('Файл завеликий. Стисніть фото або виберіть інше.'); e.status = 413; throw e; }
  }
  try { return JSON.parse(raw || '{}'); }
  catch { const e = new Error('Invalid JSON'); e.status = 400; throw e; }
}
const clean = v => typeof v === 'string' ? v.trim() : '';
const safeString = (v, max = 160) => clean(v).slice(0, max);
const validPhone = v => /^[+\d()\s-]{9,20}$/.test(v);
const requireDb = () => { if (!hasDatabase()) { const e = new Error('Database not configured'); e.status = 503; throw e; } };
let productCategoriesReady = false;
async function ensureProductCategories() {
  requireDb();
  if (productCategoriesReady) return;
  await pool.query("CREATE TABLE IF NOT EXISTS product_categories (product_id uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE, category_id uuid NOT NULL REFERENCES categories(id) ON DELETE CASCADE, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(product_id, category_id))");
  await pool.query("CREATE INDEX IF NOT EXISTS product_categories_category_idx ON product_categories(category_id, product_id)");
  await pool.query("INSERT INTO product_categories(product_id, category_id) SELECT id, category_id FROM products WHERE category_id IS NOT NULL ON CONFLICT DO NOTHING");
  productCategoriesReady = true;
}
async function resolveProductCategoryIds(client, values) {
  const names = [...new Set((Array.isArray(values) ? values : [values]).map(v => safeString(v, 100)).filter(Boolean))].slice(0, 20);
  if (!names.length) throw Object.assign(new Error('Оберіть щонайменше одну категорію.'), {status: 400});
  const ids = [];
  for (const name of names) {
    const slug = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9а-яіїєґ]+/gi, '-').replace(/^-|-$/g, '').slice(0, 80) || 'other';
    const result = await client.query('insert into categories(name,slug) values($1,$2) on conflict(name) do update set name=excluded.name returning id', [name, slug]);
    ids.push(result.rows[0].id);
  }
  return ids;
}
const hashToken = token => createHash('sha256').update(token).digest('hex');

function htmlText(value='') {
  return String(value).replace(/<script\b[\s\S]*?<\/script>/gi,' ').replace(/<style\b[\s\S]*?<\/style>/gi,' ').replace(/<[^>]+>/g,' ')
    .replace(/&nbsp;|&#160;/gi,' ').replace(/&amp;/gi,'&').replace(/&quot;/gi,'"').replace(/&#039;|&apos;/gi,"'")
    .replace(/&lt;/gi,'<').replace(/&gt;/gi,'>').replace(/&#(\d+);/g,(_,n)=>String.fromCodePoint(Number(n)))
    .replace(/\s+/g,' ').trim();
}
function sigaSlug(value='') {
  return String(value).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g,'')
    .replace(/[^a-z0-9а-яіїєґ]+/gi,'-').replace(/^-+|-+$/g,'').slice(0,100) || 'product';
}
function attrValue(tag, attr) {
  const m = String(tag).match(new RegExp('\\b'+attr+'\\s*=\\s*"([^"]*)"','i'));
  return m ? m[1].replace(/&amp;/g,'&') : '';
}
function parseSigaHtmlPage(html) {
  const cards = [...String(html).matchAll(/<li\b(?=[^>]*class=["'][^"']*\bproduct\b[^"']*["'])[^>]*>[\s\S]*?<\/li>/gi)].map(m=>m[0]);
  const out = [];
  for (const card of cards) {
    const titleMatch = card.match(/<(?:h2|h3)[^>]*class=["'][^"']*woocommerce-loop-product__title[^"']*["'][^>]*>([\s\S]*?)<\/(?:h2|h3)>/i);
    const name = htmlText(titleMatch?.[1] || '');
    const linkTag = card.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>/i);
    let permalink = (linkTag?.[1] || '').replace(/&amp;/g,'&');
    try { permalink = new URL(permalink, 'https://siga-ua.net').href; } catch { continue; }
    if (!name || !permalink.startsWith('https://siga-ua.net/')) continue;
    const priceBlock = card.match(/<(?:span|p)[^>]*class=["'][^"']*(?:price|woocommerce-Price-amount)[^"']*["'][^>]*>([\s\S]*?)<\/(?:span|p)>/i);
    const priceText = htmlText(priceBlock?.[1] || card.match(/<bdi[^>]*>([\s\S]*?)<\/bdi>/i)?.[1] || '');
    const priceMatch = priceText.match(/[\d][\d\s.,]*/);
    if (!priceMatch) continue;
    const price = Number(priceMatch[0].replace(/\s/g,'').replace(/,/g,''));
    if (!Number.isFinite(price) || price <= 0) continue;
    const imgTag = card.match(/<img\b[^>]*>/i)?.[0] || '';
    let image = attrValue(imgTag,'data-src') || attrValue(imgTag,'data-lazy-src') || attrValue(imgTag,'src');
    try { image = image ? new URL(image,'https://siga-ua.net').href : ''; } catch { image=''; }
    const categoryMatch = card.match(/<(?:span|div)[^>]*class=["'][^"']*(?:ast-woo-product-category|product-category)[^"']*["'][^>]*>([\s\S]*?)<\/(?:span|div)>/i);
    let category = htmlText(categoryMatch?.[1] || '');
    if (!category) {
      const cls = card.match(/\bproduct_cat-([a-z0-9-]+)/i)?.[1] || '';
      const map = {'king-size':'King size','demi':'Demi','nano':'Nano','super-slims':'Super slims','bez-filtra':'Без фільтра','sticks-iqos':'Стіки для IQOS','elektronni-sigareti':'Електронні сигарети','duty-free':'Duty Free','aktsiz-ukraina':'Акциз Україна'};
      category = map[cls] || 'Інше';
    }
    out.push({name,permalink,price,image,category,sourceInStock:!(/outofstock/i.test(card)||/очікується/i.test(htmlText(card)))});
  }
  return out;
}
async function fetchSigaCatalog() {
  const apiItems = [];
  let apiWorked = false, totalPages = 20;
  for (let page=1; page<=Math.min(totalPages,20); page++) {
    try {
      const response = await fetch('https://siga-ua.net/wp-json/wc/store/v1/products?per_page=100&page='+page, {
        headers:{'accept':'application/json','user-agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36','accept-language':'uk-UA,uk;q=0.9,en-US;q=0.8,en;q=0.7','referer':'https://siga-ua.net/shop/'},
        signal:AbortSignal.timeout(12000)
      });
      if (!response.ok) { if(page===1) apiWorked=false; break; }
      const payload = await response.json();
      if (!Array.isArray(payload)) { if(page===1) apiWorked=false; break; }
      apiWorked = true;
      const headerPages = Number(response.headers.get('X-WP-TotalPages'));
      if (Number.isFinite(headerPages) && headerPages>0) totalPages=Math.min(headerPages,20);
      for (const p of payload) {
        const permalink = typeof p.permalink==='string' ? p.permalink : '';
        const rawPrice = Number(p.prices?.price);
        const minor = Number.isFinite(Number(p.prices?.currency_minor_unit)) ? Number(p.prices.currency_minor_unit) : 2;
        const price = rawPrice / Math.pow(10,minor);
        if (!p.name || !permalink.startsWith('https://siga-ua.net/') || !Number.isFinite(price) || price<=0) continue;
        apiItems.push({
          name:htmlText(p.name),permalink,price,
          image:Array.isArray(p.images) && p.images[0]?.src ? String(p.images[0].src) : '',
          category:Array.isArray(p.categories) && p.categories[0]?.name ? htmlText(p.categories[0].name) : 'Інше',
          sourceInStock:p.is_in_stock===true
        });
      }
      if (!payload.length || (Number.isFinite(headerPages) && page>=headerPages)) break;
    } catch (e) { if(page===1) apiWorked=false; break; }
  }
  if (apiWorked && apiItems.length) return {items:apiItems,source:'WooCommerce Store API'};
  const items = [];
  for (let page=1; page<=20; page++) {
    const path = page===1 ? 'https://siga-ua.net/shop/' : 'https://siga-ua.net/shop/page/'+page+'/';
    const response = await fetch(path,{headers:{'user-agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36','accept-language':'uk-UA,uk;q=0.9,en-US;q=0.8,en;q=0.7','referer':'https://siga-ua.net/shop/'},signal:AbortSignal.timeout(12000)});
    if (!response.ok) { if(page===1) throw new Error('Siga UA не віддає каталог (HTTP '+response.status+').'); break; }
    const html = await response.text();
    const found = parseSigaHtmlPage(html);
    if (!found.length) break;
    items.push(...found);
    if (!/woocommerce-pagination|page-numbers|Показано\s+\d+/i.test(html)) break;
  }
  const unique = [...new Map(items.map(p=>[p.permalink,p])).values()];
  if (!unique.length) throw new Error('Не вдалося розібрати товари Siga UA. Імпорт не виконувався.');
  return {items:unique,source:'HTML catalog'};
}
export async function importSigaCatalog() {
  requireDb();
  const {items,source} = await fetchSigaCatalog();
  if (!items.length) throw new Error('Каталог Siga UA порожній; базу не змінено.');
  const client=await pool.connect();
  let created=0, updated=0;
  try {
    await client.query('BEGIN');
    let supplier=(await client.query("select id from suppliers where name='Siga UA — імпорт' order by created_at limit 1")).rows[0];
    if(!supplier) supplier=(await client.query("insert into suppliers(name,contact_name,notes,is_active) values('Siga UA — імпорт','Імпорт каталогу','Імпортовані дані; перед публікацією перевірити право використання фото, ліцензійні та вікові вимоги.',true) returning id")).rows[0];
    for (const item of items) {
      const permalink = item.permalink;
      const sourceKey = createHash('sha256').update(permalink).digest('hex').slice(0,12);
      const sku = 'SIGA-'+sourceKey.toUpperCase();
      const slug = 'siga-'+sigaSlug(item.name).slice(0,90)+'-'+sourceKey;
      const categoryName = 'Siga UA — '+safeString(item.category || 'Інше',80);
      const categorySlug = 'siga-'+sigaSlug(item.category || 'other').slice(0,60);
      const cat = await client.query('insert into categories(name,slug,is_visible) values($1,$2,false) on conflict(name) do update set name=excluded.name returning id',[categoryName,categorySlug]);
      const image = typeof item.image==='string' && item.image.startsWith('https://') ? item.image.slice(0,1000) : '';
      const meta = JSON.stringify({siga_source_url:permalink,siga_source:'siga-ua.net',siga_source_category:item.category||'Інше',siga_source_in_stock:Boolean(item.sourceInStock),siga_imported_at:new Date().toISOString(),siga_needs_review:true});
      const existing = (await client.query("select id from products where characteristics->>'siga_source_url'=$1 or sku=$2 limit 1",[permalink,sku])).rows[0];
      let productId;
      if(existing) {
        productId=existing.id;
        await client.query("update products set sku=$2,name=$3,slug=$4,description=$5,category_id=$6,image_urls=$7,main_image_url=$8,is_visible=false,characteristics=coalesce(characteristics,'{}'::jsonb)||$9::jsonb,updated_at=now() where id=$1",
          [productId,sku,safeString(item.name,180),slug,'Імпортовано з Siga UA. Перевірити актуальність ціни, наявність, документи та право використання зображення перед публікацією.',cat.rows[0].id,image?[image]:[],image||null,meta]);
        updated++;
      } else {
        const p=await client.query('insert into products(sku,name,slug,description,characteristics,category_id,image_urls,main_image_url,is_visible) values($1,$2,$3,$4,$5::jsonb,$6,$7,$8,false) returning id',
          [sku,safeString(item.name,180),slug,'Імпортовано з Siga UA. Перевірити актуальність ціни, наявність, документи та право використання зображення перед публікацією.',meta,cat.rows[0].id,image?[image]:[],image||null]);
        productId=p.rows[0].id; created++;
      }
      await client.query("insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active) values($1,$2,null,$3,'check',true) on conflict(product_id,supplier_id) do update set retail_price=excluded.retail_price,purchase_cost=null,availability='check',is_active=true,updated_at=now()",
        [productId,supplier.id,Number(item.price.toFixed(2))]);
    }
    await client.query('insert into audit_log(action,entity_type,details) values($1,$2,$3)',
      ['catalog.import','product',JSON.stringify({source:'siga-ua.net',source_method:source,found:items.length,created,updated,hidden:true})]);
    await client.query('COMMIT');
    return {ok:true,source,found:items.length,created,updated,hidden:true,message:'Імпорт завершено. Товари залишені прихованими до перевірки наявності, ліцензійних вимог і прав на зображення.'};
  } catch(e) {
    await client.query('ROLLBACK').catch(()=>{});
    throw e;
  } finally { client.release(); }
}

const passwordHash = password => scryptSync(password, 'vitrano-customer-v1', 64).toString('hex');
async function ensureWarehouseSchema() {
  await pool.query('alter table suppliers add column if not exists min_order_items integer');
  await pool.query("update suppliers set min_order_items=case when name='Склад 1' then 5 when name='Склад 2' then 2 else 1 end where min_order_items is null");
}


let manualSalesSchemaPromise = null;
async function ensureManualSalesSchema() {
  if (manualSalesSchemaPromise) return manualSalesSchemaPromise;
  manualSalesSchemaPromise = (async function () {
    await pool.query(`CREATE TABLE IF NOT EXISTS manual_sales (
      id uuid primary key default gen_random_uuid(),
      sale_number bigint generated by default as identity unique,
      source text not null, source_other text, customer_name text not null default '',
      notes text not null default '', expenses numeric(12,2) not null default 0 check (expenses >= 0),
      status text not null default 'completed' check (status in ('completed','cancelled','returned')),
      created_at timestamptz not null default now()
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS manual_sale_items (
      id uuid primary key default gen_random_uuid(),
      sale_id uuid not null references manual_sales(id) on delete cascade,
      product_id uuid references products(id) on delete set null,
      offer_id uuid references supplier_offers(id) on delete set null,
      supplier_id uuid references suppliers(id) on delete set null,
      product_name_snapshot text not null, warehouse_name_snapshot text not null,
      purchase_cost_snapshot numeric(12,2) not null check (purchase_cost_snapshot >= 0),
      unit_price numeric(12,2) not null check (unit_price >= 0),
      quantity integer not null check (quantity between 1 and 10000),
      line_total numeric(12,2) generated always as (unit_price * quantity) stored
    )`);
    await pool.query('create index if not exists manual_sales_created_idx on manual_sales(created_at desc)');
    await pool.query('create index if not exists manual_sale_items_sale_idx on manual_sale_items(sale_id)');
  })();
  try { await manualSalesSchemaPromise; }
  catch (error) { manualSalesSchemaPromise = null; throw error; }
}

async function ensureCustomerAddressSchema() {
  await pool.query(`create table if not exists customer_addresses (
    id uuid primary key default gen_random_uuid(),
    customer_id uuid not null references customers(id) on delete cascade,
    label text not null default 'Адреса доставки',
    full_name text not null default '',
    phone text not null default '',
    carrier text not null check (carrier in ('nova_poshta','ukrposhta')),
    region text not null default '',
    city text not null,
    branch text not null,
    is_default boolean not null default false,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )`);
  // Upgrade the earlier address-book schema in place without deleting saved rows.
  await pool.query("alter table customer_addresses add column if not exists label text not null default 'Адреса доставки'");
  await pool.query("alter table customer_addresses add column if not exists full_name text not null default ''");
  await pool.query("alter table customer_addresses add column if not exists region text not null default ''");
  await pool.query("alter table customer_addresses add column if not exists is_default boolean not null default false");
  await pool.query("alter table customer_addresses add column if not exists updated_at timestamptz not null default now()");
  await pool.query("alter table customer_addresses add column if not exists recipient_name text");
  await pool.query("update customer_addresses set full_name=recipient_name where (full_name is null or full_name='') and recipient_name is not null and recipient_name<>''");
  await pool.query('create index if not exists customer_addresses_customer_idx on customer_addresses(customer_id, created_at desc)');
}
async function ensureCustomerAuthSchema() {
  await pool.query('alter table customers add column if not exists password_hash text');
  await pool.query('alter table customers add column if not exists session_token_hash text');
  await pool.query('alter table customers add column if not exists session_expires_at timestamptz');
}
async function customerFromRequest(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7);
  if (token.length < 32 || token.length > 200) return null;
  await ensureCustomerAuthSchema();
  const { rows } = await pool.query('select id,full_name,phone from customers where session_token_hash=$1 and session_expires_at>now() limit 1',[hashToken(token)]);
  return rows[0] || null;
}

const telegramBotTokenVerification = new Map();
async function isVitranoTelegramBotRequest(req) {
  const token = safeString(req.headers['x-telegram-bot-token'], 120);
  if (!token || token.length < 30) return false;
  const now = Date.now();
  const cached = telegramBotTokenVerification.get(token);
  if (cached && now - cached.checkedAt < 60_000) return cached.valid;
  try {
    const response = await fetch('https://api.telegram.org/bot' + token + '/getMe', {
      method: 'GET',
      headers: { 'accept': 'application/json' },
      signal: AbortSignal.timeout(5000)
    });
    const result = await response.json();
    const valid = response.ok && result?.ok === true
      && String(result.result?.username || '').toLowerCase() === 'vitrano_ua_bot';
    if (telegramBotTokenVerification.size > 20) {
      const firstKey = telegramBotTokenVerification.keys().next().value;
      telegramBotTokenVerification.delete(firstKey);
    }
    telegramBotTokenVerification.set(token, { valid, checkedAt: now });
    return valid;
  } catch {
    return false;
  }
}

export async function handle(req, res, requestClient = null) {
  if (requestClient) {
    return requestDatabase.run(requestClient, () => handleRequest(req, res));
  }
  return handleRequest(req, res);
}

async function handleRequest(req, res) {
  const origin = req.headers.origin;
  const isAllowedOrigin = value => {
    if (!value) return false;
    if (ALLOWED_ORIGINS.has(value)) return true;
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return false;
      const host = parsed.hostname.toLowerCase();
      return host === 'vitrano-storefront-git.pages.dev'
        || host.endsWith('.vitrano-storefront-git.pages.dev');
    } catch {
      return false;
    }
  };
  if (origin && !isAllowedOrigin(origin)) return json(res, 403, { error: 'Origin is not allowed' });
  const corsOrigin = origin && isAllowedOrigin(origin) ? origin : ALLOWED_ORIGIN;
  res.__corsOrigin = corsOrigin;
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'access-control-allow-origin': corsOrigin, 'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS', 'access-control-allow-headers': 'content-type,authorization', 'access-control-max-age': '600', vary: 'Origin' });
    return res.end();
  }
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  try {
    if (hasDatabase() && ['/api/admin/suppliers','/api/admin/suppliers/visibility','/api/admin/suppliers/create','/api/admin/suppliers/offers','/api/warehouses'].includes(url.pathname)) await ensureWarehouseSchema();

    // VITRANO customer support chat — replies are handled only in the admin panel
    if (req.method === 'POST' && url.pathname === '/api/chat/messages') {
      requireDb();
      if (rateLimited(req)) return json(res,429,{error:'Забагато повідомлень. Спробуйте за хвилину.'});
      const b=await readBody(req), message=safeString(b.message,1200);
      if (!message) return json(res,400,{error:'Напишіть повідомлення.'});
      let token=safeString(b.token,100);
      if (!/^[a-f0-9]{64}$/.test(token)) token=randomBytes(32).toString('hex');
      const tokenHash=hashToken(token);
      await pool.query(`create table if not exists support_chat_messages (
        id bigserial primary key, conversation_hash text not null, sender text not null check(sender in ('customer','manager')),
        message text not null, created_at timestamptz not null default now()
      )`);
      const ins=await pool.query("insert into support_chat_messages(conversation_hash,sender,message) values($1,'customer',$2) returning id,created_at",[tokenHash,message]);
      return json(res,201,{message:{id:ins.rows[0].id,sender:'customer',message,created_at:ins.rows[0].created_at},token});
    }
    if (req.method === 'GET' && url.pathname === '/api/chat/messages') {
      requireDb();
      const token=safeString(url.searchParams.get('token'),100);
      if(!/^[a-f0-9]{64}$/.test(token)) return json(res,400,{error:'Некоректний діалог.'});
      await pool.query(`create table if not exists support_chat_messages (
        id bigserial primary key, conversation_hash text not null, sender text not null check(sender in ('customer','manager')),
        message text not null, created_at timestamptz not null default now()
      )`);
      const {rows}=await pool.query('select id,sender,message,created_at from support_chat_messages where conversation_hash=$1 order by id asc limit 200',[hashToken(token)]);
      return json(res,200,{messages:rows});
    }
    // Private, read-only order integration for the VITRANO Telegram bot.
    // Authenticate the bot by checking the supplied token with Telegram getMe;
    // only the exact VITRANO_ua_Bot identity is accepted. No customer PII is returned.
    const botOrderStatusMatch = url.pathname.match(/^\/api\/bot\/orders\/([0-9a-f-]{36})\/status$/i);
    if (url.pathname.startsWith('/api/bot/')) {
      requireDb();
      if (rateLimited(req)) return json(res, 429, { error: 'Too many bot API requests.' });
      if (!(await isVitranoTelegramBotRequest(req))) {
        return json(res, 401, { error: 'Telegram bot authentication failed.' });
      }
      if (req.method === 'GET' && url.pathname === '/api/bot/orders') {
        const recent = url.searchParams.get('recent') === '1';
        const sinceRaw = url.searchParams.get('since');
        const since = sinceRaw ? new Date(sinceRaw) : new Date(Date.now() - 24 * 60 * 60 * 1000);
        if (!Number.isFinite(since.getTime())) return json(res, 400, { error: 'Invalid since timestamp.' });
        const limit = Math.max(1, Math.min(50, Math.trunc(Number(url.searchParams.get('limit')) || (recent ? 10 : 25))));
        const { rows } = await pool.query(`
          select o.id,o.order_number,o.status,o.subtotal,o.created_at,
            o.customer_name,o.customer_phone,o.carrier,o.region,o.city,o.branch,
            o.payment_status,o.delivery_status,o.ttn,
            coalesce(s.name,'Склад') as warehouse_name,
            coalesce((
              select json_agg(json_build_object(
                'name',i.product_name_snapshot,
                'sku',i.sku_snapshot,
                'quantity',i.quantity,
                'unit_price',i.unit_price,
                'line_total',i.line_total,
                'supplier_cost',i.supplier_cost_snapshot
              ) order by i.id)
              from order_items i where i.order_id=o.id
            ),'[]'::json) as items,
            coalesce((select bool_and(i.supplier_cost_snapshot is not null) from order_items i where i.order_id=o.id),false) as profit_is_complete,
            (select sum((i.unit_price-coalesce(i.supplier_cost_snapshot,0))*i.quantity) from order_items i where i.order_id=o.id) as profit
          from orders o
          left join suppliers s on s.id=o.supplier_id
          where o.archived_at is null
            and (${recent ? 'true' : 'o.created_at > $1'})
          order by o.created_at ${recent ? 'desc' : 'asc'}
          limit ${recent ? '$1' : '$2'}
        `, recent ? [limit] : [since, limit]);
        return json(res, 200, { orders: rows });
      }
      if (req.method === 'GET' && url.pathname === '/api/bot/summary') {
        const { rows } = await pool.query(`
          select
            count(*) filter(where created_at >= now()-interval '7 days')::int as orders_7d,
            count(*) filter(where created_at >= now()-interval '7 days' and status in ('new','checking'))::int as pending_7d,
            count(*) filter(where archived_at is null and status in ('new','checking'))::int as currently_pending,
            coalesce(sum(subtotal) filter(where created_at >= now()-interval '7 days' and status not in ('cancelled','returned')),0)::numeric(12,2) as revenue_7d
          from orders
        `);
        const { rows: sources } = await pool.query(`
          select
            coalesce(nullif(attribution_source,''),'direct') as source,
            count(*)::int as orders,
            coalesce(sum(subtotal),0)::numeric(12,2) as revenue
          from orders
          where created_at >= now()-interval '7 days'
            and status not in ('cancelled','returned')
          group by 1
          order by orders desc, revenue desc
          limit 10
        `);
        return json(res, 200, { summary: rows[0] || {}, sources_7d: sources });
      }
      if (req.method === 'PATCH' && botOrderStatusMatch) {
        const body = await readBody(req);
        const status = safeString(body.status, 30);
        const allowed = ['new','checking','confirmed','sent_to_supplier','shipped','delivered','cancelled','returned'];
        if (!allowed.includes(status)) return json(res, 400, { error: 'Invalid order status.' });
        const { rows } = await pool.query(
          'update orders set status=$1,updated_at=now() where id=$2 and archived_at is null returning id,order_number,status,subtotal,created_at',
          [status, botOrderStatusMatch[1]]
        );
        if (!rows.length) return json(res, 404, { error: 'Order not found.' });
        return json(res, 200, { order: rows[0] });
      }
      return json(res, 404, { error: 'Unknown bot API endpoint.' });
    }

    if (req.method === 'GET' && url.pathname === '/api/health') {
      let databaseConnected = false;
      if (hasDatabase()) { try { await pool.query('select 1'); databaseConnected = true; } catch (error) { console.error('Database health check failed:', error.message); } }
      return json(res, 200, { ok: true, service: 'vitrano-api', databaseConfigured: Boolean(pool), databaseConnected });
    }
    if (req.method === 'GET' && url.pathname === '/api/storefront-settings') {
      requireDb();
      const {rows}=await pool.query("select setting_value from storefront_settings where setting_key='hero_banner' limit 1");
      const value=rows[0]?.setting_value||{}; return json(res,200,{hero_banner:value.hero_banner||value.banners?.[0]||value,hero_banners:Array.isArray(value.banners)?value.banners: [value.hero_banner||value]});
    }
    if (req.method === 'GET' && url.pathname === '/api/categories') {
      await ensureProductCategories();
      const { rows } = await pool.query('select distinct c.id,c.name,c.slug,c.sort_order from categories c join product_categories pc on pc.category_id=c.id join products p on p.id=pc.product_id where c.is_visible=true and p.is_visible=true order by c.sort_order,c.name');
      return json(res, 200, { categories: rows });
    }
    if (req.method === 'GET' && url.pathname === '/api/products') {
      await ensureProductCategories();
      const q = safeString(url.searchParams.get('q'), 80);
      const category = safeString(url.searchParams.get('category'), 80);
      const params = [], filters = ['p.is_visible=true'];
      if (q) { params.push('%' + q.replace(/[\\%_]/g, '\\$&') + '%'); filters.push(`(p.name ilike $1 escape '\\\\' or coalesce(p.description,'') ilike $1 escape '\\\\')`); }
      if (category) { params.push(category); filters.push(`exists (select 1 from product_categories pcx join categories cx on cx.id=pcx.category_id where pcx.product_id=p.id and cx.slug=${params.length})`); }
      const pageLimit = Math.max(1, Math.min(24, Math.trunc(Number(url.searchParams.get('limit')) || 24)));
      const offset = Math.max(0, Math.trunc(Number(url.searchParams.get('offset')) || 0));
      const totalResult = await pool.query(`
        select count(*)::int as count
        from products p
        where ${filters.join(' and ')}
          and exists (
            select 1 from supplier_offers so
            where so.product_id=p.id and so.is_active=true and so.retail_price is not null
          )
      `, params);
      const pageParams = [...params, pageLimit, offset];
      const limitParam = pageParams.length - 1;
      const offsetParam = pageParams.length;
      const { rows } = await pool.query(`
        select p.id,p.sku,p.name,p.slug,p.description,p.characteristics,p.category_id,p.image_urls,p.main_image_url,p.promo_price,p.promotion_start,p.promotion_end,
          coalesce(rv.average_rating,0)::numeric(2,1) as average_rating,coalesce(rv.review_count,0)::int as review_count,
          (select coalesce(json_agg(json_build_object('id',cx.id,'name',cx.name,'slug',cx.slug) order by cx.sort_order,cx.name),'[]'::json) from product_categories pcx join categories cx on cx.id=pcx.category_id where pcx.product_id=p.id and cx.is_visible=true) as categories,
          coalesce(json_agg(json_build_object('id',o.id,'supplier_id',o.supplier_id,'supplier_name',s.name,'retail_price',o.retail_price,'availability',o.availability,'last_checked_at',o.last_checked_at))
            filter (where o.id is not null and o.retail_price is not null), '[]'::json) as offers
        from products p
        left join supplier_offers o on o.product_id=p.id and o.is_active=true
        left join suppliers s on s.id=o.supplier_id and s.is_active=true
        left join (select product_id,avg(rating)::numeric(2,1) as average_rating,count(*)::int as review_count from reviews where status='published' group by product_id) rv on rv.product_id=p.id
        where ${filters.join(' and ')}
        group by p.id,rv.average_rating,rv.review_count order by p.name asc
        limit $${limitParam} offset $${offsetParam}
      `, pageParams);
      return json(res, 200, {
        products: rows.filter(p => p.offers.length > 0),
        totalCount: Number(totalResult.rows[0]?.count) || 0,
        limit: pageLimit,
        offset
      });
    }
    const publicReviewMatch=url.pathname.match(/^\/api\/products\/([0-9a-f-]{36})\/reviews$/i);
    if(publicReviewMatch&&req.method==='GET'){
      requireDb();
      const {rows}=await pool.query("select r.id,r.rating,r.body,r.admin_reply,r.created_at,coalesce(c.full_name,'Покупець') as customer_name from reviews r left join customers c on c.id=r.customer_id where r.product_id=$1 and r.status='published' order by r.created_at desc limit 50",[publicReviewMatch[1]]);
      return json(res,200,{reviews:rows});
    }
    if(publicReviewMatch&&req.method==='POST'){
      if(rateLimited(req))return json(res,429,{error:'Забагато спроб. Спробуйте пізніше.'});
      requireDb();
      const b=await readBody(req),rating=Number(b.rating),body=safeString(b.body,1200);
      if(!Number.isInteger(rating)||rating<1||rating>5)return json(res,400,{error:'Оберіть оцінку від 1 до 5 зірок.'});
      if(body.length>1200)return json(res,400,{error:'Відгук задовгий.'});
      const p=await pool.query('select id from products where id=$1 and is_visible=true',[publicReviewMatch[1]]);
      if(!p.rows.length)return json(res,404,{error:'Товар не знайдено.'});
      await pool.query("insert into reviews(product_id,rating,body,status) values($1,$2,$3,'pending')",[publicReviewMatch[1],rating,body||null]);
      return json(res,201,{message:'Дякуємо! Відгук надіслано на перевірку перед публікацією.'});
    }
    if (url.pathname.startsWith('/api/customer/')) {
      requireDb(); await ensureCustomerAuthSchema();
      if (req.method === 'POST' && url.pathname === '/api/customer/register') {
        if (rateLimited(req)) return json(res,429,{error:'Забагато спроб. Спробуйте через хвилину.'});
        const b=await readBody(req), name=safeString(b.full_name,120), phone=safeString(b.phone,30).replace(/[()\\s-]/g,''), password=String(b.password||'');
        if(name.length<2||!validPhone(phone)||password.length<8||password.length>100) return json(res,400,{error:'Вкажіть ім’я, телефон і пароль від 8 символів.'});
        const existing=await pool.query('select id,password_hash,exists(select 1 from orders o where o.customer_id=customers.id) as has_orders from customers where phone=$1 limit 1',[phone]);
        if(existing.rows.length && (existing.rows[0].password_hash || existing.rows[0].has_orders)) return json(res,409,{error:'Цей номер уже пов’язаний із замовленнями або кабінетом. Для безпеки зверніться до підтримки, щоб підтвердити номер.'});
        const token=randomBytes(32).toString('base64url');
        const result=await pool.query('insert into customers(full_name,phone,password_hash,session_token_hash,session_expires_at) values($1,$2,$3,$4,now()+interval \'30 days\') on conflict(phone) do update set full_name=excluded.full_name,password_hash=excluded.password_hash,session_token_hash=excluded.session_token_hash,session_expires_at=excluded.session_expires_at,updated_at=now() returning id,full_name,phone',[name,phone,passwordHash(password),hashToken(token)]);
        await pool.query(`create table if not exists site_analytics_events (
          id bigserial primary key, visitor_hash text not null, event_type text not null check(event_type in ('visit','registration')),
          page_path text not null default '/', created_at timestamptz not null default now()
        )`);
        await pool.query("insert into site_analytics_events(visitor_hash,event_type,page_path) values($1,'registration','/account')",
          [createHash('sha256').update('customer:'+result.rows[0].id).digest('hex')]);
        return json(res,201,{token,customer:result.rows[0]});
      }
      if (req.method === 'POST' && url.pathname === '/api/customer/login') {
        if (rateLimited(req)) return json(res,429,{error:'Забагато спроб. Спробуйте пізніше.'});
        const b=await readBody(req), phone=safeString(b.phone,30).replace(/[()\\s-]/g,''), password=String(b.password||'');
        const {rows}=await pool.query('select id,full_name,phone,password_hash from customers where phone=$1 and password_hash is not null limit 1',[phone]);
        const supplied=Buffer.from(passwordHash(password));
        if(!rows.length||supplied.length!==Buffer.from(rows[0].password_hash).length||!timingSafeEqual(supplied,Buffer.from(rows[0].password_hash))) return json(res,401,{error:'Невірний номер телефону або пароль.'});
        const token=randomBytes(32).toString('base64url');
        await pool.query('update customers set session_token_hash=$1,session_expires_at=now()+interval \'30 days\' where id=$2',[hashToken(token),rows[0].id]);
        return json(res,200,{token,customer:{id:rows[0].id,full_name:rows[0].full_name,phone:rows[0].phone}});
      }
      if (req.method === 'POST' && url.pathname === '/api/customer/logout') { const customer=await customerFromRequest(req); if(customer) await pool.query('update customers set session_token_hash=null,session_expires_at=null where id=$1',[customer.id]); return json(res,200,{ok:true}); }
      if (req.method === 'GET' && url.pathname === '/api/customer/me') {
        const customer=await customerFromRequest(req); if(!customer)return json(res,401,{error:'Увійдіть до кабінету.'});
        const {rows}=await pool.query('select o.id,o.order_number,o.status,o.payment_status,o.delivery_status,o.subtotal,o.created_at,o.carrier,o.region,o.city,o.branch,o.ttn,s.name as warehouse_name,coalesce((select json_agg(json_build_object(\'name\',i.product_name_snapshot,\'product_id\',i.product_id,\'offer_id\',i.offer_id,\'quantity\',i.quantity,\'unit_price\',i.unit_price,\'line_total\',i.line_total)) from order_items i where i.order_id=o.id),\'[]\'::json) as items from orders o left join suppliers s on s.id=o.supplier_id where o.customer_id=$1 order by o.created_at desc limit 50',[customer.id]);
        return json(res,200,{customer,orders:rows});
      }
      if (url.pathname.startsWith('/api/customer/addresses')) {
        const customer=await customerFromRequest(req);
        if(!customer)return json(res,401,{error:'Увійдіть до кабінету.'});
        await ensureCustomerAddressSchema();
        const addressMatch=url.pathname.match(/^\/api\/customer\/addresses(?:\/([0-9a-f-]{36}))?$/i);
        if(!addressMatch)return json(res,404,{error:'Адресу не знайдено.'});
        const addressId=addressMatch[1]||null;
        if(req.method==='GET'){
          const {rows}=await pool.query('select id,label,full_name,phone,carrier,region,city,branch,is_default,created_at,updated_at from customer_addresses where customer_id=$1 order by is_default desc,updated_at desc',[customer.id]);
          return json(res,200,{addresses:rows});
        }
        if(req.method==='POST'||req.method==='PATCH'){
          const b=await readBody(req),label=safeString(b.label||'Адреса доставки',60),full_name=safeString(b.full_name,120),phone=safeString(b.phone,30),carrier=b.carrier,region=safeString(b.region,100),city=safeString(b.city,100),branch=safeString(b.branch,160),makeDefault=b.is_default===true;
          if(label.length<2||full_name.length<3||!validPhone(phone)||!['nova_poshta','ukrposhta'].includes(carrier)||region.length<2||city.length<2||branch.length<1)return json(res,400,{error:'Перевірте назву адреси, отримувача, телефон, службу доставки, область, місто та відділення.'});
          if(req.method==='PATCH'&&!addressId)return json(res,400,{error:'Не вказано адресу для оновлення.'});
          const client=await pool.connect();
          try{
            await client.query('BEGIN');
            if(addressId){const exists=await client.query('select id from customer_addresses where id=$1 and customer_id=$2 for update',[addressId,customer.id]);if(!exists.rows.length){await client.query('ROLLBACK');return json(res,404,{error:'Адресу не знайдено.'})}}
            const existingCount=await client.query('select count(*)::int as n from customer_addresses where customer_id=$1',[customer.id]);
            const shouldBeDefault=makeDefault||(req.method==='POST'&&Number(existingCount.rows[0].n)===0);
            if(shouldBeDefault)await client.query('update customer_addresses set is_default=false,updated_at=now() where customer_id=$1',[customer.id]);
            let result;
            if(req.method==='POST')result=await client.query('insert into customer_addresses(customer_id,label,full_name,phone,carrier,region,city,branch,is_default) values($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id,label,full_name,phone,carrier,region,city,branch,is_default,created_at,updated_at',[customer.id,label,full_name,phone.replace(/[()\\s-]/g,''),carrier,region,city,branch,shouldBeDefault]);
            else result=await client.query('update customer_addresses set label=$1,full_name=$2,phone=$3,carrier=$4,region=$5,city=$6,branch=$7,is_default=$8,updated_at=now() where id=$9 and customer_id=$10 returning id,label,full_name,phone,carrier,region,city,branch,is_default,created_at,updated_at',[label,full_name,phone.replace(/[()\\s-]/g,''),carrier,region,city,branch,makeDefault,addressId,customer.id]);
            await client.query('COMMIT');return json(res,req.method==='POST'?201:200,{address:result.rows[0],message:'Адресу збережено.'});
          }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e}finally{client.release()}
        }
        if(req.method==='DELETE'&&addressId){
          const client=await pool.connect();try{await client.query('BEGIN');const {rows}=await client.query('delete from customer_addresses where id=$1 and customer_id=$2 returning id,is_default',[addressId,customer.id]);if(!rows.length){await client.query('ROLLBACK');return json(res,404,{error:'Адресу не знайдено.'})}if(rows[0].is_default){const next=await client.query('select id from customer_addresses where customer_id=$1 order by updated_at desc limit 1',[customer.id]);if(next.rows.length)await client.query('update customer_addresses set is_default=true,updated_at=now() where id=$1',[next.rows[0].id])}await client.query('COMMIT');return json(res,200,{ok:true,message:'Адресу видалено.'})}catch(e){await client.query('ROLLBACK').catch(()=>{});throw e}finally{client.release()}
        }
        return json(res,405,{error:'Метод не підтримується.'});
      }
      if (req.method === 'PATCH' && url.pathname === '/api/customer/profile') {
        const customer=await customerFromRequest(req);
        if(!customer)return json(res,401,{error:'Увійдіть до кабінету.'});
        const b=await readBody(req), name=safeString(b.full_name,120);
        if(name.length<3)return json(res,400,{error:'Вкажіть ім’я та прізвище.'});
        const {rows}=await pool.query('update customers set full_name=$1,updated_at=now() where id=$2 returning id,full_name,phone',[name,customer.id]);
        return json(res,200,{customer:rows[0],message:'Профіль збережено.'});
      }
      return json(res,404,{error:'Маршрут кабінету не знайдено.'});
    }
    if (req.method === 'POST' && url.pathname === '/api/analytics/install') {
      requireDb();
      if (rateLimited(req)) return json(res,429,{error:'Спробуйте пізніше.'});
      const b=await readBody(req);
      const installId=String(b.installation_id||'');
      const platform=safeString(b.platform||'other',30);
      const source=safeString(b.source||'standalone',30);
      if(!/^[a-f0-9-]{36}$/i.test(installId)) return json(res,400,{error:'Некоректний ідентифікатор встановлення.'});
      if(!['android','ios','desktop','other'].includes(platform)) return json(res,400,{error:'Некоректна платформа.'});
      if(!['appinstalled','standalone'].includes(source)) return json(res,400,{error:'Некоректне джерело.'});
      await pool.query(`create table if not exists pwa_installs (
        installation_id text primary key,
        platform text not null,
        first_seen timestamptz not null default now(),
        last_seen timestamptz not null default now(),
        source text not null
      )`);
      await pool.query(`insert into pwa_installs(installation_id,platform,source)
        values($1,$2,$3)
        on conflict(installation_id) do update set
          last_seen=now(),
          platform=excluded.platform,
          source=case when pwa_installs.source='appinstalled' then pwa_installs.source else excluded.source end`,
        [installId,platform,source]);
      return json(res,200,{ok:true});
    }
    if (req.method === 'POST' && url.pathname === '/api/analytics/visit') {
      requireDb();
      if (rateLimited(req)) return json(res,429,{error:'Спробуйте пізніше.'});
      const b=await readBody(req);
      const visitor=String(b.visitor_id||'');
      const path=safeString(b.path||'/',200);
      if(!/^[a-f0-9-]{20,80}$/i.test(visitor)) return json(res,400,{error:'Некоректний ідентифікатор відвідувача.'});
      await pool.query(`create table if not exists site_analytics_events (
        id bigserial primary key, visitor_hash text not null, event_type text not null check(event_type in ('visit','registration')),
        page_path text not null default '/', created_at timestamptz not null default now()
      )`);
      const visitorHash=createHash('sha256').update(visitor).digest('hex');
      await pool.query(`insert into site_analytics_events(visitor_hash,event_type,page_path)
        select $1,'visit',$2 where not exists (
          select 1 from site_analytics_events where visitor_hash=$1 and event_type='visit'
          and created_at > now()-interval '30 minutes'
        )`,[visitorHash,path]);
      return json(res,200,{ok:true});
    }
    if (req.method === 'POST' && url.pathname === '/api/orders') {
      if (rateLimited(req)) return json(res, 429, { error: 'Забагато спроб. Спробуйте пізніше.' });
      requireDb();
      const body = await readBody(req);
      const idempotencyKey = safeString(body.idempotency_key,80);
      if (!/^[0-9a-f-]{36}$/i.test(idempotencyKey)) return json(res,400,{error:'Не вдалося перевірити повторне надсилання. Оновіть сторінку та спробуйте ще раз.'});
      const customer_name = safeString(body.customer_name,120), customer_phone = safeString(body.customer_phone,30);
      const carrier = body.carrier, region = safeString(body.region,100), city = safeString(body.city,100), branch = safeString(body.branch,160);
      const attributionSource = safeString(body.attribution_source,80);
      const attributionMedium = safeString(body.attribution_medium,80);
      const attributionCampaign = safeString(body.attribution_campaign,120);
      const attributionLandingPage = safeString(body.attribution_landing_page,240);
      const items = Array.isArray(body.items) ? body.items : [];
      if (customer_name.length < 3 || !validPhone(customer_phone) || !['nova_poshta','ukrposhta'].includes(carrier) || region.length < 2 || city.length < 2 || branch.length < 1)
        return json(res,400,{error:'Перевірте ім’я, телефон, спосіб доставки, місто та відділення.'});
      if (!items.length || items.length > 50) return json(res,400,{error:'Кошик порожній або містить забагато позицій.'});
      const merged = new Map();
      for (const item of items) {
        const offer_id = safeString(item.offer_id,80), quantity = Number(item.quantity);
        if (!/^[0-9a-f-]{36}$/i.test(offer_id) || !Number.isInteger(quantity) || quantity < 1 || quantity > 99)
          return json(res,400,{error:'Некоректна позиція кошика.'});
        merged.set(offer_id,(merged.get(offer_id)||0)+quantity);
        if (merged.get(offer_id)>99) return json(res,400,{error:'Завелика кількість одного товару.'});
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`create table if not exists order_idempotency_keys (idempotency_key text primary key, order_id uuid not null references orders(id) on delete cascade, created_at timestamptz not null default now())`);
        await client.query('select pg_advisory_xact_lock(hashtext($1))',[idempotencyKey]);
        const {rows: priorOrders}=await client.query(`select o.id,o.order_number,o.status,o.subtotal,o.created_at from order_idempotency_keys k join orders o on o.id=k.order_id where k.idempotency_key=$1`,[idempotencyKey]);
        if(priorOrders.length){await client.query('COMMIT');const prior=priorOrders[0];return json(res,200,{order:{id:prior.id,order_number:prior.order_number,status:prior.status,subtotal:prior.subtotal,created_at:prior.created_at},message:'Це замовлення вже було прийнято.'})}
        const ids = [...merged.keys()];
        const { rows: offers } = await client.query(`
          select o.id,o.product_id,o.supplier_id,o.retail_price,o.purchase_cost,o.availability,
            case when p.promo_price>0 and p.promo_price<o.retail_price and (p.promotion_start is null or p.promotion_start<=now()) and (p.promotion_end is null or p.promotion_end>=now()) then p.promo_price else o.retail_price end as effective_price,
            s.name as supplier_name,p.name as product_name,p.sku as product_sku
          from supplier_offers o join products p on p.id=o.product_id
          join suppliers s on s.id=o.supplier_id
          where o.id=any($1::uuid[]) and o.is_active=true and p.is_visible=true and s.is_active=true
          for share of o`, [ids]);
        if (offers.length !== ids.length) { await client.query('ROLLBACK'); return json(res,409,{error:'Деякі товари більше недоступні. Оновіть кошик.'}); }
        if (offers.some(o=>o.availability!=='available'||o.retail_price===null||Number(o.retail_price)<0)) {
          await client.query('ROLLBACK'); return json(res,409,{error:'Наявність або ціна деяких товарів змінилася. Перевірте кошик.'});
        }
        if (new Set(offers.map(o=>o.supplier_id)).size!==1) {
          await client.query('ROLLBACK'); return json(res,400,{error:'Одне замовлення може містити товари лише одного постачальника. Розділіть кошик.'});
        }
        if (new Set(offers.map(o=>String(o.supplier_name||'').trim())).size!==1) {
          await client.query('ROLLBACK'); return json(res,400,{error:'Не можна поєднувати товари зі складу 1 та складу 2 в одному замовленні. Очистіть кошик і виберіть один склад.'});
        }
        const supplierName = String(offers[0].supplier_name || '').trim();
        if(!['Склад 1','Склад 2'].includes(supplierName)){
          await client.query('ROLLBACK');
          return json(res,400,{error:'Зараз доступні лише Склад 1 та Склад 2. Оберіть один із них.'});
        }
        const minResult = await client.query('select coalesce(min_order_items,case when name=$1 then 5 when name=$2 then 2 else 1 end) as minimum from suppliers where id=$3',['Склад 1','Склад 2',offers[0].supplier_id]);
        const minimumItems = Number(minResult.rows[0]?.minimum) || (supplierName === 'Склад 1' ? 5 : 2);
        const totalItems = ids.reduce((sum,id)=>sum+(merged.get(id)||0),0);
        if (totalItems < minimumItems) {
          await client.query('ROLLBACK');
          return json(res,400,{error:'Мінімальне замовлення для «'+supplierName+'» — '+minimumItems+' товари. Зараз у кошику: '+totalItems+'. Додайте ще '+(minimumItems-totalItems)+'.'});
        }
        const byId = new Map(offers.map(o=>[o.id,o]));
        const subtotal = ids.reduce((sum,id)=>sum+Number(byId.get(id).effective_price)*merged.get(id),0);
        if (!Number.isFinite(subtotal)||subtotal<=0) { await client.query('ROLLBACK'); return json(res,400,{error:'Некоректна сума замовлення.'}); }
        // Prevent accidental repeat orders: same phone, warehouse and exact basket within 24 hours.
        const basketFingerprint = JSON.stringify(ids.map(id=>({offer_id:id,quantity:merged.get(id)})).sort((a,b)=>a.offer_id.localeCompare(b.offer_id)));
        const {rows: duplicateOrders} = await client.query(`
          select o.id,o.order_number,o.created_at
          from orders o
          where regexp_replace(coalesce(o.customer_phone,''),'\\D','','g')=regexp_replace($1,'\\D','','g')
            and o.supplier_id=$2
            and o.archived_at is null
            and o.created_at > now()-interval '24 hours'
            and lower(trim(coalesce(o.status,''))) not in ('cancelled','returned','скасовано','повернення','відмінено')
            and (select coalesce(jsonb_agg(jsonb_build_object('offer_id',i.offer_id::text,'quantity',i.quantity) order by i.offer_id::text),'[]'::jsonb)
                 from order_items i where i.order_id=o.id)=$3::jsonb
          order by o.created_at desc limit 1
        `,[customer_phone,offers[0].supplier_id,basketFingerprint]);
        if(duplicateOrders.length){
          const previous=duplicateOrders[0];
          await client.query('ROLLBACK');
          return json(res,409,{error:'Схоже, ви вже оформили таке саме замовлення №'+previous.order_number+' протягом останніх 24 годин. Щоб уникнути дублювання, нове замовлення не створено. Якщо вам потрібне ще одне, зв’яжіться з магазином.' ,duplicate_order_number:previous.order_number});
        }
        const { rows: customerRows } = await client.query(`
          insert into customers(full_name,phone) values($1,$2)
          on conflict(phone) do update set full_name=excluded.full_name,updated_at=now()
          returning id`,[customer_name,customer_phone]);
        const { rows: orders } = await client.query(`
          insert into orders(
            customer_id,customer_name,customer_phone,carrier,region,city,branch,supplier_id,
            status,payment_status,delivery_status,subtotal,
            attribution_source,attribution_medium,attribution_campaign,attribution_landing_page
          )
          values($1,$2,$3,$4,$5,$6,$7,$8,'new','unpaid','not_shipped',$9,$10,$11,$12,$13)
          returning id,order_number,status,subtotal,created_at`,
          [
            customerRows[0].id,customer_name,customer_phone,carrier,region,city,branch,
            offers[0].supplier_id,subtotal,attributionSource||null,attributionMedium||null,
            attributionCampaign||null,attributionLandingPage||null
          ]);
        const order=orders[0];
        await client.query('insert into order_idempotency_keys(idempotency_key,order_id) values($1,$2)',[idempotencyKey,order.id]);
        for (const id of ids) {
          const o=byId.get(id);
          await client.query(`insert into order_items(order_id,product_id,offer_id,product_name_snapshot,sku_snapshot,supplier_cost_snapshot,unit_price,quantity)
            values($1,$2,$3,$4,$5,$6,$7,$8)`,
            [order.id,o.product_id,o.id,o.product_name,o.product_sku,o.purchase_cost,o.effective_price,merged.get(id)]);
        }
        await client.query('COMMIT');
        if (TELEGRAM_EVENTS) {
          try {
            const notification = {
              type: 'new_order',
              order_id: order.id,
              order_number: order.order_number,
              subtotal: Number(order.subtotal),
              created_at: order.created_at,
              warehouse: offers[0]?.supplier_name || '',
              items: ids.map(id => {
                const item = byId.get(id);
                return { name: item?.product_name || 'Товар', quantity: merged.get(id) };
              })
            };
            await TELEGRAM_EVENTS.put('order:event:' + order.id, JSON.stringify(notification), { expirationTtl: 60 * 60 * 24 * 30 });
          } catch (eventError) {
            console.error('Telegram order notification queue failed:', eventError.message);
          }
        }
        return json(res,201,{order:{id:order.id,order_number:order.order_number,status:order.status,subtotal:order.subtotal,created_at:order.created_at},message:'Замовлення прийнято. Очікуйте підтвердження наявності.'});
      } catch (e) { await client.query('ROLLBACK').catch(()=>{}); throw e; }
      finally { client.release(); }
    }

    if (req.method === 'GET' && url.pathname === '/api/warehouses') {
      requireDb();
      const {rows}=await pool.query("select id,name,is_active,coalesce(min_order_items,case when name='Склад 1' then 3 when name='Склад 2' then 2 else 1 end) as min_order_items from suppliers where is_active=true and name in ('Склад 1','Склад 2') order by name");
      return json(res,200,{warehouses:rows});
    }

    if (url.pathname.startsWith('/api/admin/')) {
      requireDb();
      const configured = ADMIN_API_TOKEN;
      if (!OPEN_ADMIN_ACCESS) {
        if (!configured) return json(res,503,{error:'Адмін-доступ ще не налаштований.'});
        if ((req.headers.authorization || '') !== 'Bearer ' + configured) return json(res,401,{error:'Потрібна авторизація адміністратора.'});
      }
      if(url.pathname==='/api/admin/installs'&&req.method==='GET'){
        const {rows}=await pool.query(`
          select installation_id,platform,first_seen,last_seen,source
          from pwa_installs
          order by last_seen desc nulls last, first_seen desc
          limit 2000
        `);
        return json(res,200,{installs:rows});
      }
      if(url.pathname==='/api/admin/customers'&&req.method==='GET'){
        const search=safeString(new URL(req.url,'http://localhost').searchParams.get('q')||'',100);
        const {rows}=await pool.query(`
          select c.id,c.full_name,c.phone,c.created_at,
            count(distinct o.id)::int as orders_count,
            coalesce(sum(o.subtotal),0)::numeric as orders_total
          from customers c
          left join orders o on o.customer_id=c.id
          where ($1='' or c.full_name ilike '%'||$1||'%' or c.phone ilike '%'||$1||'%')
          group by c.id,c.full_name,c.phone,c.created_at
          order by c.created_at desc nulls last,c.id desc
          limit 1000
        `,[search]);
        return json(res,200,{customers:rows});
      }
      if(url.pathname==='/api/admin/analytics'&&req.method==='GET'){
        await pool.query(`create table if not exists pwa_installs (
          installation_id text primary key, platform text not null,
          first_seen timestamptz not null default now(), last_seen timestamptz not null default now(), source text not null
        )`);

        await pool.query(`create table if not exists site_analytics_events (
          id bigserial primary key, visitor_hash text not null, event_type text not null check(event_type in ('visit','registration')),
          page_path text not null default '/', created_at timestamptz not null default now()
        )`);
        const {rows}=await pool.query(`
          select
            (select count(distinct visitor_hash)::int from site_analytics_events where event_type='visit') as unique_visitors_total,
            (select count(*)::int from site_analytics_events where event_type='visit') as visits_total,
            (select count(*)::int from site_analytics_events where event_type='registration') as registrations_total,
            (select count(distinct visitor_hash)::int from site_analytics_events where event_type='visit' and created_at >= date_trunc('day',now() at time zone 'Europe/Kyiv') at time zone 'Europe/Kyiv') as visitors_today,
            (select count(*)::int from site_analytics_events where event_type='visit' and created_at >= (((now() at time zone 'Europe/Kyiv')::date - 6)::timestamp at time zone 'Europe/Kyiv')) as visits_7d,
            (select count(*)::int from site_analytics_events where event_type='registration' and created_at >= (((now() at time zone 'Europe/Kyiv')::date - 6)::timestamp at time zone 'Europe/Kyiv')) as registrations_7d,
            (select count(*)::int from customers) as customer_accounts_total,
            (select count(*)::int from pwa_installs) as installs_total,
            (select count(*)::int from pwa_installs where first_seen >= date_trunc('day',now() at time zone 'Europe/Kyiv') at time zone 'Europe/Kyiv') as installs_today,
            (select count(*)::int from pwa_installs where first_seen >= now()-interval '7 days') as installs_7d,
            (select count(*)::int from pwa_installs where platform='android') as installs_android,
            (select count(*)::int from pwa_installs where platform='ios') as installs_ios,
            (select count(*)::int from pwa_installs where platform in ('desktop','other')) as installs_other
        `);
        const daily=await pool.query(`
          with days as (
            select generate_series(
              (now() at time zone 'Europe/Kyiv')::date - 6,
              (now() at time zone 'Europe/Kyiv')::date,
              interval '1 day'
            )::date as day
          )
          select to_char(days.day,'DD.MM') as day,
            coalesce(v.visitors,0)::int as visitors,
            coalesce(v.visits,0)::int as visits,
            coalesce(r.registrations,0)::int as registrations
          from days
          left join (
            select (created_at at time zone 'Europe/Kyiv')::date as d,
              count(distinct visitor_hash) as visitors, count(*) as visits
            from site_analytics_events
            where event_type='visit'
              and created_at >= (((now() at time zone 'Europe/Kyiv')::date - 6)::timestamp at time zone 'Europe/Kyiv')
            group by 1
          ) v on v.d=days.day
          left join (
            select (created_at at time zone 'Europe/Kyiv')::date as d, count(*) as registrations
            from site_analytics_events
            where event_type='registration'
              and created_at >= (((now() at time zone 'Europe/Kyiv')::date - 6)::timestamp at time zone 'Europe/Kyiv')
            group by 1
          ) r on r.d=days.day
          order by days.day`);
        return json(res,200,{analytics:rows[0],daily:daily.rows,note:'Загальна кількість кабінетів включає всі записи в базі. Успішні реєстрації рахуються окремо з моменту запуску лічильника; старі реєстрації не відновлюються. У таблиці показані унікальні відвідувачі та всі відвідування за кожен календарний день за київським часом.'});
      }
      if (url.pathname === '/api/admin/chat/conversations' && req.method === 'GET') {
        await pool.query(`create table if not exists support_chat_messages (
          id bigserial primary key, conversation_hash text not null, sender text not null check(sender in ('customer','manager')),
          message text not null, created_at timestamptz not null default now()
        )`);
        const {rows}=await pool.query(`
          select distinct on (conversation_hash) conversation_hash,
            first_value(id) over(partition by conversation_hash order by id) as first_message_id,
            first_value(created_at) over(partition by conversation_hash order by id) as started_at,
            sender as last_sender,message as last_message,created_at as last_at,
            (select count(*)::int from support_chat_messages x where x.conversation_hash=m.conversation_hash and x.sender='customer') as customer_messages,
            (select count(*)::int from support_chat_messages x where x.conversation_hash=m.conversation_hash and x.sender='manager') as manager_messages
          from support_chat_messages m
          order by conversation_hash, id desc
        `);
        return json(res,200,{conversations:rows});
      }
      if (url.pathname === '/api/admin/chat/messages' && req.method === 'GET') {
        const conversation=safeString(url.searchParams.get('conversation'),64);
        if(!/^[a-f0-9]{64}$/.test(conversation))return json(res,400,{error:'Некоректний діалог.'});
        const {rows}=await pool.query('select id,sender,message,created_at from support_chat_messages where conversation_hash=$1 order by id asc limit 300',[conversation]);
        return json(res,200,{messages:rows});
      }
      if (url.pathname === '/api/admin/chat/reply' && req.method === 'POST') {
        if(rateLimited(req))return json(res,429,{error:'Забагато запитів. Спробуйте пізніше.'});
        const b=await readBody(req),conversation=safeString(b.conversation_hash,64),message=safeString(b.message,1200);
        if(!/^[a-f0-9]{64}$/.test(conversation)||!message)return json(res,400,{error:'Перевірте діалог і текст відповіді.'});
        const exists=await pool.query('select 1 from support_chat_messages where conversation_hash=$1 limit 1',[conversation]);
        if(!exists.rowCount)return json(res,404,{error:'Діалог не знайдено.'});
        const {rows}=await pool.query("insert into support_chat_messages(conversation_hash,sender,message) values($1,'manager',$2) returning id,sender,message,created_at",[conversation,message]);
        return json(res,201,{message:rows[0]});
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/storefront-settings') {
        const {rows}=await pool.query("select setting_value from storefront_settings where setting_key='hero_banner' limit 1");
        return json(res,200,{hero_banner:rows[0]?.setting_value||{}});
      }
      if (req.method === 'PATCH' && url.pathname === '/api/admin/storefront-settings') {
        const b=await readBody(req);
        const cleanBanner=x=>({eyebrow:safeString(x?.eyebrow,100),title:safeString(x?.title,180),description:safeString(x?.description,500),button_text:safeString(x?.button_text,60),background:['blue','light','dark','purple','green','image'].includes(x?.background)?x.background:'blue',image_url:typeof x?.image_url==='string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(x.image_url) && x.image_url.length<=1500000 ? x.image_url : ''});
        let banners;
        if(Array.isArray(b.banners)){if(b.banners.length!==5)return json(res,400,{error:'Потрібно передати рівно 5 банерів.'});banners=b.banners.map(cleanBanner);if(banners.some(x=>x.background==='image'?!x.image_url:(!x.title||!x.description||!x.button_text)))return json(res,400,{error:'Для банера-конструктора заповніть заголовок, опис і кнопку, а для готового зображення завантажте картинку.'});for(let i=0;i<5;i++){const raw=b.banners[i]?.image_url;if(typeof raw==='string'&&raw.startsWith('data:image/')&&!banners[i].image_url)return json(res,400,{error:'Фото банера №'+(i+1)+' завелике або формат не підтримується.'});}}
        else {const value=cleanBanner(b);if(!value.title||!value.description||!value.button_text)return json(res,400,{error:'Заповніть заголовок, опис і текст кнопки.'});if(typeof b.image_url==='string'&&b.image_url.startsWith('data:image/')&&!value.image_url)return json(res,400,{error:'Фото завелике або формат не підтримується.'});banners=[value,value,value,value,value];}
        const payload={hero_banner:banners[0],banners};
        await pool.query("insert into storefront_settings(setting_key,setting_value,updated_at) values('hero_banner',$1::jsonb,now()) on conflict(setting_key) do update set setting_value=excluded.setting_value,updated_at=now()",[JSON.stringify(payload)]);
        await pool.query("insert into audit_log(action,entity_type,details) values($1,$2,$3)",['storefront.banner.update','storefront_settings',JSON.stringify({count:banners.length,titles:banners.map(x=>x.title)})]);
        return json(res,200,{message:'Усі 5 банерів збережено.',hero_banner:banners[0],hero_banners:banners});
      }

      if (req.method === 'POST' && url.pathname === '/api/admin/import-siga') {
        const result = await importSigaCatalog();
        return json(res,200,result);
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/overview') {
        await ensureManualSalesSchema();
        const [p,o,s,fin,manual] = await Promise.all([
          pool.query('select count(*)::int as count from products'),
          pool.query('select count(*) filter(where archived_at is null)::int as count, count(*) filter(where archived_at is not null)::int as archived_count from orders'),
          pool.query('select count(*)::int as count from suppliers where is_active=true'),
          pool.query(`with documents as (
            select o.id,o.created_at,sum(i.unit_price*i.quantity) as gross_sales,
              sum(coalesce(i.supplier_cost_snapshot,0)*i.quantity) as recorded_cost,
              sum((i.unit_price-coalesce(i.supplier_cost_snapshot,0))*i.quantity) as estimated_profit,
              bool_or(i.supplier_cost_snapshot is null) as missing_cost,0::numeric(12,2) as expenses
            from orders o join order_items i on i.order_id=o.id
            where o.archived_at is null and lower(trim(o.status)) not in ('cancelled','returned','скасовано','повернення','відмінено')
            group by o.id
            union all
            select m.id,m.created_at,sum(i.unit_price*i.quantity),sum(i.purchase_cost_snapshot*i.quantity),
              sum((i.unit_price-i.purchase_cost_snapshot)*i.quantity),
              bool_or(i.purchase_cost_snapshot is null),m.expenses
            from manual_sales m join manual_sale_items i on i.sale_id=m.id
            where m.status='completed' group by m.id,m.created_at,m.expenses
          ) select coalesce(sum(gross_sales),0)::numeric(12,2) as gross_sales,
            coalesce(sum(recorded_cost),0)::numeric(12,2) as recorded_cost,
            coalesce(sum(estimated_profit-expenses),0)::numeric(12,2) as estimated_profit,
            count(*) filter(where missing_cost)::int as orders_missing_cost from documents`),
          pool.query("select count(*)::int as count from manual_sales where status='completed'")
        ]);
        const f=fin.rows[0];
        return json(res,200,{products:p.rows[0].count,orders:o.rows[0].count,archived_orders:o.rows[0].archived_count,suppliers:s.rows[0].count,manual_sales:manual.rows[0].count,
          revenue:f.estimated_profit,profit:f.orders_missing_cost===0?f.estimated_profit:null,estimated_profit:f.estimated_profit,gross_sales:f.gross_sales,recorded_cost:f.recorded_cost,
          orders_missing_cost:f.orders_missing_cost,note:f.orders_missing_cost?'Чистий прибуток не можна підтвердити: є замовлення без зафіксованої собівартості.':'Прибуток включає інтернет-замовлення та ручні продажі за зафіксованою собівартістю.'});
      }
      if(req.method==='GET'&&url.pathname==='/api/admin/reviews'){
        const {rows}=await pool.query("select r.id,r.product_id,r.rating,r.body,r.status,r.admin_reply,r.created_at,p.name as product_name,coalesce(c.full_name,'Покупець') as customer_name from reviews r join products p on p.id=r.product_id left join customers c on c.id=r.customer_id order by case when r.status='pending' then 0 else 1 end,r.created_at desc limit 300");
        return json(res,200,{reviews:rows});
      }
      const reviewAdminMatch=url.pathname.match(/^\/api\/admin\/reviews\/([0-9a-f-]{36})$/i);
      if(req.method==='PATCH'&&reviewAdminMatch){
        const b=await readBody(req),status=safeString(b.status,20),reply=safeString(b.admin_reply,1200);
        if(!['pending','published','rejected'].includes(status))return json(res,400,{error:'Некоректний статус відгуку.'});
        await pool.query('update reviews set status=$1,admin_reply=$2 where id=$3',[status,reply||null,reviewAdminMatch[1]]);
        await pool.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',['review.moderate','review',reviewAdminMatch[1],JSON.stringify({status})]);
        return json(res,200,{message:'Відгук оновлено.'});
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/products') {
        await ensureProductCategories();
        const {rows}=await pool.query(`select p.id,p.sku,p.name,p.slug,p.description,p.characteristics,p.category_id,p.image_urls,p.main_image_url,p.promo_price,p.promotion_start,p.promotion_end,p.is_visible,
          coalesce((select cx.name from product_categories pcx join categories cx on cx.id=pcx.category_id where pcx.product_id=p.id order by cx.sort_order,cx.name limit 1),'Інше') as category,
          coalesce((select json_agg(json_build_object('id',cx.id,'name',cx.name,'slug',cx.slug) order by cx.sort_order,cx.name) from product_categories pcx join categories cx on cx.id=pcx.category_id where pcx.product_id=p.id),'[]'::json) as categories,
          coalesce(json_agg(json_build_object('id',o.id,'supplier_id',o.supplier_id,'supplier_name',s.name,'retail_price',o.retail_price,'purchase_cost',o.purchase_cost,'availability',o.availability,'is_active',o.is_active)) filter(where o.id is not null),'[]'::json) as offers
          from products p left join supplier_offers o on o.product_id=p.id left join suppliers s on s.id=o.supplier_id group by p.id order by p.created_at desc`);
        return json(res,200,{products:rows});
      }
      if (url.pathname === '/api/admin/manual-sales/catalog' && req.method === 'GET') {
        await ensureManualSalesSchema();
        const {rows}=await pool.query(`
          select p.id,p.sku,p.name,
            coalesce(json_agg(json_build_object('offer_id',o.id,'warehouse_id',s.id,'warehouse_name',s.name,
              'retail_price',o.retail_price,'purchase_cost',o.purchase_cost,'availability',o.availability,
              'offer_active',o.is_active,'supplier_active',s.is_active)
              order by s.name) filter(where o.id is not null and s.id is not null),'[]'::json) as offers
          from products p
          left join supplier_offers o on o.product_id=p.id
          left join suppliers s on s.id=o.supplier_id and s.name ~ '^Склад [0-9]+$'
          group by p.id,p.sku,p.name
          order by p.name
        `);
        return json(res,200,{products:rows});
      }
      if (url.pathname === '/api/admin/manual-sales' && req.method === 'GET') {
        await ensureManualSalesSchema();
        const {rows}=await pool.query(`
          select m.id,m.sale_number,m.source,m.source_other,m.customer_name,m.notes,m.expenses,m.status,m.created_at,
            coalesce(sum(i.unit_price*i.quantity),0)::numeric(12,2) as gross_sales,
            coalesce(sum(i.purchase_cost_snapshot*i.quantity),0)::numeric(12,2) as recorded_cost,
            coalesce(sum((i.unit_price-i.purchase_cost_snapshot)*i.quantity)-m.expenses,0)::numeric(12,2) as profit,
            coalesce(json_agg(json_build_object('product_name',i.product_name_snapshot,'warehouse_name',i.warehouse_name_snapshot,
              'quantity',i.quantity,'unit_price',i.unit_price,'purchase_cost',i.purchase_cost_snapshot,
              'line_total',i.line_total,'line_profit',(i.unit_price-i.purchase_cost_snapshot)*i.quantity)
              order by i.id) filter(where i.id is not null),'[]'::json) as items
          from manual_sales m left join manual_sale_items i on i.sale_id=m.id
          group by m.id order by m.created_at desc limit 300
        `);
        return json(res,200,{sales:rows,count:rows.length});
      }
      if (url.pathname === '/api/admin/manual-sales' && req.method === 'POST') {
        await ensureManualSalesSchema();
        const b=await readBody(req);
        const allowedSources=['OLX','Facebook','TikTok','Prom.ua','Instagram','Telegram','Viber / WhatsApp','Особистий продаж','Інше'];
        const source=safeString(b.source,80), sourceOther=safeString(b.source_other,100);
        const customer=safeString(b.customer_name,160), notes=safeString(b.notes,1200);
        const expenses=b.expenses==null||b.expenses===''?0:Number(b.expenses);
        const items=Array.isArray(b.items)?b.items:[];
        if(!allowedSources.includes(source)) return json(res,400,{error:'Оберіть джерело продажу зі списку.'});
        if(source==='Інше'&&!sourceOther) return json(res,400,{error:'Вкажіть назву іншого джерела.'});
        if(!Number.isFinite(expenses)||expenses<0||expenses>10000000) return json(res,400,{error:'Перевірте суму додаткових витрат.'});
        if(!items.length||items.length>100) return json(res,400,{error:'Додайте щонайменше одну позицію.'});
        const normalized=[];
        for(const item of items){
          const offerId=safeString(item.offer_id,50), quantity=Number(item.quantity);
          const unitPrice=item.unit_price==null||item.unit_price===''?null:Number(item.unit_price);
          if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(offerId)||
            !Number.isInteger(quantity)||quantity<1||quantity>10000||
            (unitPrice!==null&&(!Number.isFinite(unitPrice)||unitPrice<0||unitPrice>10000000)))
            return json(res,400,{error:'Перевірте товар, склад, кількість та ціну продажу в кожній позиції.'});
          normalized.push({offerId,quantity,unitPrice});
        }
        const offerIds=[...new Set(normalized.map(x=>x.offerId))], client=await pool.connect();
        try {
          await client.query('BEGIN');
          const {rows:offers}=await client.query(`
            select o.id,o.product_id,o.supplier_id,o.retail_price,o.purchase_cost,p.name as product_name,s.name as warehouse_name
            from supplier_offers o join products p on p.id=o.product_id join suppliers s on s.id=o.supplier_id
            where o.id=any($1::uuid[]) and s.name ~ '^Склад [0-9]+
          `,[offerIds]);
          const byId=new Map(offers.map(x=>[String(x.id),x]));
          if(offers.length!==offerIds.length) throw Object.assign(new Error('Одна з вибраних складських пропозицій більше недоступна. Оновіть форму.'),{status:409});
          const prepared=[]; let gross=0,cost=0;
          for(const item of normalized){
            const offer=byId.get(item.offerId);
            if(offer.purchase_cost===null) throw Object.assign(new Error('Для товару «'+offer.product_name+'» на складі «'+offer.warehouse_name+'» не задано закупівельну ціну. Спочатку заповніть собівартість у картці товару.'),{status:400});
            const purchaseCost=Number(offer.purchase_cost);
            const unitPrice=item.unitPrice===null?(offer.retail_price===null?null:Number(offer.retail_price)):item.unitPrice;
            if(unitPrice===null||!Number.isFinite(unitPrice)||unitPrice<0) throw Object.assign(new Error('Для товару «'+offer.product_name+'» вкажіть ціну продажу.'),{status:400});
            gross+=unitPrice*item.quantity; cost+=purchaseCost*item.quantity;
            prepared.push({offer,quantity:item.quantity,unitPrice,purchaseCost});
          }
          const {rows:sales}=await client.query('insert into manual_sales(source,source_other,customer_name,notes,expenses,status) values($1,$2,$3,$4,$5,$6) returning id,sale_number,created_at',
            [source,source==='Інше'?sourceOther:null,customer,notes,expenses,'completed']);
          const sale=sales[0];
          for(const item of prepared){
            await client.query('insert into manual_sale_items(sale_id,product_id,offer_id,supplier_id,product_name_snapshot,warehouse_name_snapshot,purchase_cost_snapshot,unit_price,quantity) values($1,$2,$3,$4,$5,$6,$7,$8,$9)',
              [sale.id,item.offer.product_id,item.offer.id,item.offer.supplier_id,item.offer.product_name,item.offer.warehouse_name,item.purchaseCost,item.unitPrice,item.quantity]);
          }
          const profit=Number((gross-cost-expenses).toFixed(2));
          await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',
            ['manual_sale.create','manual_sale',sale.id,JSON.stringify({source,source_other:source==='Інше'?sourceOther:null,items:prepared.length,gross_sales:Number(gross.toFixed(2)),recorded_cost:Number(cost.toFixed(2)),expenses,profit})]);
          await client.query('COMMIT');
          return json(res,201,{sale:{id:sale.id,sale_number:sale.sale_number,source,source_other:source==='Інше'?sourceOther:null,gross_sales:Number(gross.toFixed(2)),recorded_cost:Number(cost.toFixed(2)),expenses,profit,created_at:sale.created_at},message:'Ручний продаж збережено та включено до загальної фінансової статистики.'});
        } catch(e) { await client.query('ROLLBACK').catch(()=>{}); throw e; }
        finally { client.release(); }
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/orders/archive') {
        const {rows}=await pool.query(`select o.*,s.name as supplier_name,coalesce((select json_agg(json_build_object('name',i.product_name_snapshot,'quantity',i.quantity,'unit_price',i.unit_price,'line_total',i.line_total)) from order_items i where i.order_id=o.id),'[]'::json) as items from orders o left join suppliers s on s.id=o.supplier_id where o.archived_at is not null order by o.created_at desc limit 1000`);
        return json(res,200,{orders:rows,count:rows.length});
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/orders') {
        const {rows}=await pool.query(`select o.*,s.name as supplier_name,coalesce((select json_agg(json_build_object('name',i.product_name_snapshot,'quantity',i.quantity,'unit_price',i.unit_price,'line_total',i.line_total)) from order_items i where i.order_id=o.id),'[]'::json) as items from orders o left join suppliers s on s.id=o.supplier_id where o.archived_at is null order by o.created_at desc limit 300`);
        return json(res,200,{orders:rows});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/suppliers/visibility') {
        const b=await readBody(req), name=safeString(b.name,100), visible=b.visible===true;
        if(!['Склад 1','Склад 2'].includes(name)) return json(res,400,{error:'Доступні лише Склад 1 та Склад 2.'});
        const result=await pool.query('update suppliers set is_active=$1 where name=$2 returning id,name,is_active,min_order_items',[visible,name]);
        if(!result.rowCount) return json(res,404,{error:'Склад не знайдено в налаштуваннях.'});
        return json(res,200,{supplier:result.rows[0],message:visible?'Склад знову показується покупцям.':'Склад приховано від покупців.'});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/suppliers/create') {
        const b=await readBody(req), name=safeString(b.name,100), min=Math.floor(Number(b.min_order_items));
        if(!['Склад 1','Склад 2'].includes(name)||!Number.isInteger(min)||min<1||min>100) return json(res,400,{error:'Налаштовувати можна лише Склад 1 та Склад 2. Мінімум — від 1 до 100 товарів.'});
        let existing=await pool.query('select id from suppliers where name=$1 order by created_at limit 1',[name]);
        let result;
        if(existing.rowCount) result=await pool.query('update suppliers set min_order_items=$1,updated_at=now() where id=$2 returning id,name,is_active,min_order_items',[min,existing.rows[0].id]);
        else result=await pool.query('insert into suppliers(name,is_active,min_order_items) values($1,false,$2) returning id,name,is_active,min_order_items',[name,min]);
        return json(res,200,{supplier:result.rows[0],message:'Налаштування складу збережено. Увімкніть його, коли асортимент буде готовий.'});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/suppliers/offers') {
        const b=await readBody(req), productId=safeString(b.product_id,50), name=safeString(b.warehouse_name,100), price=Number(b.retail_price), cost=b.purchase_cost==null||b.purchase_cost===''?null:Number(b.purchase_cost), availability=['available','check','unavailable'].includes(b.availability)?b.availability:'check';
        if(!['Склад 1','Склад 2'].includes(name)||!productId||!Number.isFinite(price)||price<=0||(cost!==null&&(!Number.isFinite(cost)||cost<0))) return json(res,400,{error:'Доступні лише Склад 1 та Склад 2. Перевірте товар, ціну продажу та собівартість.'});
        const supplier=await pool.query('select id,name from suppliers where name=$1 order by created_at limit 1',[name]);
        if(!supplier.rowCount) return json(res,404,{error:'Спочатку створіть склад.'});
        const product=await pool.query('select id,name from products where id=$1',[productId]);
        if(!product.rowCount) return json(res,404,{error:'Існуючий товар не знайдено.'});
        const offer=await pool.query("insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active) values($1,$2,$3,$4,$5,true) on conflict(product_id,supplier_id) do update set purchase_cost=excluded.purchase_cost,retail_price=excluded.retail_price,availability=excluded.availability,is_active=true,updated_at=now() returning id,product_id,supplier_id,retail_price,purchase_cost,availability,is_active",[productId,supplier.rows[0].id,cost,price,availability]);
        await pool.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',['warehouse.offer.assign','product',productId,JSON.stringify({warehouse:name,offer_id:offer.rows[0].id})]);
        return json(res,200,{offer:offer.rows[0],product:product.rows[0],warehouse_name:name,message:'Існуючий товар додано на '+name+' без створення дублікату.'});
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/suppliers') {
        const {rows}=await pool.query("select id,name,contact_name,phone,messenger,is_active,notes,min_order_items,created_at from suppliers where name <> 'Склад 3' order by created_at desc");
        return json(res,200,{suppliers:rows});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/products') {
        const b=await readBody(req), name=safeString(b.name,180), category=safeString(b.category,100), categoryNames=Array.isArray(b.categories)&&b.categories.length?b.categories:[category], mode=safeString(b.supplier_mode,40);
        const price1=b.price_1==null||b.price_1===''?null:Number(b.price_1), price2=b.price_2==null||b.price_2===''?null:Number(b.price_2);
        const cost1=b.purchase_cost_1===''||b.purchase_cost_1==null?null:Number(b.purchase_cost_1), cost2=b.purchase_cost_2===''||b.purchase_cost_2==null?null:Number(b.purchase_cost_2), cost=b.purchase_cost===''||b.purchase_cost==null?null:Number(b.purchase_cost);
        const warehouseModes={'Склад 1':['Склад 1'],'Склад 2':['Склад 2'],'both':['Склад 1','Склад 2']};
        const warehouses=warehouseModes[mode]||[];
        const prices={'Склад 1':price1,'Склад 2':price2};
        const costs={'Склад 1':(cost1===null?cost:cost1),'Склад 2':(cost2===null?cost:cost2)};
        if(name.length<2||!categoryNames.some(x=>safeString(x,100))||!warehouses.length||warehouses.some(w=>!Number.isFinite(prices[w])||prices[w]<=0)||(cost!==null&&(!Number.isFinite(cost)||cost<0))||warehouses.some(w=>costs[w]!==null&&(!Number.isFinite(costs[w])||costs[w]<0))) return json(res,400,{error:'Перевірте назву, склад, ціну продажу та собівартість для кожного обраного складу.'});
        const slug=(safeString(b.slug,180)||name).toLowerCase().normalize('NFKD').replace(/[^a-z0-9а-яіїєґ]+/gi,'-').replace(/^-|-$/g,'').slice(0,170)+'-'+Date.now().toString(36);
        const client=await pool.connect();
        try {
          await client.query('BEGIN');
          const categoryIds=await resolveProductCategoryIds(client,categoryNames); const cat={rows:[{id:categoryIds[0]}]};
          const p=await client.query('insert into products(sku,name,slug,description,category_id,image_urls,main_image_url,is_visible) values($1,$2,$3,$4,$5,$6,$7,$8) returning id',
            [safeString(b.sku,80)||null,name,slug,safeString(b.description,3000),cat.rows[0].id,Array.isArray(b.image_urls)?b.image_urls.filter(x=>typeof x==='string'&&/^https:\/\//.test(x)).slice(0,8):[],(typeof b.main_image_url==='string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.main_image_url) && b.main_image_url.length<=1500000 ? b.main_image_url : safeString(b.main_image_url,1000))||null,b.is_visible===true]);
          for (const categoryId of categoryIds) await client.query('insert into product_categories(product_id,category_id) values($1,$2) on conflict do nothing',[p.rows[0].id,categoryId]);
          for (const warehouse of warehouses) {
            let sup=await client.query('select id from suppliers where name=$1 order by created_at limit 1',[warehouse]);
            if(!sup.rows.length) sup=await client.query('insert into suppliers(name) values($1) returning id',[warehouse]);
            const price=prices[warehouse], offerCost=costs[warehouse];
            const offer=await client.query('insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active) values($1,$2,$3,$4,$5,true) returning id',
              [p.rows[0].id,sup.rows[0].id,offerCost,price,['available','check','unavailable'].includes(b.availability)?b.availability:'check']);
            if (b.markup_type && ['amount','percent'].includes(b.markup_type) && Number.isFinite(Number(b.markup_value)) && Number(b.markup_value)>=0) {
              await client.query("update products set characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_build_object('vitrano_markup',coalesce(characteristics->'vitrano_markup','{}'::jsonb)||jsonb_build_object($1::text,jsonb_build_object('type',$2::text,'value',$3::numeric))) where id=$4",
                [offer.rows[0].id,b.markup_type,Number(b.markup_value),p.rows[0].id]);
            }
          }
          await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)', ['product.create','product',p.rows[0].id,JSON.stringify({name})]);
          await client.query('COMMIT');
          return json(res,201,{id:p.rows[0].id,message:'Товар створено.'});
        } catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;} finally{client.release();}
      }
      const productFullMatch=url.pathname.match(new RegExp('^/api/admin/products/([0-9a-f-]{36})/full$','i'));
      if(req.method==='PATCH'&&productFullMatch){
        const b=await readBody(req),id=productFullMatch[1];
        const name=safeString(b.name,180),description=safeString(b.description,3000);
        const categories=Array.isArray(b.categories)?b.categories:[b.category];
        if(name.length<2)return json(res,400,{error:'Вкажіть назву товару довжиною щонайменше 2 символи.'});
        if(!Array.isArray(categories)||!categories.length||categories.some(x=>!safeString(x,100)))return json(res,400,{error:'Оберіть щонайменше одну категорію товару.'});
        const rawPromo=b.promo_price;
        const promo=rawPromo===null||rawPromo===''||rawPromo===undefined?null:Number(rawPromo);
        if(rawPromo!==null&&rawPromo!==''&&rawPromo!==undefined&&(!Number.isFinite(promo)||promo<0))return json(res,400,{error:'Некоректна акційна ціна.'});
        const start=b.promotion_start?new Date(b.promotion_start):null;
        const end=b.promotion_end?new Date(b.promotion_end):null;
        if(b.promotion_start&&Number.isNaN(start.getTime()))return json(res,400,{error:'Некоректна дата початку акції.'});
        if(b.promotion_end&&Number.isNaN(end.getTime()))return json(res,400,{error:'Некоректна дата завершення акції.'});
        if(start&&end&&end<=start)return json(res,400,{error:'Завершення акції має бути пізніше початку.'});
        const mainImage=b.main_image_url===null?'':(typeof b.main_image_url==='string'?b.main_image_url:'');
        if(mainImage&&(!/^https:\/\//i.test(mainImage)&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(mainImage)))return json(res,400,{error:'Головне фото має бути HTTPS-посиланням або JPG, PNG чи WebP.'});
        if(mainImage.length>1500000)return json(res,400,{error:'Фото завелике. Виберіть менше фото.'});
        const imageUrls=Array.isArray(b.image_urls)?b.image_urls:[];
        if(imageUrls.length>8||imageUrls.some(x=>typeof x!=='string'||(!/^https:\/\//i.test(x)&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(x))||x.length>1500000))return json(res,400,{error:'Фото: додайте до 8 коректних HTTPS-посилань або зображень JPG, PNG чи WebP.'});
        const allowedWarehouses=['Склад 1','Склад 2'];
        const warehouses=Array.isArray(b.warehouses)?b.warehouses:[];
        if(!warehouses.length||warehouses.some(w=>!allowedWarehouses.includes(w.name)))return json(res,400,{error:'Оберіть щонайменше один склад.'});
        if(new Set(warehouses.map(w=>w.name)).size!==warehouses.length)return json(res,400,{error:'Склад не можна додавати двічі.'});
        for(const w of warehouses){
          const retail=Number(w.retail_price),cost=w.purchase_cost===null||w.purchase_cost===''?null:Number(w.purchase_cost);
          const markup=Number(w.markup_value);
          if(!Number.isFinite(retail)||retail<=0)return json(res,400,{error:'Вкажіть ціну продажу більше нуля для '+w.name+'.'});
          if(cost!==null&&(!Number.isFinite(cost)||cost<0))return json(res,400,{error:'Некоректна собівартість для '+w.name+'.'});
          if(!['available','check','unavailable'].includes(w.availability))return json(res,400,{error:'Некоректна наявність для '+w.name+'.'});
          if(!['amount','percent'].includes(w.markup_type)||!Number.isFinite(markup)||markup<0)return json(res,400,{error:'Перевірте тип і значення націнки для '+w.name+'.'});
        }
        await ensureProductCategories();
        const client=await pool.connect();
        try{
          await client.query('BEGIN');
          const found=await client.query('select id from products where id=$1 for update',[id]);
          if(!found.rowCount){await client.query('ROLLBACK');return json(res,404,{error:'Товар не знайдено.'});}
          const categoryIds=await resolveProductCategoryIds(client,categories);
          await client.query('delete from product_categories where product_id=$1',[id]);
          for(const categoryId of categoryIds)await client.query('insert into product_categories(product_id,category_id) values($1,$2) on conflict do nothing',[id,categoryId]);
          await client.query(`update products set name=$2,description=$3,is_visible=$4,promo_price=$5,promotion_start=$6,promotion_end=$7,main_image_url=$8,image_urls=$9,category_id=$10,characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_strip_nulls(jsonb_build_object('vitrano_top_product',$11::boolean,'vitrano_show_promo',$12::boolean)),updated_at=now() where id=$1`,
            [id,name,description,b.is_visible===true||b.is_visible==='true',promo,start,end,mainImage||null,imageUrls,categoryIds[0],Boolean(b.is_top_product),Boolean(b.show_in_promotions)]);
          if(b.is_visible===true||b.is_visible==='true')await client.query('update categories set is_visible=true where id=any($1::uuid[])',[categoryIds]);
          const allowedNames=['Склад 1','Склад 2'],activeNames=warehouses.map(w=>w.name);
          await client.query(`update supplier_offers o set is_active=false,updated_at=now() from suppliers s where o.supplier_id=s.id and o.product_id=$1 and s.name=any($2::text[]) and not (s.name=any($3::text[]))`,[id,allowedNames,activeNames]);
          for(const w of warehouses){
            let supplier=await client.query('select id from suppliers where name=$1 limit 1',[w.name]);
            if(!supplier.rowCount){
              const minimum=w.name==='Склад 2'?2:3;
              supplier=await client.query('insert into suppliers(name,is_active,min_order_items) values($1,true,$2) returning id',[w.name,minimum]);
            }
            const retail=Number(w.retail_price),cost=w.purchase_cost===null||w.purchase_cost===''?null:Number(w.purchase_cost);
            const offer=await client.query(`insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active)
              values($1,$2,$3,$4,$5,true)
              on conflict(product_id,supplier_id) do update set purchase_cost=excluded.purchase_cost,retail_price=excluded.retail_price,availability=excluded.availability,is_active=true,updated_at=now()
              returning id`,[id,supplier.rows[0].id,cost,retail,w.availability]);
            await client.query(`update products set characteristics=jsonb_set(coalesce(characteristics,'{}'::jsonb),'{vitrano_markup}',coalesce(characteristics->'vitrano_markup','{}'::jsonb)||jsonb_build_object($2::text,jsonb_build_object('type',$3::text,'value',$4::numeric)),true),updated_at=now() where id=$1`,
              [id,offer.rows[0].id,w.markup_type,Number(w.markup_value)]);
          }
          await client.query('insert into audit_log(action,entity_type,entity_id) values($1,$2,$3)',['product.update','product',id]);
          await client.query('COMMIT');
          return json(res,200,{message:'Зміни товару збережено.',id});
        }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
        finally{client.release();}
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/products/bulk') {
        const b=await readBody(req);
        const ids=Array.isArray(b.product_ids)?[...new Set(b.product_ids.filter(id=>typeof id==='string'&&/^[0-9a-f-]{36}$/i.test(id)))]:[];
        const warehouse=safeString(b.warehouse,30);
        const mode=b.mode;
        if(!ids.length||ids.length>200)return json(res,400,{error:'Оберіть від 1 до 200 товарів.'});
        if(!['Склад 1','Склад 2'].includes(warehouse))return json(res,400,{error:'Доступні лише Склад 1 та Склад 2.'});
        if(!['availability','price'].includes(mode))return json(res,400,{error:'Оберіть дію: наявність або ціна.'});
        let availability=null, adjustmentType=null, direction=null, value=null;
        if(mode==='availability'){
          availability=b.availability;
          if(!['available','check','unavailable'].includes(availability))return json(res,400,{error:'Оберіть коректний статус наявності.'});
        }else{
          adjustmentType=b.adjustment_type;
          direction=b.direction;
          value=Number(b.value);
          if(!['amount','percent'].includes(adjustmentType))return json(res,400,{error:'Некоректний тип зміни ціни.'});
          if(!['increase','decrease'].includes(direction))return json(res,400,{error:'Оберіть збільшення або зменшення.'});
          if(!Number.isFinite(value)||value<=0||value>(adjustmentType==='percent'?500:100000))return json(res,400,{error:'Вкажіть коректне значення зміни ціни.'});
        }
        const client=await pool.connect();
        try{
          await client.query('BEGIN');
          const {rows}=await client.query(`select o.id,o.product_id,o.retail_price,o.availability,p.name
            from supplier_offers o
            join products p on p.id=o.product_id
            join suppliers s on s.id=o.supplier_id
            where o.product_id=any($1::uuid[]) and s.name=$2 and s.is_active=true and o.is_active=true
            for update of o`,[ids,warehouse]);
          const foundIds=new Set(rows.map(row=>row.product_id));
          const missing=ids.filter(id=>!foundIds.has(id));
          const changes=[];
          if(mode==='availability'){
            for(const row of rows){
              await client.query('update supplier_offers set availability=$1,updated_at=now() where id=$2',[availability,row.id]);
              changes.push({id:row.product_id,name:row.name,old_value:row.availability,new_value:availability});
              await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',
                ['product.bulk_availability','product',row.product_id,JSON.stringify({warehouse,from:row.availability,to:availability})]);
            }
          }else{
            const calculated=rows.map(row=>{
              const oldPrice=Number(row.retail_price);
              if(!Number.isFinite(oldPrice)||oldPrice<=0)return {row,error:'Ціна не задана'};
              const delta=adjustmentType==='percent'?oldPrice*value/100:value;
              const raw=direction==='increase'?oldPrice+delta:oldPrice-delta;
              const newPrice=Math.round((raw+Number.EPSILON)*100)/100;
              if(!Number.isFinite(newPrice)||newPrice<=0)return {row,error:'Нова ціна буде нульовою або від’ємною'};
              return {row,oldPrice,newPrice};
            });
            const invalid=calculated.filter(x=>x.error);
            if(invalid.length){
              await client.query('ROLLBACK');
              return json(res,400,{error:'Зміна скасована: для товару «'+invalid[0].row.name+'» '+invalid[0].error.toLowerCase()+'. Зміни не застосовано.',invalid_count:invalid.length});
            }
            for(const item of calculated){
              await client.query('update supplier_offers set retail_price=$1,updated_at=now() where id=$2',[item.newPrice,item.row.id]);
              changes.push({id:item.row.product_id,name:item.row.name,old_value:item.oldPrice,new_value:item.newPrice});
              await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',
                ['product.bulk_price','product',item.row.product_id,JSON.stringify({warehouse,adjustment_type:adjustmentType,direction,value,from:item.oldPrice,to:item.newPrice})]);
            }
          }
          await client.query('COMMIT');
          return json(res,200,{
            message:mode==='availability'?'Наявність масово оновлено.':'Ціни масово оновлено.',
            warehouse,
            updated_count:changes.length,
            skipped_count:missing.length,
            skipped_product_ids:missing,
            changes
          });
        }catch(error){
          await client.query('ROLLBACK').catch(()=>{});
          throw error;
        }finally{
          client.release();
        }
      }
      const productMatch=url.pathname.match(/^\/api\/admin\/products\/([0-9a-f-]{36})$/i);
      if (req.method === 'PATCH' && productMatch) {
        const b=await readBody(req), id=productMatch[1];
        if (b.is_top_product!==undefined||b.show_in_promotions!==undefined) await pool.query("update products set characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_strip_nulls(jsonb_build_object('vitrano_top_product',$1::boolean,'vitrano_show_promo',$2::boolean)),updated_at=now() where id=$3",[b.is_top_product===undefined?null:Boolean(b.is_top_product),b.show_in_promotions===undefined?null:Boolean(b.show_in_promotions),id]);
        if (b.is_visible!==undefined) { await pool.query('update products set is_visible=$1,updated_at=now() where id=$2',[Boolean(b.is_visible),id]); if(Boolean(b.is_visible)) await pool.query('update categories set is_visible=true where id=(select category_id from products where id=$1)',[id]); }
        if (b.name!==undefined) await pool.query('update products set name=$1,updated_at=now() where id=$2',[safeString(b.name,180),id]);
        if (b.sku!==undefined) await pool.query('update products set sku=$1,updated_at=now() where id=$2',[safeString(b.sku,80)||null,id]);
        if (b.description!==undefined) await pool.query('update products set description=$1,updated_at=now() where id=$2',[safeString(b.description,3000),id]);
        if (b.promo_price!==undefined||b.promotion_start!==undefined||b.promotion_end!==undefined) { const raw=b.promo_price; const promo=raw===null||raw===''?null:Number(raw); if(raw!==undefined&&raw!==null&&raw!==''&&(!Number.isFinite(promo)||promo<0))return json(res,400,{error:'Некоректна акційна ціна.'}); const start=b.promotion_start?new Date(b.promotion_start):null,end=b.promotion_end?new Date(b.promotion_end):null; if(b.promotion_start&&Number.isNaN(start.getTime()))return json(res,400,{error:'Некоректна дата початку акції.'}); if(b.promotion_end&&Number.isNaN(end.getTime()))return json(res,400,{error:'Некоректна дата завершення акції.'}); if(start&&end&&end<=start)return json(res,400,{error:'Завершення акції має бути пізніше початку.'}); await pool.query('update products set promo_price=$1,promotion_start=$2,promotion_end=$3,updated_at=now() where id=$4',[raw===undefined?null:promo,b.promotion_start||null,b.promotion_end||null,id]); }
        if (b.category!==undefined || b.categories!==undefined) { await ensureProductCategories(); const client=await pool.connect(); try { await client.query('BEGIN'); const names=Array.isArray(b.categories)&&b.categories.length?b.categories:(b.category?[b.category]:[]); const ids=await resolveProductCategoryIds(client,names); await client.query('delete from product_categories where product_id=$1',[id]); for(const categoryId of ids) await client.query('insert into product_categories(product_id,category_id) values($1,$2) on conflict do nothing',[id,categoryId]); await client.query('update products set category_id=$1,updated_at=now() where id=$2',[ids[0],id]); await client.query('COMMIT'); } catch(e) { await client.query('ROLLBACK').catch(()=>{}); throw e; } finally { client.release(); } }
        if (b.main_image_url!==undefined) { const img=typeof b.main_image_url==='string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.main_image_url) && b.main_image_url.length<=1500000 ? b.main_image_url : safeString(b.main_image_url,1000); if(typeof img==='string'&&img.startsWith('data:image/')&&img.length>1500000)return json(res,400,{error:'Фото завелике. Виберіть менше фото.'}); await pool.query('update products set main_image_url=$1,updated_at=now() where id=$2',[img||null,id]); }
        if (b.image_urls!==undefined) { if(!Array.isArray(b.image_urls)||b.image_urls.length>8||b.image_urls.some(x=>typeof x!=='string'||(!/^https:\/\//i.test(x)&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(x))||x.length>1500000)) return json(res,400,{error:'Фото: додайте до 8 коректних HTTPS-посилань або зображень у підтримуваному форматі.'}); await pool.query('update products set image_urls=$1,updated_at=now() where id=$2',[b.image_urls,id]); }
        if (b.offer_id && (b.retail_price!==undefined||b.purchase_cost!==undefined||b.availability!==undefined)) {
          if (b.retail_price!==undefined && (!Number.isFinite(Number(b.retail_price)) || Number(b.retail_price)<0)) return json(res,400,{error:'Некоректна ціна.'});
          if (b.purchase_cost!==undefined && b.purchase_cost!==null && (!Number.isFinite(Number(b.purchase_cost)) || Number(b.purchase_cost)<0)) return json(res,400,{error:'Некоректна собівартість.'});
          if (b.availability!==undefined && !['available','check','unavailable'].includes(b.availability)) return json(res,400,{error:'Некоректний статус наявності.'});
          if (b.markup_type!==undefined && !['amount','percent'].includes(b.markup_type)) return json(res,400,{error:'Некоректний тип націнки.'});
          if (b.markup_value!==undefined && (!Number.isFinite(Number(b.markup_value)) || Number(b.markup_value)<0)) return json(res,400,{error:'Некоректне значення націнки.'});
          const offerUpdate=await pool.query(
            'update supplier_offers set retail_price=coalesce($1,retail_price), purchase_cost=case when $2::boolean then $3::numeric else purchase_cost end, availability=coalesce($4,availability), updated_at=now() where id=$5 and product_id=$6',
            [b.retail_price===undefined?null:Number(b.retail_price),b.purchase_cost!==undefined,b.purchase_cost===undefined||b.purchase_cost===null?null:Number(b.purchase_cost),b.availability||null,b.offer_id,id]
          );
          if(!offerUpdate.rowCount)return json(res,404,{error:'Пропозицію цього постачальника не знайдено для товару.'});
          if (b.markup_type!==undefined && b.markup_value!==undefined) {
            await pool.query("update products set characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_build_object('vitrano_markup',coalesce(characteristics->'vitrano_markup','{}'::jsonb)||jsonb_build_object($1::text,jsonb_build_object('type',$2::text,'value',$3::numeric))),updated_at=now() where id=$4",
              [b.offer_id,b.markup_type,Number(b.markup_value),id]);
          }
        }
        if (b.warehouse_names !== undefined) {
          const wanted = [...new Set(Array.isArray(b.warehouse_names) ? b.warehouse_names : [])];
          if (!wanted.length || wanted.some(n => !['Склад 1','Склад 2'].includes(n))) return json(res,400,{error:'Доступні лише Склад 1 та Склад 2.'});
          const current = await pool.query(`select o.id,o.supplier_id,o.retail_price,o.purchase_cost,o.availability,o.is_active,s.name as supplier_name
            from supplier_offers o join suppliers s on s.id=o.supplier_id where o.product_id=$1`,[id]);
          const template = current.rows.find(o=>o.is_active) || current.rows[0];
          if (!template) return json(res,400,{error:'Немає ціни для створення пропозиції на новому складі. Спочатку задайте ціну товару.'});
          for (const warehouse of wanted) {
            let supplier = await pool.query('select id from suppliers where name=$1 limit 1',[warehouse]);
            if (!supplier.rowCount) supplier = await pool.query('insert into suppliers(name,is_active) values($1,true) returning id',[warehouse]);
            const exists = current.rows.find(o=>o.supplier_name===warehouse);
            if (exists) {
              await pool.query('update supplier_offers set is_active=true,updated_at=now() where id=$1',[exists.id]);
            } else {
              await pool.query(`insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active)
                values($1,$2,$3,$4,$5,true)`,[id,supplier.rows[0].id,template.purchase_cost,template.retail_price,template.availability||'check']);
            }
          }
          for (const offer of current.rows) {
            if (/^Склад \d+$/.test(offer.supplier_name) && !wanted.includes(offer.supplier_name)) {
              await pool.query('update supplier_offers set is_active=false,updated_at=now() where id=$1',[offer.id]);
            }
          }
        }
        await pool.query('insert into audit_log(action,entity_type,entity_id) values($1,$2,$3)',['product.update','product',id]);
        return json(res,200,{message:'Зміни збережено.'});
      }
      if(req.method==='DELETE'&&productMatch){const id=productMatch[1];const client=await pool.connect();try{await client.query('BEGIN');const found=await client.query('select id,name from products where id=$1 for update',[id]);if(!found.rows.length){await client.query('ROLLBACK');return json(res,404,{error:'Товар не найден.'})}const linked=await client.query('select count(*)::int as count from order_items where product_id=$1',[id]);if(linked.rows[0].count>0){await client.query('ROLLBACK');return json(res,409,{error:'Товар уже есть в заказах. Вместо удаления скройте его от покупателей.'})}await client.query('delete from supplier_offers where product_id=$1',[id]);await client.query('delete from products where id=$1',[id]);await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',['product.delete','product',id,JSON.stringify({name:found.rows[0].name})]);await client.query('COMMIT');return json(res,200,{message:'Товар удалён.'})}catch(e){await client.query('ROLLBACK').catch(()=>{});throw e}finally{client.release()}}
      const orderMatch=url.pathname.match(/^\/api\/admin\/orders\/([0-9a-f-]{36})$/i);
      if(req.method==='PATCH'&&orderMatch){
        const b=await readBody(req), allowed=['new','checking','confirmed','sent_to_supplier','shipped','delivered','cancelled','returned'];
        if(!allowed.includes(b.status))return json(res,400,{error:'Некоректний статус замовлення.'});
        const delivery=b.status==='shipped'?'shipped':b.status==='delivered'?'delivered':b.status==='returned'?'returned':b.status==='cancelled'?'not_shipped':null;
        await pool.query('update orders set status=$1,ttn=coalesce($2,ttn),delivery_status=coalesce($3,delivery_status),updated_at=now() where id=$4',
          [b.status,b.ttn?safeString(b.ttn,80):null,delivery,orderMatch[1]]);
        await pool.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',['order.update','order',orderMatch[1],JSON.stringify({status:b.status,ttn:b.ttn||null})]);
        return json(res,200,{message:'Замовлення оновлено.'});
      }
      if(req.method==='GET'&&url.pathname==='/api/admin/finance'){
        await ensureManualSalesSchema();
        const {rows}=await pool.query(`
          with base as (
            select o.id,'order'::text as kind,o.created_at,
              (lower(trim(o.status)) not in ('cancelled','returned','скасовано','повернення','відмінено')) as included,
              sum(i.unit_price*i.quantity) as gross_sales,
              sum(coalesce(i.supplier_cost_snapshot,0)*i.quantity) as recorded_cost,
              bool_or(i.supplier_cost_snapshot is null) as missing_cost,0::numeric(12,2) as expenses
            from orders o join order_items i on i.order_id=o.id where o.archived_at is null
            group by o.id,o.created_at,o.status
            union all
            select m.id,'manual_sale'::text,m.created_at,(m.status='completed'),
              sum(i.unit_price*i.quantity),sum(i.purchase_cost_snapshot*i.quantity),
              bool_or(i.purchase_cost_snapshot is null),m.expenses
            from manual_sales m join manual_sale_items i on i.sale_id=m.id
            group by m.id,m.created_at,m.status,m.expenses
          ), periods as (
            select 'today'::text as period, (now() at time zone 'Europe/Kyiv')::date as from_date
            union all select 'week', date_trunc('week',now() at time zone 'Europe/Kyiv')::date
            union all select 'month', date_trunc('month',now() at time zone 'Europe/Kyiv')::date
          )
          select p.period,
            count(*) filter(where b.included and b.kind='order')::int as orders_count,
            count(*) filter(where b.included and b.kind='manual_sale')::int as manual_sales_count,
            coalesce(sum(b.gross_sales) filter(where b.included),0)::numeric(12,2) as gross_sales,
            coalesce(sum(b.recorded_cost) filter(where b.included),0)::numeric(12,2) as recorded_cost,
            coalesce(sum(b.gross_sales-b.recorded_cost-b.expenses) filter(where b.included),0)::numeric(12,2) as estimated_profit,
            count(*) filter(where b.included and b.missing_cost)::int as orders_missing_cost
          from periods p left join base b
            on (b.created_at at time zone 'Europe/Kyiv')::date >= p.from_date
            and (p.period<>'today' or (b.created_at at time zone 'Europe/Kyiv')::date=(now() at time zone 'Europe/Kyiv')::date)
          group by p.period,p.from_date
          order by case p.period when 'today' then 1 when 'week' then 2 else 3 end
        `);
        const metrics={};
        for(const row of rows){
          const missing=Number(row.orders_missing_cost)||0;
          metrics[row.period]={orders_count:Number(row.orders_count)||0,manual_sales_count:Number(row.manual_sales_count)||0,
            gross_sales:row.gross_sales,recorded_cost:row.recorded_cost,estimated_profit:row.estimated_profit,
            profit:missing===0?row.estimated_profit:null,orders_missing_cost:missing,profit_is_complete:missing===0};
        }
        const activeOffers=await pool.query(`select count(*)::int as count from supplier_offers o join suppliers s on s.id=o.supplier_id
          where o.is_active=true and s.is_active=true and o.availability='available' and o.purchase_cost is null`);
        return json(res,200,{finance:metrics.today||{orders_count:0,manual_sales_count:0,gross_sales:'0.00',recorded_cost:'0.00',estimated_profit:'0.00',profit:'0.00',orders_missing_cost:0,profit_is_complete:true},
          periods:metrics,active_offers_missing_cost:activeOffers.rows[0].count,
          note:'Загальна фінансова статистика включає інтернет-замовлення та ручні продажі. Чистий прибуток враховує собівартість товарів і додаткові витрати ручних продажів.'});
      }
      return json(res,404,{error:'Адмін-маршрут не знайдено.'});
    }
    return json(res,404,{error:'Маршрут не знайдено'});
  } catch (error) {
    const status=Number(error.status)||500;
    if(status>=500) console.error('API error:',error.message);
    return json(res,status,{error:status===503?'Базу даних ще не підключено.':status>=500?'Помилка сервера. Спробуйте пізніше.':error.message});
  }
}
// HTTP server startup is provided by render-server.js. Cloudflare Pages calls handle() directly.

          group by p.id,p.sku,p.name order by p.name
        `);
        return json(res,200,{products:rows});
      }
      if (url.pathname === '/api/admin/manual-sales' && req.method === 'GET') {
        await ensureManualSalesSchema();
        const {rows}=await pool.query(`
          select m.id,m.sale_number,m.source,m.source_other,m.customer_name,m.notes,m.expenses,m.status,m.created_at,
            coalesce(sum(i.unit_price*i.quantity),0)::numeric(12,2) as gross_sales,
            coalesce(sum(i.purchase_cost_snapshot*i.quantity),0)::numeric(12,2) as recorded_cost,
            coalesce(sum((i.unit_price-i.purchase_cost_snapshot)*i.quantity)-m.expenses,0)::numeric(12,2) as profit,
            coalesce(json_agg(json_build_object('product_name',i.product_name_snapshot,'warehouse_name',i.warehouse_name_snapshot,
              'quantity',i.quantity,'unit_price',i.unit_price,'purchase_cost',i.purchase_cost_snapshot,
              'line_total',i.line_total,'line_profit',(i.unit_price-i.purchase_cost_snapshot)*i.quantity)
              order by i.id) filter(where i.id is not null),'[]'::json) as items
          from manual_sales m left join manual_sale_items i on i.sale_id=m.id
          group by m.id order by m.created_at desc limit 300
        `);
        return json(res,200,{sales:rows,count:rows.length});
      }
      if (url.pathname === '/api/admin/manual-sales' && req.method === 'POST') {
        await ensureManualSalesSchema();
        const b=await readBody(req);
        const allowedSources=['OLX','Facebook','TikTok','Prom.ua','Instagram','Telegram','Viber / WhatsApp','Особистий продаж','Інше'];
        const source=safeString(b.source,80), sourceOther=safeString(b.source_other,100);
        const customer=safeString(b.customer_name,160), notes=safeString(b.notes,1200);
        const expenses=b.expenses==null||b.expenses===''?0:Number(b.expenses);
        const items=Array.isArray(b.items)?b.items:[];
        if(!allowedSources.includes(source)) return json(res,400,{error:'Оберіть джерело продажу зі списку.'});
        if(source==='Інше'&&!sourceOther) return json(res,400,{error:'Вкажіть назву іншого джерела.'});
        if(!Number.isFinite(expenses)||expenses<0||expenses>10000000) return json(res,400,{error:'Перевірте суму додаткових витрат.'});
        if(!items.length||items.length>100) return json(res,400,{error:'Додайте щонайменше одну позицію.'});
        const normalized=[];
        for(const item of items){
          const offerId=safeString(item.offer_id,50), quantity=Number(item.quantity);
          const unitPrice=item.unit_price==null||item.unit_price===''?null:Number(item.unit_price);
          if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(offerId)||
            !Number.isInteger(quantity)||quantity<1||quantity>10000||
            (unitPrice!==null&&(!Number.isFinite(unitPrice)||unitPrice<0||unitPrice>10000000)))
            return json(res,400,{error:'Перевірте товар, склад, кількість та ціну продажу в кожній позиції.'});
          normalized.push({offerId,quantity,unitPrice});
        }
        const offerIds=[...new Set(normalized.map(x=>x.offerId))], client=await pool.connect();
        try {
          await client.query('BEGIN');
          const {rows:offers}=await client.query(`
            select o.id,o.product_id,o.supplier_id,o.retail_price,o.purchase_cost,p.name as product_name,s.name as warehouse_name
            from supplier_offers o join products p on p.id=o.product_id join suppliers s on s.id=o.supplier_id
            where o.id=any($1::uuid[]) and s.name ~ '^Склад [0-9]+
          `,[offerIds]);
          const byId=new Map(offers.map(x=>[String(x.id),x]));
          if(offers.length!==offerIds.length) throw Object.assign(new Error('Одна з вибраних складських пропозицій більше недоступна. Оновіть форму.'),{status:409});
          const prepared=[]; let gross=0,cost=0;
          for(const item of normalized){
            const offer=byId.get(item.offerId);
            if(offer.purchase_cost===null) throw Object.assign(new Error('Для товару «'+offer.product_name+'» на складі «'+offer.warehouse_name+'» не задано закупівельну ціну. Спочатку заповніть собівартість у картці товару.'),{status:400});
            const purchaseCost=Number(offer.purchase_cost);
            const unitPrice=item.unitPrice===null?(offer.retail_price===null?null:Number(offer.retail_price)):item.unitPrice;
            if(unitPrice===null||!Number.isFinite(unitPrice)||unitPrice<0) throw Object.assign(new Error('Для товару «'+offer.product_name+'» вкажіть ціну продажу.'),{status:400});
            gross+=unitPrice*item.quantity; cost+=purchaseCost*item.quantity;
            prepared.push({offer,quantity:item.quantity,unitPrice,purchaseCost});
          }
          const {rows:sales}=await client.query('insert into manual_sales(source,source_other,customer_name,notes,expenses,status) values($1,$2,$3,$4,$5,$6) returning id,sale_number,created_at',
            [source,source==='Інше'?sourceOther:null,customer,notes,expenses,'completed']);
          const sale=sales[0];
          for(const item of prepared){
            await client.query('insert into manual_sale_items(sale_id,product_id,offer_id,supplier_id,product_name_snapshot,warehouse_name_snapshot,purchase_cost_snapshot,unit_price,quantity) values($1,$2,$3,$4,$5,$6,$7,$8,$9)',
              [sale.id,item.offer.product_id,item.offer.id,item.offer.supplier_id,item.offer.product_name,item.offer.warehouse_name,item.purchaseCost,item.unitPrice,item.quantity]);
          }
          const profit=Number((gross-cost-expenses).toFixed(2));
          await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',
            ['manual_sale.create','manual_sale',sale.id,JSON.stringify({source,source_other:source==='Інше'?sourceOther:null,items:prepared.length,gross_sales:Number(gross.toFixed(2)),recorded_cost:Number(cost.toFixed(2)),expenses,profit})]);
          await client.query('COMMIT');
          return json(res,201,{sale:{id:sale.id,sale_number:sale.sale_number,source,source_other:source==='Інше'?sourceOther:null,gross_sales:Number(gross.toFixed(2)),recorded_cost:Number(cost.toFixed(2)),expenses,profit,created_at:sale.created_at},message:'Ручний продаж збережено та включено до загальної фінансової статистики.'});
        } catch(e) { await client.query('ROLLBACK').catch(()=>{}); throw e; }
        finally { client.release(); }
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/orders/archive') {
        const {rows}=await pool.query(`select o.*,s.name as supplier_name,coalesce((select json_agg(json_build_object('name',i.product_name_snapshot,'quantity',i.quantity,'unit_price',i.unit_price,'line_total',i.line_total)) from order_items i where i.order_id=o.id),'[]'::json) as items from orders o left join suppliers s on s.id=o.supplier_id where o.archived_at is not null order by o.created_at desc limit 1000`);
        return json(res,200,{orders:rows,count:rows.length});
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/orders') {
        const {rows}=await pool.query(`select o.*,s.name as supplier_name,coalesce((select json_agg(json_build_object('name',i.product_name_snapshot,'quantity',i.quantity,'unit_price',i.unit_price,'line_total',i.line_total)) from order_items i where i.order_id=o.id),'[]'::json) as items from orders o left join suppliers s on s.id=o.supplier_id where o.archived_at is null order by o.created_at desc limit 300`);
        return json(res,200,{orders:rows});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/suppliers/visibility') {
        const b=await readBody(req), name=safeString(b.name,100), visible=b.visible===true;
        if(!['Склад 1','Склад 2'].includes(name)) return json(res,400,{error:'Доступні лише Склад 1 та Склад 2.'});
        const result=await pool.query('update suppliers set is_active=$1 where name=$2 returning id,name,is_active,min_order_items',[visible,name]);
        if(!result.rowCount) return json(res,404,{error:'Склад не знайдено в налаштуваннях.'});
        return json(res,200,{supplier:result.rows[0],message:visible?'Склад знову показується покупцям.':'Склад приховано від покупців.'});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/suppliers/create') {
        const b=await readBody(req), name=safeString(b.name,100), min=Math.floor(Number(b.min_order_items));
        if(!['Склад 1','Склад 2'].includes(name)||!Number.isInteger(min)||min<1||min>100) return json(res,400,{error:'Налаштовувати можна лише Склад 1 та Склад 2. Мінімум — від 1 до 100 товарів.'});
        let existing=await pool.query('select id from suppliers where name=$1 order by created_at limit 1',[name]);
        let result;
        if(existing.rowCount) result=await pool.query('update suppliers set min_order_items=$1,updated_at=now() where id=$2 returning id,name,is_active,min_order_items',[min,existing.rows[0].id]);
        else result=await pool.query('insert into suppliers(name,is_active,min_order_items) values($1,false,$2) returning id,name,is_active,min_order_items',[name,min]);
        return json(res,200,{supplier:result.rows[0],message:'Налаштування складу збережено. Увімкніть його, коли асортимент буде готовий.'});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/suppliers/offers') {
        const b=await readBody(req), productId=safeString(b.product_id,50), name=safeString(b.warehouse_name,100), price=Number(b.retail_price), cost=b.purchase_cost==null||b.purchase_cost===''?null:Number(b.purchase_cost), availability=['available','check','unavailable'].includes(b.availability)?b.availability:'check';
        if(!['Склад 1','Склад 2'].includes(name)||!productId||!Number.isFinite(price)||price<=0||(cost!==null&&(!Number.isFinite(cost)||cost<0))) return json(res,400,{error:'Доступні лише Склад 1 та Склад 2. Перевірте товар, ціну продажу та собівартість.'});
        const supplier=await pool.query('select id,name from suppliers where name=$1 order by created_at limit 1',[name]);
        if(!supplier.rowCount) return json(res,404,{error:'Спочатку створіть склад.'});
        const product=await pool.query('select id,name from products where id=$1',[productId]);
        if(!product.rowCount) return json(res,404,{error:'Існуючий товар не знайдено.'});
        const offer=await pool.query("insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active) values($1,$2,$3,$4,$5,true) on conflict(product_id,supplier_id) do update set purchase_cost=excluded.purchase_cost,retail_price=excluded.retail_price,availability=excluded.availability,is_active=true,updated_at=now() returning id,product_id,supplier_id,retail_price,purchase_cost,availability,is_active",[productId,supplier.rows[0].id,cost,price,availability]);
        await pool.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',['warehouse.offer.assign','product',productId,JSON.stringify({warehouse:name,offer_id:offer.rows[0].id})]);
        return json(res,200,{offer:offer.rows[0],product:product.rows[0],warehouse_name:name,message:'Існуючий товар додано на '+name+' без створення дублікату.'});
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/suppliers') {
        const {rows}=await pool.query("select id,name,contact_name,phone,messenger,is_active,notes,min_order_items,created_at from suppliers where name <> 'Склад 3' order by created_at desc");
        return json(res,200,{suppliers:rows});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/products') {
        const b=await readBody(req), name=safeString(b.name,180), category=safeString(b.category,100), categoryNames=Array.isArray(b.categories)&&b.categories.length?b.categories:[category], mode=safeString(b.supplier_mode,40);
        const price1=b.price_1==null||b.price_1===''?null:Number(b.price_1), price2=b.price_2==null||b.price_2===''?null:Number(b.price_2);
        const cost1=b.purchase_cost_1===''||b.purchase_cost_1==null?null:Number(b.purchase_cost_1), cost2=b.purchase_cost_2===''||b.purchase_cost_2==null?null:Number(b.purchase_cost_2), cost=b.purchase_cost===''||b.purchase_cost==null?null:Number(b.purchase_cost);
        const warehouseModes={'Склад 1':['Склад 1'],'Склад 2':['Склад 2'],'both':['Склад 1','Склад 2']};
        const warehouses=warehouseModes[mode]||[];
        const prices={'Склад 1':price1,'Склад 2':price2};
        const costs={'Склад 1':(cost1===null?cost:cost1),'Склад 2':(cost2===null?cost:cost2)};
        if(name.length<2||!categoryNames.some(x=>safeString(x,100))||!warehouses.length||warehouses.some(w=>!Number.isFinite(prices[w])||prices[w]<=0)||(cost!==null&&(!Number.isFinite(cost)||cost<0))||warehouses.some(w=>costs[w]!==null&&(!Number.isFinite(costs[w])||costs[w]<0))) return json(res,400,{error:'Перевірте назву, склад, ціну продажу та собівартість для кожного обраного складу.'});
        const slug=(safeString(b.slug,180)||name).toLowerCase().normalize('NFKD').replace(/[^a-z0-9а-яіїєґ]+/gi,'-').replace(/^-|-$/g,'').slice(0,170)+'-'+Date.now().toString(36);
        const client=await pool.connect();
        try {
          await client.query('BEGIN');
          const categoryIds=await resolveProductCategoryIds(client,categoryNames); const cat={rows:[{id:categoryIds[0]}]};
          const p=await client.query('insert into products(sku,name,slug,description,category_id,image_urls,main_image_url,is_visible) values($1,$2,$3,$4,$5,$6,$7,$8) returning id',
            [safeString(b.sku,80)||null,name,slug,safeString(b.description,3000),cat.rows[0].id,Array.isArray(b.image_urls)?b.image_urls.filter(x=>typeof x==='string'&&/^https:\/\//.test(x)).slice(0,8):[],(typeof b.main_image_url==='string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.main_image_url) && b.main_image_url.length<=1500000 ? b.main_image_url : safeString(b.main_image_url,1000))||null,b.is_visible===true]);
          for (const categoryId of categoryIds) await client.query('insert into product_categories(product_id,category_id) values($1,$2) on conflict do nothing',[p.rows[0].id,categoryId]);
          for (const warehouse of warehouses) {
            let sup=await client.query('select id from suppliers where name=$1 order by created_at limit 1',[warehouse]);
            if(!sup.rows.length) sup=await client.query('insert into suppliers(name) values($1) returning id',[warehouse]);
            const price=prices[warehouse], offerCost=costs[warehouse];
            const offer=await client.query('insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active) values($1,$2,$3,$4,$5,true) returning id',
              [p.rows[0].id,sup.rows[0].id,offerCost,price,['available','check','unavailable'].includes(b.availability)?b.availability:'check']);
            if (b.markup_type && ['amount','percent'].includes(b.markup_type) && Number.isFinite(Number(b.markup_value)) && Number(b.markup_value)>=0) {
              await client.query("update products set characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_build_object('vitrano_markup',coalesce(characteristics->'vitrano_markup','{}'::jsonb)||jsonb_build_object($1::text,jsonb_build_object('type',$2::text,'value',$3::numeric))) where id=$4",
                [offer.rows[0].id,b.markup_type,Number(b.markup_value),p.rows[0].id]);
            }
          }
          await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)', ['product.create','product',p.rows[0].id,JSON.stringify({name})]);
          await client.query('COMMIT');
          return json(res,201,{id:p.rows[0].id,message:'Товар створено.'});
        } catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;} finally{client.release();}
      }
      const productFullMatch=url.pathname.match(new RegExp('^/api/admin/products/([0-9a-f-]{36})/full$','i'));
      if(req.method==='PATCH'&&productFullMatch){
        const b=await readBody(req),id=productFullMatch[1];
        const name=safeString(b.name,180),description=safeString(b.description,3000);
        const categories=Array.isArray(b.categories)?b.categories:[b.category];
        if(name.length<2)return json(res,400,{error:'Вкажіть назву товару довжиною щонайменше 2 символи.'});
        if(!Array.isArray(categories)||!categories.length||categories.some(x=>!safeString(x,100)))return json(res,400,{error:'Оберіть щонайменше одну категорію товару.'});
        const rawPromo=b.promo_price;
        const promo=rawPromo===null||rawPromo===''||rawPromo===undefined?null:Number(rawPromo);
        if(rawPromo!==null&&rawPromo!==''&&rawPromo!==undefined&&(!Number.isFinite(promo)||promo<0))return json(res,400,{error:'Некоректна акційна ціна.'});
        const start=b.promotion_start?new Date(b.promotion_start):null;
        const end=b.promotion_end?new Date(b.promotion_end):null;
        if(b.promotion_start&&Number.isNaN(start.getTime()))return json(res,400,{error:'Некоректна дата початку акції.'});
        if(b.promotion_end&&Number.isNaN(end.getTime()))return json(res,400,{error:'Некоректна дата завершення акції.'});
        if(start&&end&&end<=start)return json(res,400,{error:'Завершення акції має бути пізніше початку.'});
        const mainImage=b.main_image_url===null?'':(typeof b.main_image_url==='string'?b.main_image_url:'');
        if(mainImage&&(!/^https:\/\//i.test(mainImage)&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(mainImage)))return json(res,400,{error:'Головне фото має бути HTTPS-посиланням або JPG, PNG чи WebP.'});
        if(mainImage.length>1500000)return json(res,400,{error:'Фото завелике. Виберіть менше фото.'});
        const imageUrls=Array.isArray(b.image_urls)?b.image_urls:[];
        if(imageUrls.length>8||imageUrls.some(x=>typeof x!=='string'||(!/^https:\/\//i.test(x)&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(x))||x.length>1500000))return json(res,400,{error:'Фото: додайте до 8 коректних HTTPS-посилань або зображень JPG, PNG чи WebP.'});
        const allowedWarehouses=['Склад 1','Склад 2'];
        const warehouses=Array.isArray(b.warehouses)?b.warehouses:[];
        if(!warehouses.length||warehouses.some(w=>!allowedWarehouses.includes(w.name)))return json(res,400,{error:'Оберіть щонайменше один склад.'});
        if(new Set(warehouses.map(w=>w.name)).size!==warehouses.length)return json(res,400,{error:'Склад не можна додавати двічі.'});
        for(const w of warehouses){
          const retail=Number(w.retail_price),cost=w.purchase_cost===null||w.purchase_cost===''?null:Number(w.purchase_cost);
          const markup=Number(w.markup_value);
          if(!Number.isFinite(retail)||retail<=0)return json(res,400,{error:'Вкажіть ціну продажу більше нуля для '+w.name+'.'});
          if(cost!==null&&(!Number.isFinite(cost)||cost<0))return json(res,400,{error:'Некоректна собівартість для '+w.name+'.'});
          if(!['available','check','unavailable'].includes(w.availability))return json(res,400,{error:'Некоректна наявність для '+w.name+'.'});
          if(!['amount','percent'].includes(w.markup_type)||!Number.isFinite(markup)||markup<0)return json(res,400,{error:'Перевірте тип і значення націнки для '+w.name+'.'});
        }
        await ensureProductCategories();
        const client=await pool.connect();
        try{
          await client.query('BEGIN');
          const found=await client.query('select id from products where id=$1 for update',[id]);
          if(!found.rowCount){await client.query('ROLLBACK');return json(res,404,{error:'Товар не знайдено.'});}
          const categoryIds=await resolveProductCategoryIds(client,categories);
          await client.query('delete from product_categories where product_id=$1',[id]);
          for(const categoryId of categoryIds)await client.query('insert into product_categories(product_id,category_id) values($1,$2) on conflict do nothing',[id,categoryId]);
          await client.query(`update products set name=$2,description=$3,is_visible=$4,promo_price=$5,promotion_start=$6,promotion_end=$7,main_image_url=$8,image_urls=$9,category_id=$10,characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_strip_nulls(jsonb_build_object('vitrano_top_product',$11::boolean,'vitrano_show_promo',$12::boolean)),updated_at=now() where id=$1`,
            [id,name,description,b.is_visible===true||b.is_visible==='true',promo,start,end,mainImage||null,imageUrls,categoryIds[0],Boolean(b.is_top_product),Boolean(b.show_in_promotions)]);
          if(b.is_visible===true||b.is_visible==='true')await client.query('update categories set is_visible=true where id=any($1::uuid[])',[categoryIds]);
          const allowedNames=['Склад 1','Склад 2'],activeNames=warehouses.map(w=>w.name);
          await client.query(`update supplier_offers o set is_active=false,updated_at=now() from suppliers s where o.supplier_id=s.id and o.product_id=$1 and s.name=any($2::text[]) and not (s.name=any($3::text[]))`,[id,allowedNames,activeNames]);
          for(const w of warehouses){
            let supplier=await client.query('select id from suppliers where name=$1 limit 1',[w.name]);
            if(!supplier.rowCount){
              const minimum=w.name==='Склад 2'?2:3;
              supplier=await client.query('insert into suppliers(name,is_active,min_order_items) values($1,true,$2) returning id',[w.name,minimum]);
            }
            const retail=Number(w.retail_price),cost=w.purchase_cost===null||w.purchase_cost===''?null:Number(w.purchase_cost);
            const offer=await client.query(`insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active)
              values($1,$2,$3,$4,$5,true)
              on conflict(product_id,supplier_id) do update set purchase_cost=excluded.purchase_cost,retail_price=excluded.retail_price,availability=excluded.availability,is_active=true,updated_at=now()
              returning id`,[id,supplier.rows[0].id,cost,retail,w.availability]);
            await client.query(`update products set characteristics=jsonb_set(coalesce(characteristics,'{}'::jsonb),'{vitrano_markup}',coalesce(characteristics->'vitrano_markup','{}'::jsonb)||jsonb_build_object($2::text,jsonb_build_object('type',$3::text,'value',$4::numeric)),true),updated_at=now() where id=$1`,
              [id,offer.rows[0].id,w.markup_type,Number(w.markup_value)]);
          }
          await client.query('insert into audit_log(action,entity_type,entity_id) values($1,$2,$3)',['product.update','product',id]);
          await client.query('COMMIT');
          return json(res,200,{message:'Зміни товару збережено.',id});
        }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
        finally{client.release();}
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/products/bulk') {
        const b=await readBody(req);
        const ids=Array.isArray(b.product_ids)?[...new Set(b.product_ids.filter(id=>typeof id==='string'&&/^[0-9a-f-]{36}$/i.test(id)))]:[];
        const warehouse=safeString(b.warehouse,30);
        const mode=b.mode;
        if(!ids.length||ids.length>200)return json(res,400,{error:'Оберіть від 1 до 200 товарів.'});
        if(!['Склад 1','Склад 2'].includes(warehouse))return json(res,400,{error:'Доступні лише Склад 1 та Склад 2.'});
        if(!['availability','price'].includes(mode))return json(res,400,{error:'Оберіть дію: наявність або ціна.'});
        let availability=null, adjustmentType=null, direction=null, value=null;
        if(mode==='availability'){
          availability=b.availability;
          if(!['available','check','unavailable'].includes(availability))return json(res,400,{error:'Оберіть коректний статус наявності.'});
        }else{
          adjustmentType=b.adjustment_type;
          direction=b.direction;
          value=Number(b.value);
          if(!['amount','percent'].includes(adjustmentType))return json(res,400,{error:'Некоректний тип зміни ціни.'});
          if(!['increase','decrease'].includes(direction))return json(res,400,{error:'Оберіть збільшення або зменшення.'});
          if(!Number.isFinite(value)||value<=0||value>(adjustmentType==='percent'?500:100000))return json(res,400,{error:'Вкажіть коректне значення зміни ціни.'});
        }
        const client=await pool.connect();
        try{
          await client.query('BEGIN');
          const {rows}=await client.query(`select o.id,o.product_id,o.retail_price,o.availability,p.name
            from supplier_offers o
            join products p on p.id=o.product_id
            join suppliers s on s.id=o.supplier_id
            where o.product_id=any($1::uuid[]) and s.name=$2 and s.is_active=true and o.is_active=true
            for update of o`,[ids,warehouse]);
          const foundIds=new Set(rows.map(row=>row.product_id));
          const missing=ids.filter(id=>!foundIds.has(id));
          const changes=[];
          if(mode==='availability'){
            for(const row of rows){
              await client.query('update supplier_offers set availability=$1,updated_at=now() where id=$2',[availability,row.id]);
              changes.push({id:row.product_id,name:row.name,old_value:row.availability,new_value:availability});
              await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',
                ['product.bulk_availability','product',row.product_id,JSON.stringify({warehouse,from:row.availability,to:availability})]);
            }
          }else{
            const calculated=rows.map(row=>{
              const oldPrice=Number(row.retail_price);
              if(!Number.isFinite(oldPrice)||oldPrice<=0)return {row,error:'Ціна не задана'};
              const delta=adjustmentType==='percent'?oldPrice*value/100:value;
              const raw=direction==='increase'?oldPrice+delta:oldPrice-delta;
              const newPrice=Math.round((raw+Number.EPSILON)*100)/100;
              if(!Number.isFinite(newPrice)||newPrice<=0)return {row,error:'Нова ціна буде нульовою або від’ємною'};
              return {row,oldPrice,newPrice};
            });
            const invalid=calculated.filter(x=>x.error);
            if(invalid.length){
              await client.query('ROLLBACK');
              return json(res,400,{error:'Зміна скасована: для товару «'+invalid[0].row.name+'» '+invalid[0].error.toLowerCase()+'. Зміни не застосовано.',invalid_count:invalid.length});
            }
            for(const item of calculated){
              await client.query('update supplier_offers set retail_price=$1,updated_at=now() where id=$2',[item.newPrice,item.row.id]);
              changes.push({id:item.row.product_id,name:item.row.name,old_value:item.oldPrice,new_value:item.newPrice});
              await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',
                ['product.bulk_price','product',item.row.product_id,JSON.stringify({warehouse,adjustment_type:adjustmentType,direction,value,from:item.oldPrice,to:item.newPrice})]);
            }
          }
          await client.query('COMMIT');
          return json(res,200,{
            message:mode==='availability'?'Наявність масово оновлено.':'Ціни масово оновлено.',
            warehouse,
            updated_count:changes.length,
            skipped_count:missing.length,
            skipped_product_ids:missing,
            changes
          });
        }catch(error){
          await client.query('ROLLBACK').catch(()=>{});
          throw error;
        }finally{
          client.release();
        }
      }
      const productMatch=url.pathname.match(/^\/api\/admin\/products\/([0-9a-f-]{36})$/i);
      if (req.method === 'PATCH' && productMatch) {
        const b=await readBody(req), id=productMatch[1];
        if (b.is_top_product!==undefined||b.show_in_promotions!==undefined) await pool.query("update products set characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_strip_nulls(jsonb_build_object('vitrano_top_product',$1::boolean,'vitrano_show_promo',$2::boolean)),updated_at=now() where id=$3",[b.is_top_product===undefined?null:Boolean(b.is_top_product),b.show_in_promotions===undefined?null:Boolean(b.show_in_promotions),id]);
        if (b.is_visible!==undefined) { await pool.query('update products set is_visible=$1,updated_at=now() where id=$2',[Boolean(b.is_visible),id]); if(Boolean(b.is_visible)) await pool.query('update categories set is_visible=true where id=(select category_id from products where id=$1)',[id]); }
        if (b.name!==undefined) await pool.query('update products set name=$1,updated_at=now() where id=$2',[safeString(b.name,180),id]);
        if (b.sku!==undefined) await pool.query('update products set sku=$1,updated_at=now() where id=$2',[safeString(b.sku,80)||null,id]);
        if (b.description!==undefined) await pool.query('update products set description=$1,updated_at=now() where id=$2',[safeString(b.description,3000),id]);
        if (b.promo_price!==undefined||b.promotion_start!==undefined||b.promotion_end!==undefined) { const raw=b.promo_price; const promo=raw===null||raw===''?null:Number(raw); if(raw!==undefined&&raw!==null&&raw!==''&&(!Number.isFinite(promo)||promo<0))return json(res,400,{error:'Некоректна акційна ціна.'}); const start=b.promotion_start?new Date(b.promotion_start):null,end=b.promotion_end?new Date(b.promotion_end):null; if(b.promotion_start&&Number.isNaN(start.getTime()))return json(res,400,{error:'Некоректна дата початку акції.'}); if(b.promotion_end&&Number.isNaN(end.getTime()))return json(res,400,{error:'Некоректна дата завершення акції.'}); if(start&&end&&end<=start)return json(res,400,{error:'Завершення акції має бути пізніше початку.'}); await pool.query('update products set promo_price=$1,promotion_start=$2,promotion_end=$3,updated_at=now() where id=$4',[raw===undefined?null:promo,b.promotion_start||null,b.promotion_end||null,id]); }
        if (b.category!==undefined || b.categories!==undefined) { await ensureProductCategories(); const client=await pool.connect(); try { await client.query('BEGIN'); const names=Array.isArray(b.categories)&&b.categories.length?b.categories:(b.category?[b.category]:[]); const ids=await resolveProductCategoryIds(client,names); await client.query('delete from product_categories where product_id=$1',[id]); for(const categoryId of ids) await client.query('insert into product_categories(product_id,category_id) values($1,$2) on conflict do nothing',[id,categoryId]); await client.query('update products set category_id=$1,updated_at=now() where id=$2',[ids[0],id]); await client.query('COMMIT'); } catch(e) { await client.query('ROLLBACK').catch(()=>{}); throw e; } finally { client.release(); } }
        if (b.main_image_url!==undefined) { const img=typeof b.main_image_url==='string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.main_image_url) && b.main_image_url.length<=1500000 ? b.main_image_url : safeString(b.main_image_url,1000); if(typeof img==='string'&&img.startsWith('data:image/')&&img.length>1500000)return json(res,400,{error:'Фото завелике. Виберіть менше фото.'}); await pool.query('update products set main_image_url=$1,updated_at=now() where id=$2',[img||null,id]); }
        if (b.image_urls!==undefined) { if(!Array.isArray(b.image_urls)||b.image_urls.length>8||b.image_urls.some(x=>typeof x!=='string'||(!/^https:\/\//i.test(x)&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(x))||x.length>1500000)) return json(res,400,{error:'Фото: додайте до 8 коректних HTTPS-посилань або зображень у підтримуваному форматі.'}); await pool.query('update products set image_urls=$1,updated_at=now() where id=$2',[b.image_urls,id]); }
        if (b.offer_id && (b.retail_price!==undefined||b.purchase_cost!==undefined||b.availability!==undefined)) {
          if (b.retail_price!==undefined && (!Number.isFinite(Number(b.retail_price)) || Number(b.retail_price)<0)) return json(res,400,{error:'Некоректна ціна.'});
          if (b.purchase_cost!==undefined && b.purchase_cost!==null && (!Number.isFinite(Number(b.purchase_cost)) || Number(b.purchase_cost)<0)) return json(res,400,{error:'Некоректна собівартість.'});
          if (b.availability!==undefined && !['available','check','unavailable'].includes(b.availability)) return json(res,400,{error:'Некоректний статус наявності.'});
          if (b.markup_type!==undefined && !['amount','percent'].includes(b.markup_type)) return json(res,400,{error:'Некоректний тип націнки.'});
          if (b.markup_value!==undefined && (!Number.isFinite(Number(b.markup_value)) || Number(b.markup_value)<0)) return json(res,400,{error:'Некоректне значення націнки.'});
          const offerUpdate=await pool.query(
            'update supplier_offers set retail_price=coalesce($1,retail_price), purchase_cost=case when $2::boolean then $3::numeric else purchase_cost end, availability=coalesce($4,availability), updated_at=now() where id=$5 and product_id=$6',
            [b.retail_price===undefined?null:Number(b.retail_price),b.purchase_cost!==undefined,b.purchase_cost===undefined||b.purchase_cost===null?null:Number(b.purchase_cost),b.availability||null,b.offer_id,id]
          );
          if(!offerUpdate.rowCount)return json(res,404,{error:'Пропозицію цього постачальника не знайдено для товару.'});
          if (b.markup_type!==undefined && b.markup_value!==undefined) {
            await pool.query("update products set characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_build_object('vitrano_markup',coalesce(characteristics->'vitrano_markup','{}'::jsonb)||jsonb_build_object($1::text,jsonb_build_object('type',$2::text,'value',$3::numeric))),updated_at=now() where id=$4",
              [b.offer_id,b.markup_type,Number(b.markup_value),id]);
          }
        }
        if (b.warehouse_names !== undefined) {
          const wanted = [...new Set(Array.isArray(b.warehouse_names) ? b.warehouse_names : [])];
          if (!wanted.length || wanted.some(n => !['Склад 1','Склад 2'].includes(n))) return json(res,400,{error:'Доступні лише Склад 1 та Склад 2.'});
          const current = await pool.query(`select o.id,o.supplier_id,o.retail_price,o.purchase_cost,o.availability,o.is_active,s.name as supplier_name
            from supplier_offers o join suppliers s on s.id=o.supplier_id where o.product_id=$1`,[id]);
          const template = current.rows.find(o=>o.is_active) || current.rows[0];
          if (!template) return json(res,400,{error:'Немає ціни для створення пропозиції на новому складі. Спочатку задайте ціну товару.'});
          for (const warehouse of wanted) {
            let supplier = await pool.query('select id from suppliers where name=$1 limit 1',[warehouse]);
            if (!supplier.rowCount) supplier = await pool.query('insert into suppliers(name,is_active) values($1,true) returning id',[warehouse]);
            const exists = current.rows.find(o=>o.supplier_name===warehouse);
            if (exists) {
              await pool.query('update supplier_offers set is_active=true,updated_at=now() where id=$1',[exists.id]);
            } else {
              await pool.query(`insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active)
                values($1,$2,$3,$4,$5,true)`,[id,supplier.rows[0].id,template.purchase_cost,template.retail_price,template.availability||'check']);
            }
          }
          for (const offer of current.rows) {
            if (/^Склад \d+$/.test(offer.supplier_name) && !wanted.includes(offer.supplier_name)) {
              await pool.query('update supplier_offers set is_active=false,updated_at=now() where id=$1',[offer.id]);
            }
          }
        }
        await pool.query('insert into audit_log(action,entity_type,entity_id) values($1,$2,$3)',['product.update','product',id]);
        return json(res,200,{message:'Зміни збережено.'});
      }
      if(req.method==='DELETE'&&productMatch){const id=productMatch[1];const client=await pool.connect();try{await client.query('BEGIN');const found=await client.query('select id,name from products where id=$1 for update',[id]);if(!found.rows.length){await client.query('ROLLBACK');return json(res,404,{error:'Товар не найден.'})}const linked=await client.query('select count(*)::int as count from order_items where product_id=$1',[id]);if(linked.rows[0].count>0){await client.query('ROLLBACK');return json(res,409,{error:'Товар уже есть в заказах. Вместо удаления скройте его от покупателей.'})}await client.query('delete from supplier_offers where product_id=$1',[id]);await client.query('delete from products where id=$1',[id]);await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',['product.delete','product',id,JSON.stringify({name:found.rows[0].name})]);await client.query('COMMIT');return json(res,200,{message:'Товар удалён.'})}catch(e){await client.query('ROLLBACK').catch(()=>{});throw e}finally{client.release()}}
      const orderMatch=url.pathname.match(/^\/api\/admin\/orders\/([0-9a-f-]{36})$/i);
      if(req.method==='PATCH'&&orderMatch){
        const b=await readBody(req), allowed=['new','checking','confirmed','sent_to_supplier','shipped','delivered','cancelled','returned'];
        if(!allowed.includes(b.status))return json(res,400,{error:'Некоректний статус замовлення.'});
        const delivery=b.status==='shipped'?'shipped':b.status==='delivered'?'delivered':b.status==='returned'?'returned':b.status==='cancelled'?'not_shipped':null;
        await pool.query('update orders set status=$1,ttn=coalesce($2,ttn),delivery_status=coalesce($3,delivery_status),updated_at=now() where id=$4',
          [b.status,b.ttn?safeString(b.ttn,80):null,delivery,orderMatch[1]]);
        await pool.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',['order.update','order',orderMatch[1],JSON.stringify({status:b.status,ttn:b.ttn||null})]);
        return json(res,200,{message:'Замовлення оновлено.'});
      }
      if(req.method==='GET'&&url.pathname==='/api/admin/finance'){
        await ensureManualSalesSchema();
        const {rows}=await pool.query(`
          with base as (
            select o.id,'order'::text as kind,o.created_at,
              (lower(trim(o.status)) not in ('cancelled','returned','скасовано','повернення','відмінено')) as included,
              sum(i.unit_price*i.quantity) as gross_sales,
              sum(coalesce(i.supplier_cost_snapshot,0)*i.quantity) as recorded_cost,
              bool_or(i.supplier_cost_snapshot is null) as missing_cost,0::numeric(12,2) as expenses
            from orders o join order_items i on i.order_id=o.id where o.archived_at is null
            group by o.id,o.created_at,o.status
            union all
            select m.id,'manual_sale'::text,m.created_at,(m.status='completed'),
              sum(i.unit_price*i.quantity),sum(i.purchase_cost_snapshot*i.quantity),
              bool_or(i.purchase_cost_snapshot is null),m.expenses
            from manual_sales m join manual_sale_items i on i.sale_id=m.id
            group by m.id,m.created_at,m.status,m.expenses
          ), periods as (
            select 'today'::text as period, (now() at time zone 'Europe/Kyiv')::date as from_date
            union all select 'week', date_trunc('week',now() at time zone 'Europe/Kyiv')::date
            union all select 'month', date_trunc('month',now() at time zone 'Europe/Kyiv')::date
          )
          select p.period,
            count(*) filter(where b.included and b.kind='order')::int as orders_count,
            count(*) filter(where b.included and b.kind='manual_sale')::int as manual_sales_count,
            coalesce(sum(b.gross_sales) filter(where b.included),0)::numeric(12,2) as gross_sales,
            coalesce(sum(b.recorded_cost) filter(where b.included),0)::numeric(12,2) as recorded_cost,
            coalesce(sum(b.gross_sales-b.recorded_cost-b.expenses) filter(where b.included),0)::numeric(12,2) as estimated_profit,
            count(*) filter(where b.included and b.missing_cost)::int as orders_missing_cost
          from periods p left join base b
            on (b.created_at at time zone 'Europe/Kyiv')::date >= p.from_date
            and (p.period<>'today' or (b.created_at at time zone 'Europe/Kyiv')::date=(now() at time zone 'Europe/Kyiv')::date)
          group by p.period,p.from_date
          order by case p.period when 'today' then 1 when 'week' then 2 else 3 end
        `);
        const metrics={};
        for(const row of rows){
          const missing=Number(row.orders_missing_cost)||0;
          metrics[row.period]={orders_count:Number(row.orders_count)||0,manual_sales_count:Number(row.manual_sales_count)||0,
            gross_sales:row.gross_sales,recorded_cost:row.recorded_cost,estimated_profit:row.estimated_profit,
            profit:missing===0?row.estimated_profit:null,orders_missing_cost:missing,profit_is_complete:missing===0};
        }
        const activeOffers=await pool.query(`select count(*)::int as count from supplier_offers o join suppliers s on s.id=o.supplier_id
          where o.is_active=true and s.is_active=true and o.availability='available' and o.purchase_cost is null`);
        return json(res,200,{finance:metrics.today||{orders_count:0,manual_sales_count:0,gross_sales:'0.00',recorded_cost:'0.00',estimated_profit:'0.00',profit:'0.00',orders_missing_cost:0,profit_is_complete:true},
          periods:metrics,active_offers_missing_cost:activeOffers.rows[0].count,
          note:'Загальна фінансова статистика включає інтернет-замовлення та ручні продажі. Чистий прибуток враховує собівартість товарів і додаткові витрати ручних продажів.'});
      }
      return json(res,404,{error:'Адмін-маршрут не знайдено.'});
    }
    return json(res,404,{error:'Маршрут не знайдено'});
  } catch (error) {
    const status=Number(error.status)||500;
    if(status>=500) console.error('API error:',error.message);
    return json(res,status,{error:status===503?'Базу даних ще не підключено.':status>=500?'Помилка сервера. Спробуйте пізніше.':error.message});
  }
}
// HTTP server startup is provided by render-server.js. Cloudflare Pages calls handle() directly.
 for update of o
          `,[offerIds]);
          const byId=new Map(offers.map(x=>[String(x.id),x]));
          if(offers.length!==offerIds.length) throw Object.assign(new Error('Одна з вибраних складських пропозицій більше недоступна. Оновіть форму.'),{status:409});
          const prepared=[]; let gross=0,cost=0;
          for(const item of normalized){
            const offer=byId.get(item.offerId);
            if(offer.purchase_cost===null) throw Object.assign(new Error('Для товару «'+offer.product_name+'» на складі «'+offer.warehouse_name+'» не задано закупівельну ціну. Спочатку заповніть собівартість у картці товару.'),{status:400});
            const purchaseCost=Number(offer.purchase_cost);
            const unitPrice=item.unitPrice===null?(offer.retail_price===null?null:Number(offer.retail_price)):item.unitPrice;
            if(unitPrice===null||!Number.isFinite(unitPrice)||unitPrice<0) throw Object.assign(new Error('Для товару «'+offer.product_name+'» вкажіть ціну продажу.'),{status:400});
            gross+=unitPrice*item.quantity; cost+=purchaseCost*item.quantity;
            prepared.push({offer,quantity:item.quantity,unitPrice,purchaseCost});
          }
          const {rows:sales}=await client.query('insert into manual_sales(source,source_other,customer_name,notes,expenses,status) values($1,$2,$3,$4,$5,$6) returning id,sale_number,created_at',
            [source,source==='Інше'?sourceOther:null,customer,notes,expenses,'completed']);
          const sale=sales[0];
          for(const item of prepared){
            await client.query('insert into manual_sale_items(sale_id,product_id,offer_id,supplier_id,product_name_snapshot,warehouse_name_snapshot,purchase_cost_snapshot,unit_price,quantity) values($1,$2,$3,$4,$5,$6,$7,$8,$9)',
              [sale.id,item.offer.product_id,item.offer.id,item.offer.supplier_id,item.offer.product_name,item.offer.warehouse_name,item.purchaseCost,item.unitPrice,item.quantity]);
          }
          const profit=Number((gross-cost-expenses).toFixed(2));
          await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',
            ['manual_sale.create','manual_sale',sale.id,JSON.stringify({source,source_other:source==='Інше'?sourceOther:null,items:prepared.length,gross_sales:Number(gross.toFixed(2)),recorded_cost:Number(cost.toFixed(2)),expenses,profit})]);
          await client.query('COMMIT');
          return json(res,201,{sale:{id:sale.id,sale_number:sale.sale_number,source,source_other:source==='Інше'?sourceOther:null,gross_sales:Number(gross.toFixed(2)),recorded_cost:Number(cost.toFixed(2)),expenses,profit,created_at:sale.created_at},message:'Ручний продаж збережено та включено до загальної фінансової статистики.'});
        } catch(e) { await client.query('ROLLBACK').catch(()=>{}); throw e; }
        finally { client.release(); }
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/orders/archive') {
        const {rows}=await pool.query(`select o.*,s.name as supplier_name,coalesce((select json_agg(json_build_object('name',i.product_name_snapshot,'quantity',i.quantity,'unit_price',i.unit_price,'line_total',i.line_total)) from order_items i where i.order_id=o.id),'[]'::json) as items from orders o left join suppliers s on s.id=o.supplier_id where o.archived_at is not null order by o.created_at desc limit 1000`);
        return json(res,200,{orders:rows,count:rows.length});
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/orders') {
        const {rows}=await pool.query(`select o.*,s.name as supplier_name,coalesce((select json_agg(json_build_object('name',i.product_name_snapshot,'quantity',i.quantity,'unit_price',i.unit_price,'line_total',i.line_total)) from order_items i where i.order_id=o.id),'[]'::json) as items from orders o left join suppliers s on s.id=o.supplier_id where o.archived_at is null order by o.created_at desc limit 300`);
        return json(res,200,{orders:rows});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/suppliers/visibility') {
        const b=await readBody(req), name=safeString(b.name,100), visible=b.visible===true;
        if(!['Склад 1','Склад 2'].includes(name)) return json(res,400,{error:'Доступні лише Склад 1 та Склад 2.'});
        const result=await pool.query('update suppliers set is_active=$1 where name=$2 returning id,name,is_active,min_order_items',[visible,name]);
        if(!result.rowCount) return json(res,404,{error:'Склад не знайдено в налаштуваннях.'});
        return json(res,200,{supplier:result.rows[0],message:visible?'Склад знову показується покупцям.':'Склад приховано від покупців.'});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/suppliers/create') {
        const b=await readBody(req), name=safeString(b.name,100), min=Math.floor(Number(b.min_order_items));
        if(!['Склад 1','Склад 2'].includes(name)||!Number.isInteger(min)||min<1||min>100) return json(res,400,{error:'Налаштовувати можна лише Склад 1 та Склад 2. Мінімум — від 1 до 100 товарів.'});
        let existing=await pool.query('select id from suppliers where name=$1 order by created_at limit 1',[name]);
        let result;
        if(existing.rowCount) result=await pool.query('update suppliers set min_order_items=$1,updated_at=now() where id=$2 returning id,name,is_active,min_order_items',[min,existing.rows[0].id]);
        else result=await pool.query('insert into suppliers(name,is_active,min_order_items) values($1,false,$2) returning id,name,is_active,min_order_items',[name,min]);
        return json(res,200,{supplier:result.rows[0],message:'Налаштування складу збережено. Увімкніть його, коли асортимент буде готовий.'});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/suppliers/offers') {
        const b=await readBody(req), productId=safeString(b.product_id,50), name=safeString(b.warehouse_name,100), price=Number(b.retail_price), cost=b.purchase_cost==null||b.purchase_cost===''?null:Number(b.purchase_cost), availability=['available','check','unavailable'].includes(b.availability)?b.availability:'check';
        if(!['Склад 1','Склад 2'].includes(name)||!productId||!Number.isFinite(price)||price<=0||(cost!==null&&(!Number.isFinite(cost)||cost<0))) return json(res,400,{error:'Доступні лише Склад 1 та Склад 2. Перевірте товар, ціну продажу та собівартість.'});
        const supplier=await pool.query('select id,name from suppliers where name=$1 order by created_at limit 1',[name]);
        if(!supplier.rowCount) return json(res,404,{error:'Спочатку створіть склад.'});
        const product=await pool.query('select id,name from products where id=$1',[productId]);
        if(!product.rowCount) return json(res,404,{error:'Існуючий товар не знайдено.'});
        const offer=await pool.query("insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active) values($1,$2,$3,$4,$5,true) on conflict(product_id,supplier_id) do update set purchase_cost=excluded.purchase_cost,retail_price=excluded.retail_price,availability=excluded.availability,is_active=true,updated_at=now() returning id,product_id,supplier_id,retail_price,purchase_cost,availability,is_active",[productId,supplier.rows[0].id,cost,price,availability]);
        await pool.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',['warehouse.offer.assign','product',productId,JSON.stringify({warehouse:name,offer_id:offer.rows[0].id})]);
        return json(res,200,{offer:offer.rows[0],product:product.rows[0],warehouse_name:name,message:'Існуючий товар додано на '+name+' без створення дублікату.'});
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/suppliers') {
        const {rows}=await pool.query("select id,name,contact_name,phone,messenger,is_active,notes,min_order_items,created_at from suppliers where name <> 'Склад 3' order by created_at desc");
        return json(res,200,{suppliers:rows});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/products') {
        const b=await readBody(req), name=safeString(b.name,180), category=safeString(b.category,100), categoryNames=Array.isArray(b.categories)&&b.categories.length?b.categories:[category], mode=safeString(b.supplier_mode,40);
        const price1=b.price_1==null||b.price_1===''?null:Number(b.price_1), price2=b.price_2==null||b.price_2===''?null:Number(b.price_2);
        const cost1=b.purchase_cost_1===''||b.purchase_cost_1==null?null:Number(b.purchase_cost_1), cost2=b.purchase_cost_2===''||b.purchase_cost_2==null?null:Number(b.purchase_cost_2), cost=b.purchase_cost===''||b.purchase_cost==null?null:Number(b.purchase_cost);
        const warehouseModes={'Склад 1':['Склад 1'],'Склад 2':['Склад 2'],'both':['Склад 1','Склад 2']};
        const warehouses=warehouseModes[mode]||[];
        const prices={'Склад 1':price1,'Склад 2':price2};
        const costs={'Склад 1':(cost1===null?cost:cost1),'Склад 2':(cost2===null?cost:cost2)};
        if(name.length<2||!categoryNames.some(x=>safeString(x,100))||!warehouses.length||warehouses.some(w=>!Number.isFinite(prices[w])||prices[w]<=0)||(cost!==null&&(!Number.isFinite(cost)||cost<0))||warehouses.some(w=>costs[w]!==null&&(!Number.isFinite(costs[w])||costs[w]<0))) return json(res,400,{error:'Перевірте назву, склад, ціну продажу та собівартість для кожного обраного складу.'});
        const slug=(safeString(b.slug,180)||name).toLowerCase().normalize('NFKD').replace(/[^a-z0-9а-яіїєґ]+/gi,'-').replace(/^-|-$/g,'').slice(0,170)+'-'+Date.now().toString(36);
        const client=await pool.connect();
        try {
          await client.query('BEGIN');
          const categoryIds=await resolveProductCategoryIds(client,categoryNames); const cat={rows:[{id:categoryIds[0]}]};
          const p=await client.query('insert into products(sku,name,slug,description,category_id,image_urls,main_image_url,is_visible) values($1,$2,$3,$4,$5,$6,$7,$8) returning id',
            [safeString(b.sku,80)||null,name,slug,safeString(b.description,3000),cat.rows[0].id,Array.isArray(b.image_urls)?b.image_urls.filter(x=>typeof x==='string'&&/^https:\/\//.test(x)).slice(0,8):[],(typeof b.main_image_url==='string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.main_image_url) && b.main_image_url.length<=1500000 ? b.main_image_url : safeString(b.main_image_url,1000))||null,b.is_visible===true]);
          for (const categoryId of categoryIds) await client.query('insert into product_categories(product_id,category_id) values($1,$2) on conflict do nothing',[p.rows[0].id,categoryId]);
          for (const warehouse of warehouses) {
            let sup=await client.query('select id from suppliers where name=$1 order by created_at limit 1',[warehouse]);
            if(!sup.rows.length) sup=await client.query('insert into suppliers(name) values($1) returning id',[warehouse]);
            const price=prices[warehouse], offerCost=costs[warehouse];
            const offer=await client.query('insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active) values($1,$2,$3,$4,$5,true) returning id',
              [p.rows[0].id,sup.rows[0].id,offerCost,price,['available','check','unavailable'].includes(b.availability)?b.availability:'check']);
            if (b.markup_type && ['amount','percent'].includes(b.markup_type) && Number.isFinite(Number(b.markup_value)) && Number(b.markup_value)>=0) {
              await client.query("update products set characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_build_object('vitrano_markup',coalesce(characteristics->'vitrano_markup','{}'::jsonb)||jsonb_build_object($1::text,jsonb_build_object('type',$2::text,'value',$3::numeric))) where id=$4",
                [offer.rows[0].id,b.markup_type,Number(b.markup_value),p.rows[0].id]);
            }
          }
          await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)', ['product.create','product',p.rows[0].id,JSON.stringify({name})]);
          await client.query('COMMIT');
          return json(res,201,{id:p.rows[0].id,message:'Товар створено.'});
        } catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;} finally{client.release();}
      }
      const productFullMatch=url.pathname.match(new RegExp('^/api/admin/products/([0-9a-f-]{36})/full$','i'));
      if(req.method==='PATCH'&&productFullMatch){
        const b=await readBody(req),id=productFullMatch[1];
        const name=safeString(b.name,180),description=safeString(b.description,3000);
        const categories=Array.isArray(b.categories)?b.categories:[b.category];
        if(name.length<2)return json(res,400,{error:'Вкажіть назву товару довжиною щонайменше 2 символи.'});
        if(!Array.isArray(categories)||!categories.length||categories.some(x=>!safeString(x,100)))return json(res,400,{error:'Оберіть щонайменше одну категорію товару.'});
        const rawPromo=b.promo_price;
        const promo=rawPromo===null||rawPromo===''||rawPromo===undefined?null:Number(rawPromo);
        if(rawPromo!==null&&rawPromo!==''&&rawPromo!==undefined&&(!Number.isFinite(promo)||promo<0))return json(res,400,{error:'Некоректна акційна ціна.'});
        const start=b.promotion_start?new Date(b.promotion_start):null;
        const end=b.promotion_end?new Date(b.promotion_end):null;
        if(b.promotion_start&&Number.isNaN(start.getTime()))return json(res,400,{error:'Некоректна дата початку акції.'});
        if(b.promotion_end&&Number.isNaN(end.getTime()))return json(res,400,{error:'Некоректна дата завершення акції.'});
        if(start&&end&&end<=start)return json(res,400,{error:'Завершення акції має бути пізніше початку.'});
        const mainImage=b.main_image_url===null?'':(typeof b.main_image_url==='string'?b.main_image_url:'');
        if(mainImage&&(!/^https:\/\//i.test(mainImage)&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(mainImage)))return json(res,400,{error:'Головне фото має бути HTTPS-посиланням або JPG, PNG чи WebP.'});
        if(mainImage.length>1500000)return json(res,400,{error:'Фото завелике. Виберіть менше фото.'});
        const imageUrls=Array.isArray(b.image_urls)?b.image_urls:[];
        if(imageUrls.length>8||imageUrls.some(x=>typeof x!=='string'||(!/^https:\/\//i.test(x)&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(x))||x.length>1500000))return json(res,400,{error:'Фото: додайте до 8 коректних HTTPS-посилань або зображень JPG, PNG чи WebP.'});
        const allowedWarehouses=['Склад 1','Склад 2'];
        const warehouses=Array.isArray(b.warehouses)?b.warehouses:[];
        if(!warehouses.length||warehouses.some(w=>!allowedWarehouses.includes(w.name)))return json(res,400,{error:'Оберіть щонайменше один склад.'});
        if(new Set(warehouses.map(w=>w.name)).size!==warehouses.length)return json(res,400,{error:'Склад не можна додавати двічі.'});
        for(const w of warehouses){
          const retail=Number(w.retail_price),cost=w.purchase_cost===null||w.purchase_cost===''?null:Number(w.purchase_cost);
          const markup=Number(w.markup_value);
          if(!Number.isFinite(retail)||retail<=0)return json(res,400,{error:'Вкажіть ціну продажу більше нуля для '+w.name+'.'});
          if(cost!==null&&(!Number.isFinite(cost)||cost<0))return json(res,400,{error:'Некоректна собівартість для '+w.name+'.'});
          if(!['available','check','unavailable'].includes(w.availability))return json(res,400,{error:'Некоректна наявність для '+w.name+'.'});
          if(!['amount','percent'].includes(w.markup_type)||!Number.isFinite(markup)||markup<0)return json(res,400,{error:'Перевірте тип і значення націнки для '+w.name+'.'});
        }
        await ensureProductCategories();
        const client=await pool.connect();
        try{
          await client.query('BEGIN');
          const found=await client.query('select id from products where id=$1 for update',[id]);
          if(!found.rowCount){await client.query('ROLLBACK');return json(res,404,{error:'Товар не знайдено.'});}
          const categoryIds=await resolveProductCategoryIds(client,categories);
          await client.query('delete from product_categories where product_id=$1',[id]);
          for(const categoryId of categoryIds)await client.query('insert into product_categories(product_id,category_id) values($1,$2) on conflict do nothing',[id,categoryId]);
          await client.query(`update products set name=$2,description=$3,is_visible=$4,promo_price=$5,promotion_start=$6,promotion_end=$7,main_image_url=$8,image_urls=$9,category_id=$10,characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_strip_nulls(jsonb_build_object('vitrano_top_product',$11::boolean,'vitrano_show_promo',$12::boolean)),updated_at=now() where id=$1`,
            [id,name,description,b.is_visible===true||b.is_visible==='true',promo,start,end,mainImage||null,imageUrls,categoryIds[0],Boolean(b.is_top_product),Boolean(b.show_in_promotions)]);
          if(b.is_visible===true||b.is_visible==='true')await client.query('update categories set is_visible=true where id=any($1::uuid[])',[categoryIds]);
          const allowedNames=['Склад 1','Склад 2'],activeNames=warehouses.map(w=>w.name);
          await client.query(`update supplier_offers o set is_active=false,updated_at=now() from suppliers s where o.supplier_id=s.id and o.product_id=$1 and s.name=any($2::text[]) and not (s.name=any($3::text[]))`,[id,allowedNames,activeNames]);
          for(const w of warehouses){
            let supplier=await client.query('select id from suppliers where name=$1 limit 1',[w.name]);
            if(!supplier.rowCount){
              const minimum=w.name==='Склад 2'?2:3;
              supplier=await client.query('insert into suppliers(name,is_active,min_order_items) values($1,true,$2) returning id',[w.name,minimum]);
            }
            const retail=Number(w.retail_price),cost=w.purchase_cost===null||w.purchase_cost===''?null:Number(w.purchase_cost);
            const offer=await client.query(`insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active)
              values($1,$2,$3,$4,$5,true)
              on conflict(product_id,supplier_id) do update set purchase_cost=excluded.purchase_cost,retail_price=excluded.retail_price,availability=excluded.availability,is_active=true,updated_at=now()
              returning id`,[id,supplier.rows[0].id,cost,retail,w.availability]);
            await client.query(`update products set characteristics=jsonb_set(coalesce(characteristics,'{}'::jsonb),'{vitrano_markup}',coalesce(characteristics->'vitrano_markup','{}'::jsonb)||jsonb_build_object($2::text,jsonb_build_object('type',$3::text,'value',$4::numeric)),true),updated_at=now() where id=$1`,
              [id,offer.rows[0].id,w.markup_type,Number(w.markup_value)]);
          }
          await client.query('insert into audit_log(action,entity_type,entity_id) values($1,$2,$3)',['product.update','product',id]);
          await client.query('COMMIT');
          return json(res,200,{message:'Зміни товару збережено.',id});
        }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
        finally{client.release();}
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/products/bulk') {
        const b=await readBody(req);
        const ids=Array.isArray(b.product_ids)?[...new Set(b.product_ids.filter(id=>typeof id==='string'&&/^[0-9a-f-]{36}$/i.test(id)))]:[];
        const warehouse=safeString(b.warehouse,30);
        const mode=b.mode;
        if(!ids.length||ids.length>200)return json(res,400,{error:'Оберіть від 1 до 200 товарів.'});
        if(!['Склад 1','Склад 2'].includes(warehouse))return json(res,400,{error:'Доступні лише Склад 1 та Склад 2.'});
        if(!['availability','price'].includes(mode))return json(res,400,{error:'Оберіть дію: наявність або ціна.'});
        let availability=null, adjustmentType=null, direction=null, value=null;
        if(mode==='availability'){
          availability=b.availability;
          if(!['available','check','unavailable'].includes(availability))return json(res,400,{error:'Оберіть коректний статус наявності.'});
        }else{
          adjustmentType=b.adjustment_type;
          direction=b.direction;
          value=Number(b.value);
          if(!['amount','percent'].includes(adjustmentType))return json(res,400,{error:'Некоректний тип зміни ціни.'});
          if(!['increase','decrease'].includes(direction))return json(res,400,{error:'Оберіть збільшення або зменшення.'});
          if(!Number.isFinite(value)||value<=0||value>(adjustmentType==='percent'?500:100000))return json(res,400,{error:'Вкажіть коректне значення зміни ціни.'});
        }
        const client=await pool.connect();
        try{
          await client.query('BEGIN');
          const {rows}=await client.query(`select o.id,o.product_id,o.retail_price,o.availability,p.name
            from supplier_offers o
            join products p on p.id=o.product_id
            join suppliers s on s.id=o.supplier_id
            where o.product_id=any($1::uuid[]) and s.name=$2 and s.is_active=true and o.is_active=true
            for update of o`,[ids,warehouse]);
          const foundIds=new Set(rows.map(row=>row.product_id));
          const missing=ids.filter(id=>!foundIds.has(id));
          const changes=[];
          if(mode==='availability'){
            for(const row of rows){
              await client.query('update supplier_offers set availability=$1,updated_at=now() where id=$2',[availability,row.id]);
              changes.push({id:row.product_id,name:row.name,old_value:row.availability,new_value:availability});
              await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',
                ['product.bulk_availability','product',row.product_id,JSON.stringify({warehouse,from:row.availability,to:availability})]);
            }
          }else{
            const calculated=rows.map(row=>{
              const oldPrice=Number(row.retail_price);
              if(!Number.isFinite(oldPrice)||oldPrice<=0)return {row,error:'Ціна не задана'};
              const delta=adjustmentType==='percent'?oldPrice*value/100:value;
              const raw=direction==='increase'?oldPrice+delta:oldPrice-delta;
              const newPrice=Math.round((raw+Number.EPSILON)*100)/100;
              if(!Number.isFinite(newPrice)||newPrice<=0)return {row,error:'Нова ціна буде нульовою або від’ємною'};
              return {row,oldPrice,newPrice};
            });
            const invalid=calculated.filter(x=>x.error);
            if(invalid.length){
              await client.query('ROLLBACK');
              return json(res,400,{error:'Зміна скасована: для товару «'+invalid[0].row.name+'» '+invalid[0].error.toLowerCase()+'. Зміни не застосовано.',invalid_count:invalid.length});
            }
            for(const item of calculated){
              await client.query('update supplier_offers set retail_price=$1,updated_at=now() where id=$2',[item.newPrice,item.row.id]);
              changes.push({id:item.row.product_id,name:item.row.name,old_value:item.oldPrice,new_value:item.newPrice});
              await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',
                ['product.bulk_price','product',item.row.product_id,JSON.stringify({warehouse,adjustment_type:adjustmentType,direction,value,from:item.oldPrice,to:item.newPrice})]);
            }
          }
          await client.query('COMMIT');
          return json(res,200,{
            message:mode==='availability'?'Наявність масово оновлено.':'Ціни масово оновлено.',
            warehouse,
            updated_count:changes.length,
            skipped_count:missing.length,
            skipped_product_ids:missing,
            changes
          });
        }catch(error){
          await client.query('ROLLBACK').catch(()=>{});
          throw error;
        }finally{
          client.release();
        }
      }
      const productMatch=url.pathname.match(/^\/api\/admin\/products\/([0-9a-f-]{36})$/i);
      if (req.method === 'PATCH' && productMatch) {
        const b=await readBody(req), id=productMatch[1];
        if (b.is_top_product!==undefined||b.show_in_promotions!==undefined) await pool.query("update products set characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_strip_nulls(jsonb_build_object('vitrano_top_product',$1::boolean,'vitrano_show_promo',$2::boolean)),updated_at=now() where id=$3",[b.is_top_product===undefined?null:Boolean(b.is_top_product),b.show_in_promotions===undefined?null:Boolean(b.show_in_promotions),id]);
        if (b.is_visible!==undefined) { await pool.query('update products set is_visible=$1,updated_at=now() where id=$2',[Boolean(b.is_visible),id]); if(Boolean(b.is_visible)) await pool.query('update categories set is_visible=true where id=(select category_id from products where id=$1)',[id]); }
        if (b.name!==undefined) await pool.query('update products set name=$1,updated_at=now() where id=$2',[safeString(b.name,180),id]);
        if (b.sku!==undefined) await pool.query('update products set sku=$1,updated_at=now() where id=$2',[safeString(b.sku,80)||null,id]);
        if (b.description!==undefined) await pool.query('update products set description=$1,updated_at=now() where id=$2',[safeString(b.description,3000),id]);
        if (b.promo_price!==undefined||b.promotion_start!==undefined||b.promotion_end!==undefined) { const raw=b.promo_price; const promo=raw===null||raw===''?null:Number(raw); if(raw!==undefined&&raw!==null&&raw!==''&&(!Number.isFinite(promo)||promo<0))return json(res,400,{error:'Некоректна акційна ціна.'}); const start=b.promotion_start?new Date(b.promotion_start):null,end=b.promotion_end?new Date(b.promotion_end):null; if(b.promotion_start&&Number.isNaN(start.getTime()))return json(res,400,{error:'Некоректна дата початку акції.'}); if(b.promotion_end&&Number.isNaN(end.getTime()))return json(res,400,{error:'Некоректна дата завершення акції.'}); if(start&&end&&end<=start)return json(res,400,{error:'Завершення акції має бути пізніше початку.'}); await pool.query('update products set promo_price=$1,promotion_start=$2,promotion_end=$3,updated_at=now() where id=$4',[raw===undefined?null:promo,b.promotion_start||null,b.promotion_end||null,id]); }
        if (b.category!==undefined || b.categories!==undefined) { await ensureProductCategories(); const client=await pool.connect(); try { await client.query('BEGIN'); const names=Array.isArray(b.categories)&&b.categories.length?b.categories:(b.category?[b.category]:[]); const ids=await resolveProductCategoryIds(client,names); await client.query('delete from product_categories where product_id=$1',[id]); for(const categoryId of ids) await client.query('insert into product_categories(product_id,category_id) values($1,$2) on conflict do nothing',[id,categoryId]); await client.query('update products set category_id=$1,updated_at=now() where id=$2',[ids[0],id]); await client.query('COMMIT'); } catch(e) { await client.query('ROLLBACK').catch(()=>{}); throw e; } finally { client.release(); } }
        if (b.main_image_url!==undefined) { const img=typeof b.main_image_url==='string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.main_image_url) && b.main_image_url.length<=1500000 ? b.main_image_url : safeString(b.main_image_url,1000); if(typeof img==='string'&&img.startsWith('data:image/')&&img.length>1500000)return json(res,400,{error:'Фото завелике. Виберіть менше фото.'}); await pool.query('update products set main_image_url=$1,updated_at=now() where id=$2',[img||null,id]); }
        if (b.image_urls!==undefined) { if(!Array.isArray(b.image_urls)||b.image_urls.length>8||b.image_urls.some(x=>typeof x!=='string'||(!/^https:\/\//i.test(x)&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(x))||x.length>1500000)) return json(res,400,{error:'Фото: додайте до 8 коректних HTTPS-посилань або зображень у підтримуваному форматі.'}); await pool.query('update products set image_urls=$1,updated_at=now() where id=$2',[b.image_urls,id]); }
        if (b.offer_id && (b.retail_price!==undefined||b.purchase_cost!==undefined||b.availability!==undefined)) {
          if (b.retail_price!==undefined && (!Number.isFinite(Number(b.retail_price)) || Number(b.retail_price)<0)) return json(res,400,{error:'Некоректна ціна.'});
          if (b.purchase_cost!==undefined && b.purchase_cost!==null && (!Number.isFinite(Number(b.purchase_cost)) || Number(b.purchase_cost)<0)) return json(res,400,{error:'Некоректна собівартість.'});
          if (b.availability!==undefined && !['available','check','unavailable'].includes(b.availability)) return json(res,400,{error:'Некоректний статус наявності.'});
          if (b.markup_type!==undefined && !['amount','percent'].includes(b.markup_type)) return json(res,400,{error:'Некоректний тип націнки.'});
          if (b.markup_value!==undefined && (!Number.isFinite(Number(b.markup_value)) || Number(b.markup_value)<0)) return json(res,400,{error:'Некоректне значення націнки.'});
          const offerUpdate=await pool.query(
            'update supplier_offers set retail_price=coalesce($1,retail_price), purchase_cost=case when $2::boolean then $3::numeric else purchase_cost end, availability=coalesce($4,availability), updated_at=now() where id=$5 and product_id=$6',
            [b.retail_price===undefined?null:Number(b.retail_price),b.purchase_cost!==undefined,b.purchase_cost===undefined||b.purchase_cost===null?null:Number(b.purchase_cost),b.availability||null,b.offer_id,id]
          );
          if(!offerUpdate.rowCount)return json(res,404,{error:'Пропозицію цього постачальника не знайдено для товару.'});
          if (b.markup_type!==undefined && b.markup_value!==undefined) {
            await pool.query("update products set characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_build_object('vitrano_markup',coalesce(characteristics->'vitrano_markup','{}'::jsonb)||jsonb_build_object($1::text,jsonb_build_object('type',$2::text,'value',$3::numeric))),updated_at=now() where id=$4",
              [b.offer_id,b.markup_type,Number(b.markup_value),id]);
          }
        }
        if (b.warehouse_names !== undefined) {
          const wanted = [...new Set(Array.isArray(b.warehouse_names) ? b.warehouse_names : [])];
          if (!wanted.length || wanted.some(n => !['Склад 1','Склад 2'].includes(n))) return json(res,400,{error:'Доступні лише Склад 1 та Склад 2.'});
          const current = await pool.query(`select o.id,o.supplier_id,o.retail_price,o.purchase_cost,o.availability,o.is_active,s.name as supplier_name
            from supplier_offers o join suppliers s on s.id=o.supplier_id where o.product_id=$1`,[id]);
          const template = current.rows.find(o=>o.is_active) || current.rows[0];
          if (!template) return json(res,400,{error:'Немає ціни для створення пропозиції на новому складі. Спочатку задайте ціну товару.'});
          for (const warehouse of wanted) {
            let supplier = await pool.query('select id from suppliers where name=$1 limit 1',[warehouse]);
            if (!supplier.rowCount) supplier = await pool.query('insert into suppliers(name,is_active) values($1,true) returning id',[warehouse]);
            const exists = current.rows.find(o=>o.supplier_name===warehouse);
            if (exists) {
              await pool.query('update supplier_offers set is_active=true,updated_at=now() where id=$1',[exists.id]);
            } else {
              await pool.query(`insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active)
                values($1,$2,$3,$4,$5,true)`,[id,supplier.rows[0].id,template.purchase_cost,template.retail_price,template.availability||'check']);
            }
          }
          for (const offer of current.rows) {
            if (/^Склад \d+$/.test(offer.supplier_name) && !wanted.includes(offer.supplier_name)) {
              await pool.query('update supplier_offers set is_active=false,updated_at=now() where id=$1',[offer.id]);
            }
          }
        }
        await pool.query('insert into audit_log(action,entity_type,entity_id) values($1,$2,$3)',['product.update','product',id]);
        return json(res,200,{message:'Зміни збережено.'});
      }
      if(req.method==='DELETE'&&productMatch){const id=productMatch[1];const client=await pool.connect();try{await client.query('BEGIN');const found=await client.query('select id,name from products where id=$1 for update',[id]);if(!found.rows.length){await client.query('ROLLBACK');return json(res,404,{error:'Товар не найден.'})}const linked=await client.query('select count(*)::int as count from order_items where product_id=$1',[id]);if(linked.rows[0].count>0){await client.query('ROLLBACK');return json(res,409,{error:'Товар уже есть в заказах. Вместо удаления скройте его от покупателей.'})}await client.query('delete from supplier_offers where product_id=$1',[id]);await client.query('delete from products where id=$1',[id]);await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',['product.delete','product',id,JSON.stringify({name:found.rows[0].name})]);await client.query('COMMIT');return json(res,200,{message:'Товар удалён.'})}catch(e){await client.query('ROLLBACK').catch(()=>{});throw e}finally{client.release()}}
      const orderMatch=url.pathname.match(/^\/api\/admin\/orders\/([0-9a-f-]{36})$/i);
      if(req.method==='PATCH'&&orderMatch){
        const b=await readBody(req), allowed=['new','checking','confirmed','sent_to_supplier','shipped','delivered','cancelled','returned'];
        if(!allowed.includes(b.status))return json(res,400,{error:'Некоректний статус замовлення.'});
        const delivery=b.status==='shipped'?'shipped':b.status==='delivered'?'delivered':b.status==='returned'?'returned':b.status==='cancelled'?'not_shipped':null;
        await pool.query('update orders set status=$1,ttn=coalesce($2,ttn),delivery_status=coalesce($3,delivery_status),updated_at=now() where id=$4',
          [b.status,b.ttn?safeString(b.ttn,80):null,delivery,orderMatch[1]]);
        await pool.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',['order.update','order',orderMatch[1],JSON.stringify({status:b.status,ttn:b.ttn||null})]);
        return json(res,200,{message:'Замовлення оновлено.'});
      }
      if(req.method==='GET'&&url.pathname==='/api/admin/finance'){
        await ensureManualSalesSchema();
        const {rows}=await pool.query(`
          with base as (
            select o.id,'order'::text as kind,o.created_at,
              (lower(trim(o.status)) not in ('cancelled','returned','скасовано','повернення','відмінено')) as included,
              sum(i.unit_price*i.quantity) as gross_sales,
              sum(coalesce(i.supplier_cost_snapshot,0)*i.quantity) as recorded_cost,
              bool_or(i.supplier_cost_snapshot is null) as missing_cost,0::numeric(12,2) as expenses
            from orders o join order_items i on i.order_id=o.id where o.archived_at is null
            group by o.id,o.created_at,o.status
            union all
            select m.id,'manual_sale'::text,m.created_at,(m.status='completed'),
              sum(i.unit_price*i.quantity),sum(i.purchase_cost_snapshot*i.quantity),
              bool_or(i.purchase_cost_snapshot is null),m.expenses
            from manual_sales m join manual_sale_items i on i.sale_id=m.id
            group by m.id,m.created_at,m.status,m.expenses
          ), periods as (
            select 'today'::text as period, (now() at time zone 'Europe/Kyiv')::date as from_date
            union all select 'week', date_trunc('week',now() at time zone 'Europe/Kyiv')::date
            union all select 'month', date_trunc('month',now() at time zone 'Europe/Kyiv')::date
          )
          select p.period,
            count(*) filter(where b.included and b.kind='order')::int as orders_count,
            count(*) filter(where b.included and b.kind='manual_sale')::int as manual_sales_count,
            coalesce(sum(b.gross_sales) filter(where b.included),0)::numeric(12,2) as gross_sales,
            coalesce(sum(b.recorded_cost) filter(where b.included),0)::numeric(12,2) as recorded_cost,
            coalesce(sum(b.gross_sales-b.recorded_cost-b.expenses) filter(where b.included),0)::numeric(12,2) as estimated_profit,
            count(*) filter(where b.included and b.missing_cost)::int as orders_missing_cost
          from periods p left join base b
            on (b.created_at at time zone 'Europe/Kyiv')::date >= p.from_date
            and (p.period<>'today' or (b.created_at at time zone 'Europe/Kyiv')::date=(now() at time zone 'Europe/Kyiv')::date)
          group by p.period,p.from_date
          order by case p.period when 'today' then 1 when 'week' then 2 else 3 end
        `);
        const metrics={};
        for(const row of rows){
          const missing=Number(row.orders_missing_cost)||0;
          metrics[row.period]={orders_count:Number(row.orders_count)||0,manual_sales_count:Number(row.manual_sales_count)||0,
            gross_sales:row.gross_sales,recorded_cost:row.recorded_cost,estimated_profit:row.estimated_profit,
            profit:missing===0?row.estimated_profit:null,orders_missing_cost:missing,profit_is_complete:missing===0};
        }
        const activeOffers=await pool.query(`select count(*)::int as count from supplier_offers o join suppliers s on s.id=o.supplier_id
          where o.is_active=true and s.is_active=true and o.availability='available' and o.purchase_cost is null`);
        return json(res,200,{finance:metrics.today||{orders_count:0,manual_sales_count:0,gross_sales:'0.00',recorded_cost:'0.00',estimated_profit:'0.00',profit:'0.00',orders_missing_cost:0,profit_is_complete:true},
          periods:metrics,active_offers_missing_cost:activeOffers.rows[0].count,
          note:'Загальна фінансова статистика включає інтернет-замовлення та ручні продажі. Чистий прибуток враховує собівартість товарів і додаткові витрати ручних продажів.'});
      }
      return json(res,404,{error:'Адмін-маршрут не знайдено.'});
    }
    return json(res,404,{error:'Маршрут не знайдено'});
  } catch (error) {
    const status=Number(error.status)||500;
    if(status>=500) console.error('API error:',error.message);
    return json(res,status,{error:status===503?'Базу даних ще не підключено.':status>=500?'Помилка сервера. Спробуйте пізніше.':error.message});
  }
}
// HTTP server startup is provided by render-server.js. Cloudflare Pages calls handle() directly.

          group by p.id,p.sku,p.name order by p.name
        `);
        return json(res,200,{products:rows});
      }
      if (url.pathname === '/api/admin/manual-sales' && req.method === 'GET') {
        await ensureManualSalesSchema();
        const {rows}=await pool.query(`
          select m.id,m.sale_number,m.source,m.source_other,m.customer_name,m.notes,m.expenses,m.status,m.created_at,
            coalesce(sum(i.unit_price*i.quantity),0)::numeric(12,2) as gross_sales,
            coalesce(sum(i.purchase_cost_snapshot*i.quantity),0)::numeric(12,2) as recorded_cost,
            coalesce(sum((i.unit_price-i.purchase_cost_snapshot)*i.quantity)-m.expenses,0)::numeric(12,2) as profit,
            coalesce(json_agg(json_build_object('product_name',i.product_name_snapshot,'warehouse_name',i.warehouse_name_snapshot,
              'quantity',i.quantity,'unit_price',i.unit_price,'purchase_cost',i.purchase_cost_snapshot,
              'line_total',i.line_total,'line_profit',(i.unit_price-i.purchase_cost_snapshot)*i.quantity)
              order by i.id) filter(where i.id is not null),'[]'::json) as items
          from manual_sales m left join manual_sale_items i on i.sale_id=m.id
          group by m.id order by m.created_at desc limit 300
        `);
        return json(res,200,{sales:rows,count:rows.length});
      }
      if (url.pathname === '/api/admin/manual-sales' && req.method === 'POST') {
        await ensureManualSalesSchema();
        const b=await readBody(req);
        const allowedSources=['OLX','Facebook','TikTok','Prom.ua','Instagram','Telegram','Viber / WhatsApp','Особистий продаж','Інше'];
        const source=safeString(b.source,80), sourceOther=safeString(b.source_other,100);
        const customer=safeString(b.customer_name,160), notes=safeString(b.notes,1200);
        const expenses=b.expenses==null||b.expenses===''?0:Number(b.expenses);
        const items=Array.isArray(b.items)?b.items:[];
        if(!allowedSources.includes(source)) return json(res,400,{error:'Оберіть джерело продажу зі списку.'});
        if(source==='Інше'&&!sourceOther) return json(res,400,{error:'Вкажіть назву іншого джерела.'});
        if(!Number.isFinite(expenses)||expenses<0||expenses>10000000) return json(res,400,{error:'Перевірте суму додаткових витрат.'});
        if(!items.length||items.length>100) return json(res,400,{error:'Додайте щонайменше одну позицію.'});
        const normalized=[];
        for(const item of items){
          const offerId=safeString(item.offer_id,50), quantity=Number(item.quantity);
          const unitPrice=item.unit_price==null||item.unit_price===''?null:Number(item.unit_price);
          if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(offerId)||
            !Number.isInteger(quantity)||quantity<1||quantity>10000||
            (unitPrice!==null&&(!Number.isFinite(unitPrice)||unitPrice<0||unitPrice>10000000)))
            return json(res,400,{error:'Перевірте товар, склад, кількість та ціну продажу в кожній позиції.'});
          normalized.push({offerId,quantity,unitPrice});
        }
        const offerIds=[...new Set(normalized.map(x=>x.offerId))], client=await pool.connect();
        try {
          await client.query('BEGIN');
          const {rows:offers}=await client.query(`
            select o.id,o.product_id,o.supplier_id,o.retail_price,o.purchase_cost,p.name as product_name,s.name as warehouse_name
            from supplier_offers o join products p on p.id=o.product_id join suppliers s on s.id=o.supplier_id
            where o.id=any($1::uuid[]) and o.is_active=true and s.name ~ '^Склад [0-9]+$' for update of o
          `,[offerIds]);
          const byId=new Map(offers.map(x=>[String(x.id),x]));
          if(offers.length!==offerIds.length) throw Object.assign(new Error('Одна з вибраних складських пропозицій більше недоступна. Оновіть форму.'),{status:409});
          const prepared=[]; let gross=0,cost=0;
          for(const item of normalized){
            const offer=byId.get(item.offerId);
            if(offer.purchase_cost===null) throw Object.assign(new Error('Для товару «'+offer.product_name+'» на складі «'+offer.warehouse_name+'» не задано закупівельну ціну. Спочатку заповніть собівартість у картці товару.'),{status:400});
            const purchaseCost=Number(offer.purchase_cost);
            const unitPrice=item.unitPrice===null?(offer.retail_price===null?null:Number(offer.retail_price)):item.unitPrice;
            if(unitPrice===null||!Number.isFinite(unitPrice)||unitPrice<0) throw Object.assign(new Error('Для товару «'+offer.product_name+'» вкажіть ціну продажу.'),{status:400});
            gross+=unitPrice*item.quantity; cost+=purchaseCost*item.quantity;
            prepared.push({offer,quantity:item.quantity,unitPrice,purchaseCost});
          }
          const {rows:sales}=await client.query('insert into manual_sales(source,source_other,customer_name,notes,expenses,status) values($1,$2,$3,$4,$5,$6) returning id,sale_number,created_at',
            [source,source==='Інше'?sourceOther:null,customer,notes,expenses,'completed']);
          const sale=sales[0];
          for(const item of prepared){
            await client.query('insert into manual_sale_items(sale_id,product_id,offer_id,supplier_id,product_name_snapshot,warehouse_name_snapshot,purchase_cost_snapshot,unit_price,quantity) values($1,$2,$3,$4,$5,$6,$7,$8,$9)',
              [sale.id,item.offer.product_id,item.offer.id,item.offer.supplier_id,item.offer.product_name,item.offer.warehouse_name,item.purchaseCost,item.unitPrice,item.quantity]);
          }
          const profit=Number((gross-cost-expenses).toFixed(2));
          await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',
            ['manual_sale.create','manual_sale',sale.id,JSON.stringify({source,source_other:source==='Інше'?sourceOther:null,items:prepared.length,gross_sales:Number(gross.toFixed(2)),recorded_cost:Number(cost.toFixed(2)),expenses,profit})]);
          await client.query('COMMIT');
          return json(res,201,{sale:{id:sale.id,sale_number:sale.sale_number,source,source_other:source==='Інше'?sourceOther:null,gross_sales:Number(gross.toFixed(2)),recorded_cost:Number(cost.toFixed(2)),expenses,profit,created_at:sale.created_at},message:'Ручний продаж збережено та включено до загальної фінансової статистики.'});
        } catch(e) { await client.query('ROLLBACK').catch(()=>{}); throw e; }
        finally { client.release(); }
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/orders/archive') {
        const {rows}=await pool.query(`select o.*,s.name as supplier_name,coalesce((select json_agg(json_build_object('name',i.product_name_snapshot,'quantity',i.quantity,'unit_price',i.unit_price,'line_total',i.line_total)) from order_items i where i.order_id=o.id),'[]'::json) as items from orders o left join suppliers s on s.id=o.supplier_id where o.archived_at is not null order by o.created_at desc limit 1000`);
        return json(res,200,{orders:rows,count:rows.length});
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/orders') {
        const {rows}=await pool.query(`select o.*,s.name as supplier_name,coalesce((select json_agg(json_build_object('name',i.product_name_snapshot,'quantity',i.quantity,'unit_price',i.unit_price,'line_total',i.line_total)) from order_items i where i.order_id=o.id),'[]'::json) as items from orders o left join suppliers s on s.id=o.supplier_id where o.archived_at is null order by o.created_at desc limit 300`);
        return json(res,200,{orders:rows});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/suppliers/visibility') {
        const b=await readBody(req), name=safeString(b.name,100), visible=b.visible===true;
        if(!['Склад 1','Склад 2'].includes(name)) return json(res,400,{error:'Доступні лише Склад 1 та Склад 2.'});
        const result=await pool.query('update suppliers set is_active=$1 where name=$2 returning id,name,is_active,min_order_items',[visible,name]);
        if(!result.rowCount) return json(res,404,{error:'Склад не знайдено в налаштуваннях.'});
        return json(res,200,{supplier:result.rows[0],message:visible?'Склад знову показується покупцям.':'Склад приховано від покупців.'});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/suppliers/create') {
        const b=await readBody(req), name=safeString(b.name,100), min=Math.floor(Number(b.min_order_items));
        if(!['Склад 1','Склад 2'].includes(name)||!Number.isInteger(min)||min<1||min>100) return json(res,400,{error:'Налаштовувати можна лише Склад 1 та Склад 2. Мінімум — від 1 до 100 товарів.'});
        let existing=await pool.query('select id from suppliers where name=$1 order by created_at limit 1',[name]);
        let result;
        if(existing.rowCount) result=await pool.query('update suppliers set min_order_items=$1,updated_at=now() where id=$2 returning id,name,is_active,min_order_items',[min,existing.rows[0].id]);
        else result=await pool.query('insert into suppliers(name,is_active,min_order_items) values($1,false,$2) returning id,name,is_active,min_order_items',[name,min]);
        return json(res,200,{supplier:result.rows[0],message:'Налаштування складу збережено. Увімкніть його, коли асортимент буде готовий.'});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/suppliers/offers') {
        const b=await readBody(req), productId=safeString(b.product_id,50), name=safeString(b.warehouse_name,100), price=Number(b.retail_price), cost=b.purchase_cost==null||b.purchase_cost===''?null:Number(b.purchase_cost), availability=['available','check','unavailable'].includes(b.availability)?b.availability:'check';
        if(!['Склад 1','Склад 2'].includes(name)||!productId||!Number.isFinite(price)||price<=0||(cost!==null&&(!Number.isFinite(cost)||cost<0))) return json(res,400,{error:'Доступні лише Склад 1 та Склад 2. Перевірте товар, ціну продажу та собівартість.'});
        const supplier=await pool.query('select id,name from suppliers where name=$1 order by created_at limit 1',[name]);
        if(!supplier.rowCount) return json(res,404,{error:'Спочатку створіть склад.'});
        const product=await pool.query('select id,name from products where id=$1',[productId]);
        if(!product.rowCount) return json(res,404,{error:'Існуючий товар не знайдено.'});
        const offer=await pool.query("insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active) values($1,$2,$3,$4,$5,true) on conflict(product_id,supplier_id) do update set purchase_cost=excluded.purchase_cost,retail_price=excluded.retail_price,availability=excluded.availability,is_active=true,updated_at=now() returning id,product_id,supplier_id,retail_price,purchase_cost,availability,is_active",[productId,supplier.rows[0].id,cost,price,availability]);
        await pool.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',['warehouse.offer.assign','product',productId,JSON.stringify({warehouse:name,offer_id:offer.rows[0].id})]);
        return json(res,200,{offer:offer.rows[0],product:product.rows[0],warehouse_name:name,message:'Існуючий товар додано на '+name+' без створення дублікату.'});
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/suppliers') {
        const {rows}=await pool.query("select id,name,contact_name,phone,messenger,is_active,notes,min_order_items,created_at from suppliers where name <> 'Склад 3' order by created_at desc");
        return json(res,200,{suppliers:rows});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/products') {
        const b=await readBody(req), name=safeString(b.name,180), category=safeString(b.category,100), categoryNames=Array.isArray(b.categories)&&b.categories.length?b.categories:[category], mode=safeString(b.supplier_mode,40);
        const price1=b.price_1==null||b.price_1===''?null:Number(b.price_1), price2=b.price_2==null||b.price_2===''?null:Number(b.price_2);
        const cost1=b.purchase_cost_1===''||b.purchase_cost_1==null?null:Number(b.purchase_cost_1), cost2=b.purchase_cost_2===''||b.purchase_cost_2==null?null:Number(b.purchase_cost_2), cost=b.purchase_cost===''||b.purchase_cost==null?null:Number(b.purchase_cost);
        const warehouseModes={'Склад 1':['Склад 1'],'Склад 2':['Склад 2'],'both':['Склад 1','Склад 2']};
        const warehouses=warehouseModes[mode]||[];
        const prices={'Склад 1':price1,'Склад 2':price2};
        const costs={'Склад 1':(cost1===null?cost:cost1),'Склад 2':(cost2===null?cost:cost2)};
        if(name.length<2||!categoryNames.some(x=>safeString(x,100))||!warehouses.length||warehouses.some(w=>!Number.isFinite(prices[w])||prices[w]<=0)||(cost!==null&&(!Number.isFinite(cost)||cost<0))||warehouses.some(w=>costs[w]!==null&&(!Number.isFinite(costs[w])||costs[w]<0))) return json(res,400,{error:'Перевірте назву, склад, ціну продажу та собівартість для кожного обраного складу.'});
        const slug=(safeString(b.slug,180)||name).toLowerCase().normalize('NFKD').replace(/[^a-z0-9а-яіїєґ]+/gi,'-').replace(/^-|-$/g,'').slice(0,170)+'-'+Date.now().toString(36);
        const client=await pool.connect();
        try {
          await client.query('BEGIN');
          const categoryIds=await resolveProductCategoryIds(client,categoryNames); const cat={rows:[{id:categoryIds[0]}]};
          const p=await client.query('insert into products(sku,name,slug,description,category_id,image_urls,main_image_url,is_visible) values($1,$2,$3,$4,$5,$6,$7,$8) returning id',
            [safeString(b.sku,80)||null,name,slug,safeString(b.description,3000),cat.rows[0].id,Array.isArray(b.image_urls)?b.image_urls.filter(x=>typeof x==='string'&&/^https:\/\//.test(x)).slice(0,8):[],(typeof b.main_image_url==='string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.main_image_url) && b.main_image_url.length<=1500000 ? b.main_image_url : safeString(b.main_image_url,1000))||null,b.is_visible===true]);
          for (const categoryId of categoryIds) await client.query('insert into product_categories(product_id,category_id) values($1,$2) on conflict do nothing',[p.rows[0].id,categoryId]);
          for (const warehouse of warehouses) {
            let sup=await client.query('select id from suppliers where name=$1 order by created_at limit 1',[warehouse]);
            if(!sup.rows.length) sup=await client.query('insert into suppliers(name) values($1) returning id',[warehouse]);
            const price=prices[warehouse], offerCost=costs[warehouse];
            const offer=await client.query('insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active) values($1,$2,$3,$4,$5,true) returning id',
              [p.rows[0].id,sup.rows[0].id,offerCost,price,['available','check','unavailable'].includes(b.availability)?b.availability:'check']);
            if (b.markup_type && ['amount','percent'].includes(b.markup_type) && Number.isFinite(Number(b.markup_value)) && Number(b.markup_value)>=0) {
              await client.query("update products set characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_build_object('vitrano_markup',coalesce(characteristics->'vitrano_markup','{}'::jsonb)||jsonb_build_object($1::text,jsonb_build_object('type',$2::text,'value',$3::numeric))) where id=$4",
                [offer.rows[0].id,b.markup_type,Number(b.markup_value),p.rows[0].id]);
            }
          }
          await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)', ['product.create','product',p.rows[0].id,JSON.stringify({name})]);
          await client.query('COMMIT');
          return json(res,201,{id:p.rows[0].id,message:'Товар створено.'});
        } catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;} finally{client.release();}
      }
      const productFullMatch=url.pathname.match(new RegExp('^/api/admin/products/([0-9a-f-]{36})/full$','i'));
      if(req.method==='PATCH'&&productFullMatch){
        const b=await readBody(req),id=productFullMatch[1];
        const name=safeString(b.name,180),description=safeString(b.description,3000);
        const categories=Array.isArray(b.categories)?b.categories:[b.category];
        if(name.length<2)return json(res,400,{error:'Вкажіть назву товару довжиною щонайменше 2 символи.'});
        if(!Array.isArray(categories)||!categories.length||categories.some(x=>!safeString(x,100)))return json(res,400,{error:'Оберіть щонайменше одну категорію товару.'});
        const rawPromo=b.promo_price;
        const promo=rawPromo===null||rawPromo===''||rawPromo===undefined?null:Number(rawPromo);
        if(rawPromo!==null&&rawPromo!==''&&rawPromo!==undefined&&(!Number.isFinite(promo)||promo<0))return json(res,400,{error:'Некоректна акційна ціна.'});
        const start=b.promotion_start?new Date(b.promotion_start):null;
        const end=b.promotion_end?new Date(b.promotion_end):null;
        if(b.promotion_start&&Number.isNaN(start.getTime()))return json(res,400,{error:'Некоректна дата початку акції.'});
        if(b.promotion_end&&Number.isNaN(end.getTime()))return json(res,400,{error:'Некоректна дата завершення акції.'});
        if(start&&end&&end<=start)return json(res,400,{error:'Завершення акції має бути пізніше початку.'});
        const mainImage=b.main_image_url===null?'':(typeof b.main_image_url==='string'?b.main_image_url:'');
        if(mainImage&&(!/^https:\/\//i.test(mainImage)&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(mainImage)))return json(res,400,{error:'Головне фото має бути HTTPS-посиланням або JPG, PNG чи WebP.'});
        if(mainImage.length>1500000)return json(res,400,{error:'Фото завелике. Виберіть менше фото.'});
        const imageUrls=Array.isArray(b.image_urls)?b.image_urls:[];
        if(imageUrls.length>8||imageUrls.some(x=>typeof x!=='string'||(!/^https:\/\//i.test(x)&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(x))||x.length>1500000))return json(res,400,{error:'Фото: додайте до 8 коректних HTTPS-посилань або зображень JPG, PNG чи WebP.'});
        const allowedWarehouses=['Склад 1','Склад 2'];
        const warehouses=Array.isArray(b.warehouses)?b.warehouses:[];
        if(!warehouses.length||warehouses.some(w=>!allowedWarehouses.includes(w.name)))return json(res,400,{error:'Оберіть щонайменше один склад.'});
        if(new Set(warehouses.map(w=>w.name)).size!==warehouses.length)return json(res,400,{error:'Склад не можна додавати двічі.'});
        for(const w of warehouses){
          const retail=Number(w.retail_price),cost=w.purchase_cost===null||w.purchase_cost===''?null:Number(w.purchase_cost);
          const markup=Number(w.markup_value);
          if(!Number.isFinite(retail)||retail<=0)return json(res,400,{error:'Вкажіть ціну продажу більше нуля для '+w.name+'.'});
          if(cost!==null&&(!Number.isFinite(cost)||cost<0))return json(res,400,{error:'Некоректна собівартість для '+w.name+'.'});
          if(!['available','check','unavailable'].includes(w.availability))return json(res,400,{error:'Некоректна наявність для '+w.name+'.'});
          if(!['amount','percent'].includes(w.markup_type)||!Number.isFinite(markup)||markup<0)return json(res,400,{error:'Перевірте тип і значення націнки для '+w.name+'.'});
        }
        await ensureProductCategories();
        const client=await pool.connect();
        try{
          await client.query('BEGIN');
          const found=await client.query('select id from products where id=$1 for update',[id]);
          if(!found.rowCount){await client.query('ROLLBACK');return json(res,404,{error:'Товар не знайдено.'});}
          const categoryIds=await resolveProductCategoryIds(client,categories);
          await client.query('delete from product_categories where product_id=$1',[id]);
          for(const categoryId of categoryIds)await client.query('insert into product_categories(product_id,category_id) values($1,$2) on conflict do nothing',[id,categoryId]);
          await client.query(`update products set name=$2,description=$3,is_visible=$4,promo_price=$5,promotion_start=$6,promotion_end=$7,main_image_url=$8,image_urls=$9,category_id=$10,characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_strip_nulls(jsonb_build_object('vitrano_top_product',$11::boolean,'vitrano_show_promo',$12::boolean)),updated_at=now() where id=$1`,
            [id,name,description,b.is_visible===true||b.is_visible==='true',promo,start,end,mainImage||null,imageUrls,categoryIds[0],Boolean(b.is_top_product),Boolean(b.show_in_promotions)]);
          if(b.is_visible===true||b.is_visible==='true')await client.query('update categories set is_visible=true where id=any($1::uuid[])',[categoryIds]);
          const allowedNames=['Склад 1','Склад 2'],activeNames=warehouses.map(w=>w.name);
          await client.query(`update supplier_offers o set is_active=false,updated_at=now() from suppliers s where o.supplier_id=s.id and o.product_id=$1 and s.name=any($2::text[]) and not (s.name=any($3::text[]))`,[id,allowedNames,activeNames]);
          for(const w of warehouses){
            let supplier=await client.query('select id from suppliers where name=$1 limit 1',[w.name]);
            if(!supplier.rowCount){
              const minimum=w.name==='Склад 2'?2:3;
              supplier=await client.query('insert into suppliers(name,is_active,min_order_items) values($1,true,$2) returning id',[w.name,minimum]);
            }
            const retail=Number(w.retail_price),cost=w.purchase_cost===null||w.purchase_cost===''?null:Number(w.purchase_cost);
            const offer=await client.query(`insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active)
              values($1,$2,$3,$4,$5,true)
              on conflict(product_id,supplier_id) do update set purchase_cost=excluded.purchase_cost,retail_price=excluded.retail_price,availability=excluded.availability,is_active=true,updated_at=now()
              returning id`,[id,supplier.rows[0].id,cost,retail,w.availability]);
            await client.query(`update products set characteristics=jsonb_set(coalesce(characteristics,'{}'::jsonb),'{vitrano_markup}',coalesce(characteristics->'vitrano_markup','{}'::jsonb)||jsonb_build_object($2::text,jsonb_build_object('type',$3::text,'value',$4::numeric)),true),updated_at=now() where id=$1`,
              [id,offer.rows[0].id,w.markup_type,Number(w.markup_value)]);
          }
          await client.query('insert into audit_log(action,entity_type,entity_id) values($1,$2,$3)',['product.update','product',id]);
          await client.query('COMMIT');
          return json(res,200,{message:'Зміни товару збережено.',id});
        }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
        finally{client.release();}
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/products/bulk') {
        const b=await readBody(req);
        const ids=Array.isArray(b.product_ids)?[...new Set(b.product_ids.filter(id=>typeof id==='string'&&/^[0-9a-f-]{36}$/i.test(id)))]:[];
        const warehouse=safeString(b.warehouse,30);
        const mode=b.mode;
        if(!ids.length||ids.length>200)return json(res,400,{error:'Оберіть від 1 до 200 товарів.'});
        if(!['Склад 1','Склад 2'].includes(warehouse))return json(res,400,{error:'Доступні лише Склад 1 та Склад 2.'});
        if(!['availability','price'].includes(mode))return json(res,400,{error:'Оберіть дію: наявність або ціна.'});
        let availability=null, adjustmentType=null, direction=null, value=null;
        if(mode==='availability'){
          availability=b.availability;
          if(!['available','check','unavailable'].includes(availability))return json(res,400,{error:'Оберіть коректний статус наявності.'});
        }else{
          adjustmentType=b.adjustment_type;
          direction=b.direction;
          value=Number(b.value);
          if(!['amount','percent'].includes(adjustmentType))return json(res,400,{error:'Некоректний тип зміни ціни.'});
          if(!['increase','decrease'].includes(direction))return json(res,400,{error:'Оберіть збільшення або зменшення.'});
          if(!Number.isFinite(value)||value<=0||value>(adjustmentType==='percent'?500:100000))return json(res,400,{error:'Вкажіть коректне значення зміни ціни.'});
        }
        const client=await pool.connect();
        try{
          await client.query('BEGIN');
          const {rows}=await client.query(`select o.id,o.product_id,o.retail_price,o.availability,p.name
            from supplier_offers o
            join products p on p.id=o.product_id
            join suppliers s on s.id=o.supplier_id
            where o.product_id=any($1::uuid[]) and s.name=$2 and s.is_active=true and o.is_active=true
            for update of o`,[ids,warehouse]);
          const foundIds=new Set(rows.map(row=>row.product_id));
          const missing=ids.filter(id=>!foundIds.has(id));
          const changes=[];
          if(mode==='availability'){
            for(const row of rows){
              await client.query('update supplier_offers set availability=$1,updated_at=now() where id=$2',[availability,row.id]);
              changes.push({id:row.product_id,name:row.name,old_value:row.availability,new_value:availability});
              await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',
                ['product.bulk_availability','product',row.product_id,JSON.stringify({warehouse,from:row.availability,to:availability})]);
            }
          }else{
            const calculated=rows.map(row=>{
              const oldPrice=Number(row.retail_price);
              if(!Number.isFinite(oldPrice)||oldPrice<=0)return {row,error:'Ціна не задана'};
              const delta=adjustmentType==='percent'?oldPrice*value/100:value;
              const raw=direction==='increase'?oldPrice+delta:oldPrice-delta;
              const newPrice=Math.round((raw+Number.EPSILON)*100)/100;
              if(!Number.isFinite(newPrice)||newPrice<=0)return {row,error:'Нова ціна буде нульовою або від’ємною'};
              return {row,oldPrice,newPrice};
            });
            const invalid=calculated.filter(x=>x.error);
            if(invalid.length){
              await client.query('ROLLBACK');
              return json(res,400,{error:'Зміна скасована: для товару «'+invalid[0].row.name+'» '+invalid[0].error.toLowerCase()+'. Зміни не застосовано.',invalid_count:invalid.length});
            }
            for(const item of calculated){
              await client.query('update supplier_offers set retail_price=$1,updated_at=now() where id=$2',[item.newPrice,item.row.id]);
              changes.push({id:item.row.product_id,name:item.row.name,old_value:item.oldPrice,new_value:item.newPrice});
              await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',
                ['product.bulk_price','product',item.row.product_id,JSON.stringify({warehouse,adjustment_type:adjustmentType,direction,value,from:item.oldPrice,to:item.newPrice})]);
            }
          }
          await client.query('COMMIT');
          return json(res,200,{
            message:mode==='availability'?'Наявність масово оновлено.':'Ціни масово оновлено.',
            warehouse,
            updated_count:changes.length,
            skipped_count:missing.length,
            skipped_product_ids:missing,
            changes
          });
        }catch(error){
          await client.query('ROLLBACK').catch(()=>{});
          throw error;
        }finally{
          client.release();
        }
      }
      const productMatch=url.pathname.match(/^\/api\/admin\/products\/([0-9a-f-]{36})$/i);
      if (req.method === 'PATCH' && productMatch) {
        const b=await readBody(req), id=productMatch[1];
        if (b.is_top_product!==undefined||b.show_in_promotions!==undefined) await pool.query("update products set characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_strip_nulls(jsonb_build_object('vitrano_top_product',$1::boolean,'vitrano_show_promo',$2::boolean)),updated_at=now() where id=$3",[b.is_top_product===undefined?null:Boolean(b.is_top_product),b.show_in_promotions===undefined?null:Boolean(b.show_in_promotions),id]);
        if (b.is_visible!==undefined) { await pool.query('update products set is_visible=$1,updated_at=now() where id=$2',[Boolean(b.is_visible),id]); if(Boolean(b.is_visible)) await pool.query('update categories set is_visible=true where id=(select category_id from products where id=$1)',[id]); }
        if (b.name!==undefined) await pool.query('update products set name=$1,updated_at=now() where id=$2',[safeString(b.name,180),id]);
        if (b.sku!==undefined) await pool.query('update products set sku=$1,updated_at=now() where id=$2',[safeString(b.sku,80)||null,id]);
        if (b.description!==undefined) await pool.query('update products set description=$1,updated_at=now() where id=$2',[safeString(b.description,3000),id]);
        if (b.promo_price!==undefined||b.promotion_start!==undefined||b.promotion_end!==undefined) { const raw=b.promo_price; const promo=raw===null||raw===''?null:Number(raw); if(raw!==undefined&&raw!==null&&raw!==''&&(!Number.isFinite(promo)||promo<0))return json(res,400,{error:'Некоректна акційна ціна.'}); const start=b.promotion_start?new Date(b.promotion_start):null,end=b.promotion_end?new Date(b.promotion_end):null; if(b.promotion_start&&Number.isNaN(start.getTime()))return json(res,400,{error:'Некоректна дата початку акції.'}); if(b.promotion_end&&Number.isNaN(end.getTime()))return json(res,400,{error:'Некоректна дата завершення акції.'}); if(start&&end&&end<=start)return json(res,400,{error:'Завершення акції має бути пізніше початку.'}); await pool.query('update products set promo_price=$1,promotion_start=$2,promotion_end=$3,updated_at=now() where id=$4',[raw===undefined?null:promo,b.promotion_start||null,b.promotion_end||null,id]); }
        if (b.category!==undefined || b.categories!==undefined) { await ensureProductCategories(); const client=await pool.connect(); try { await client.query('BEGIN'); const names=Array.isArray(b.categories)&&b.categories.length?b.categories:(b.category?[b.category]:[]); const ids=await resolveProductCategoryIds(client,names); await client.query('delete from product_categories where product_id=$1',[id]); for(const categoryId of ids) await client.query('insert into product_categories(product_id,category_id) values($1,$2) on conflict do nothing',[id,categoryId]); await client.query('update products set category_id=$1,updated_at=now() where id=$2',[ids[0],id]); await client.query('COMMIT'); } catch(e) { await client.query('ROLLBACK').catch(()=>{}); throw e; } finally { client.release(); } }
        if (b.main_image_url!==undefined) { const img=typeof b.main_image_url==='string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.main_image_url) && b.main_image_url.length<=1500000 ? b.main_image_url : safeString(b.main_image_url,1000); if(typeof img==='string'&&img.startsWith('data:image/')&&img.length>1500000)return json(res,400,{error:'Фото завелике. Виберіть менше фото.'}); await pool.query('update products set main_image_url=$1,updated_at=now() where id=$2',[img||null,id]); }
        if (b.image_urls!==undefined) { if(!Array.isArray(b.image_urls)||b.image_urls.length>8||b.image_urls.some(x=>typeof x!=='string'||(!/^https:\/\//i.test(x)&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(x))||x.length>1500000)) return json(res,400,{error:'Фото: додайте до 8 коректних HTTPS-посилань або зображень у підтримуваному форматі.'}); await pool.query('update products set image_urls=$1,updated_at=now() where id=$2',[b.image_urls,id]); }
        if (b.offer_id && (b.retail_price!==undefined||b.purchase_cost!==undefined||b.availability!==undefined)) {
          if (b.retail_price!==undefined && (!Number.isFinite(Number(b.retail_price)) || Number(b.retail_price)<0)) return json(res,400,{error:'Некоректна ціна.'});
          if (b.purchase_cost!==undefined && b.purchase_cost!==null && (!Number.isFinite(Number(b.purchase_cost)) || Number(b.purchase_cost)<0)) return json(res,400,{error:'Некоректна собівартість.'});
          if (b.availability!==undefined && !['available','check','unavailable'].includes(b.availability)) return json(res,400,{error:'Некоректний статус наявності.'});
          if (b.markup_type!==undefined && !['amount','percent'].includes(b.markup_type)) return json(res,400,{error:'Некоректний тип націнки.'});
          if (b.markup_value!==undefined && (!Number.isFinite(Number(b.markup_value)) || Number(b.markup_value)<0)) return json(res,400,{error:'Некоректне значення націнки.'});
          const offerUpdate=await pool.query(
            'update supplier_offers set retail_price=coalesce($1,retail_price), purchase_cost=case when $2::boolean then $3::numeric else purchase_cost end, availability=coalesce($4,availability), updated_at=now() where id=$5 and product_id=$6',
            [b.retail_price===undefined?null:Number(b.retail_price),b.purchase_cost!==undefined,b.purchase_cost===undefined||b.purchase_cost===null?null:Number(b.purchase_cost),b.availability||null,b.offer_id,id]
          );
          if(!offerUpdate.rowCount)return json(res,404,{error:'Пропозицію цього постачальника не знайдено для товару.'});
          if (b.markup_type!==undefined && b.markup_value!==undefined) {
            await pool.query("update products set characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_build_object('vitrano_markup',coalesce(characteristics->'vitrano_markup','{}'::jsonb)||jsonb_build_object($1::text,jsonb_build_object('type',$2::text,'value',$3::numeric))),updated_at=now() where id=$4",
              [b.offer_id,b.markup_type,Number(b.markup_value),id]);
          }
        }
        if (b.warehouse_names !== undefined) {
          const wanted = [...new Set(Array.isArray(b.warehouse_names) ? b.warehouse_names : [])];
          if (!wanted.length || wanted.some(n => !['Склад 1','Склад 2'].includes(n))) return json(res,400,{error:'Доступні лише Склад 1 та Склад 2.'});
          const current = await pool.query(`select o.id,o.supplier_id,o.retail_price,o.purchase_cost,o.availability,o.is_active,s.name as supplier_name
            from supplier_offers o join suppliers s on s.id=o.supplier_id where o.product_id=$1`,[id]);
          const template = current.rows.find(o=>o.is_active) || current.rows[0];
          if (!template) return json(res,400,{error:'Немає ціни для створення пропозиції на новому складі. Спочатку задайте ціну товару.'});
          for (const warehouse of wanted) {
            let supplier = await pool.query('select id from suppliers where name=$1 limit 1',[warehouse]);
            if (!supplier.rowCount) supplier = await pool.query('insert into suppliers(name,is_active) values($1,true) returning id',[warehouse]);
            const exists = current.rows.find(o=>o.supplier_name===warehouse);
            if (exists) {
              await pool.query('update supplier_offers set is_active=true,updated_at=now() where id=$1',[exists.id]);
            } else {
              await pool.query(`insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active)
                values($1,$2,$3,$4,$5,true)`,[id,supplier.rows[0].id,template.purchase_cost,template.retail_price,template.availability||'check']);
            }
          }
          for (const offer of current.rows) {
            if (/^Склад \d+$/.test(offer.supplier_name) && !wanted.includes(offer.supplier_name)) {
              await pool.query('update supplier_offers set is_active=false,updated_at=now() where id=$1',[offer.id]);
            }
          }
        }
        await pool.query('insert into audit_log(action,entity_type,entity_id) values($1,$2,$3)',['product.update','product',id]);
        return json(res,200,{message:'Зміни збережено.'});
      }
      if(req.method==='DELETE'&&productMatch){const id=productMatch[1];const client=await pool.connect();try{await client.query('BEGIN');const found=await client.query('select id,name from products where id=$1 for update',[id]);if(!found.rows.length){await client.query('ROLLBACK');return json(res,404,{error:'Товар не найден.'})}const linked=await client.query('select count(*)::int as count from order_items where product_id=$1',[id]);if(linked.rows[0].count>0){await client.query('ROLLBACK');return json(res,409,{error:'Товар уже есть в заказах. Вместо удаления скройте его от покупателей.'})}await client.query('delete from supplier_offers where product_id=$1',[id]);await client.query('delete from products where id=$1',[id]);await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',['product.delete','product',id,JSON.stringify({name:found.rows[0].name})]);await client.query('COMMIT');return json(res,200,{message:'Товар удалён.'})}catch(e){await client.query('ROLLBACK').catch(()=>{});throw e}finally{client.release()}}
      const orderMatch=url.pathname.match(/^\/api\/admin\/orders\/([0-9a-f-]{36})$/i);
      if(req.method==='PATCH'&&orderMatch){
        const b=await readBody(req), allowed=['new','checking','confirmed','sent_to_supplier','shipped','delivered','cancelled','returned'];
        if(!allowed.includes(b.status))return json(res,400,{error:'Некоректний статус замовлення.'});
        const delivery=b.status==='shipped'?'shipped':b.status==='delivered'?'delivered':b.status==='returned'?'returned':b.status==='cancelled'?'not_shipped':null;
        await pool.query('update orders set status=$1,ttn=coalesce($2,ttn),delivery_status=coalesce($3,delivery_status),updated_at=now() where id=$4',
          [b.status,b.ttn?safeString(b.ttn,80):null,delivery,orderMatch[1]]);
        await pool.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',['order.update','order',orderMatch[1],JSON.stringify({status:b.status,ttn:b.ttn||null})]);
        return json(res,200,{message:'Замовлення оновлено.'});
      }
      if(req.method==='GET'&&url.pathname==='/api/admin/finance'){
        await ensureManualSalesSchema();
        const {rows}=await pool.query(`
          with base as (
            select o.id,'order'::text as kind,o.created_at,
              (lower(trim(o.status)) not in ('cancelled','returned','скасовано','повернення','відмінено')) as included,
              sum(i.unit_price*i.quantity) as gross_sales,
              sum(coalesce(i.supplier_cost_snapshot,0)*i.quantity) as recorded_cost,
              bool_or(i.supplier_cost_snapshot is null) as missing_cost,0::numeric(12,2) as expenses
            from orders o join order_items i on i.order_id=o.id where o.archived_at is null
            group by o.id,o.created_at,o.status
            union all
            select m.id,'manual_sale'::text,m.created_at,(m.status='completed'),
              sum(i.unit_price*i.quantity),sum(i.purchase_cost_snapshot*i.quantity),
              bool_or(i.purchase_cost_snapshot is null),m.expenses
            from manual_sales m join manual_sale_items i on i.sale_id=m.id
            group by m.id,m.created_at,m.status,m.expenses
          ), periods as (
            select 'today'::text as period, (now() at time zone 'Europe/Kyiv')::date as from_date
            union all select 'week', date_trunc('week',now() at time zone 'Europe/Kyiv')::date
            union all select 'month', date_trunc('month',now() at time zone 'Europe/Kyiv')::date
          )
          select p.period,
            count(*) filter(where b.included and b.kind='order')::int as orders_count,
            count(*) filter(where b.included and b.kind='manual_sale')::int as manual_sales_count,
            coalesce(sum(b.gross_sales) filter(where b.included),0)::numeric(12,2) as gross_sales,
            coalesce(sum(b.recorded_cost) filter(where b.included),0)::numeric(12,2) as recorded_cost,
            coalesce(sum(b.gross_sales-b.recorded_cost-b.expenses) filter(where b.included),0)::numeric(12,2) as estimated_profit,
            count(*) filter(where b.included and b.missing_cost)::int as orders_missing_cost
          from periods p left join base b
            on (b.created_at at time zone 'Europe/Kyiv')::date >= p.from_date
            and (p.period<>'today' or (b.created_at at time zone 'Europe/Kyiv')::date=(now() at time zone 'Europe/Kyiv')::date)
          group by p.period,p.from_date
          order by case p.period when 'today' then 1 when 'week' then 2 else 3 end
        `);
        const metrics={};
        for(const row of rows){
          const missing=Number(row.orders_missing_cost)||0;
          metrics[row.period]={orders_count:Number(row.orders_count)||0,manual_sales_count:Number(row.manual_sales_count)||0,
            gross_sales:row.gross_sales,recorded_cost:row.recorded_cost,estimated_profit:row.estimated_profit,
            profit:missing===0?row.estimated_profit:null,orders_missing_cost:missing,profit_is_complete:missing===0};
        }
        const activeOffers=await pool.query(`select count(*)::int as count from supplier_offers o join suppliers s on s.id=o.supplier_id
          where o.is_active=true and s.is_active=true and o.availability='available' and o.purchase_cost is null`);
        return json(res,200,{finance:metrics.today||{orders_count:0,manual_sales_count:0,gross_sales:'0.00',recorded_cost:'0.00',estimated_profit:'0.00',profit:'0.00',orders_missing_cost:0,profit_is_complete:true},
          periods:metrics,active_offers_missing_cost:activeOffers.rows[0].count,
          note:'Загальна фінансова статистика включає інтернет-замовлення та ручні продажі. Чистий прибуток враховує собівартість товарів і додаткові витрати ручних продажів.'});
      }
      return json(res,404,{error:'Адмін-маршрут не знайдено.'});
    }
    return json(res,404,{error:'Маршрут не знайдено'});
  } catch (error) {
    const status=Number(error.status)||500;
    if(status>=500) console.error('API error:',error.message);
    return json(res,status,{error:status===503?'Базу даних ще не підключено.':status>=500?'Помилка сервера. Спробуйте пізніше.':error.message});
  }
}
// HTTP server startup is provided by render-server.js. Cloudflare Pages calls handle() directly.
 for update of o
          `,[offerIds]);
          const byId=new Map(offers.map(x=>[String(x.id),x]));
          if(offers.length!==offerIds.length) throw Object.assign(new Error('Одна з вибраних складських пропозицій більше недоступна. Оновіть форму.'),{status:409});
          const prepared=[]; let gross=0,cost=0;
          for(const item of normalized){
            const offer=byId.get(item.offerId);
            if(offer.purchase_cost===null) throw Object.assign(new Error('Для товару «'+offer.product_name+'» на складі «'+offer.warehouse_name+'» не задано закупівельну ціну. Спочатку заповніть собівартість у картці товару.'),{status:400});
            const purchaseCost=Number(offer.purchase_cost);
            const unitPrice=item.unitPrice===null?(offer.retail_price===null?null:Number(offer.retail_price)):item.unitPrice;
            if(unitPrice===null||!Number.isFinite(unitPrice)||unitPrice<0) throw Object.assign(new Error('Для товару «'+offer.product_name+'» вкажіть ціну продажу.'),{status:400});
            gross+=unitPrice*item.quantity; cost+=purchaseCost*item.quantity;
            prepared.push({offer,quantity:item.quantity,unitPrice,purchaseCost});
          }
          const {rows:sales}=await client.query('insert into manual_sales(source,source_other,customer_name,notes,expenses,status) values($1,$2,$3,$4,$5,$6) returning id,sale_number,created_at',
            [source,source==='Інше'?sourceOther:null,customer,notes,expenses,'completed']);
          const sale=sales[0];
          for(const item of prepared){
            await client.query('insert into manual_sale_items(sale_id,product_id,offer_id,supplier_id,product_name_snapshot,warehouse_name_snapshot,purchase_cost_snapshot,unit_price,quantity) values($1,$2,$3,$4,$5,$6,$7,$8,$9)',
              [sale.id,item.offer.product_id,item.offer.id,item.offer.supplier_id,item.offer.product_name,item.offer.warehouse_name,item.purchaseCost,item.unitPrice,item.quantity]);
          }
          const profit=Number((gross-cost-expenses).toFixed(2));
          await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',
            ['manual_sale.create','manual_sale',sale.id,JSON.stringify({source,source_other:source==='Інше'?sourceOther:null,items:prepared.length,gross_sales:Number(gross.toFixed(2)),recorded_cost:Number(cost.toFixed(2)),expenses,profit})]);
          await client.query('COMMIT');
          return json(res,201,{sale:{id:sale.id,sale_number:sale.sale_number,source,source_other:source==='Інше'?sourceOther:null,gross_sales:Number(gross.toFixed(2)),recorded_cost:Number(cost.toFixed(2)),expenses,profit,created_at:sale.created_at},message:'Ручний продаж збережено та включено до загальної фінансової статистики.'});
        } catch(e) { await client.query('ROLLBACK').catch(()=>{}); throw e; }
        finally { client.release(); }
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/orders/archive') {
        const {rows}=await pool.query(`select o.*,s.name as supplier_name,coalesce((select json_agg(json_build_object('name',i.product_name_snapshot,'quantity',i.quantity,'unit_price',i.unit_price,'line_total',i.line_total)) from order_items i where i.order_id=o.id),'[]'::json) as items from orders o left join suppliers s on s.id=o.supplier_id where o.archived_at is not null order by o.created_at desc limit 1000`);
        return json(res,200,{orders:rows,count:rows.length});
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/orders') {
        const {rows}=await pool.query(`select o.*,s.name as supplier_name,coalesce((select json_agg(json_build_object('name',i.product_name_snapshot,'quantity',i.quantity,'unit_price',i.unit_price,'line_total',i.line_total)) from order_items i where i.order_id=o.id),'[]'::json) as items from orders o left join suppliers s on s.id=o.supplier_id where o.archived_at is null order by o.created_at desc limit 300`);
        return json(res,200,{orders:rows});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/suppliers/visibility') {
        const b=await readBody(req), name=safeString(b.name,100), visible=b.visible===true;
        if(!['Склад 1','Склад 2'].includes(name)) return json(res,400,{error:'Доступні лише Склад 1 та Склад 2.'});
        const result=await pool.query('update suppliers set is_active=$1 where name=$2 returning id,name,is_active,min_order_items',[visible,name]);
        if(!result.rowCount) return json(res,404,{error:'Склад не знайдено в налаштуваннях.'});
        return json(res,200,{supplier:result.rows[0],message:visible?'Склад знову показується покупцям.':'Склад приховано від покупців.'});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/suppliers/create') {
        const b=await readBody(req), name=safeString(b.name,100), min=Math.floor(Number(b.min_order_items));
        if(!['Склад 1','Склад 2'].includes(name)||!Number.isInteger(min)||min<1||min>100) return json(res,400,{error:'Налаштовувати можна лише Склад 1 та Склад 2. Мінімум — від 1 до 100 товарів.'});
        let existing=await pool.query('select id from suppliers where name=$1 order by created_at limit 1',[name]);
        let result;
        if(existing.rowCount) result=await pool.query('update suppliers set min_order_items=$1,updated_at=now() where id=$2 returning id,name,is_active,min_order_items',[min,existing.rows[0].id]);
        else result=await pool.query('insert into suppliers(name,is_active,min_order_items) values($1,false,$2) returning id,name,is_active,min_order_items',[name,min]);
        return json(res,200,{supplier:result.rows[0],message:'Налаштування складу збережено. Увімкніть його, коли асортимент буде готовий.'});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/suppliers/offers') {
        const b=await readBody(req), productId=safeString(b.product_id,50), name=safeString(b.warehouse_name,100), price=Number(b.retail_price), cost=b.purchase_cost==null||b.purchase_cost===''?null:Number(b.purchase_cost), availability=['available','check','unavailable'].includes(b.availability)?b.availability:'check';
        if(!['Склад 1','Склад 2'].includes(name)||!productId||!Number.isFinite(price)||price<=0||(cost!==null&&(!Number.isFinite(cost)||cost<0))) return json(res,400,{error:'Доступні лише Склад 1 та Склад 2. Перевірте товар, ціну продажу та собівартість.'});
        const supplier=await pool.query('select id,name from suppliers where name=$1 order by created_at limit 1',[name]);
        if(!supplier.rowCount) return json(res,404,{error:'Спочатку створіть склад.'});
        const product=await pool.query('select id,name from products where id=$1',[productId]);
        if(!product.rowCount) return json(res,404,{error:'Існуючий товар не знайдено.'});
        const offer=await pool.query("insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active) values($1,$2,$3,$4,$5,true) on conflict(product_id,supplier_id) do update set purchase_cost=excluded.purchase_cost,retail_price=excluded.retail_price,availability=excluded.availability,is_active=true,updated_at=now() returning id,product_id,supplier_id,retail_price,purchase_cost,availability,is_active",[productId,supplier.rows[0].id,cost,price,availability]);
        await pool.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',['warehouse.offer.assign','product',productId,JSON.stringify({warehouse:name,offer_id:offer.rows[0].id})]);
        return json(res,200,{offer:offer.rows[0],product:product.rows[0],warehouse_name:name,message:'Існуючий товар додано на '+name+' без створення дублікату.'});
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/suppliers') {
        const {rows}=await pool.query("select id,name,contact_name,phone,messenger,is_active,notes,min_order_items,created_at from suppliers where name <> 'Склад 3' order by created_at desc");
        return json(res,200,{suppliers:rows});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/products') {
        const b=await readBody(req), name=safeString(b.name,180), category=safeString(b.category,100), categoryNames=Array.isArray(b.categories)&&b.categories.length?b.categories:[category], mode=safeString(b.supplier_mode,40);
        const price1=b.price_1==null||b.price_1===''?null:Number(b.price_1), price2=b.price_2==null||b.price_2===''?null:Number(b.price_2);
        const cost1=b.purchase_cost_1===''||b.purchase_cost_1==null?null:Number(b.purchase_cost_1), cost2=b.purchase_cost_2===''||b.purchase_cost_2==null?null:Number(b.purchase_cost_2), cost=b.purchase_cost===''||b.purchase_cost==null?null:Number(b.purchase_cost);
        const warehouseModes={'Склад 1':['Склад 1'],'Склад 2':['Склад 2'],'both':['Склад 1','Склад 2']};
        const warehouses=warehouseModes[mode]||[];
        const prices={'Склад 1':price1,'Склад 2':price2};
        const costs={'Склад 1':(cost1===null?cost:cost1),'Склад 2':(cost2===null?cost:cost2)};
        if(name.length<2||!categoryNames.some(x=>safeString(x,100))||!warehouses.length||warehouses.some(w=>!Number.isFinite(prices[w])||prices[w]<=0)||(cost!==null&&(!Number.isFinite(cost)||cost<0))||warehouses.some(w=>costs[w]!==null&&(!Number.isFinite(costs[w])||costs[w]<0))) return json(res,400,{error:'Перевірте назву, склад, ціну продажу та собівартість для кожного обраного складу.'});
        const slug=(safeString(b.slug,180)||name).toLowerCase().normalize('NFKD').replace(/[^a-z0-9а-яіїєґ]+/gi,'-').replace(/^-|-$/g,'').slice(0,170)+'-'+Date.now().toString(36);
        const client=await pool.connect();
        try {
          await client.query('BEGIN');
          const categoryIds=await resolveProductCategoryIds(client,categoryNames); const cat={rows:[{id:categoryIds[0]}]};
          const p=await client.query('insert into products(sku,name,slug,description,category_id,image_urls,main_image_url,is_visible) values($1,$2,$3,$4,$5,$6,$7,$8) returning id',
            [safeString(b.sku,80)||null,name,slug,safeString(b.description,3000),cat.rows[0].id,Array.isArray(b.image_urls)?b.image_urls.filter(x=>typeof x==='string'&&/^https:\/\//.test(x)).slice(0,8):[],(typeof b.main_image_url==='string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.main_image_url) && b.main_image_url.length<=1500000 ? b.main_image_url : safeString(b.main_image_url,1000))||null,b.is_visible===true]);
          for (const categoryId of categoryIds) await client.query('insert into product_categories(product_id,category_id) values($1,$2) on conflict do nothing',[p.rows[0].id,categoryId]);
          for (const warehouse of warehouses) {
            let sup=await client.query('select id from suppliers where name=$1 order by created_at limit 1',[warehouse]);
            if(!sup.rows.length) sup=await client.query('insert into suppliers(name) values($1) returning id',[warehouse]);
            const price=prices[warehouse], offerCost=costs[warehouse];
            const offer=await client.query('insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active) values($1,$2,$3,$4,$5,true) returning id',
              [p.rows[0].id,sup.rows[0].id,offerCost,price,['available','check','unavailable'].includes(b.availability)?b.availability:'check']);
            if (b.markup_type && ['amount','percent'].includes(b.markup_type) && Number.isFinite(Number(b.markup_value)) && Number(b.markup_value)>=0) {
              await client.query("update products set characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_build_object('vitrano_markup',coalesce(characteristics->'vitrano_markup','{}'::jsonb)||jsonb_build_object($1::text,jsonb_build_object('type',$2::text,'value',$3::numeric))) where id=$4",
                [offer.rows[0].id,b.markup_type,Number(b.markup_value),p.rows[0].id]);
            }
          }
          await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)', ['product.create','product',p.rows[0].id,JSON.stringify({name})]);
          await client.query('COMMIT');
          return json(res,201,{id:p.rows[0].id,message:'Товар створено.'});
        } catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;} finally{client.release();}
      }
      const productFullMatch=url.pathname.match(new RegExp('^/api/admin/products/([0-9a-f-]{36})/full$','i'));
      if(req.method==='PATCH'&&productFullMatch){
        const b=await readBody(req),id=productFullMatch[1];
        const name=safeString(b.name,180),description=safeString(b.description,3000);
        const categories=Array.isArray(b.categories)?b.categories:[b.category];
        if(name.length<2)return json(res,400,{error:'Вкажіть назву товару довжиною щонайменше 2 символи.'});
        if(!Array.isArray(categories)||!categories.length||categories.some(x=>!safeString(x,100)))return json(res,400,{error:'Оберіть щонайменше одну категорію товару.'});
        const rawPromo=b.promo_price;
        const promo=rawPromo===null||rawPromo===''||rawPromo===undefined?null:Number(rawPromo);
        if(rawPromo!==null&&rawPromo!==''&&rawPromo!==undefined&&(!Number.isFinite(promo)||promo<0))return json(res,400,{error:'Некоректна акційна ціна.'});
        const start=b.promotion_start?new Date(b.promotion_start):null;
        const end=b.promotion_end?new Date(b.promotion_end):null;
        if(b.promotion_start&&Number.isNaN(start.getTime()))return json(res,400,{error:'Некоректна дата початку акції.'});
        if(b.promotion_end&&Number.isNaN(end.getTime()))return json(res,400,{error:'Некоректна дата завершення акції.'});
        if(start&&end&&end<=start)return json(res,400,{error:'Завершення акції має бути пізніше початку.'});
        const mainImage=b.main_image_url===null?'':(typeof b.main_image_url==='string'?b.main_image_url:'');
        if(mainImage&&(!/^https:\/\//i.test(mainImage)&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(mainImage)))return json(res,400,{error:'Головне фото має бути HTTPS-посиланням або JPG, PNG чи WebP.'});
        if(mainImage.length>1500000)return json(res,400,{error:'Фото завелике. Виберіть менше фото.'});
        const imageUrls=Array.isArray(b.image_urls)?b.image_urls:[];
        if(imageUrls.length>8||imageUrls.some(x=>typeof x!=='string'||(!/^https:\/\//i.test(x)&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(x))||x.length>1500000))return json(res,400,{error:'Фото: додайте до 8 коректних HTTPS-посилань або зображень JPG, PNG чи WebP.'});
        const allowedWarehouses=['Склад 1','Склад 2'];
        const warehouses=Array.isArray(b.warehouses)?b.warehouses:[];
        if(!warehouses.length||warehouses.some(w=>!allowedWarehouses.includes(w.name)))return json(res,400,{error:'Оберіть щонайменше один склад.'});
        if(new Set(warehouses.map(w=>w.name)).size!==warehouses.length)return json(res,400,{error:'Склад не можна додавати двічі.'});
        for(const w of warehouses){
          const retail=Number(w.retail_price),cost=w.purchase_cost===null||w.purchase_cost===''?null:Number(w.purchase_cost);
          const markup=Number(w.markup_value);
          if(!Number.isFinite(retail)||retail<=0)return json(res,400,{error:'Вкажіть ціну продажу більше нуля для '+w.name+'.'});
          if(cost!==null&&(!Number.isFinite(cost)||cost<0))return json(res,400,{error:'Некоректна собівартість для '+w.name+'.'});
          if(!['available','check','unavailable'].includes(w.availability))return json(res,400,{error:'Некоректна наявність для '+w.name+'.'});
          if(!['amount','percent'].includes(w.markup_type)||!Number.isFinite(markup)||markup<0)return json(res,400,{error:'Перевірте тип і значення націнки для '+w.name+'.'});
        }
        await ensureProductCategories();
        const client=await pool.connect();
        try{
          await client.query('BEGIN');
          const found=await client.query('select id from products where id=$1 for update',[id]);
          if(!found.rowCount){await client.query('ROLLBACK');return json(res,404,{error:'Товар не знайдено.'});}
          const categoryIds=await resolveProductCategoryIds(client,categories);
          await client.query('delete from product_categories where product_id=$1',[id]);
          for(const categoryId of categoryIds)await client.query('insert into product_categories(product_id,category_id) values($1,$2) on conflict do nothing',[id,categoryId]);
          await client.query(`update products set name=$2,description=$3,is_visible=$4,promo_price=$5,promotion_start=$6,promotion_end=$7,main_image_url=$8,image_urls=$9,category_id=$10,characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_strip_nulls(jsonb_build_object('vitrano_top_product',$11::boolean,'vitrano_show_promo',$12::boolean)),updated_at=now() where id=$1`,
            [id,name,description,b.is_visible===true||b.is_visible==='true',promo,start,end,mainImage||null,imageUrls,categoryIds[0],Boolean(b.is_top_product),Boolean(b.show_in_promotions)]);
          if(b.is_visible===true||b.is_visible==='true')await client.query('update categories set is_visible=true where id=any($1::uuid[])',[categoryIds]);
          const allowedNames=['Склад 1','Склад 2'],activeNames=warehouses.map(w=>w.name);
          await client.query(`update supplier_offers o set is_active=false,updated_at=now() from suppliers s where o.supplier_id=s.id and o.product_id=$1 and s.name=any($2::text[]) and not (s.name=any($3::text[]))`,[id,allowedNames,activeNames]);
          for(const w of warehouses){
            let supplier=await client.query('select id from suppliers where name=$1 limit 1',[w.name]);
            if(!supplier.rowCount){
              const minimum=w.name==='Склад 2'?2:3;
              supplier=await client.query('insert into suppliers(name,is_active,min_order_items) values($1,true,$2) returning id',[w.name,minimum]);
            }
            const retail=Number(w.retail_price),cost=w.purchase_cost===null||w.purchase_cost===''?null:Number(w.purchase_cost);
            const offer=await client.query(`insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active)
              values($1,$2,$3,$4,$5,true)
              on conflict(product_id,supplier_id) do update set purchase_cost=excluded.purchase_cost,retail_price=excluded.retail_price,availability=excluded.availability,is_active=true,updated_at=now()
              returning id`,[id,supplier.rows[0].id,cost,retail,w.availability]);
            await client.query(`update products set characteristics=jsonb_set(coalesce(characteristics,'{}'::jsonb),'{vitrano_markup}',coalesce(characteristics->'vitrano_markup','{}'::jsonb)||jsonb_build_object($2::text,jsonb_build_object('type',$3::text,'value',$4::numeric)),true),updated_at=now() where id=$1`,
              [id,offer.rows[0].id,w.markup_type,Number(w.markup_value)]);
          }
          await client.query('insert into audit_log(action,entity_type,entity_id) values($1,$2,$3)',['product.update','product',id]);
          await client.query('COMMIT');
          return json(res,200,{message:'Зміни товару збережено.',id});
        }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
        finally{client.release();}
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/products/bulk') {
        const b=await readBody(req);
        const ids=Array.isArray(b.product_ids)?[...new Set(b.product_ids.filter(id=>typeof id==='string'&&/^[0-9a-f-]{36}$/i.test(id)))]:[];
        const warehouse=safeString(b.warehouse,30);
        const mode=b.mode;
        if(!ids.length||ids.length>200)return json(res,400,{error:'Оберіть від 1 до 200 товарів.'});
        if(!['Склад 1','Склад 2'].includes(warehouse))return json(res,400,{error:'Доступні лише Склад 1 та Склад 2.'});
        if(!['availability','price'].includes(mode))return json(res,400,{error:'Оберіть дію: наявність або ціна.'});
        let availability=null, adjustmentType=null, direction=null, value=null;
        if(mode==='availability'){
          availability=b.availability;
          if(!['available','check','unavailable'].includes(availability))return json(res,400,{error:'Оберіть коректний статус наявності.'});
        }else{
          adjustmentType=b.adjustment_type;
          direction=b.direction;
          value=Number(b.value);
          if(!['amount','percent'].includes(adjustmentType))return json(res,400,{error:'Некоректний тип зміни ціни.'});
          if(!['increase','decrease'].includes(direction))return json(res,400,{error:'Оберіть збільшення або зменшення.'});
          if(!Number.isFinite(value)||value<=0||value>(adjustmentType==='percent'?500:100000))return json(res,400,{error:'Вкажіть коректне значення зміни ціни.'});
        }
        const client=await pool.connect();
        try{
          await client.query('BEGIN');
          const {rows}=await client.query(`select o.id,o.product_id,o.retail_price,o.availability,p.name
            from supplier_offers o
            join products p on p.id=o.product_id
            join suppliers s on s.id=o.supplier_id
            where o.product_id=any($1::uuid[]) and s.name=$2 and s.is_active=true and o.is_active=true
            for update of o`,[ids,warehouse]);
          const foundIds=new Set(rows.map(row=>row.product_id));
          const missing=ids.filter(id=>!foundIds.has(id));
          const changes=[];
          if(mode==='availability'){
            for(const row of rows){
              await client.query('update supplier_offers set availability=$1,updated_at=now() where id=$2',[availability,row.id]);
              changes.push({id:row.product_id,name:row.name,old_value:row.availability,new_value:availability});
              await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',
                ['product.bulk_availability','product',row.product_id,JSON.stringify({warehouse,from:row.availability,to:availability})]);
            }
          }else{
            const calculated=rows.map(row=>{
              const oldPrice=Number(row.retail_price);
              if(!Number.isFinite(oldPrice)||oldPrice<=0)return {row,error:'Ціна не задана'};
              const delta=adjustmentType==='percent'?oldPrice*value/100:value;
              const raw=direction==='increase'?oldPrice+delta:oldPrice-delta;
              const newPrice=Math.round((raw+Number.EPSILON)*100)/100;
              if(!Number.isFinite(newPrice)||newPrice<=0)return {row,error:'Нова ціна буде нульовою або від’ємною'};
              return {row,oldPrice,newPrice};
            });
            const invalid=calculated.filter(x=>x.error);
            if(invalid.length){
              await client.query('ROLLBACK');
              return json(res,400,{error:'Зміна скасована: для товару «'+invalid[0].row.name+'» '+invalid[0].error.toLowerCase()+'. Зміни не застосовано.',invalid_count:invalid.length});
            }
            for(const item of calculated){
              await client.query('update supplier_offers set retail_price=$1,updated_at=now() where id=$2',[item.newPrice,item.row.id]);
              changes.push({id:item.row.product_id,name:item.row.name,old_value:item.oldPrice,new_value:item.newPrice});
              await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',
                ['product.bulk_price','product',item.row.product_id,JSON.stringify({warehouse,adjustment_type:adjustmentType,direction,value,from:item.oldPrice,to:item.newPrice})]);
            }
          }
          await client.query('COMMIT');
          return json(res,200,{
            message:mode==='availability'?'Наявність масово оновлено.':'Ціни масово оновлено.',
            warehouse,
            updated_count:changes.length,
            skipped_count:missing.length,
            skipped_product_ids:missing,
            changes
          });
        }catch(error){
          await client.query('ROLLBACK').catch(()=>{});
          throw error;
        }finally{
          client.release();
        }
      }
      const productMatch=url.pathname.match(/^\/api\/admin\/products\/([0-9a-f-]{36})$/i);
      if (req.method === 'PATCH' && productMatch) {
        const b=await readBody(req), id=productMatch[1];
        if (b.is_top_product!==undefined||b.show_in_promotions!==undefined) await pool.query("update products set characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_strip_nulls(jsonb_build_object('vitrano_top_product',$1::boolean,'vitrano_show_promo',$2::boolean)),updated_at=now() where id=$3",[b.is_top_product===undefined?null:Boolean(b.is_top_product),b.show_in_promotions===undefined?null:Boolean(b.show_in_promotions),id]);
        if (b.is_visible!==undefined) { await pool.query('update products set is_visible=$1,updated_at=now() where id=$2',[Boolean(b.is_visible),id]); if(Boolean(b.is_visible)) await pool.query('update categories set is_visible=true where id=(select category_id from products where id=$1)',[id]); }
        if (b.name!==undefined) await pool.query('update products set name=$1,updated_at=now() where id=$2',[safeString(b.name,180),id]);
        if (b.sku!==undefined) await pool.query('update products set sku=$1,updated_at=now() where id=$2',[safeString(b.sku,80)||null,id]);
        if (b.description!==undefined) await pool.query('update products set description=$1,updated_at=now() where id=$2',[safeString(b.description,3000),id]);
        if (b.promo_price!==undefined||b.promotion_start!==undefined||b.promotion_end!==undefined) { const raw=b.promo_price; const promo=raw===null||raw===''?null:Number(raw); if(raw!==undefined&&raw!==null&&raw!==''&&(!Number.isFinite(promo)||promo<0))return json(res,400,{error:'Некоректна акційна ціна.'}); const start=b.promotion_start?new Date(b.promotion_start):null,end=b.promotion_end?new Date(b.promotion_end):null; if(b.promotion_start&&Number.isNaN(start.getTime()))return json(res,400,{error:'Некоректна дата початку акції.'}); if(b.promotion_end&&Number.isNaN(end.getTime()))return json(res,400,{error:'Некоректна дата завершення акції.'}); if(start&&end&&end<=start)return json(res,400,{error:'Завершення акції має бути пізніше початку.'}); await pool.query('update products set promo_price=$1,promotion_start=$2,promotion_end=$3,updated_at=now() where id=$4',[raw===undefined?null:promo,b.promotion_start||null,b.promotion_end||null,id]); }
        if (b.category!==undefined || b.categories!==undefined) { await ensureProductCategories(); const client=await pool.connect(); try { await client.query('BEGIN'); const names=Array.isArray(b.categories)&&b.categories.length?b.categories:(b.category?[b.category]:[]); const ids=await resolveProductCategoryIds(client,names); await client.query('delete from product_categories where product_id=$1',[id]); for(const categoryId of ids) await client.query('insert into product_categories(product_id,category_id) values($1,$2) on conflict do nothing',[id,categoryId]); await client.query('update products set category_id=$1,updated_at=now() where id=$2',[ids[0],id]); await client.query('COMMIT'); } catch(e) { await client.query('ROLLBACK').catch(()=>{}); throw e; } finally { client.release(); } }
        if (b.main_image_url!==undefined) { const img=typeof b.main_image_url==='string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.main_image_url) && b.main_image_url.length<=1500000 ? b.main_image_url : safeString(b.main_image_url,1000); if(typeof img==='string'&&img.startsWith('data:image/')&&img.length>1500000)return json(res,400,{error:'Фото завелике. Виберіть менше фото.'}); await pool.query('update products set main_image_url=$1,updated_at=now() where id=$2',[img||null,id]); }
        if (b.image_urls!==undefined) { if(!Array.isArray(b.image_urls)||b.image_urls.length>8||b.image_urls.some(x=>typeof x!=='string'||(!/^https:\/\//i.test(x)&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(x))||x.length>1500000)) return json(res,400,{error:'Фото: додайте до 8 коректних HTTPS-посилань або зображень у підтримуваному форматі.'}); await pool.query('update products set image_urls=$1,updated_at=now() where id=$2',[b.image_urls,id]); }
        if (b.offer_id && (b.retail_price!==undefined||b.purchase_cost!==undefined||b.availability!==undefined)) {
          if (b.retail_price!==undefined && (!Number.isFinite(Number(b.retail_price)) || Number(b.retail_price)<0)) return json(res,400,{error:'Некоректна ціна.'});
          if (b.purchase_cost!==undefined && b.purchase_cost!==null && (!Number.isFinite(Number(b.purchase_cost)) || Number(b.purchase_cost)<0)) return json(res,400,{error:'Некоректна собівартість.'});
          if (b.availability!==undefined && !['available','check','unavailable'].includes(b.availability)) return json(res,400,{error:'Некоректний статус наявності.'});
          if (b.markup_type!==undefined && !['amount','percent'].includes(b.markup_type)) return json(res,400,{error:'Некоректний тип націнки.'});
          if (b.markup_value!==undefined && (!Number.isFinite(Number(b.markup_value)) || Number(b.markup_value)<0)) return json(res,400,{error:'Некоректне значення націнки.'});
          const offerUpdate=await pool.query(
            'update supplier_offers set retail_price=coalesce($1,retail_price), purchase_cost=case when $2::boolean then $3::numeric else purchase_cost end, availability=coalesce($4,availability), updated_at=now() where id=$5 and product_id=$6',
            [b.retail_price===undefined?null:Number(b.retail_price),b.purchase_cost!==undefined,b.purchase_cost===undefined||b.purchase_cost===null?null:Number(b.purchase_cost),b.availability||null,b.offer_id,id]
          );
          if(!offerUpdate.rowCount)return json(res,404,{error:'Пропозицію цього постачальника не знайдено для товару.'});
          if (b.markup_type!==undefined && b.markup_value!==undefined) {
            await pool.query("update products set characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_build_object('vitrano_markup',coalesce(characteristics->'vitrano_markup','{}'::jsonb)||jsonb_build_object($1::text,jsonb_build_object('type',$2::text,'value',$3::numeric))),updated_at=now() where id=$4",
              [b.offer_id,b.markup_type,Number(b.markup_value),id]);
          }
        }
        if (b.warehouse_names !== undefined) {
          const wanted = [...new Set(Array.isArray(b.warehouse_names) ? b.warehouse_names : [])];
          if (!wanted.length || wanted.some(n => !['Склад 1','Склад 2'].includes(n))) return json(res,400,{error:'Доступні лише Склад 1 та Склад 2.'});
          const current = await pool.query(`select o.id,o.supplier_id,o.retail_price,o.purchase_cost,o.availability,o.is_active,s.name as supplier_name
            from supplier_offers o join suppliers s on s.id=o.supplier_id where o.product_id=$1`,[id]);
          const template = current.rows.find(o=>o.is_active) || current.rows[0];
          if (!template) return json(res,400,{error:'Немає ціни для створення пропозиції на новому складі. Спочатку задайте ціну товару.'});
          for (const warehouse of wanted) {
            let supplier = await pool.query('select id from suppliers where name=$1 limit 1',[warehouse]);
            if (!supplier.rowCount) supplier = await pool.query('insert into suppliers(name,is_active) values($1,true) returning id',[warehouse]);
            const exists = current.rows.find(o=>o.supplier_name===warehouse);
            if (exists) {
              await pool.query('update supplier_offers set is_active=true,updated_at=now() where id=$1',[exists.id]);
            } else {
              await pool.query(`insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active)
                values($1,$2,$3,$4,$5,true)`,[id,supplier.rows[0].id,template.purchase_cost,template.retail_price,template.availability||'check']);
            }
          }
          for (const offer of current.rows) {
            if (/^Склад \d+$/.test(offer.supplier_name) && !wanted.includes(offer.supplier_name)) {
              await pool.query('update supplier_offers set is_active=false,updated_at=now() where id=$1',[offer.id]);
            }
          }
        }
        await pool.query('insert into audit_log(action,entity_type,entity_id) values($1,$2,$3)',['product.update','product',id]);
        return json(res,200,{message:'Зміни збережено.'});
      }
      if(req.method==='DELETE'&&productMatch){const id=productMatch[1];const client=await pool.connect();try{await client.query('BEGIN');const found=await client.query('select id,name from products where id=$1 for update',[id]);if(!found.rows.length){await client.query('ROLLBACK');return json(res,404,{error:'Товар не найден.'})}const linked=await client.query('select count(*)::int as count from order_items where product_id=$1',[id]);if(linked.rows[0].count>0){await client.query('ROLLBACK');return json(res,409,{error:'Товар уже есть в заказах. Вместо удаления скройте его от покупателей.'})}await client.query('delete from supplier_offers where product_id=$1',[id]);await client.query('delete from products where id=$1',[id]);await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',['product.delete','product',id,JSON.stringify({name:found.rows[0].name})]);await client.query('COMMIT');return json(res,200,{message:'Товар удалён.'})}catch(e){await client.query('ROLLBACK').catch(()=>{});throw e}finally{client.release()}}
      const orderMatch=url.pathname.match(/^\/api\/admin\/orders\/([0-9a-f-]{36})$/i);
      if(req.method==='PATCH'&&orderMatch){
        const b=await readBody(req), allowed=['new','checking','confirmed','sent_to_supplier','shipped','delivered','cancelled','returned'];
        if(!allowed.includes(b.status))return json(res,400,{error:'Некоректний статус замовлення.'});
        const delivery=b.status==='shipped'?'shipped':b.status==='delivered'?'delivered':b.status==='returned'?'returned':b.status==='cancelled'?'not_shipped':null;
        await pool.query('update orders set status=$1,ttn=coalesce($2,ttn),delivery_status=coalesce($3,delivery_status),updated_at=now() where id=$4',
          [b.status,b.ttn?safeString(b.ttn,80):null,delivery,orderMatch[1]]);
        await pool.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',['order.update','order',orderMatch[1],JSON.stringify({status:b.status,ttn:b.ttn||null})]);
        return json(res,200,{message:'Замовлення оновлено.'});
      }
      if(req.method==='GET'&&url.pathname==='/api/admin/finance'){
        await ensureManualSalesSchema();
        const {rows}=await pool.query(`
          with base as (
            select o.id,'order'::text as kind,o.created_at,
              (lower(trim(o.status)) not in ('cancelled','returned','скасовано','повернення','відмінено')) as included,
              sum(i.unit_price*i.quantity) as gross_sales,
              sum(coalesce(i.supplier_cost_snapshot,0)*i.quantity) as recorded_cost,
              bool_or(i.supplier_cost_snapshot is null) as missing_cost,0::numeric(12,2) as expenses
            from orders o join order_items i on i.order_id=o.id where o.archived_at is null
            group by o.id,o.created_at,o.status
            union all
            select m.id,'manual_sale'::text,m.created_at,(m.status='completed'),
              sum(i.unit_price*i.quantity),sum(i.purchase_cost_snapshot*i.quantity),
              bool_or(i.purchase_cost_snapshot is null),m.expenses
            from manual_sales m join manual_sale_items i on i.sale_id=m.id
            group by m.id,m.created_at,m.status,m.expenses
          ), periods as (
            select 'today'::text as period, (now() at time zone 'Europe/Kyiv')::date as from_date
            union all select 'week', date_trunc('week',now() at time zone 'Europe/Kyiv')::date
            union all select 'month', date_trunc('month',now() at time zone 'Europe/Kyiv')::date
          )
          select p.period,
            count(*) filter(where b.included and b.kind='order')::int as orders_count,
            count(*) filter(where b.included and b.kind='manual_sale')::int as manual_sales_count,
            coalesce(sum(b.gross_sales) filter(where b.included),0)::numeric(12,2) as gross_sales,
            coalesce(sum(b.recorded_cost) filter(where b.included),0)::numeric(12,2) as recorded_cost,
            coalesce(sum(b.gross_sales-b.recorded_cost-b.expenses) filter(where b.included),0)::numeric(12,2) as estimated_profit,
            count(*) filter(where b.included and b.missing_cost)::int as orders_missing_cost
          from periods p left join base b
            on (b.created_at at time zone 'Europe/Kyiv')::date >= p.from_date
            and (p.period<>'today' or (b.created_at at time zone 'Europe/Kyiv')::date=(now() at time zone 'Europe/Kyiv')::date)
          group by p.period,p.from_date
          order by case p.period when 'today' then 1 when 'week' then 2 else 3 end
        `);
        const metrics={};
        for(const row of rows){
          const missing=Number(row.orders_missing_cost)||0;
          metrics[row.period]={orders_count:Number(row.orders_count)||0,manual_sales_count:Number(row.manual_sales_count)||0,
            gross_sales:row.gross_sales,recorded_cost:row.recorded_cost,estimated_profit:row.estimated_profit,
            profit:missing===0?row.estimated_profit:null,orders_missing_cost:missing,profit_is_complete:missing===0};
        }
        const activeOffers=await pool.query(`select count(*)::int as count from supplier_offers o join suppliers s on s.id=o.supplier_id
          where o.is_active=true and s.is_active=true and o.availability='available' and o.purchase_cost is null`);
        return json(res,200,{finance:metrics.today||{orders_count:0,manual_sales_count:0,gross_sales:'0.00',recorded_cost:'0.00',estimated_profit:'0.00',profit:'0.00',orders_missing_cost:0,profit_is_complete:true},
          periods:metrics,active_offers_missing_cost:activeOffers.rows[0].count,
          note:'Загальна фінансова статистика включає інтернет-замовлення та ручні продажі. Чистий прибуток враховує собівартість товарів і додаткові витрати ручних продажів.'});
      }
      return json(res,404,{error:'Адмін-маршрут не знайдено.'});
    }
    return json(res,404,{error:'Маршрут не знайдено'});
  } catch (error) {
    const status=Number(error.status)||500;
    if(status>=500) console.error('API error:',error.message);
    return json(res,status,{error:status===503?'Базу даних ще не підключено.':status>=500?'Помилка сервера. Спробуйте пізніше.':error.message});
  }
}
// HTTP server startup is provided by render-server.js. Cloudflare Pages calls handle() directly.
 for update of o
          `,[offerIds]);
          const byId=new Map(offers.map(x=>[String(x.id),x]));
          if(offers.length!==offerIds.length) throw Object.assign(new Error('Одна з вибраних складських пропозицій більше недоступна. Оновіть форму.'),{status:409});
          const prepared=[]; let gross=0,cost=0;
          for(const item of normalized){
            const offer=byId.get(item.offerId);
            if(offer.purchase_cost===null) throw Object.assign(new Error('Для товару «'+offer.product_name+'» на складі «'+offer.warehouse_name+'» не задано закупівельну ціну. Спочатку заповніть собівартість у картці товару.'),{status:400});
            const purchaseCost=Number(offer.purchase_cost);
            const unitPrice=item.unitPrice===null?(offer.retail_price===null?null:Number(offer.retail_price)):item.unitPrice;
            if(unitPrice===null||!Number.isFinite(unitPrice)||unitPrice<0) throw Object.assign(new Error('Для товару «'+offer.product_name+'» вкажіть ціну продажу.'),{status:400});
            gross+=unitPrice*item.quantity; cost+=purchaseCost*item.quantity;
            prepared.push({offer,quantity:item.quantity,unitPrice,purchaseCost});
          }
          const {rows:sales}=await client.query('insert into manual_sales(source,source_other,customer_name,notes,expenses,status) values($1,$2,$3,$4,$5,$6) returning id,sale_number,created_at',
            [source,source==='Інше'?sourceOther:null,customer,notes,expenses,'completed']);
          const sale=sales[0];
          for(const item of prepared){
            await client.query('insert into manual_sale_items(sale_id,product_id,offer_id,supplier_id,product_name_snapshot,warehouse_name_snapshot,purchase_cost_snapshot,unit_price,quantity) values($1,$2,$3,$4,$5,$6,$7,$8,$9)',
              [sale.id,item.offer.product_id,item.offer.id,item.offer.supplier_id,item.offer.product_name,item.offer.warehouse_name,item.purchaseCost,item.unitPrice,item.quantity]);
          }
          const profit=Number((gross-cost-expenses).toFixed(2));
          await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',
            ['manual_sale.create','manual_sale',sale.id,JSON.stringify({source,source_other:source==='Інше'?sourceOther:null,items:prepared.length,gross_sales:Number(gross.toFixed(2)),recorded_cost:Number(cost.toFixed(2)),expenses,profit})]);
          await client.query('COMMIT');
          return json(res,201,{sale:{id:sale.id,sale_number:sale.sale_number,source,source_other:source==='Інше'?sourceOther:null,gross_sales:Number(gross.toFixed(2)),recorded_cost:Number(cost.toFixed(2)),expenses,profit,created_at:sale.created_at},message:'Ручний продаж збережено та включено до загальної фінансової статистики.'});
        } catch(e) { await client.query('ROLLBACK').catch(()=>{}); throw e; }
        finally { client.release(); }
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/orders/archive') {
        const {rows}=await pool.query(`select o.*,s.name as supplier_name,coalesce((select json_agg(json_build_object('name',i.product_name_snapshot,'quantity',i.quantity,'unit_price',i.unit_price,'line_total',i.line_total)) from order_items i where i.order_id=o.id),'[]'::json) as items from orders o left join suppliers s on s.id=o.supplier_id where o.archived_at is not null order by o.created_at desc limit 1000`);
        return json(res,200,{orders:rows,count:rows.length});
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/orders') {
        const {rows}=await pool.query(`select o.*,s.name as supplier_name,coalesce((select json_agg(json_build_object('name',i.product_name_snapshot,'quantity',i.quantity,'unit_price',i.unit_price,'line_total',i.line_total)) from order_items i where i.order_id=o.id),'[]'::json) as items from orders o left join suppliers s on s.id=o.supplier_id where o.archived_at is null order by o.created_at desc limit 300`);
        return json(res,200,{orders:rows});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/suppliers/visibility') {
        const b=await readBody(req), name=safeString(b.name,100), visible=b.visible===true;
        if(!['Склад 1','Склад 2'].includes(name)) return json(res,400,{error:'Доступні лише Склад 1 та Склад 2.'});
        const result=await pool.query('update suppliers set is_active=$1 where name=$2 returning id,name,is_active,min_order_items',[visible,name]);
        if(!result.rowCount) return json(res,404,{error:'Склад не знайдено в налаштуваннях.'});
        return json(res,200,{supplier:result.rows[0],message:visible?'Склад знову показується покупцям.':'Склад приховано від покупців.'});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/suppliers/create') {
        const b=await readBody(req), name=safeString(b.name,100), min=Math.floor(Number(b.min_order_items));
        if(!['Склад 1','Склад 2'].includes(name)||!Number.isInteger(min)||min<1||min>100) return json(res,400,{error:'Налаштовувати можна лише Склад 1 та Склад 2. Мінімум — від 1 до 100 товарів.'});
        let existing=await pool.query('select id from suppliers where name=$1 order by created_at limit 1',[name]);
        let result;
        if(existing.rowCount) result=await pool.query('update suppliers set min_order_items=$1,updated_at=now() where id=$2 returning id,name,is_active,min_order_items',[min,existing.rows[0].id]);
        else result=await pool.query('insert into suppliers(name,is_active,min_order_items) values($1,false,$2) returning id,name,is_active,min_order_items',[name,min]);
        return json(res,200,{supplier:result.rows[0],message:'Налаштування складу збережено. Увімкніть його, коли асортимент буде готовий.'});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/suppliers/offers') {
        const b=await readBody(req), productId=safeString(b.product_id,50), name=safeString(b.warehouse_name,100), price=Number(b.retail_price), cost=b.purchase_cost==null||b.purchase_cost===''?null:Number(b.purchase_cost), availability=['available','check','unavailable'].includes(b.availability)?b.availability:'check';
        if(!['Склад 1','Склад 2'].includes(name)||!productId||!Number.isFinite(price)||price<=0||(cost!==null&&(!Number.isFinite(cost)||cost<0))) return json(res,400,{error:'Доступні лише Склад 1 та Склад 2. Перевірте товар, ціну продажу та собівартість.'});
        const supplier=await pool.query('select id,name from suppliers where name=$1 order by created_at limit 1',[name]);
        if(!supplier.rowCount) return json(res,404,{error:'Спочатку створіть склад.'});
        const product=await pool.query('select id,name from products where id=$1',[productId]);
        if(!product.rowCount) return json(res,404,{error:'Існуючий товар не знайдено.'});
        const offer=await pool.query("insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active) values($1,$2,$3,$4,$5,true) on conflict(product_id,supplier_id) do update set purchase_cost=excluded.purchase_cost,retail_price=excluded.retail_price,availability=excluded.availability,is_active=true,updated_at=now() returning id,product_id,supplier_id,retail_price,purchase_cost,availability,is_active",[productId,supplier.rows[0].id,cost,price,availability]);
        await pool.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',['warehouse.offer.assign','product',productId,JSON.stringify({warehouse:name,offer_id:offer.rows[0].id})]);
        return json(res,200,{offer:offer.rows[0],product:product.rows[0],warehouse_name:name,message:'Існуючий товар додано на '+name+' без створення дублікату.'});
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/suppliers') {
        const {rows}=await pool.query("select id,name,contact_name,phone,messenger,is_active,notes,min_order_items,created_at from suppliers where name <> 'Склад 3' order by created_at desc");
        return json(res,200,{suppliers:rows});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/products') {
        const b=await readBody(req), name=safeString(b.name,180), category=safeString(b.category,100), categoryNames=Array.isArray(b.categories)&&b.categories.length?b.categories:[category], mode=safeString(b.supplier_mode,40);
        const price1=b.price_1==null||b.price_1===''?null:Number(b.price_1), price2=b.price_2==null||b.price_2===''?null:Number(b.price_2);
        const cost1=b.purchase_cost_1===''||b.purchase_cost_1==null?null:Number(b.purchase_cost_1), cost2=b.purchase_cost_2===''||b.purchase_cost_2==null?null:Number(b.purchase_cost_2), cost=b.purchase_cost===''||b.purchase_cost==null?null:Number(b.purchase_cost);
        const warehouseModes={'Склад 1':['Склад 1'],'Склад 2':['Склад 2'],'both':['Склад 1','Склад 2']};
        const warehouses=warehouseModes[mode]||[];
        const prices={'Склад 1':price1,'Склад 2':price2};
        const costs={'Склад 1':(cost1===null?cost:cost1),'Склад 2':(cost2===null?cost:cost2)};
        if(name.length<2||!categoryNames.some(x=>safeString(x,100))||!warehouses.length||warehouses.some(w=>!Number.isFinite(prices[w])||prices[w]<=0)||(cost!==null&&(!Number.isFinite(cost)||cost<0))||warehouses.some(w=>costs[w]!==null&&(!Number.isFinite(costs[w])||costs[w]<0))) return json(res,400,{error:'Перевірте назву, склад, ціну продажу та собівартість для кожного обраного складу.'});
        const slug=(safeString(b.slug,180)||name).toLowerCase().normalize('NFKD').replace(/[^a-z0-9а-яіїєґ]+/gi,'-').replace(/^-|-$/g,'').slice(0,170)+'-'+Date.now().toString(36);
        const client=await pool.connect();
        try {
          await client.query('BEGIN');
          const categoryIds=await resolveProductCategoryIds(client,categoryNames); const cat={rows:[{id:categoryIds[0]}]};
          const p=await client.query('insert into products(sku,name,slug,description,category_id,image_urls,main_image_url,is_visible) values($1,$2,$3,$4,$5,$6,$7,$8) returning id',
            [safeString(b.sku,80)||null,name,slug,safeString(b.description,3000),cat.rows[0].id,Array.isArray(b.image_urls)?b.image_urls.filter(x=>typeof x==='string'&&/^https:\/\//.test(x)).slice(0,8):[],(typeof b.main_image_url==='string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.main_image_url) && b.main_image_url.length<=1500000 ? b.main_image_url : safeString(b.main_image_url,1000))||null,b.is_visible===true]);
          for (const categoryId of categoryIds) await client.query('insert into product_categories(product_id,category_id) values($1,$2) on conflict do nothing',[p.rows[0].id,categoryId]);
          for (const warehouse of warehouses) {
            let sup=await client.query('select id from suppliers where name=$1 order by created_at limit 1',[warehouse]);
            if(!sup.rows.length) sup=await client.query('insert into suppliers(name) values($1) returning id',[warehouse]);
            const price=prices[warehouse], offerCost=costs[warehouse];
            const offer=await client.query('insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active) values($1,$2,$3,$4,$5,true) returning id',
              [p.rows[0].id,sup.rows[0].id,offerCost,price,['available','check','unavailable'].includes(b.availability)?b.availability:'check']);
            if (b.markup_type && ['amount','percent'].includes(b.markup_type) && Number.isFinite(Number(b.markup_value)) && Number(b.markup_value)>=0) {
              await client.query("update products set characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_build_object('vitrano_markup',coalesce(characteristics->'vitrano_markup','{}'::jsonb)||jsonb_build_object($1::text,jsonb_build_object('type',$2::text,'value',$3::numeric))) where id=$4",
                [offer.rows[0].id,b.markup_type,Number(b.markup_value),p.rows[0].id]);
            }
          }
          await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)', ['product.create','product',p.rows[0].id,JSON.stringify({name})]);
          await client.query('COMMIT');
          return json(res,201,{id:p.rows[0].id,message:'Товар створено.'});
        } catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;} finally{client.release();}
      }
      const productFullMatch=url.pathname.match(new RegExp('^/api/admin/products/([0-9a-f-]{36})/full$','i'));
      if(req.method==='PATCH'&&productFullMatch){
        const b=await readBody(req),id=productFullMatch[1];
        const name=safeString(b.name,180),description=safeString(b.description,3000);
        const categories=Array.isArray(b.categories)?b.categories:[b.category];
        if(name.length<2)return json(res,400,{error:'Вкажіть назву товару довжиною щонайменше 2 символи.'});
        if(!Array.isArray(categories)||!categories.length||categories.some(x=>!safeString(x,100)))return json(res,400,{error:'Оберіть щонайменше одну категорію товару.'});
        const rawPromo=b.promo_price;
        const promo=rawPromo===null||rawPromo===''||rawPromo===undefined?null:Number(rawPromo);
        if(rawPromo!==null&&rawPromo!==''&&rawPromo!==undefined&&(!Number.isFinite(promo)||promo<0))return json(res,400,{error:'Некоректна акційна ціна.'});
        const start=b.promotion_start?new Date(b.promotion_start):null;
        const end=b.promotion_end?new Date(b.promotion_end):null;
        if(b.promotion_start&&Number.isNaN(start.getTime()))return json(res,400,{error:'Некоректна дата початку акції.'});
        if(b.promotion_end&&Number.isNaN(end.getTime()))return json(res,400,{error:'Некоректна дата завершення акції.'});
        if(start&&end&&end<=start)return json(res,400,{error:'Завершення акції має бути пізніше початку.'});
        const mainImage=b.main_image_url===null?'':(typeof b.main_image_url==='string'?b.main_image_url:'');
        if(mainImage&&(!/^https:\/\//i.test(mainImage)&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(mainImage)))return json(res,400,{error:'Головне фото має бути HTTPS-посиланням або JPG, PNG чи WebP.'});
        if(mainImage.length>1500000)return json(res,400,{error:'Фото завелике. Виберіть менше фото.'});
        const imageUrls=Array.isArray(b.image_urls)?b.image_urls:[];
        if(imageUrls.length>8||imageUrls.some(x=>typeof x!=='string'||(!/^https:\/\//i.test(x)&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(x))||x.length>1500000))return json(res,400,{error:'Фото: додайте до 8 коректних HTTPS-посилань або зображень JPG, PNG чи WebP.'});
        const allowedWarehouses=['Склад 1','Склад 2'];
        const warehouses=Array.isArray(b.warehouses)?b.warehouses:[];
        if(!warehouses.length||warehouses.some(w=>!allowedWarehouses.includes(w.name)))return json(res,400,{error:'Оберіть щонайменше один склад.'});
        if(new Set(warehouses.map(w=>w.name)).size!==warehouses.length)return json(res,400,{error:'Склад не можна додавати двічі.'});
        for(const w of warehouses){
          const retail=Number(w.retail_price),cost=w.purchase_cost===null||w.purchase_cost===''?null:Number(w.purchase_cost);
          const markup=Number(w.markup_value);
          if(!Number.isFinite(retail)||retail<=0)return json(res,400,{error:'Вкажіть ціну продажу більше нуля для '+w.name+'.'});
          if(cost!==null&&(!Number.isFinite(cost)||cost<0))return json(res,400,{error:'Некоректна собівартість для '+w.name+'.'});
          if(!['available','check','unavailable'].includes(w.availability))return json(res,400,{error:'Некоректна наявність для '+w.name+'.'});
          if(!['amount','percent'].includes(w.markup_type)||!Number.isFinite(markup)||markup<0)return json(res,400,{error:'Перевірте тип і значення націнки для '+w.name+'.'});
        }
        await ensureProductCategories();
        const client=await pool.connect();
        try{
          await client.query('BEGIN');
          const found=await client.query('select id from products where id=$1 for update',[id]);
          if(!found.rowCount){await client.query('ROLLBACK');return json(res,404,{error:'Товар не знайдено.'});}
          const categoryIds=await resolveProductCategoryIds(client,categories);
          await client.query('delete from product_categories where product_id=$1',[id]);
          for(const categoryId of categoryIds)await client.query('insert into product_categories(product_id,category_id) values($1,$2) on conflict do nothing',[id,categoryId]);
          await client.query(`update products set name=$2,description=$3,is_visible=$4,promo_price=$5,promotion_start=$6,promotion_end=$7,main_image_url=$8,image_urls=$9,category_id=$10,characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_strip_nulls(jsonb_build_object('vitrano_top_product',$11::boolean,'vitrano_show_promo',$12::boolean)),updated_at=now() where id=$1`,
            [id,name,description,b.is_visible===true||b.is_visible==='true',promo,start,end,mainImage||null,imageUrls,categoryIds[0],Boolean(b.is_top_product),Boolean(b.show_in_promotions)]);
          if(b.is_visible===true||b.is_visible==='true')await client.query('update categories set is_visible=true where id=any($1::uuid[])',[categoryIds]);
          const allowedNames=['Склад 1','Склад 2'],activeNames=warehouses.map(w=>w.name);
          await client.query(`update supplier_offers o set is_active=false,updated_at=now() from suppliers s where o.supplier_id=s.id and o.product_id=$1 and s.name=any($2::text[]) and not (s.name=any($3::text[]))`,[id,allowedNames,activeNames]);
          for(const w of warehouses){
            let supplier=await client.query('select id from suppliers where name=$1 limit 1',[w.name]);
            if(!supplier.rowCount){
              const minimum=w.name==='Склад 2'?2:3;
              supplier=await client.query('insert into suppliers(name,is_active,min_order_items) values($1,true,$2) returning id',[w.name,minimum]);
            }
            const retail=Number(w.retail_price),cost=w.purchase_cost===null||w.purchase_cost===''?null:Number(w.purchase_cost);
            const offer=await client.query(`insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active)
              values($1,$2,$3,$4,$5,true)
              on conflict(product_id,supplier_id) do update set purchase_cost=excluded.purchase_cost,retail_price=excluded.retail_price,availability=excluded.availability,is_active=true,updated_at=now()
              returning id`,[id,supplier.rows[0].id,cost,retail,w.availability]);
            await client.query(`update products set characteristics=jsonb_set(coalesce(characteristics,'{}'::jsonb),'{vitrano_markup}',coalesce(characteristics->'vitrano_markup','{}'::jsonb)||jsonb_build_object($2::text,jsonb_build_object('type',$3::text,'value',$4::numeric)),true),updated_at=now() where id=$1`,
              [id,offer.rows[0].id,w.markup_type,Number(w.markup_value)]);
          }
          await client.query('insert into audit_log(action,entity_type,entity_id) values($1,$2,$3)',['product.update','product',id]);
          await client.query('COMMIT');
          return json(res,200,{message:'Зміни товару збережено.',id});
        }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
        finally{client.release();}
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/products/bulk') {
        const b=await readBody(req);
        const ids=Array.isArray(b.product_ids)?[...new Set(b.product_ids.filter(id=>typeof id==='string'&&/^[0-9a-f-]{36}$/i.test(id)))]:[];
        const warehouse=safeString(b.warehouse,30);
        const mode=b.mode;
        if(!ids.length||ids.length>200)return json(res,400,{error:'Оберіть від 1 до 200 товарів.'});
        if(!['Склад 1','Склад 2'].includes(warehouse))return json(res,400,{error:'Доступні лише Склад 1 та Склад 2.'});
        if(!['availability','price'].includes(mode))return json(res,400,{error:'Оберіть дію: наявність або ціна.'});
        let availability=null, adjustmentType=null, direction=null, value=null;
        if(mode==='availability'){
          availability=b.availability;
          if(!['available','check','unavailable'].includes(availability))return json(res,400,{error:'Оберіть коректний статус наявності.'});
        }else{
          adjustmentType=b.adjustment_type;
          direction=b.direction;
          value=Number(b.value);
          if(!['amount','percent'].includes(adjustmentType))return json(res,400,{error:'Некоректний тип зміни ціни.'});
          if(!['increase','decrease'].includes(direction))return json(res,400,{error:'Оберіть збільшення або зменшення.'});
          if(!Number.isFinite(value)||value<=0||value>(adjustmentType==='percent'?500:100000))return json(res,400,{error:'Вкажіть коректне значення зміни ціни.'});
        }
        const client=await pool.connect();
        try{
          await client.query('BEGIN');
          const {rows}=await client.query(`select o.id,o.product_id,o.retail_price,o.availability,p.name
            from supplier_offers o
            join products p on p.id=o.product_id
            join suppliers s on s.id=o.supplier_id
            where o.product_id=any($1::uuid[]) and s.name=$2 and s.is_active=true and o.is_active=true
            for update of o`,[ids,warehouse]);
          const foundIds=new Set(rows.map(row=>row.product_id));
          const missing=ids.filter(id=>!foundIds.has(id));
          const changes=[];
          if(mode==='availability'){
            for(const row of rows){
              await client.query('update supplier_offers set availability=$1,updated_at=now() where id=$2',[availability,row.id]);
              changes.push({id:row.product_id,name:row.name,old_value:row.availability,new_value:availability});
              await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',
                ['product.bulk_availability','product',row.product_id,JSON.stringify({warehouse,from:row.availability,to:availability})]);
            }
          }else{
            const calculated=rows.map(row=>{
              const oldPrice=Number(row.retail_price);
              if(!Number.isFinite(oldPrice)||oldPrice<=0)return {row,error:'Ціна не задана'};
              const delta=adjustmentType==='percent'?oldPrice*value/100:value;
              const raw=direction==='increase'?oldPrice+delta:oldPrice-delta;
              const newPrice=Math.round((raw+Number.EPSILON)*100)/100;
              if(!Number.isFinite(newPrice)||newPrice<=0)return {row,error:'Нова ціна буде нульовою або від’ємною'};
              return {row,oldPrice,newPrice};
            });
            const invalid=calculated.filter(x=>x.error);
            if(invalid.length){
              await client.query('ROLLBACK');
              return json(res,400,{error:'Зміна скасована: для товару «'+invalid[0].row.name+'» '+invalid[0].error.toLowerCase()+'. Зміни не застосовано.',invalid_count:invalid.length});
            }
            for(const item of calculated){
              await client.query('update supplier_offers set retail_price=$1,updated_at=now() where id=$2',[item.newPrice,item.row.id]);
              changes.push({id:item.row.product_id,name:item.row.name,old_value:item.oldPrice,new_value:item.newPrice});
              await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',
                ['product.bulk_price','product',item.row.product_id,JSON.stringify({warehouse,adjustment_type:adjustmentType,direction,value,from:item.oldPrice,to:item.newPrice})]);
            }
          }
          await client.query('COMMIT');
          return json(res,200,{
            message:mode==='availability'?'Наявність масово оновлено.':'Ціни масово оновлено.',
            warehouse,
            updated_count:changes.length,
            skipped_count:missing.length,
            skipped_product_ids:missing,
            changes
          });
        }catch(error){
          await client.query('ROLLBACK').catch(()=>{});
          throw error;
        }finally{
          client.release();
        }
      }
      const productMatch=url.pathname.match(/^\/api\/admin\/products\/([0-9a-f-]{36})$/i);
      if (req.method === 'PATCH' && productMatch) {
        const b=await readBody(req), id=productMatch[1];
        if (b.is_top_product!==undefined||b.show_in_promotions!==undefined) await pool.query("update products set characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_strip_nulls(jsonb_build_object('vitrano_top_product',$1::boolean,'vitrano_show_promo',$2::boolean)),updated_at=now() where id=$3",[b.is_top_product===undefined?null:Boolean(b.is_top_product),b.show_in_promotions===undefined?null:Boolean(b.show_in_promotions),id]);
        if (b.is_visible!==undefined) { await pool.query('update products set is_visible=$1,updated_at=now() where id=$2',[Boolean(b.is_visible),id]); if(Boolean(b.is_visible)) await pool.query('update categories set is_visible=true where id=(select category_id from products where id=$1)',[id]); }
        if (b.name!==undefined) await pool.query('update products set name=$1,updated_at=now() where id=$2',[safeString(b.name,180),id]);
        if (b.sku!==undefined) await pool.query('update products set sku=$1,updated_at=now() where id=$2',[safeString(b.sku,80)||null,id]);
        if (b.description!==undefined) await pool.query('update products set description=$1,updated_at=now() where id=$2',[safeString(b.description,3000),id]);
        if (b.promo_price!==undefined||b.promotion_start!==undefined||b.promotion_end!==undefined) { const raw=b.promo_price; const promo=raw===null||raw===''?null:Number(raw); if(raw!==undefined&&raw!==null&&raw!==''&&(!Number.isFinite(promo)||promo<0))return json(res,400,{error:'Некоректна акційна ціна.'}); const start=b.promotion_start?new Date(b.promotion_start):null,end=b.promotion_end?new Date(b.promotion_end):null; if(b.promotion_start&&Number.isNaN(start.getTime()))return json(res,400,{error:'Некоректна дата початку акції.'}); if(b.promotion_end&&Number.isNaN(end.getTime()))return json(res,400,{error:'Некоректна дата завершення акції.'}); if(start&&end&&end<=start)return json(res,400,{error:'Завершення акції має бути пізніше початку.'}); await pool.query('update products set promo_price=$1,promotion_start=$2,promotion_end=$3,updated_at=now() where id=$4',[raw===undefined?null:promo,b.promotion_start||null,b.promotion_end||null,id]); }
        if (b.category!==undefined || b.categories!==undefined) { await ensureProductCategories(); const client=await pool.connect(); try { await client.query('BEGIN'); const names=Array.isArray(b.categories)&&b.categories.length?b.categories:(b.category?[b.category]:[]); const ids=await resolveProductCategoryIds(client,names); await client.query('delete from product_categories where product_id=$1',[id]); for(const categoryId of ids) await client.query('insert into product_categories(product_id,category_id) values($1,$2) on conflict do nothing',[id,categoryId]); await client.query('update products set category_id=$1,updated_at=now() where id=$2',[ids[0],id]); await client.query('COMMIT'); } catch(e) { await client.query('ROLLBACK').catch(()=>{}); throw e; } finally { client.release(); } }
        if (b.main_image_url!==undefined) { const img=typeof b.main_image_url==='string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.main_image_url) && b.main_image_url.length<=1500000 ? b.main_image_url : safeString(b.main_image_url,1000); if(typeof img==='string'&&img.startsWith('data:image/')&&img.length>1500000)return json(res,400,{error:'Фото завелике. Виберіть менше фото.'}); await pool.query('update products set main_image_url=$1,updated_at=now() where id=$2',[img||null,id]); }
        if (b.image_urls!==undefined) { if(!Array.isArray(b.image_urls)||b.image_urls.length>8||b.image_urls.some(x=>typeof x!=='string'||(!/^https:\/\//i.test(x)&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(x))||x.length>1500000)) return json(res,400,{error:'Фото: додайте до 8 коректних HTTPS-посилань або зображень у підтримуваному форматі.'}); await pool.query('update products set image_urls=$1,updated_at=now() where id=$2',[b.image_urls,id]); }
        if (b.offer_id && (b.retail_price!==undefined||b.purchase_cost!==undefined||b.availability!==undefined)) {
          if (b.retail_price!==undefined && (!Number.isFinite(Number(b.retail_price)) || Number(b.retail_price)<0)) return json(res,400,{error:'Некоректна ціна.'});
          if (b.purchase_cost!==undefined && b.purchase_cost!==null && (!Number.isFinite(Number(b.purchase_cost)) || Number(b.purchase_cost)<0)) return json(res,400,{error:'Некоректна собівартість.'});
          if (b.availability!==undefined && !['available','check','unavailable'].includes(b.availability)) return json(res,400,{error:'Некоректний статус наявності.'});
          if (b.markup_type!==undefined && !['amount','percent'].includes(b.markup_type)) return json(res,400,{error:'Некоректний тип націнки.'});
          if (b.markup_value!==undefined && (!Number.isFinite(Number(b.markup_value)) || Number(b.markup_value)<0)) return json(res,400,{error:'Некоректне значення націнки.'});
          const offerUpdate=await pool.query(
            'update supplier_offers set retail_price=coalesce($1,retail_price), purchase_cost=case when $2::boolean then $3::numeric else purchase_cost end, availability=coalesce($4,availability), updated_at=now() where id=$5 and product_id=$6',
            [b.retail_price===undefined?null:Number(b.retail_price),b.purchase_cost!==undefined,b.purchase_cost===undefined||b.purchase_cost===null?null:Number(b.purchase_cost),b.availability||null,b.offer_id,id]
          );
          if(!offerUpdate.rowCount)return json(res,404,{error:'Пропозицію цього постачальника не знайдено для товару.'});
          if (b.markup_type!==undefined && b.markup_value!==undefined) {
            await pool.query("update products set characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_build_object('vitrano_markup',coalesce(characteristics->'vitrano_markup','{}'::jsonb)||jsonb_build_object($1::text,jsonb_build_object('type',$2::text,'value',$3::numeric))),updated_at=now() where id=$4",
              [b.offer_id,b.markup_type,Number(b.markup_value),id]);
          }
        }
        if (b.warehouse_names !== undefined) {
          const wanted = [...new Set(Array.isArray(b.warehouse_names) ? b.warehouse_names : [])];
          if (!wanted.length || wanted.some(n => !['Склад 1','Склад 2'].includes(n))) return json(res,400,{error:'Доступні лише Склад 1 та Склад 2.'});
          const current = await pool.query(`select o.id,o.supplier_id,o.retail_price,o.purchase_cost,o.availability,o.is_active,s.name as supplier_name
            from supplier_offers o join suppliers s on s.id=o.supplier_id where o.product_id=$1`,[id]);
          const template = current.rows.find(o=>o.is_active) || current.rows[0];
          if (!template) return json(res,400,{error:'Немає ціни для створення пропозиції на новому складі. Спочатку задайте ціну товару.'});
          for (const warehouse of wanted) {
            let supplier = await pool.query('select id from suppliers where name=$1 limit 1',[warehouse]);
            if (!supplier.rowCount) supplier = await pool.query('insert into suppliers(name,is_active) values($1,true) returning id',[warehouse]);
            const exists = current.rows.find(o=>o.supplier_name===warehouse);
            if (exists) {
              await pool.query('update supplier_offers set is_active=true,updated_at=now() where id=$1',[exists.id]);
            } else {
              await pool.query(`insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active)
                values($1,$2,$3,$4,$5,true)`,[id,supplier.rows[0].id,template.purchase_cost,template.retail_price,template.availability||'check']);
            }
          }
          for (const offer of current.rows) {
            if (/^Склад \d+$/.test(offer.supplier_name) && !wanted.includes(offer.supplier_name)) {
              await pool.query('update supplier_offers set is_active=false,updated_at=now() where id=$1',[offer.id]);
            }
          }
        }
        await pool.query('insert into audit_log(action,entity_type,entity_id) values($1,$2,$3)',['product.update','product',id]);
        return json(res,200,{message:'Зміни збережено.'});
      }
      if(req.method==='DELETE'&&productMatch){const id=productMatch[1];const client=await pool.connect();try{await client.query('BEGIN');const found=await client.query('select id,name from products where id=$1 for update',[id]);if(!found.rows.length){await client.query('ROLLBACK');return json(res,404,{error:'Товар не найден.'})}const linked=await client.query('select count(*)::int as count from order_items where product_id=$1',[id]);if(linked.rows[0].count>0){await client.query('ROLLBACK');return json(res,409,{error:'Товар уже есть в заказах. Вместо удаления скройте его от покупателей.'})}await client.query('delete from supplier_offers where product_id=$1',[id]);await client.query('delete from products where id=$1',[id]);await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',['product.delete','product',id,JSON.stringify({name:found.rows[0].name})]);await client.query('COMMIT');return json(res,200,{message:'Товар удалён.'})}catch(e){await client.query('ROLLBACK').catch(()=>{});throw e}finally{client.release()}}
      const orderMatch=url.pathname.match(/^\/api\/admin\/orders\/([0-9a-f-]{36})$/i);
      if(req.method==='PATCH'&&orderMatch){
        const b=await readBody(req), allowed=['new','checking','confirmed','sent_to_supplier','shipped','delivered','cancelled','returned'];
        if(!allowed.includes(b.status))return json(res,400,{error:'Некоректний статус замовлення.'});
        const delivery=b.status==='shipped'?'shipped':b.status==='delivered'?'delivered':b.status==='returned'?'returned':b.status==='cancelled'?'not_shipped':null;
        await pool.query('update orders set status=$1,ttn=coalesce($2,ttn),delivery_status=coalesce($3,delivery_status),updated_at=now() where id=$4',
          [b.status,b.ttn?safeString(b.ttn,80):null,delivery,orderMatch[1]]);
        await pool.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',['order.update','order',orderMatch[1],JSON.stringify({status:b.status,ttn:b.ttn||null})]);
        return json(res,200,{message:'Замовлення оновлено.'});
      }
      if(req.method==='GET'&&url.pathname==='/api/admin/finance'){
        await ensureManualSalesSchema();
        const {rows}=await pool.query(`
          with base as (
            select o.id,'order'::text as kind,o.created_at,
              (lower(trim(o.status)) not in ('cancelled','returned','скасовано','повернення','відмінено')) as included,
              sum(i.unit_price*i.quantity) as gross_sales,
              sum(coalesce(i.supplier_cost_snapshot,0)*i.quantity) as recorded_cost,
              bool_or(i.supplier_cost_snapshot is null) as missing_cost,0::numeric(12,2) as expenses
            from orders o join order_items i on i.order_id=o.id where o.archived_at is null
            group by o.id,o.created_at,o.status
            union all
            select m.id,'manual_sale'::text,m.created_at,(m.status='completed'),
              sum(i.unit_price*i.quantity),sum(i.purchase_cost_snapshot*i.quantity),
              bool_or(i.purchase_cost_snapshot is null),m.expenses
            from manual_sales m join manual_sale_items i on i.sale_id=m.id
            group by m.id,m.created_at,m.status,m.expenses
          ), periods as (
            select 'today'::text as period, (now() at time zone 'Europe/Kyiv')::date as from_date
            union all select 'week', date_trunc('week',now() at time zone 'Europe/Kyiv')::date
            union all select 'month', date_trunc('month',now() at time zone 'Europe/Kyiv')::date
          )
          select p.period,
            count(*) filter(where b.included and b.kind='order')::int as orders_count,
            count(*) filter(where b.included and b.kind='manual_sale')::int as manual_sales_count,
            coalesce(sum(b.gross_sales) filter(where b.included),0)::numeric(12,2) as gross_sales,
            coalesce(sum(b.recorded_cost) filter(where b.included),0)::numeric(12,2) as recorded_cost,
            coalesce(sum(b.gross_sales-b.recorded_cost-b.expenses) filter(where b.included),0)::numeric(12,2) as estimated_profit,
            count(*) filter(where b.included and b.missing_cost)::int as orders_missing_cost
          from periods p left join base b
            on (b.created_at at time zone 'Europe/Kyiv')::date >= p.from_date
            and (p.period<>'today' or (b.created_at at time zone 'Europe/Kyiv')::date=(now() at time zone 'Europe/Kyiv')::date)
          group by p.period,p.from_date
          order by case p.period when 'today' then 1 when 'week' then 2 else 3 end
        `);
        const metrics={};
        for(const row of rows){
          const missing=Number(row.orders_missing_cost)||0;
          metrics[row.period]={orders_count:Number(row.orders_count)||0,manual_sales_count:Number(row.manual_sales_count)||0,
            gross_sales:row.gross_sales,recorded_cost:row.recorded_cost,estimated_profit:row.estimated_profit,
            profit:missing===0?row.estimated_profit:null,orders_missing_cost:missing,profit_is_complete:missing===0};
        }
        const activeOffers=await pool.query(`select count(*)::int as count from supplier_offers o join suppliers s on s.id=o.supplier_id
          where o.is_active=true and s.is_active=true and o.availability='available' and o.purchase_cost is null`);
        return json(res,200,{finance:metrics.today||{orders_count:0,manual_sales_count:0,gross_sales:'0.00',recorded_cost:'0.00',estimated_profit:'0.00',profit:'0.00',orders_missing_cost:0,profit_is_complete:true},
          periods:metrics,active_offers_missing_cost:activeOffers.rows[0].count,
          note:'Загальна фінансова статистика включає інтернет-замовлення та ручні продажі. Чистий прибуток враховує собівартість товарів і додаткові витрати ручних продажів.'});
      }
      return json(res,404,{error:'Адмін-маршрут не знайдено.'});
    }
    return json(res,404,{error:'Маршрут не знайдено'});
  } catch (error) {
    const status=Number(error.status)||500;
    if(status>=500) console.error('API error:',error.message);
    return json(res,status,{error:status===503?'Базу даних ще не підключено.':status>=500?'Помилка сервера. Спробуйте пізніше.':error.message});
  }
}
// HTTP server startup is provided by render-server.js. Cloudflare Pages calls handle() directly.

          group by p.id,p.sku,p.name order by p.name
        `);
        return json(res,200,{products:rows});
      }
      if (url.pathname === '/api/admin/manual-sales' && req.method === 'GET') {
        await ensureManualSalesSchema();
        const {rows}=await pool.query(`
          select m.id,m.sale_number,m.source,m.source_other,m.customer_name,m.notes,m.expenses,m.status,m.created_at,
            coalesce(sum(i.unit_price*i.quantity),0)::numeric(12,2) as gross_sales,
            coalesce(sum(i.purchase_cost_snapshot*i.quantity),0)::numeric(12,2) as recorded_cost,
            coalesce(sum((i.unit_price-i.purchase_cost_snapshot)*i.quantity)-m.expenses,0)::numeric(12,2) as profit,
            coalesce(json_agg(json_build_object('product_name',i.product_name_snapshot,'warehouse_name',i.warehouse_name_snapshot,
              'quantity',i.quantity,'unit_price',i.unit_price,'purchase_cost',i.purchase_cost_snapshot,
              'line_total',i.line_total,'line_profit',(i.unit_price-i.purchase_cost_snapshot)*i.quantity)
              order by i.id) filter(where i.id is not null),'[]'::json) as items
          from manual_sales m left join manual_sale_items i on i.sale_id=m.id
          group by m.id order by m.created_at desc limit 300
        `);
        return json(res,200,{sales:rows,count:rows.length});
      }
      if (url.pathname === '/api/admin/manual-sales' && req.method === 'POST') {
        await ensureManualSalesSchema();
        const b=await readBody(req);
        const allowedSources=['OLX','Facebook','TikTok','Prom.ua','Instagram','Telegram','Viber / WhatsApp','Особистий продаж','Інше'];
        const source=safeString(b.source,80), sourceOther=safeString(b.source_other,100);
        const customer=safeString(b.customer_name,160), notes=safeString(b.notes,1200);
        const expenses=b.expenses==null||b.expenses===''?0:Number(b.expenses);
        const items=Array.isArray(b.items)?b.items:[];
        if(!allowedSources.includes(source)) return json(res,400,{error:'Оберіть джерело продажу зі списку.'});
        if(source==='Інше'&&!sourceOther) return json(res,400,{error:'Вкажіть назву іншого джерела.'});
        if(!Number.isFinite(expenses)||expenses<0||expenses>10000000) return json(res,400,{error:'Перевірте суму додаткових витрат.'});
        if(!items.length||items.length>100) return json(res,400,{error:'Додайте щонайменше одну позицію.'});
        const normalized=[];
        for(const item of items){
          const offerId=safeString(item.offer_id,50), quantity=Number(item.quantity);
          const unitPrice=item.unit_price==null||item.unit_price===''?null:Number(item.unit_price);
          if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(offerId)||
            !Number.isInteger(quantity)||quantity<1||quantity>10000||
            (unitPrice!==null&&(!Number.isFinite(unitPrice)||unitPrice<0||unitPrice>10000000)))
            return json(res,400,{error:'Перевірте товар, склад, кількість та ціну продажу в кожній позиції.'});
          normalized.push({offerId,quantity,unitPrice});
        }
        const offerIds=[...new Set(normalized.map(x=>x.offerId))], client=await pool.connect();
        try {
          await client.query('BEGIN');
          const {rows:offers}=await client.query(`
            select o.id,o.product_id,o.supplier_id,o.retail_price,o.purchase_cost,p.name as product_name,s.name as warehouse_name
            from supplier_offers o join products p on p.id=o.product_id join suppliers s on s.id=o.supplier_id
            where o.id=any($1::uuid[]) and o.is_active=true and s.name ~ '^Склад [0-9]+$' for update of o
          `,[offerIds]);
          const byId=new Map(offers.map(x=>[String(x.id),x]));
          if(offers.length!==offerIds.length) throw Object.assign(new Error('Одна з вибраних складських пропозицій більше недоступна. Оновіть форму.'),{status:409});
          const prepared=[]; let gross=0,cost=0;
          for(const item of normalized){
            const offer=byId.get(item.offerId);
            if(offer.purchase_cost===null) throw Object.assign(new Error('Для товару «'+offer.product_name+'» на складі «'+offer.warehouse_name+'» не задано закупівельну ціну. Спочатку заповніть собівартість у картці товару.'),{status:400});
            const purchaseCost=Number(offer.purchase_cost);
            const unitPrice=item.unitPrice===null?(offer.retail_price===null?null:Number(offer.retail_price)):item.unitPrice;
            if(unitPrice===null||!Number.isFinite(unitPrice)||unitPrice<0) throw Object.assign(new Error('Для товару «'+offer.product_name+'» вкажіть ціну продажу.'),{status:400});
            gross+=unitPrice*item.quantity; cost+=purchaseCost*item.quantity;
            prepared.push({offer,quantity:item.quantity,unitPrice,purchaseCost});
          }
          const {rows:sales}=await client.query('insert into manual_sales(source,source_other,customer_name,notes,expenses,status) values($1,$2,$3,$4,$5,$6) returning id,sale_number,created_at',
            [source,source==='Інше'?sourceOther:null,customer,notes,expenses,'completed']);
          const sale=sales[0];
          for(const item of prepared){
            await client.query('insert into manual_sale_items(sale_id,product_id,offer_id,supplier_id,product_name_snapshot,warehouse_name_snapshot,purchase_cost_snapshot,unit_price,quantity) values($1,$2,$3,$4,$5,$6,$7,$8,$9)',
              [sale.id,item.offer.product_id,item.offer.id,item.offer.supplier_id,item.offer.product_name,item.offer.warehouse_name,item.purchaseCost,item.unitPrice,item.quantity]);
          }
          const profit=Number((gross-cost-expenses).toFixed(2));
          await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',
            ['manual_sale.create','manual_sale',sale.id,JSON.stringify({source,source_other:source==='Інше'?sourceOther:null,items:prepared.length,gross_sales:Number(gross.toFixed(2)),recorded_cost:Number(cost.toFixed(2)),expenses,profit})]);
          await client.query('COMMIT');
          return json(res,201,{sale:{id:sale.id,sale_number:sale.sale_number,source,source_other:source==='Інше'?sourceOther:null,gross_sales:Number(gross.toFixed(2)),recorded_cost:Number(cost.toFixed(2)),expenses,profit,created_at:sale.created_at},message:'Ручний продаж збережено та включено до загальної фінансової статистики.'});
        } catch(e) { await client.query('ROLLBACK').catch(()=>{}); throw e; }
        finally { client.release(); }
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/orders/archive') {
        const {rows}=await pool.query(`select o.*,s.name as supplier_name,coalesce((select json_agg(json_build_object('name',i.product_name_snapshot,'quantity',i.quantity,'unit_price',i.unit_price,'line_total',i.line_total)) from order_items i where i.order_id=o.id),'[]'::json) as items from orders o left join suppliers s on s.id=o.supplier_id where o.archived_at is not null order by o.created_at desc limit 1000`);
        return json(res,200,{orders:rows,count:rows.length});
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/orders') {
        const {rows}=await pool.query(`select o.*,s.name as supplier_name,coalesce((select json_agg(json_build_object('name',i.product_name_snapshot,'quantity',i.quantity,'unit_price',i.unit_price,'line_total',i.line_total)) from order_items i where i.order_id=o.id),'[]'::json) as items from orders o left join suppliers s on s.id=o.supplier_id where o.archived_at is null order by o.created_at desc limit 300`);
        return json(res,200,{orders:rows});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/suppliers/visibility') {
        const b=await readBody(req), name=safeString(b.name,100), visible=b.visible===true;
        if(!['Склад 1','Склад 2'].includes(name)) return json(res,400,{error:'Доступні лише Склад 1 та Склад 2.'});
        const result=await pool.query('update suppliers set is_active=$1 where name=$2 returning id,name,is_active,min_order_items',[visible,name]);
        if(!result.rowCount) return json(res,404,{error:'Склад не знайдено в налаштуваннях.'});
        return json(res,200,{supplier:result.rows[0],message:visible?'Склад знову показується покупцям.':'Склад приховано від покупців.'});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/suppliers/create') {
        const b=await readBody(req), name=safeString(b.name,100), min=Math.floor(Number(b.min_order_items));
        if(!['Склад 1','Склад 2'].includes(name)||!Number.isInteger(min)||min<1||min>100) return json(res,400,{error:'Налаштовувати можна лише Склад 1 та Склад 2. Мінімум — від 1 до 100 товарів.'});
        let existing=await pool.query('select id from suppliers where name=$1 order by created_at limit 1',[name]);
        let result;
        if(existing.rowCount) result=await pool.query('update suppliers set min_order_items=$1,updated_at=now() where id=$2 returning id,name,is_active,min_order_items',[min,existing.rows[0].id]);
        else result=await pool.query('insert into suppliers(name,is_active,min_order_items) values($1,false,$2) returning id,name,is_active,min_order_items',[name,min]);
        return json(res,200,{supplier:result.rows[0],message:'Налаштування складу збережено. Увімкніть його, коли асортимент буде готовий.'});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/suppliers/offers') {
        const b=await readBody(req), productId=safeString(b.product_id,50), name=safeString(b.warehouse_name,100), price=Number(b.retail_price), cost=b.purchase_cost==null||b.purchase_cost===''?null:Number(b.purchase_cost), availability=['available','check','unavailable'].includes(b.availability)?b.availability:'check';
        if(!['Склад 1','Склад 2'].includes(name)||!productId||!Number.isFinite(price)||price<=0||(cost!==null&&(!Number.isFinite(cost)||cost<0))) return json(res,400,{error:'Доступні лише Склад 1 та Склад 2. Перевірте товар, ціну продажу та собівартість.'});
        const supplier=await pool.query('select id,name from suppliers where name=$1 order by created_at limit 1',[name]);
        if(!supplier.rowCount) return json(res,404,{error:'Спочатку створіть склад.'});
        const product=await pool.query('select id,name from products where id=$1',[productId]);
        if(!product.rowCount) return json(res,404,{error:'Існуючий товар не знайдено.'});
        const offer=await pool.query("insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active) values($1,$2,$3,$4,$5,true) on conflict(product_id,supplier_id) do update set purchase_cost=excluded.purchase_cost,retail_price=excluded.retail_price,availability=excluded.availability,is_active=true,updated_at=now() returning id,product_id,supplier_id,retail_price,purchase_cost,availability,is_active",[productId,supplier.rows[0].id,cost,price,availability]);
        await pool.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',['warehouse.offer.assign','product',productId,JSON.stringify({warehouse:name,offer_id:offer.rows[0].id})]);
        return json(res,200,{offer:offer.rows[0],product:product.rows[0],warehouse_name:name,message:'Існуючий товар додано на '+name+' без створення дублікату.'});
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/suppliers') {
        const {rows}=await pool.query("select id,name,contact_name,phone,messenger,is_active,notes,min_order_items,created_at from suppliers where name <> 'Склад 3' order by created_at desc");
        return json(res,200,{suppliers:rows});
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/products') {
        const b=await readBody(req), name=safeString(b.name,180), category=safeString(b.category,100), categoryNames=Array.isArray(b.categories)&&b.categories.length?b.categories:[category], mode=safeString(b.supplier_mode,40);
        const price1=b.price_1==null||b.price_1===''?null:Number(b.price_1), price2=b.price_2==null||b.price_2===''?null:Number(b.price_2);
        const cost1=b.purchase_cost_1===''||b.purchase_cost_1==null?null:Number(b.purchase_cost_1), cost2=b.purchase_cost_2===''||b.purchase_cost_2==null?null:Number(b.purchase_cost_2), cost=b.purchase_cost===''||b.purchase_cost==null?null:Number(b.purchase_cost);
        const warehouseModes={'Склад 1':['Склад 1'],'Склад 2':['Склад 2'],'both':['Склад 1','Склад 2']};
        const warehouses=warehouseModes[mode]||[];
        const prices={'Склад 1':price1,'Склад 2':price2};
        const costs={'Склад 1':(cost1===null?cost:cost1),'Склад 2':(cost2===null?cost:cost2)};
        if(name.length<2||!categoryNames.some(x=>safeString(x,100))||!warehouses.length||warehouses.some(w=>!Number.isFinite(prices[w])||prices[w]<=0)||(cost!==null&&(!Number.isFinite(cost)||cost<0))||warehouses.some(w=>costs[w]!==null&&(!Number.isFinite(costs[w])||costs[w]<0))) return json(res,400,{error:'Перевірте назву, склад, ціну продажу та собівартість для кожного обраного складу.'});
        const slug=(safeString(b.slug,180)||name).toLowerCase().normalize('NFKD').replace(/[^a-z0-9а-яіїєґ]+/gi,'-').replace(/^-|-$/g,'').slice(0,170)+'-'+Date.now().toString(36);
        const client=await pool.connect();
        try {
          await client.query('BEGIN');
          const categoryIds=await resolveProductCategoryIds(client,categoryNames); const cat={rows:[{id:categoryIds[0]}]};
          const p=await client.query('insert into products(sku,name,slug,description,category_id,image_urls,main_image_url,is_visible) values($1,$2,$3,$4,$5,$6,$7,$8) returning id',
            [safeString(b.sku,80)||null,name,slug,safeString(b.description,3000),cat.rows[0].id,Array.isArray(b.image_urls)?b.image_urls.filter(x=>typeof x==='string'&&/^https:\/\//.test(x)).slice(0,8):[],(typeof b.main_image_url==='string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.main_image_url) && b.main_image_url.length<=1500000 ? b.main_image_url : safeString(b.main_image_url,1000))||null,b.is_visible===true]);
          for (const categoryId of categoryIds) await client.query('insert into product_categories(product_id,category_id) values($1,$2) on conflict do nothing',[p.rows[0].id,categoryId]);
          for (const warehouse of warehouses) {
            let sup=await client.query('select id from suppliers where name=$1 order by created_at limit 1',[warehouse]);
            if(!sup.rows.length) sup=await client.query('insert into suppliers(name) values($1) returning id',[warehouse]);
            const price=prices[warehouse], offerCost=costs[warehouse];
            const offer=await client.query('insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active) values($1,$2,$3,$4,$5,true) returning id',
              [p.rows[0].id,sup.rows[0].id,offerCost,price,['available','check','unavailable'].includes(b.availability)?b.availability:'check']);
            if (b.markup_type && ['amount','percent'].includes(b.markup_type) && Number.isFinite(Number(b.markup_value)) && Number(b.markup_value)>=0) {
              await client.query("update products set characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_build_object('vitrano_markup',coalesce(characteristics->'vitrano_markup','{}'::jsonb)||jsonb_build_object($1::text,jsonb_build_object('type',$2::text,'value',$3::numeric))) where id=$4",
                [offer.rows[0].id,b.markup_type,Number(b.markup_value),p.rows[0].id]);
            }
          }
          await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)', ['product.create','product',p.rows[0].id,JSON.stringify({name})]);
          await client.query('COMMIT');
          return json(res,201,{id:p.rows[0].id,message:'Товар створено.'});
        } catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;} finally{client.release();}
      }
      const productFullMatch=url.pathname.match(new RegExp('^/api/admin/products/([0-9a-f-]{36})/full$','i'));
      if(req.method==='PATCH'&&productFullMatch){
        const b=await readBody(req),id=productFullMatch[1];
        const name=safeString(b.name,180),description=safeString(b.description,3000);
        const categories=Array.isArray(b.categories)?b.categories:[b.category];
        if(name.length<2)return json(res,400,{error:'Вкажіть назву товару довжиною щонайменше 2 символи.'});
        if(!Array.isArray(categories)||!categories.length||categories.some(x=>!safeString(x,100)))return json(res,400,{error:'Оберіть щонайменше одну категорію товару.'});
        const rawPromo=b.promo_price;
        const promo=rawPromo===null||rawPromo===''||rawPromo===undefined?null:Number(rawPromo);
        if(rawPromo!==null&&rawPromo!==''&&rawPromo!==undefined&&(!Number.isFinite(promo)||promo<0))return json(res,400,{error:'Некоректна акційна ціна.'});
        const start=b.promotion_start?new Date(b.promotion_start):null;
        const end=b.promotion_end?new Date(b.promotion_end):null;
        if(b.promotion_start&&Number.isNaN(start.getTime()))return json(res,400,{error:'Некоректна дата початку акції.'});
        if(b.promotion_end&&Number.isNaN(end.getTime()))return json(res,400,{error:'Некоректна дата завершення акції.'});
        if(start&&end&&end<=start)return json(res,400,{error:'Завершення акції має бути пізніше початку.'});
        const mainImage=b.main_image_url===null?'':(typeof b.main_image_url==='string'?b.main_image_url:'');
        if(mainImage&&(!/^https:\/\//i.test(mainImage)&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(mainImage)))return json(res,400,{error:'Головне фото має бути HTTPS-посиланням або JPG, PNG чи WebP.'});
        if(mainImage.length>1500000)return json(res,400,{error:'Фото завелике. Виберіть менше фото.'});
        const imageUrls=Array.isArray(b.image_urls)?b.image_urls:[];
        if(imageUrls.length>8||imageUrls.some(x=>typeof x!=='string'||(!/^https:\/\//i.test(x)&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(x))||x.length>1500000))return json(res,400,{error:'Фото: додайте до 8 коректних HTTPS-посилань або зображень JPG, PNG чи WebP.'});
        const allowedWarehouses=['Склад 1','Склад 2'];
        const warehouses=Array.isArray(b.warehouses)?b.warehouses:[];
        if(!warehouses.length||warehouses.some(w=>!allowedWarehouses.includes(w.name)))return json(res,400,{error:'Оберіть щонайменше один склад.'});
        if(new Set(warehouses.map(w=>w.name)).size!==warehouses.length)return json(res,400,{error:'Склад не можна додавати двічі.'});
        for(const w of warehouses){
          const retail=Number(w.retail_price),cost=w.purchase_cost===null||w.purchase_cost===''?null:Number(w.purchase_cost);
          const markup=Number(w.markup_value);
          if(!Number.isFinite(retail)||retail<=0)return json(res,400,{error:'Вкажіть ціну продажу більше нуля для '+w.name+'.'});
          if(cost!==null&&(!Number.isFinite(cost)||cost<0))return json(res,400,{error:'Некоректна собівартість для '+w.name+'.'});
          if(!['available','check','unavailable'].includes(w.availability))return json(res,400,{error:'Некоректна наявність для '+w.name+'.'});
          if(!['amount','percent'].includes(w.markup_type)||!Number.isFinite(markup)||markup<0)return json(res,400,{error:'Перевірте тип і значення націнки для '+w.name+'.'});
        }
        await ensureProductCategories();
        const client=await pool.connect();
        try{
          await client.query('BEGIN');
          const found=await client.query('select id from products where id=$1 for update',[id]);
          if(!found.rowCount){await client.query('ROLLBACK');return json(res,404,{error:'Товар не знайдено.'});}
          const categoryIds=await resolveProductCategoryIds(client,categories);
          await client.query('delete from product_categories where product_id=$1',[id]);
          for(const categoryId of categoryIds)await client.query('insert into product_categories(product_id,category_id) values($1,$2) on conflict do nothing',[id,categoryId]);
          await client.query(`update products set name=$2,description=$3,is_visible=$4,promo_price=$5,promotion_start=$6,promotion_end=$7,main_image_url=$8,image_urls=$9,category_id=$10,characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_strip_nulls(jsonb_build_object('vitrano_top_product',$11::boolean,'vitrano_show_promo',$12::boolean)),updated_at=now() where id=$1`,
            [id,name,description,b.is_visible===true||b.is_visible==='true',promo,start,end,mainImage||null,imageUrls,categoryIds[0],Boolean(b.is_top_product),Boolean(b.show_in_promotions)]);
          if(b.is_visible===true||b.is_visible==='true')await client.query('update categories set is_visible=true where id=any($1::uuid[])',[categoryIds]);
          const allowedNames=['Склад 1','Склад 2'],activeNames=warehouses.map(w=>w.name);
          await client.query(`update supplier_offers o set is_active=false,updated_at=now() from suppliers s where o.supplier_id=s.id and o.product_id=$1 and s.name=any($2::text[]) and not (s.name=any($3::text[]))`,[id,allowedNames,activeNames]);
          for(const w of warehouses){
            let supplier=await client.query('select id from suppliers where name=$1 limit 1',[w.name]);
            if(!supplier.rowCount){
              const minimum=w.name==='Склад 2'?2:3;
              supplier=await client.query('insert into suppliers(name,is_active,min_order_items) values($1,true,$2) returning id',[w.name,minimum]);
            }
            const retail=Number(w.retail_price),cost=w.purchase_cost===null||w.purchase_cost===''?null:Number(w.purchase_cost);
            const offer=await client.query(`insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active)
              values($1,$2,$3,$4,$5,true)
              on conflict(product_id,supplier_id) do update set purchase_cost=excluded.purchase_cost,retail_price=excluded.retail_price,availability=excluded.availability,is_active=true,updated_at=now()
              returning id`,[id,supplier.rows[0].id,cost,retail,w.availability]);
            await client.query(`update products set characteristics=jsonb_set(coalesce(characteristics,'{}'::jsonb),'{vitrano_markup}',coalesce(characteristics->'vitrano_markup','{}'::jsonb)||jsonb_build_object($2::text,jsonb_build_object('type',$3::text,'value',$4::numeric)),true),updated_at=now() where id=$1`,
              [id,offer.rows[0].id,w.markup_type,Number(w.markup_value)]);
          }
          await client.query('insert into audit_log(action,entity_type,entity_id) values($1,$2,$3)',['product.update','product',id]);
          await client.query('COMMIT');
          return json(res,200,{message:'Зміни товару збережено.',id});
        }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
        finally{client.release();}
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/products/bulk') {
        const b=await readBody(req);
        const ids=Array.isArray(b.product_ids)?[...new Set(b.product_ids.filter(id=>typeof id==='string'&&/^[0-9a-f-]{36}$/i.test(id)))]:[];
        const warehouse=safeString(b.warehouse,30);
        const mode=b.mode;
        if(!ids.length||ids.length>200)return json(res,400,{error:'Оберіть від 1 до 200 товарів.'});
        if(!['Склад 1','Склад 2'].includes(warehouse))return json(res,400,{error:'Доступні лише Склад 1 та Склад 2.'});
        if(!['availability','price'].includes(mode))return json(res,400,{error:'Оберіть дію: наявність або ціна.'});
        let availability=null, adjustmentType=null, direction=null, value=null;
        if(mode==='availability'){
          availability=b.availability;
          if(!['available','check','unavailable'].includes(availability))return json(res,400,{error:'Оберіть коректний статус наявності.'});
        }else{
          adjustmentType=b.adjustment_type;
          direction=b.direction;
          value=Number(b.value);
          if(!['amount','percent'].includes(adjustmentType))return json(res,400,{error:'Некоректний тип зміни ціни.'});
          if(!['increase','decrease'].includes(direction))return json(res,400,{error:'Оберіть збільшення або зменшення.'});
          if(!Number.isFinite(value)||value<=0||value>(adjustmentType==='percent'?500:100000))return json(res,400,{error:'Вкажіть коректне значення зміни ціни.'});
        }
        const client=await pool.connect();
        try{
          await client.query('BEGIN');
          const {rows}=await client.query(`select o.id,o.product_id,o.retail_price,o.availability,p.name
            from supplier_offers o
            join products p on p.id=o.product_id
            join suppliers s on s.id=o.supplier_id
            where o.product_id=any($1::uuid[]) and s.name=$2 and s.is_active=true and o.is_active=true
            for update of o`,[ids,warehouse]);
          const foundIds=new Set(rows.map(row=>row.product_id));
          const missing=ids.filter(id=>!foundIds.has(id));
          const changes=[];
          if(mode==='availability'){
            for(const row of rows){
              await client.query('update supplier_offers set availability=$1,updated_at=now() where id=$2',[availability,row.id]);
              changes.push({id:row.product_id,name:row.name,old_value:row.availability,new_value:availability});
              await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',
                ['product.bulk_availability','product',row.product_id,JSON.stringify({warehouse,from:row.availability,to:availability})]);
            }
          }else{
            const calculated=rows.map(row=>{
              const oldPrice=Number(row.retail_price);
              if(!Number.isFinite(oldPrice)||oldPrice<=0)return {row,error:'Ціна не задана'};
              const delta=adjustmentType==='percent'?oldPrice*value/100:value;
              const raw=direction==='increase'?oldPrice+delta:oldPrice-delta;
              const newPrice=Math.round((raw+Number.EPSILON)*100)/100;
              if(!Number.isFinite(newPrice)||newPrice<=0)return {row,error:'Нова ціна буде нульовою або від’ємною'};
              return {row,oldPrice,newPrice};
            });
            const invalid=calculated.filter(x=>x.error);
            if(invalid.length){
              await client.query('ROLLBACK');
              return json(res,400,{error:'Зміна скасована: для товару «'+invalid[0].row.name+'» '+invalid[0].error.toLowerCase()+'. Зміни не застосовано.',invalid_count:invalid.length});
            }
            for(const item of calculated){
              await client.query('update supplier_offers set retail_price=$1,updated_at=now() where id=$2',[item.newPrice,item.row.id]);
              changes.push({id:item.row.product_id,name:item.row.name,old_value:item.oldPrice,new_value:item.newPrice});
              await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',
                ['product.bulk_price','product',item.row.product_id,JSON.stringify({warehouse,adjustment_type:adjustmentType,direction,value,from:item.oldPrice,to:item.newPrice})]);
            }
          }
          await client.query('COMMIT');
          return json(res,200,{
            message:mode==='availability'?'Наявність масово оновлено.':'Ціни масово оновлено.',
            warehouse,
            updated_count:changes.length,
            skipped_count:missing.length,
            skipped_product_ids:missing,
            changes
          });
        }catch(error){
          await client.query('ROLLBACK').catch(()=>{});
          throw error;
        }finally{
          client.release();
        }
      }
      const productMatch=url.pathname.match(/^\/api\/admin\/products\/([0-9a-f-]{36})$/i);
      if (req.method === 'PATCH' && productMatch) {
        const b=await readBody(req), id=productMatch[1];
        if (b.is_top_product!==undefined||b.show_in_promotions!==undefined) await pool.query("update products set characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_strip_nulls(jsonb_build_object('vitrano_top_product',$1::boolean,'vitrano_show_promo',$2::boolean)),updated_at=now() where id=$3",[b.is_top_product===undefined?null:Boolean(b.is_top_product),b.show_in_promotions===undefined?null:Boolean(b.show_in_promotions),id]);
        if (b.is_visible!==undefined) { await pool.query('update products set is_visible=$1,updated_at=now() where id=$2',[Boolean(b.is_visible),id]); if(Boolean(b.is_visible)) await pool.query('update categories set is_visible=true where id=(select category_id from products where id=$1)',[id]); }
        if (b.name!==undefined) await pool.query('update products set name=$1,updated_at=now() where id=$2',[safeString(b.name,180),id]);
        if (b.sku!==undefined) await pool.query('update products set sku=$1,updated_at=now() where id=$2',[safeString(b.sku,80)||null,id]);
        if (b.description!==undefined) await pool.query('update products set description=$1,updated_at=now() where id=$2',[safeString(b.description,3000),id]);
        if (b.promo_price!==undefined||b.promotion_start!==undefined||b.promotion_end!==undefined) { const raw=b.promo_price; const promo=raw===null||raw===''?null:Number(raw); if(raw!==undefined&&raw!==null&&raw!==''&&(!Number.isFinite(promo)||promo<0))return json(res,400,{error:'Некоректна акційна ціна.'}); const start=b.promotion_start?new Date(b.promotion_start):null,end=b.promotion_end?new Date(b.promotion_end):null; if(b.promotion_start&&Number.isNaN(start.getTime()))return json(res,400,{error:'Некоректна дата початку акції.'}); if(b.promotion_end&&Number.isNaN(end.getTime()))return json(res,400,{error:'Некоректна дата завершення акції.'}); if(start&&end&&end<=start)return json(res,400,{error:'Завершення акції має бути пізніше початку.'}); await pool.query('update products set promo_price=$1,promotion_start=$2,promotion_end=$3,updated_at=now() where id=$4',[raw===undefined?null:promo,b.promotion_start||null,b.promotion_end||null,id]); }
        if (b.category!==undefined || b.categories!==undefined) { await ensureProductCategories(); const client=await pool.connect(); try { await client.query('BEGIN'); const names=Array.isArray(b.categories)&&b.categories.length?b.categories:(b.category?[b.category]:[]); const ids=await resolveProductCategoryIds(client,names); await client.query('delete from product_categories where product_id=$1',[id]); for(const categoryId of ids) await client.query('insert into product_categories(product_id,category_id) values($1,$2) on conflict do nothing',[id,categoryId]); await client.query('update products set category_id=$1,updated_at=now() where id=$2',[ids[0],id]); await client.query('COMMIT'); } catch(e) { await client.query('ROLLBACK').catch(()=>{}); throw e; } finally { client.release(); } }
        if (b.main_image_url!==undefined) { const img=typeof b.main_image_url==='string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.main_image_url) && b.main_image_url.length<=1500000 ? b.main_image_url : safeString(b.main_image_url,1000); if(typeof img==='string'&&img.startsWith('data:image/')&&img.length>1500000)return json(res,400,{error:'Фото завелике. Виберіть менше фото.'}); await pool.query('update products set main_image_url=$1,updated_at=now() where id=$2',[img||null,id]); }
        if (b.image_urls!==undefined) { if(!Array.isArray(b.image_urls)||b.image_urls.length>8||b.image_urls.some(x=>typeof x!=='string'||(!/^https:\/\//i.test(x)&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(x))||x.length>1500000)) return json(res,400,{error:'Фото: додайте до 8 коректних HTTPS-посилань або зображень у підтримуваному форматі.'}); await pool.query('update products set image_urls=$1,updated_at=now() where id=$2',[b.image_urls,id]); }
        if (b.offer_id && (b.retail_price!==undefined||b.purchase_cost!==undefined||b.availability!==undefined)) {
          if (b.retail_price!==undefined && (!Number.isFinite(Number(b.retail_price)) || Number(b.retail_price)<0)) return json(res,400,{error:'Некоректна ціна.'});
          if (b.purchase_cost!==undefined && b.purchase_cost!==null && (!Number.isFinite(Number(b.purchase_cost)) || Number(b.purchase_cost)<0)) return json(res,400,{error:'Некоректна собівартість.'});
          if (b.availability!==undefined && !['available','check','unavailable'].includes(b.availability)) return json(res,400,{error:'Некоректний статус наявності.'});
          if (b.markup_type!==undefined && !['amount','percent'].includes(b.markup_type)) return json(res,400,{error:'Некоректний тип націнки.'});
          if (b.markup_value!==undefined && (!Number.isFinite(Number(b.markup_value)) || Number(b.markup_value)<0)) return json(res,400,{error:'Некоректне значення націнки.'});
          const offerUpdate=await pool.query(
            'update supplier_offers set retail_price=coalesce($1,retail_price), purchase_cost=case when $2::boolean then $3::numeric else purchase_cost end, availability=coalesce($4,availability), updated_at=now() where id=$5 and product_id=$6',
            [b.retail_price===undefined?null:Number(b.retail_price),b.purchase_cost!==undefined,b.purchase_cost===undefined||b.purchase_cost===null?null:Number(b.purchase_cost),b.availability||null,b.offer_id,id]
          );
          if(!offerUpdate.rowCount)return json(res,404,{error:'Пропозицію цього постачальника не знайдено для товару.'});
          if (b.markup_type!==undefined && b.markup_value!==undefined) {
            await pool.query("update products set characteristics=coalesce(characteristics,'{}'::jsonb)||jsonb_build_object('vitrano_markup',coalesce(characteristics->'vitrano_markup','{}'::jsonb)||jsonb_build_object($1::text,jsonb_build_object('type',$2::text,'value',$3::numeric))),updated_at=now() where id=$4",
              [b.offer_id,b.markup_type,Number(b.markup_value),id]);
          }
        }
        if (b.warehouse_names !== undefined) {
          const wanted = [...new Set(Array.isArray(b.warehouse_names) ? b.warehouse_names : [])];
          if (!wanted.length || wanted.some(n => !['Склад 1','Склад 2'].includes(n))) return json(res,400,{error:'Доступні лише Склад 1 та Склад 2.'});
          const current = await pool.query(`select o.id,o.supplier_id,o.retail_price,o.purchase_cost,o.availability,o.is_active,s.name as supplier_name
            from supplier_offers o join suppliers s on s.id=o.supplier_id where o.product_id=$1`,[id]);
          const template = current.rows.find(o=>o.is_active) || current.rows[0];
          if (!template) return json(res,400,{error:'Немає ціни для створення пропозиції на новому складі. Спочатку задайте ціну товару.'});
          for (const warehouse of wanted) {
            let supplier = await pool.query('select id from suppliers where name=$1 limit 1',[warehouse]);
            if (!supplier.rowCount) supplier = await pool.query('insert into suppliers(name,is_active) values($1,true) returning id',[warehouse]);
            const exists = current.rows.find(o=>o.supplier_name===warehouse);
            if (exists) {
              await pool.query('update supplier_offers set is_active=true,updated_at=now() where id=$1',[exists.id]);
            } else {
              await pool.query(`insert into supplier_offers(product_id,supplier_id,purchase_cost,retail_price,availability,is_active)
                values($1,$2,$3,$4,$5,true)`,[id,supplier.rows[0].id,template.purchase_cost,template.retail_price,template.availability||'check']);
            }
          }
          for (const offer of current.rows) {
            if (/^Склад \d+$/.test(offer.supplier_name) && !wanted.includes(offer.supplier_name)) {
              await pool.query('update supplier_offers set is_active=false,updated_at=now() where id=$1',[offer.id]);
            }
          }
        }
        await pool.query('insert into audit_log(action,entity_type,entity_id) values($1,$2,$3)',['product.update','product',id]);
        return json(res,200,{message:'Зміни збережено.'});
      }
      if(req.method==='DELETE'&&productMatch){const id=productMatch[1];const client=await pool.connect();try{await client.query('BEGIN');const found=await client.query('select id,name from products where id=$1 for update',[id]);if(!found.rows.length){await client.query('ROLLBACK');return json(res,404,{error:'Товар не найден.'})}const linked=await client.query('select count(*)::int as count from order_items where product_id=$1',[id]);if(linked.rows[0].count>0){await client.query('ROLLBACK');return json(res,409,{error:'Товар уже есть в заказах. Вместо удаления скройте его от покупателей.'})}await client.query('delete from supplier_offers where product_id=$1',[id]);await client.query('delete from products where id=$1',[id]);await client.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',['product.delete','product',id,JSON.stringify({name:found.rows[0].name})]);await client.query('COMMIT');return json(res,200,{message:'Товар удалён.'})}catch(e){await client.query('ROLLBACK').catch(()=>{});throw e}finally{client.release()}}
      const orderMatch=url.pathname.match(/^\/api\/admin\/orders\/([0-9a-f-]{36})$/i);
      if(req.method==='PATCH'&&orderMatch){
        const b=await readBody(req), allowed=['new','checking','confirmed','sent_to_supplier','shipped','delivered','cancelled','returned'];
        if(!allowed.includes(b.status))return json(res,400,{error:'Некоректний статус замовлення.'});
        const delivery=b.status==='shipped'?'shipped':b.status==='delivered'?'delivered':b.status==='returned'?'returned':b.status==='cancelled'?'not_shipped':null;
        await pool.query('update orders set status=$1,ttn=coalesce($2,ttn),delivery_status=coalesce($3,delivery_status),updated_at=now() where id=$4',
          [b.status,b.ttn?safeString(b.ttn,80):null,delivery,orderMatch[1]]);
        await pool.query('insert into audit_log(action,entity_type,entity_id,details) values($1,$2,$3,$4)',['order.update','order',orderMatch[1],JSON.stringify({status:b.status,ttn:b.ttn||null})]);
        return json(res,200,{message:'Замовлення оновлено.'});
      }
      if(req.method==='GET'&&url.pathname==='/api/admin/finance'){
        await ensureManualSalesSchema();
        const {rows}=await pool.query(`
          with base as (
            select o.id,'order'::text as kind,o.created_at,
              (lower(trim(o.status)) not in ('cancelled','returned','скасовано','повернення','відмінено')) as included,
              sum(i.unit_price*i.quantity) as gross_sales,
              sum(coalesce(i.supplier_cost_snapshot,0)*i.quantity) as recorded_cost,
              bool_or(i.supplier_cost_snapshot is null) as missing_cost,0::numeric(12,2) as expenses
            from orders o join order_items i on i.order_id=o.id where o.archived_at is null
            group by o.id,o.created_at,o.status
            union all
            select m.id,'manual_sale'::text,m.created_at,(m.status='completed'),
              sum(i.unit_price*i.quantity),sum(i.purchase_cost_snapshot*i.quantity),
              bool_or(i.purchase_cost_snapshot is null),m.expenses
            from manual_sales m join manual_sale_items i on i.sale_id=m.id
            group by m.id,m.created_at,m.status,m.expenses
          ), periods as (
            select 'today'::text as period, (now() at time zone 'Europe/Kyiv')::date as from_date
            union all select 'week', date_trunc('week',now() at time zone 'Europe/Kyiv')::date
            union all select 'month', date_trunc('month',now() at time zone 'Europe/Kyiv')::date
          )
          select p.period,
            count(*) filter(where b.included and b.kind='order')::int as orders_count,
            count(*) filter(where b.included and b.kind='manual_sale')::int as manual_sales_count,
            coalesce(sum(b.gross_sales) filter(where b.included),0)::numeric(12,2) as gross_sales,
            coalesce(sum(b.recorded_cost) filter(where b.included),0)::numeric(12,2) as recorded_cost,
            coalesce(sum(b.gross_sales-b.recorded_cost-b.expenses) filter(where b.included),0)::numeric(12,2) as estimated_profit,
            count(*) filter(where b.included and b.missing_cost)::int as orders_missing_cost
          from periods p left join base b
            on (b.created_at at time zone 'Europe/Kyiv')::date >= p.from_date
            and (p.period<>'today' or (b.created_at at time zone 'Europe/Kyiv')::date=(now() at time zone 'Europe/Kyiv')::date)
          group by p.period,p.from_date
          order by case p.period when 'today' then 1 when 'week' then 2 else 3 end
        `);
        const metrics={};
        for(const row of rows){
          const missing=Number(row.orders_missing_cost)||0;
          metrics[row.period]={orders_count:Number(row.orders_count)||0,manual_sales_count:Number(row.manual_sales_count)||0,
            gross_sales:row.gross_sales,recorded_cost:row.recorded_cost,estimated_profit:row.estimated_profit,
            profit:missing===0?row.estimated_profit:null,orders_missing_cost:missing,profit_is_complete:missing===0};
        }
        const activeOffers=await pool.query(`select count(*)::int as count from supplier_offers o join suppliers s on s.id=o.supplier_id
          where o.is_active=true and s.is_active=true and o.availability='available' and o.purchase_cost is null`);
        return json(res,200,{finance:metrics.today||{orders_count:0,manual_sales_count:0,gross_sales:'0.00',recorded_cost:'0.00',estimated_profit:'0.00',profit:'0.00',orders_missing_cost:0,profit_is_complete:true},
          periods:metrics,active_offers_missing_cost:activeOffers.rows[0].count,
          note:'Загальна фінансова статистика включає інтернет-замовлення та ручні продажі. Чистий прибуток враховує собівартість товарів і додаткові витрати ручних продажів.'});
      }
      return json(res,404,{error:'Адмін-маршрут не знайдено.'});
    }
    return json(res,404,{error:'Маршрут не знайдено'});
  } catch (error) {
    const status=Number(error.status)||500;
    if(status>=500) console.error('API error:',error.message);
    return json(res,status,{error:status===503?'Базу даних ще не підключено.':status>=500?'Помилка сервера. Спробуйте пізніше.':error.message});
  }
}
// HTTP server startup is provided by render-server.js. Cloudflare Pages calls handle() directly.

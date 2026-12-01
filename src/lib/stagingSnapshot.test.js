import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readStagingCatalog, stagingBatchPrices, stagingSinglePrice, useStagingSnapshot } from '../../functions/api/_staging-snapshot.js'
import { onRequestGet as getSettings } from '../../functions/api/settings.js'

test('staging restores live charm order without replacing other settings and keeps a fallback', async (t) => {
  const env = { DB: {}, SHOPIFY_STORE: 'charme-editor-staging.myshopify.com', IMAGES: { get: async () => JSON.stringify({ crossSellHint: 'keep' }) } }
  const request = new Request('https://price-recovery-preview.charme-editor-staging.pages.dev/api/settings')
  const taxonomy = { categoryOrder: ['Gold', 'Silver'], subOrder: { Gold: ['Stars', 'Moon'] }, charmOrder: { 'Gold::Stars': ['b', 'a'] } }
  const patchTaxonomy = { categoryOrder: ['Graphic'], subOrder: { Graphic: ['Sports', 'Letters'] }, patchOrder: { 'Graphic::Sports': ['b', 'a'] } }
  const charmPricingGroups = [{ id: 'shells', collection: 'Mini Shells', quantity: 3, price: 2, shopifyVariantId: '55868894216570' }]
  const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({ taxonomy, patchTaxonomy, charmPricingGroups }))
  const result = await (await getSettings({ request, env })).json()
  assert.deepEqual(result.taxonomy, taxonomy)
  assert.deepEqual(result.patchTaxonomy, patchTaxonomy)
  assert.deepEqual(result.charmPricingGroups, charmPricingGroups)
  assert.equal(result.crossSellHint, 'keep')
  mock.mock.mockImplementation(async () => { throw new Error('offline') })
  const fallback = await (await getSettings({ request, env })).json()
  assert.ok(fallback.taxonomy.subOrder.Gold.length > 0)
  assert.ok(Object.keys(fallback.taxonomy.charmOrder).length > 0)
  assert.ok(fallback.patchTaxonomy.subOrder.Graphic.length > 0)
  assert.ok(Object.keys(fallback.patchTaxonomy.patchOrder).length > 0)
  assert.ok(fallback.charmPricingGroups.length > 0)
  const prod = await (await getSettings({ request: new Request('https://design.thecharmeedit.com/api/settings'), env })).json()
  assert.deepEqual(prod, { crossSellHint: 'keep' })
})

function database(now) {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE staging_catalog_snapshot_meta(snapshot_id TEXT, created_at TEXT, complete INTEGER);
    CREATE TABLE staging_catalog_snapshot_chunks(snapshot_id TEXT,kind TEXT,part INTEGER,payload TEXT);
    CREATE TABLE staging_preview_catalog(id TEXT PRIMARY KEY,payload TEXT,synced_at INTEGER);
    CREATE TABLE staging_preview_sync_lock(name TEXT PRIMARY KEY,token TEXT,locked_until INTEGER);
    CREATE TABLE staging_preview_market_prices(country TEXT PRIMARY KEY,payload TEXT);`)
  db.prepare('INSERT INTO staging_catalog_snapshot_meta VALUES (?,?,1)').run('initial', new Date(now).toISOString())
  const insert = db.prepare('INSERT INTO staging_catalog_snapshot_chunks VALUES (?,?,?,?)')
  insert.run('initial', 'customizer', 0, JSON.stringify({ products: [{ id: 'old' }], charms: [], patches: [] }))
  insert.run('initial', 'contextual-gb', 0, JSON.stringify({ prices: { '12345678': { amount: 2, currency: 'GBP' } } }))
  return { prepare(sql) { let args = []; return { bind(...values) { args = values; return this }, async first() { return db.prepare(sql).get(...args) || null }, async all() { return { results: db.prepare(sql).all(...args) } }, async run() { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } } } } }, close() { db.close() } }
}

test('snapshot is restricted to the staging preview and development store', () => {
  const env = { DB: {}, SHOPIFY_STORE: 'charme-editor-staging.myshopify.com' }
  assert.equal(useStagingSnapshot(new Request('https://price-recovery-preview.charme-editor-staging.pages.dev/api/catalog'), env), true)
  assert.equal(useStagingSnapshot(new Request('https://design.thecharmeedit.com/api/catalog'), env), false)
  assert.equal(useStagingSnapshot(new Request('https://price-recovery-preview.charme-editor-staging.pages.dev/api/catalog'), { ...env, SHOPIFY_STORE: '7ftyeu-0m.myshopify.com' }), false)
})

test('catalogue refresh starts only after six hours and preserves data on failure', async (t) => {
  const start = Date.now(), db = database(start); t.after(() => db.close())
  let now = start, calls = 0, fail = false
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'fetch', async () => { calls++; if (fail) throw new Error('offline'); return Response.json({ products: [{ id: 'new' }], charms: [], patches: [] }) })
  const env = { DB: db }
  assert.equal((await readStagingCatalog(env)).products[0].id, 'old')
  assert.equal(calls, 0)
  now += 6 * 60 * 60 * 1000
  let pending; assert.equal((await readStagingCatalog(env, (p) => { pending = p })).products[0].id, 'old'); await pending
  assert.equal((await readStagingCatalog(env)).products[0].id, 'new')
  assert.equal(calls, 1)
  now += 6 * 60 * 60 * 1000; fail = true
  assert.equal((await readStagingCatalog(env)).products[0].id, 'new')
  assert.equal((await readStagingCatalog(env)).products[0].id, 'new')
  assert.equal(calls, 2, 'failure cooldown prevents repeated requests')
})

test('market prices are cached by country for six hours and do not invent missing prices', async (t) => {
  const start = Date.now(), db = database(start); t.after(() => db.close()); let now = start, calls = 0
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'fetch', async (_url, options) => { calls++; const { country, variantIds } = JSON.parse(options.body); return Response.json({ prices: { [variantIds[0]]: { amount: country === 'US' ? 5 : 3, currency: country === 'US' ? 'USD' : 'GBP' } } }) })
  const env = { DB: db }
  assert.equal((await stagingBatchPrices(env, 'GB', ['12345678']))['12345678'].amount, 2)
  assert.deepEqual(await stagingBatchPrices(env, 'US', ['12345678', '87654321']), { '12345678': { amount: 5, currency: 'USD' } })
  assert.equal((await stagingBatchPrices(env, 'US', ['12345678']))['12345678'].amount, 5)
  assert.equal(calls, 1)
  now += 6 * 60 * 60 * 1000
  await stagingBatchPrices(env, 'US', ['12345678'])
  assert.equal(calls, 2)
})

test('single-item prices retain Shopify base and market currencies', async (t) => {
  const db = database(Date.now()); t.after(() => db.close()); let calls = 0
  t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({ amount: 5, currency: 'USD', baseAmount: 2, baseCurrency: 'GBP' }) })
  const env = { DB: db }
  const expected = { amount: 5, currency: 'USD', baseAmount: 2, baseCurrency: 'GBP' }
  assert.deepEqual(await stagingSinglePrice(env, 'US', '12345678'), expected)
  assert.deepEqual(await stagingSinglePrice(env, 'US', '12345678'), expected)
  assert.equal(calls, 1)
})

test('an upstream price failure never overwrites a previously saved quote', async (t) => {
  const start = Date.now(), db = database(start); t.after(() => db.close()); let now = start
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Shopify temporarily unavailable') })
  const env = { DB: db }
  assert.equal((await stagingBatchPrices(env, 'GB', ['12345678']))['12345678'].amount, 2)
  now += 6 * 60 * 60 * 1000
  await assert.rejects(stagingBatchPrices(env, 'GB', ['12345678']), /temporarily unavailable/)
  const saved = await db.prepare('SELECT payload FROM staging_preview_market_prices WHERE country = ?').bind('GB').first()
  assert.equal(JSON.parse(saved.payload)['12345678'].amount, 2)
})

test('refreshing a batch does not make an older base-price quote look fresh', async (t) => {
  const start = Date.now(), db = database(start); t.after(() => db.close()); let now = start, singles = 0
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (options.method === 'POST') return Response.json({ prices: { '12345678': { amount: 7, currency: 'USD' } } })
    singles++; return Response.json({ amount: 7, currency: 'USD', baseAmount: singles === 1 ? 2 : 4, baseCurrency: 'GBP' })
  })
  const env = { DB: db }
  assert.equal((await stagingSinglePrice(env, 'US', '12345678')).baseAmount, 2)
  now += 6 * 60 * 60 * 1000
  await stagingBatchPrices(env, 'US', ['12345678'])
  assert.equal((await stagingSinglePrice(env, 'US', '12345678')).baseAmount, 4)
  assert.equal(singles, 2)
})

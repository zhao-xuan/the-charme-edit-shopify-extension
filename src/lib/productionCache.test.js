import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { cacheProductionResult, readProductionCache, useProductionCache } from '../../functions/api/_production-cache.js'

function memoryDb() {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE customizer_catalog_price_cache(namespace TEXT NOT NULL, cache_key TEXT NOT NULL, payload TEXT NOT NULL CHECK (json_valid(payload)), synced_at INTEGER NOT NULL, PRIMARY KEY(namespace, cache_key))')
  return { prepare(sql) { let args = []; return { bind(...v) { args = v; return this }, async first() { return db.prepare(sql).get(...args) || null }, async run() { return db.prepare(sql).run(...args) } } }, close() { db.close() } }
}
test('production cache is confined to production hosts', () => {
  assert.equal(useProductionCache(new Request('https://design.thecharmeedit.com/api/catalog'), { DB: {} }), true)
  assert.equal(useProductionCache(new Request('https://price-recovery-preview.charme-editor-staging.pages.dev/api/catalog'), { DB: {} }), false)
})
test('catalogue refreshes after six hours and retains a snapshot during failure', async (t) => {
  const db = memoryDb(); t.after(() => db.close()); const env = { DB: db }; let now = Date.now(), count = 0
  t.mock.method(Date, 'now', () => now)
  const load = async () => ({ n: ++count })
  assert.deepEqual(await cacheProductionResult(env, 'catalog', 'customizer', load), { n: 1 })
  now += 6 * 60 * 60 * 1000 - 1
  assert.deepEqual(await cacheProductionResult(env, 'catalog', 'customizer', load), { n: 1 })
  now++
  let pending
  assert.deepEqual(await cacheProductionResult(env, 'catalog', 'customizer', load, { staleWhileRefresh: true, waitUntil: p => { pending = p } }), { n: 1 })
  await pending
  assert.deepEqual((await readProductionCache(env, 'catalog', 'customizer')).data, { n: 2 })
  now += 6 * 60 * 60 * 1000
  assert.deepEqual(await cacheProductionResult(env, 'catalog', 'customizer', async () => { throw new Error('offline') }, { staleWhileRefresh: true }), { n: 2 })
})
test('expired price failures do not return or overwrite stale quotes', async (t) => {
  const db = memoryDb(); t.after(() => db.close()); const env = { DB: db }; let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  await cacheProductionResult(env, 'single-price:US', '123', async () => ({ amount: 3, currency: 'USD' }))
  now += 6 * 60 * 60 * 1000
  await assert.rejects(cacheProductionResult(env, 'single-price:US', '123', async () => { throw new Error('offline') }), /offline/)
  assert.equal((await readProductionCache(env, 'single-price:US', '123')).data.amount, 3)
})

test('production price endpoints cache country-specific Shopify responses and refresh after expiry', async (t) => {
  const { onRequestPost } = await import('../../functions/api/shopify/contextual-prices.js')
  const { onRequestGet } = await import('../../functions/api/shopify/contextual-price.js')
  const db = memoryDb(); t.after(() => db.close())
  const env = { DB: db, SHOPIFY_STORE: 'example.myshopify.com', SHOPIFY_ADMIN_TOKEN: 'test-only' }
  let now = Date.now(), calls = 0, gbPrice = '1.50'
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    calls++
    const { query, variables } = JSON.parse(options.body)
    const currency = variables.country === 'US' ? 'USD' : 'GBP'
    const amount = variables.country === 'US' ? '3.00' : gbPrice
    if (query.includes('ContextualVariantPrices')) return Response.json({ data: { nodes: variables.ids.map(id => ({ id, contextualPricing: { price: { amount, currencyCode: currency } } })) } })
    return Response.json({ data: { shop: { currencyCode: 'GBP' }, productVariant: { price: gbPrice, contextualPricing: { price: { amount, currencyCode: currency } } } } })
  })
  const batch = country => onRequestPost({ env, request: new Request('https://design.thecharmeedit.com/api/shopify/contextual-prices', { method: 'POST', body: JSON.stringify({ country, variantIds: ['56027931935098'] }) }) })
  const one = country => onRequestGet({ env, request: new Request(`https://design.thecharmeedit.com/api/shopify/contextual-price?country=${country}&variant=56027931935098`) })
  assert.equal((await (await batch('GB')).json()).prices['56027931935098'].amount, 1.5)
  assert.equal((await (await batch('US')).json()).prices['56027931935098'].currency, 'USD')
  assert.equal((await (await one('GB')).json()).baseAmount, 1.5)
  assert.equal(calls, 3)
  await batch('GB'); await one('GB'); assert.equal(calls, 3)
  now += 6 * 60 * 60 * 1000; gbPrice = '2.00'
  assert.equal((await (await batch('GB')).json()).prices['56027931935098'].amount, 2)
  assert.equal((await (await one('GB')).json()).baseAmount, 2)
  assert.equal(calls, 5)
})

test('partial batch responses are not cached as a complete quote', async (t) => {
  const db = memoryDb(); t.after(() => db.close()); const env = { DB: db }; let calls = 0
  const load = async () => { calls++; return { one: 1 } }
  const options = { shouldCache: value => value.one != null && value.two != null }
  await cacheProductionResult(env, 'batch-prices:GB', 'one,two', load, options)
  await cacheProductionResult(env, 'batch-prices:GB', 'one,two', load, options)
  assert.equal(calls, 2)
})

// Isolated staging preview only. Production credentials and databases are never
// copied here. Prices come from the live site's read-only pricing endpoints.
const SOURCE = 'https://design.thecharmeedit.com'
const MAX_AGE = 6 * 60 * 60 * 1000
const LOCK_MS = 2 * 60 * 1000
const FAILURE_COOLDOWN_MS = 60 * 1000
const inflightPrices = new Map()

export function useStagingSnapshot(request, env) {
  return !!request && new URL(request.url).hostname === 'price-recovery-preview.charme-editor-staging.pages.dev' &&
    env.SHOPIFY_STORE === 'charme-editor-staging.myshopify.com' && !!env.DB
}

async function readOriginal(env, kind) {
  const row = await env.DB.prepare('SELECT snapshot_id, created_at FROM staging_catalog_snapshot_meta WHERE complete = 1 ORDER BY created_at DESC LIMIT 1').first()
  if (!row?.snapshot_id) throw new Error('No complete staging catalogue snapshot')
  const chunks = await env.DB.prepare('SELECT payload FROM staging_catalog_snapshot_chunks WHERE snapshot_id = ? AND kind = ? ORDER BY part').bind(row.snapshot_id, kind).all()
  if (!chunks.results?.length) throw new Error('Missing staging snapshot data')
  return { data: JSON.parse(chunks.results.map((part) => part.payload).join('')), at: Date.parse(row.created_at) || 0 }
}

async function updateCatalog(env) {
  const now = Date.now(), token = crypto.randomUUID()
  const lock = await env.DB.prepare('INSERT INTO staging_preview_sync_lock(name, token, locked_until) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET token=excluded.token, locked_until=excluded.locked_until WHERE staging_preview_sync_lock.locked_until < ?').bind('catalog', token, now + LOCK_MS, now).run()
  if (!lock.meta?.changes) return
  let success = false
  try {
    const response = await fetch(`${SOURCE}/api/catalog`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30000) })
    if (!response.ok) throw new Error(`catalog_http_${response.status}`)
    const data = await response.json()
    if (!Array.isArray(data?.products) || !Array.isArray(data?.charms) || !Array.isArray(data?.patches) || !(data.products.length || data.charms.length || data.patches.length)) throw new Error('catalog_invalid_or_empty')
    await env.DB.prepare('INSERT INTO staging_preview_catalog(id, payload, synced_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, synced_at=excluded.synced_at').bind('catalog', JSON.stringify(data), Date.now()).run()
    success = true
  } catch (error) {
    console.error('[Charmé staging] catalogue refresh failed', error.message)
  } finally {
    await env.DB.prepare('UPDATE staging_preview_sync_lock SET locked_until = ? WHERE name = ? AND token = ?').bind(success ? 0 : Date.now() + FAILURE_COOLDOWN_MS, 'catalog', token).run()
  }
}

export async function readStagingCatalog(env, waitUntil) {
  const row = await env.DB.prepare('SELECT payload, synced_at FROM staging_preview_catalog WHERE id = ?').bind('catalog').first()
  const snapshot = row ? { data: JSON.parse(row.payload), at: Number(row.synced_at) } : await readOriginal(env, 'customizer')
  if (Date.now() - snapshot.at >= MAX_AGE) {
    const refresh = updateCatalog(env)
    if (waitUntil) waitUntil(refresh)
    else await refresh
  }
  return snapshot.data
}

async function readCountry(env, country) {
  const row = await env.DB.prepare('SELECT payload FROM staging_preview_market_prices WHERE country = ?').bind(country).first()
  if (row) return JSON.parse(row.payload)
  if (country === 'GB') {
    const old = await readOriginal(env, 'contextual-gb')
    const initial = Object.fromEntries(Object.entries(old.data.prices || {}).map(([id, value]) => [id, { ...value, at: old.at }]))
    await env.DB.prepare('INSERT OR IGNORE INTO staging_preview_market_prices(country,payload) VALUES (?,?)').bind(country, JSON.stringify(initial)).run()
    const saved = await env.DB.prepare('SELECT payload FROM staging_preview_market_prices WHERE country = ?').bind(country).first()
    return saved ? JSON.parse(saved.payload) : initial
  }
  return {}
}

async function saveCountry(env, country, entries) {
  if (!Object.keys(entries).length) return
  await env.DB.prepare("INSERT INTO staging_preview_market_prices(country,payload) VALUES (?,?) ON CONFLICT(country) DO UPDATE SET payload=json_patch(staging_preview_market_prices.payload,excluded.payload)").bind(country, JSON.stringify(entries)).run()
}

export async function stagingBatchPrices(env, country, ids) {
  const cached = await readCountry(env, country), now = Date.now(), prices = {}, missing = []
  for (const id of ids) {
    const item = cached[id]
    if (item && now - Number(item.at) < MAX_AGE && /^[A-Z]{3}$/.test(item.currency) && Number.isFinite(Number(item.amount))) prices[id] = { amount: Number(item.amount), currency: item.currency }
    else missing.push(id)
  }
  if (!missing.length) return prices
  const key = `${country}:${[...missing].sort().join(',')}`
  if (!inflightPrices.has(key)) inflightPrices.set(key, (async () => {
    const response = await fetch(`${SOURCE}/api/shopify/contextual-prices`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ country, variantIds: missing }), signal: AbortSignal.timeout(30000) })
    if (!response.ok) throw new Error(`market_http_${response.status}`)
    const data = await response.json(), updates = {}
    if (!data?.prices || typeof data.prices !== 'object' || Array.isArray(data.prices)) throw new Error('market_invalid')
    for (const id of missing) {
      const q = data.prices[id]
      if (q && q.amount != null && Number.isFinite(Number(q.amount)) && Number(q.amount) >= 0 && /^[A-Z]{3}$/.test(q.currency)) updates[id] = { amount: Number(q.amount), currency: q.currency, at: Date.now() }
    }
    await saveCountry(env, country, updates)
    return updates
  })().finally(() => inflightPrices.delete(key)))
  const updates = await inflightPrices.get(key)
  for (const [id, item] of Object.entries(updates)) prices[id] = { amount: item.amount, currency: item.currency }
  return prices
}

export async function stagingSinglePrice(env, country, variantId) {
  const cached = await readCountry(env, country), item = cached[variantId]
  if (item && Date.now() - Number(item.at) < MAX_AGE && Date.now() - Number(item.baseAt || 0) < MAX_AGE && item.baseAmount != null && item.baseCurrency && item.amount > 0) {
    return { amount: Number(item.amount), currency: item.currency, baseAmount: Number(item.baseAmount), baseCurrency: item.baseCurrency }
  }
  const url = new URL('/api/shopify/contextual-price', SOURCE)
  url.searchParams.set('variant', variantId); url.searchParams.set('country', country)
  const response = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30000) })
  if (!response.ok) throw new Error(`market_http_${response.status}`)
  const q = await response.json()
  if (!(Number(q?.amount) > 0) || !/^[A-Z]{3}$/.test(q.currency) || q.baseAmount == null || !(Number(q.baseAmount) > 0) || !/^[A-Z]{3}$/.test(q.baseCurrency)) throw new Error('market_invalid')
  await saveCountry(env, country, { [variantId]: { amount: Number(q.amount), currency: q.currency, baseAmount: Number(q.baseAmount), baseCurrency: q.baseCurrency, at: Date.now(), baseAt: Date.now() } })
  return q
}

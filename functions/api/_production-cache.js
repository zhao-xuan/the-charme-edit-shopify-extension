// Production cache stored separately from Shopify catalogue and staging data.
const MAX_AGE = 6 * 60 * 60 * 1000
const inflight = new Map()

export function useProductionCache(request, env) {
  if (!request || !env.DB) return false
  return ['design.thecharmeedit.com', 'charme-customizer.pages.dev'].includes(new URL(request.url).hostname)
}

export async function readProductionCache(env, namespace, key) {
  if (!env.DB) return null
  const row = await env.DB.prepare('SELECT payload, synced_at FROM customizer_catalog_price_cache WHERE namespace = ? AND cache_key = ?').bind(namespace, key).first()
  if (!row) return null
  try { return { data: JSON.parse(row.payload), at: Number(row.synced_at) || 0 } } catch { return null }
}

export async function writeProductionCache(env, namespace, key, data) {
  if (!env.DB) return
  await env.DB.prepare('INSERT INTO customizer_catalog_price_cache(namespace, cache_key, payload, synced_at) VALUES (?, ?, ?, ?) ON CONFLICT(namespace, cache_key) DO UPDATE SET payload = excluded.payload, synced_at = excluded.synced_at').bind(namespace, key, JSON.stringify(data), Date.now()).run()
}

export async function cacheProductionResult(env, namespace, key, load, { staleWhileRefresh = false, waitUntil, shouldCache = () => true } = {}) {
  let cached = null
  try { cached = await readProductionCache(env, namespace, key) } catch (error) { console.warn('[Charmé] cache read failed', error.message) }
  if (cached && Date.now() - cached.at < MAX_AGE) return cached.data
  const pendingKey = `${namespace}:${key}`
  if (!inflight.has(pendingKey)) {
    const pending = (async () => {
      const data = await load()
      try { if (shouldCache(data)) await writeProductionCache(env, namespace, key, data) } catch (error) { console.warn('[Charmé] cache write failed', error.message) }
      return data
    })().finally(() => inflight.delete(pendingKey))
    inflight.set(pendingKey, pending)
  }
  const pending = inflight.get(pendingKey)
  if (cached && staleWhileRefresh && waitUntil) {
    waitUntil(pending.catch(error => console.warn('[Charmé] background cache refresh failed', error.message)))
    return cached.data
  }
  try { return await pending } catch (error) {
    if (cached && staleWhileRefresh) return cached.data
    throw error
  }
}

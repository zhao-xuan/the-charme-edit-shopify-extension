// Merchant settings endpoint — cross-sell, discounts, grouped charm pricing and
// storefront variant-selector configuration.
//   GET  /api/settings            → public, returns the settings JSON (or {})
//   POST /api/settings  { ... }   → admin, saves the settings JSON
//
// Storage: Shopify `charme_override` metaobject (handle `app-settings`, an
// app-owned record holding a `data` JSON blob) when configured; else KV.
import { json, bad, makeId, requireAdmin, storeImage } from './_lib.js'
import { TYPES, shopifyConfigured, saveRecord, getRecord, storeImageToFiles } from './_shopify-store.js'
import { DEFAULT_CHARM_PRICING_GROUPS } from '../../src/lib/charmPricing.js'
import { useStagingSnapshot } from './_staging-snapshot.js'
import stagingTaxonomy from './_staging-charm-taxonomy.js'
import stagingPatchTaxonomy from './_staging-patch-taxonomy.js'
import stagingPricingGroups from './_staging-pricing-groups.js'

const SETTINGS_HANDLE = 'app-settings'
const KV_KEY = 'settings:app'

const cors = {
  'cache-control': 'no-store',
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'authorization,content-type',
}
export const onRequestOptions = () => new Response(null, { headers: cors })

/** Strip storage-internal keys before returning to the client. */
function clean(rec) {
  if (!rec || typeof rec !== 'object') return {}
  const { _gid, _handle, ...rest } = rec
  return rest
}

export async function persistCrossSellImages(crossSell, uploadImage) {
  if (!crossSell || !Array.isArray(crossSell.options)) return crossSell
  const options = await Promise.all(crossSell.options.map(async (option, index) => {
    if (!option || typeof option.image !== 'string' || !option.image.startsWith('data:')) return option
    if (!/^data:image\//i.test(option.image)) throw new Error('popup photo must be an image')
    const image = await uploadImage(option.image, option, index)
    if (!image) throw new Error('popup photo upload returned no URL')
    return { ...option, image }
  }))
  return { ...crossSell, options }
}

async function storeCrossSellImage(env, dataUrl, option, index) {
  const key = makeId('cross-sell', option.label || option.productId || `option-${index + 1}`)
  if (shopifyConfigured(env)) {
    const { url } = await storeImageToFiles(env, dataUrl, {
      filename: `${key}.png`,
      alt: option.label || 'Customizer popup product',
    })
    return url
  }
  if (env.IMAGES) {
    await storeImage(env, key, dataUrl)
    return `/api/image/${key}`
  }
  throw new Error('no image storage configured')
}

export async function onRequestGet({ request, env }) {
  try {
    let rec = {}
    if (shopifyConfigured(env)) {
      rec = clean(await getRecord(env, TYPES.override, SETTINGS_HANDLE)) || {}
    } else if (env.IMAGES) {
      const raw = await env.IMAGES.get(KV_KEY)
      rec = raw ? JSON.parse(raw) : {}
    }
    if (useStagingSnapshot(request, env)) {
      // Keep the merchant's charm ordering in the isolated preview; preserve all
      // other staging settings and fall back if the live settings are offline.
      let taxonomy = stagingTaxonomy
      let patchTaxonomy = stagingPatchTaxonomy
      let charmPricingGroups = stagingPricingGroups
      try {
        const response = await fetch('https://design.thecharmeedit.com/api/settings', { signal: AbortSignal.timeout(5000) })
        if (response.ok) {
          const live = await response.json()
          if (Array.isArray(live?.taxonomy?.categoryOrder) && live.taxonomy.subOrder && live.taxonomy.charmOrder) taxonomy = live.taxonomy
          if (Array.isArray(live?.patchTaxonomy?.categoryOrder) && live.patchTaxonomy.subOrder && live.patchTaxonomy.patchOrder) patchTaxonomy = live.patchTaxonomy
          if (Array.isArray(live?.charmPricingGroups)) charmPricingGroups = live.charmPricingGroups
        }
      } catch (error) {
        console.warn('[Charmé staging] charm order refresh failed', error.message)
      }
      rec = { ...rec, taxonomy, patchTaxonomy, charmPricingGroups }
    }
    return json(rec, { headers: cors })
  } catch (error) {
    console.warn('[Charmé] settings read failed', error.message)
    return json({ error: 'Could not load the merchant settings' }, { status: 502, headers: cors })
  }
}

export async function onRequestPost({ request, env }) {
  if (!(await requireAdmin(request, env))) return bad('unauthorized', 401)
  const body = (await request.json().catch(() => ({}))) || {}
  // Merge only the known top-level keys that were actually provided onto the
  // existing settings, so a partial save (e.g. the Discount tab) never wipes
  // another tab's data (e.g. the taxonomy order).
  const KNOWN = ['crossSellHint', 'crossSell', 'cartBanner', 'discounts', 'taxonomy', 'patchTaxonomy', 'designDrafts', 'charmPricingGroups', 'variantSelector']
  const patch = {}
  for (const k of KNOWN) if (k in body) patch[k] = body[k]
  if ('crossSell' in patch) {
    try {
      patch.crossSell = await persistCrossSellImages(
        patch.crossSell,
        (dataUrl, option, index) => storeCrossSellImage(env, dataUrl, option, index),
      )
    } catch (error) {
      return bad(`could not upload popup photo: ${error.message}`, 400)
    }
  }

  const DEFAULTS = {
    crossSellHint: '',
    crossSell: {},
    cartBanner: { enabled: true, text: '10% off ending soon: Summer10' },
    discounts: { rules: [], codes: [], bundles: [] },
    taxonomy: { categoryOrder: [], subOrder: {}, charmOrder: {} },
    patchTaxonomy: { categoryOrder: [], subOrder: {}, patchOrder: {} },
    designDrafts: { enabled: false },
    charmPricingGroups: DEFAULT_CHARM_PRICING_GROUPS,
    variantSelector: { enabled: true, style: {}, tree: [] },
  }

  if (shopifyConfigured(env)) {
    const existing = clean(await getRecord(env, TYPES.override, SETTINGS_HANDLE)) || {}
    const settings = { ...DEFAULTS, ...existing, ...patch }
    await saveRecord(env, TYPES.override, SETTINGS_HANDLE, { scope: 'settings', ...settings })
    return json({ ok: true, settings }, { headers: cors })
  }
  if (env.IMAGES) {
    let existing = {}
    try { const raw = await env.IMAGES.get(KV_KEY); existing = raw ? JSON.parse(raw) : {} } catch { /* ignore */ }
    const settings = { ...DEFAULTS, ...existing, ...patch }
    await env.IMAGES.put(KV_KEY, JSON.stringify(settings))
    return json({ ok: true, settings }, { headers: cors })
  }
  return bad('no storage configured', 500)
}

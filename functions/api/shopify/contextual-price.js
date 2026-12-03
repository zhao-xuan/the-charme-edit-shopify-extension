import { bad, json, shopifyAdmin } from '../_lib.js'
import { stagingSinglePrice, useStagingSnapshot } from '../_staging-snapshot.js'
import { cacheProductionResult, useProductionCache } from '../_production-cache.js'

const QUERY = `
  query ContextualVariantPrice($id: ID!, $country: CountryCode!) {
    shop { currencyCode }
    productVariant(id: $id) {
      price
      contextualPricing(context: { country: $country }) {
        price { amount currencyCode }
      }
    }
  }
`

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url)
  const variantId = String(url.searchParams.get('variant') || '')
  const country = String(url.searchParams.get('country') || '').toUpperCase()
  if (!/^\d{8,20}$/.test(variantId) || !/^[A-Z]{2}$/.test(country)) {
    return bad('variant and country are required')
  }

  if (useStagingSnapshot(request, env)) {
    try {
      const quote = await stagingSinglePrice(env, country, variantId)
      return json({ ...quote, source: 'staging-price-cache' })
    } catch (error) { console.error('[Charmé] staging price snapshot failed', error.message); return bad('Staging prices unavailable', 503) }
  }

  try {
    const load = async () => {
    const data = await shopifyAdmin(env, QUERY, {
      id: `gid://shopify/ProductVariant/${variantId}`,
      country,
    })
    const price = data.productVariant?.contextualPricing?.price
    const amount = Number(price?.amount)
    if (!(amount > 0) || !price?.currencyCode) return null
    return { amount, currency: price.currencyCode, baseAmount: Number(data.productVariant.price), baseCurrency: data.shop.currencyCode }
    }
    const quote = useProductionCache(request, env)
      ? await cacheProductionResult(env, `single-price:${country}`, variantId, load, { shouldCache: Boolean })
      : await load()
    if (!quote) return bad('No contextual price found', 404)
    return json(quote)
  } catch (error) {
    console.error('[Charmé] contextual price lookup failed', error)
    return bad('Could not load contextual price', 502)
  }
}

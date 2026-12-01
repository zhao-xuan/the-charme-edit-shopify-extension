import { charmChargeLines } from './charmPricing.js'
const validVariantId = (value) => /^\d{8,20}$/.test(String(value || ''))

// This is only an eligibility check. Shopify's cart must still validate the
// variants, stock, market prices and discounts before the customer pays.
export function canUseShopifyCartFallback({ cartBridge, catalogConfirmed, settingsConfirmed, product, caseId, gelId, placed, pricingGroups, variantMap = {}, baseVariants = {} }) {
  if (!cartBridge || !catalogConfirmed || !settingsConfirmed || !product?.id || !Array.isArray(placed)) return false
  const products = { ...baseVariants, ...(variantMap.products || {}) }
  const base = products[`${product.id}:${gelId || caseId}`] || products[`${product.id}:${caseId}`] || products[product.id] || product.shopifyVariantId
  if (!validVariantId(base)) return false
  return charmChargeLines(placed, pricingGroups).every((line) => {
    const id = line.kind === 'group'
      ? variantMap.charmPricingGroups?.[line.rule.id] || line.rule.shopifyVariantId
      : variantMap.charms?.[line.items[0]?.charmId || line.items[0]?.id] || line.items[0]?.shopifyVariantId
    return validVariantId(id)
  })
}

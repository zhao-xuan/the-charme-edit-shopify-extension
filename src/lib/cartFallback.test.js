import test from 'node:test'
import assert from 'node:assert/strict'
import { canUseShopifyCartFallback } from './cartFallback.js'

const base = { cartBridge: true, catalogConfirmed: true, settingsConfirmed: true, product: { id: 'case', shopifyVariantId: '57172232536442' }, placed: [{ id: 'one', shopifyVariantId: '55868867969402' }], pricingGroups: [] }

test('mapped cart can proceed without a separate price quote', () => {
  assert.equal(canUseShopifyCartFallback(base), true)
})
test('unverified data, non-cart handlers and unmapped products fail closed', () => {
  for (const patch of [{ cartBridge: false }, { catalogConfirmed: false }, { settingsConfirmed: false }, { product: { id: 'missing' } }, { product: { id: 'case', shopifyVariantId: 'gid://shopify/ProductVariant/57172232536442' } }, { placed: [{ id: 'unmapped' }] }]) {
    assert.equal(canUseShopifyCartFallback({ ...base, ...patch }), false)
  }
})
test('grouped charms require the actual group variant', () => {
  const group = { id: 'stones', collection: 'Stones', quantity: 3, price: 2, enabled: true }
  const data = { ...base, placed: [{ id: 'one', collection: 'Stones', shopifyVariantId: '55868867969402' }], pricingGroups: [group] }
  assert.equal(canUseShopifyCartFallback(data), false)
  assert.equal(canUseShopifyCartFallback({ ...data, variantMap: { charmPricingGroups: { stones: '56450822701434' } } }), true)
})

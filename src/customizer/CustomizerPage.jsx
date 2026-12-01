import PriceText from '../components/PriceText'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, App, Modal, Segmented, Select, Input } from 'antd'
import {
  ZoomInOutlined,
  ZoomOutOutlined,
  UndoOutlined,
  WarningFilled,
  CloseOutlined,
  DeleteOutlined,
  InfoCircleOutlined,
  ExpandOutlined,
  CompressOutlined,
  DownOutlined,
  UpOutlined,
  SaveOutlined,
  FolderOpenOutlined,
} from '@ant-design/icons'
import ProductStage from '../components/ProductStage'
import ProductPicker from '../components/ProductPicker'
import CharmTray from '../components/CharmTray'
import PriceBar from '../components/PriceBar'
import SummaryModal from '../components/SummaryModal'
import { productGroups, findProduct, hasCaseImage, productsByAvailability } from '../data/products'
import { trayGroups, MIN_CHARMS, REC_MIN, REC_MAX, TOTE_MIN_PATCHES, itemById, isTextCollection } from '../lib/catalog'
import { charmSizeFromArtwork } from '../lib/charmAspect.js'
import {
  validateLayout,
  findScatterSpot,
  findFirstTextSpot,
  nextTextCharmSpot,
  alignToNearestTextCharm,
  charmFootprint,
  clampCenter,
  adaptLayoutToProduct,
} from '../lib/geometry'
import { onMaskReady } from '../lib/charmMask'
import { resolveAsset } from '../lib/assets'
import { settings, loadSettings, onSettingsChange, hasLoadedSettings } from '../lib/settings'
import { crossSellTitle } from '../lib/crossSellTitle'
import { charmChargeLines } from '../lib/charmPricing'
import { activeCurrency, designPriceEstimate, formatMoney, formatPresentmentMoney } from '../lib/money'
import {
  asShopifyVariantId,
  chargeLineVariantId,
  decorationVariantId,
  decorationPriceRequestKey,
  fetchContextualVariantPrices,
  productVariantId,
  hasUnavailablePrices,
  refreshPlacedLetterPrice,
} from '../lib/marketPrices'
import { API_BASE } from '../lib/apiBase'
import { loadRemoteCatalog, onRemoteCatalogChange, remoteCatalog, remoteCatalogFailed, remoteCatalogHasSnapshot } from '../lib/remoteCatalog'
import { canUseShopifyCartFallback } from '../lib/cartFallback'
import { currentLang, t, tn } from '../lib/i18n'
import { observeMediaQuery } from '../lib/mediaQuery'
import { defaultMobileTrayPercent, defaultPreviewZoom } from '../lib/mobilePreview'
import { fetchContextualPrice, marketEstimateContext } from '../lib/contextualPrice'
import { showToteInPicker } from '../lib/previewFlags'
import { createCustomizerAnalytics } from '../lib/customizerAnalytics'
import { setAnalyticsLink } from '../lib/analyticsLink'
import { readTrackingContext } from '../lib/trackingContext'
import BASE_PRODUCT_VARIANTS from '../../shopify/widget/variantmap-products.generated.json'
import {
  clearRecoveryDraft,
  deleteDesignDraft,
  designSnapshot,
  listDesignDrafts,
  loadKindDesign,
  loadPhoneModel,
  loadRecoveryDraft,
  loadToteDesign,
  saveDraft,
  saveKindDesign,
  savePhoneModel,
  saveRecoveryDraft,
  saveToteDesign,
  serializeCharms,
} from '../lib/designDrafts'

function useMedia(query) {
  const [match, setMatch] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(query).matches,
  )
  useEffect(() => {
    const m = window.matchMedia(query)
    const fn = (e) => setMatch(e.matches)
    const stop = observeMediaQuery(m, fn)
    setMatch(m.matches)
    return stop
  }, [query])
  return match
}

const uid = () =>
  (typeof globalThis.crypto?.randomUUID === 'function' && globalThis.crypto.randomUUID()) ||
  `c${Date.now()}${Math.random().toString(16).slice(2)}`

// Rebuild placed-charm instances from a serialized snapshot (designSnapshot's
// `charms`), re-resolving each against the live catalogue. Shared by full
// layout restores and the tote front/back autosave restore.
function reviveCharms(charms) {
  return (charms || []).map((it) => {
    const catalogCharm = itemById(it.charmId)
    const size = {
      widthMm: it.wMm || catalogCharm?.widthMm,
      heightMm: it.hMm || catalogCharm?.heightMm,
    }
    const restoredSize = catalogCharm?.kind === 'phone'
      ? charmSizeFromArtwork(size, catalogCharm.pxW, catalogCharm.pxH)
      : size
    return {
      uid: uid(),
      charmId: it.charmId || 'demo',
      shopifyVariantId: catalogCharm?.shopifyVariantId || it.shopifyVariantId,
      type: catalogCharm?.type || it.type || 2,
      category: catalogCharm?.category || it.category || 'gold',
      collection: catalogCharm?.collection || it.collection || '',
      name: catalogCharm?.name || it.name || 'demo',
      src: resolveAsset(catalogCharm?.src || it.src),
      price: catalogCharm?.price ?? it.price ?? 0,
      bundle: !!catalogCharm?.bundle,
      bundleMax: catalogCharm?.bundleMax,
      baseWmm: restoredSize.widthMm,
      baseHmm: restoredSize.heightMm,
      minScale: catalogCharm?.minScale ?? 0.05,
      maxScale: catalogCharm?.maxScale ?? 20,
      scale: it.scale || 1,
      rot: it.rot || 0,
      cxMm: it.cxMm,
      cyMm: it.cyMm,
      toteSide: it.toteSide,
      groupId: it.groupId,
      groupLabel: it.groupLabel,
    }
  })
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))

function crossSellImage(option, groups) {
  const group = groups.find((item) => item.key === option.group)
  const fallbackId = option.group === 'apple' ? 'iphone-16-pro-max' : group?.products?.[0]?.id
  const product = findProduct(option.productId || fallbackId)
  const blank = product?.blankImage || {}
  return resolveAsset(option.image || blank.white || blank.default || blank.natural || blank.black || null)
}

const MOBILE_SPLITTER_GUIDE_KEY = 'charme.mobileSplitterGuide.v1'
const MARKET_PRICE_CACHE = new Map()
const MARKET_PRICE_CACHE_MS = 60000
const EMPTY_VARIANT_MAP = {}

function useShopifyMarketPricing() {
  if (typeof window === 'undefined') return false
  const config = window.CharmeConfig || {}
  const params = new URLSearchParams(window.location.search)
  return (
    params.get('cart_bridge') === '1' ||
    config.orderMode === 'cart' ||
    (window.location.hostname.endsWith('charme-customizer.pages.dev') && /^\/editor\/?$/.test(window.location.pathname))
  )
}

// Shopify decides the presentment currency from the country. A link/cart
// currency that disagrees (e.g. a stale USD cart cookie with a GB country) is
// replaced by the currency Shopify actually returned, instead of failing forever.
const RESOLVED_MARKET_CURRENCY = new Map()

function shopifyMarketContext() {
  if (typeof window === 'undefined') return { country: 'GB', currency: 'GBP' }
  const params = new URLSearchParams(window.location.search)
  const config = window.CharmeConfig || {}
  const country = String(params.get('country') || config.country || window.Shopify?.country || 'GB').toUpperCase()
  return {
    country,
    currency: RESOLVED_MARKET_CURRENCY.get(country) ||
      String(params.get('currency') || config.currency?.active || window.Shopify?.currency?.active || 'GBP').toUpperCase(),
  }
}

function hasSeenMobileSplitterGuide() {
  if (typeof window === 'undefined') return true
  try {
    return window.localStorage.getItem(MOBILE_SPLITTER_GUIDE_KEY) === '1'
  } catch {
    return false
  }
}

// Built-in phone categories have hand-tuned swatch gradients in styles.css; any
// custom merchant category gets a stable generated hue so its tab still shows a
// coloured dot rather than the neutral fallback.
const BUILTIN_CAT_KEYS = new Set(['gold', 'silver', 'colourful', 'unique'])
function catDotStyle(key) {
  if (BUILTIN_CAT_KEYS.has(key)) return undefined
  let h = 0
  for (let i = 0; i < String(key).length; i++) h = (h * 31 + key.charCodeAt(i)) % 360
  return {
    background: `radial-gradient(circle at 34% 28%, hsl(${h} 70% 82%) 0%, hsl(${h} 55% 62%) 55%, hsl(${h} 45% 45%) 100%)`,
  }
}

/**
 * Fold the chosen case colour + gel colour into a single render-ready colour
 * object (shape unchanged from the old single-finish model, so the stage,
 * canvas and export code keep working). The case colour drives the visible
 * shell + photo lookup; the gel colour adds the glitter sparkle when chosen and
 * is recorded on the order. Totes have a single colourway and no gel.
 */
function deriveColor(product, caseColourId, gelColourId) {
  const caseList = product.caseColours || product.colors
  const gels = product.gelColours
  const gel = gels ? gels.find((g) => g.id === gelColourId) || gels[0] : null
  // Models without an independent case-colour choice use the gel colour to pick
  // a matching bare shell. The gel remains order metadata but is never drawn in
  // the editor: preview and proof both stay on the Without gel source.
  const effectiveCaseId =
    (product.gelRender || product.linkedFinish) && gel
      ? (gel.id === 'black' ? 'black' : 'white')
      : caseColourId
  const base = caseList.find((c) => c.id === effectiveCaseId) || caseList[0]
  return {
    id: base.id,
    label: gel ? `${base.label} case · ${gel.label} gel` : base.label,
    shell: base.shell,
    edge: base.edge,
    glitter: !!base.glitter,
    caseId: base.id,
    caseLabel: base.label,
    gelId: gel ? gel.id : null,
    gelLabel: gel ? gel.label : null,
    gelSrc: null,
    imageSrc: null,
  }
}

export default function CustomizerPage({
  onPlaceOrder,
  onGoToCart,
  initialGroupKey,
  initialProductId,
  initialLayout,
  initialCaseColourId,
  initialGelColourId,
  initialCasePresentmentPrice: initialCasePrice,
}) {
  const { message, modal } = App.useApp()
  const isMobile = useMedia('(max-width: 760px)')
  const analyticsRef = useRef(null)
  if (!analyticsRef.current) {
    const tracking = typeof window === 'undefined'
      ? null
      : readTrackingContext(window.location.search, window.Shopify?.customerPrivacy)
    const shop = typeof window === 'undefined'
      ? ''
      : window.Shopify?.shop || window.CharmeConfig?.shop || new URLSearchParams(window.location.search).get('shop') || ''
    analyticsRef.current = createCustomizerAnalytics(tracking ? {
      consent: tracking,
      attribution: tracking.attribution,
      identifiers: tracking.identifiers,
      shop,
    } : {})
  }
  const analytics = analyticsRef.current
  useEffect(() => {
    const url = new URL(window.location.href)
    let changed = false
    for (const key of ['ga', 'fbp', 'fbc']) {
      if (url.searchParams.has(key)) {
        url.searchParams.delete(key)
        changed = true
      }
    }
    if (changed) window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
  }, [])
  const useMarketPrices = useShopifyMarketPricing()
  const [, setResolvedMarketCurrency] = useState('')
  const adoptMarketCurrency = useCallback((country, requested, actual) => {
    if (!/^[A-Z]{3}$/.test(actual || '') || actual === requested) return false
    if (RESOLVED_MARKET_CURRENCY.get(country) === actual) return true
    console.warn('charme_market_currency_corrected', { country, requested, actual })
    RESOLVED_MARKET_CURRENCY.set(country, actual)
    setResolvedMarketCurrency(`${country}:${actual}`)
    return true
  }, [])
  const marketContext = shopifyMarketContext()
  const marketContextKey = `${marketContext.country}:${marketContext.currency}`
  const marketVariantMap = typeof window !== 'undefined' ? window.CharmeConfig?.variantMap || EMPTY_VARIANT_MAP : EMPTY_VARIANT_MAP
  // Lazy catalogue accessor (built after the remote catalogue loads — see
  // products.js). Stable memoised array, safe to read every render.
  // Tote products stay available in Admin/storage, but are hidden from the
  // customer picker until the merchant is ready to sell them.
  const PRODUCT_GROUPS = productGroups().filter((group) => group.key !== 'tote' || showToteInPicker())
  // Merchant settings (cross-sell prompt + discounts), loaded at startup.
  const appSettings = settings()
  const showDesignDrafts = appSettings.designDrafts?.enabled === true

  // Optional starting model/category (set per placement by the Shopify section,
  // so the same widget can open on a different product on each product page). A
  // valid model wins and drives its own category; otherwise fall back to the
  // chosen category, then the default.
  const initialProduct = initialProductId && findProduct(initialProductId)
  const startProduct = (hasCaseImage(initialProduct) && initialProductId) || null
  const startGroup =
    (startProduct &&
      PRODUCT_GROUPS.find((g) => g.products.some((p) => p.id === startProduct))?.key) ||
    (initialGroupKey && PRODUCT_GROUPS.some((group) => group.key === initialGroupKey) ? initialGroupKey : null) ||
    'apple'
  const resolvedProduct =
    startProduct ||
    // Default to the iPhone 16 Pro Max when the Apple group is active (rather than
    // the group's first entry, which is an old model).
    (startGroup === 'apple' && hasCaseImage(findProduct('iphone-16-pro-max')) ? 'iphone-16-pro-max' : null) ||
    (PRODUCT_GROUPS.find((g) => g.key === startGroup) || PRODUCT_GROUPS[0]).products.find((item) => hasCaseImage(item))?.id ||
    PRODUCT_GROUPS.flatMap((group) => group.products).find((item) => hasCaseImage(item))?.id ||
    'iphone-17-pro'

  const [groupKey, setGroupKey] = useState(startGroup)
  const [productId, setProductId] = useState(resolvedProduct)
  const [caseQuote, setCaseQuote] = useState(null)
  const [draftsReady, setDraftsReady] = useState(false)
  const [priceLookupFailed, setPriceLookupFailed] = useState(false)
  const [priceRefresh, setPriceRefresh] = useState(0)
  const [priceHelpDismissed, setPriceHelpDismissed] = useState(false)
  const [liveProductPrices, setLiveProductPrices] = useState({})
  const [decorationMarketQuotes, setDecorationMarketQuotes] = useState({ contextKey: '', prices: {} })
  const [decorationMarketStatus, setDecorationMarketStatus] = useState({ contextKey: '', status: 'idle' })
  const priceCacheRef = useRef(new Map())
  // The Shopify product page's variant selection (iPhone model + case/gel colour)
  // seeds the opening finish so the customizer matches what the customer picked.
  const [caseColourId, setCaseColourId] = useState(
    () => (initialCaseColourId === 'black' || initialCaseColourId === 'white' ? initialCaseColourId : 'white'),
  )
  const [gelColourId, setGelColourId] = useState(
    () => (['glitter', 'white', 'black'].includes(initialGelColourId) ? initialGelColourId : 'glitter'),
  )
  const [placed, setPlaced] = useState([])
  const [catalogVersion, setCatalogVersion] = useState(0)
  useEffect(() => {
    const unsubscribe = onRemoteCatalogChange(() => setCatalogVersion((version) => version + 1))
    const unsubscribeSettings = onSettingsChange(() => setCatalogVersion((version) => version + 1))
    let refreshing = false
    let stopped = false
    const refresh = async () => {
      if (stopped || refreshing || document.visibilityState === 'hidden') return
      refreshing = true
      try {
        await Promise.all([
          loadRemoteCatalog({ fresh: false, preserveOnFailure: true }),
          loadSettings(),
        ])
      } finally {
        refreshing = false
      }
    }
    const timer = setInterval(refresh, 30_000)
    window.addEventListener('focus', refresh)
    window.addEventListener('pageshow', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      stopped = true
      unsubscribe()
      unsubscribeSettings()
      clearInterval(timer)
      window.removeEventListener('focus', refresh)
      window.removeEventListener('pageshow', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [])
  const [draftsOpen, setDraftsOpen] = useState(false)
  const [draftName, setDraftName] = useState('')
  const [namedDrafts, setNamedDrafts] = useState([])
  const [selectedUid, setSelectedUid] = useState(null)
  // "Type a word" groups. Each placed letter/number that belongs to a typed word
  // carries a `groupId`; `wordGroups` holds the metadata { id, label, broken }.
  // A non-broken group drags as ONE unit and shows a tag by the type-a-word box;
  // once the customer confirms they want to fine-tune it, `broken` flips true so
  // its letters become individually draggable and its tag disappears.
  const [wordGroups, setWordGroups] = useState([])
  const [selectedGroupId, setSelectedGroupId] = useState(null)
  // Group id whose "Are you sure?" break-apart confirmation panel is showing.
  const [confirmGroupId, setConfirmGroupId] = useState(null)
  const [zoom, setZoom] = useState(() => defaultPreviewZoom(isMobile, findProduct(resolvedProduct)?.kind))
  const zoomAdjusted = useRef(false)
  // Desktop: enlarge the charm selector (wider tray + bigger cards) and back.
  const [trayExpanded, setTrayExpanded] = useState(false)

  // Tote two-sided design: 'front' | 'back'. The stash holds the other side's
  // placed charms so switching is lossless (refs, not state, to avoid extra renders).
  const [toteSide, setToteSide] = useState('front')
  const toteSideStash = useRef({ front: [], back: [] })

  const [summaryOpen, setSummaryOpen] = useState(false)
  // Cross-sell popup shown after a product is added to the cart.
  const [crossSellOpen, setCrossSellOpen] = useState(false)
  const [isSecondProduct, setIsSecondProduct] = useState(false)
  // Set true when the customer taps the order button while charms still overlap
  // or sit outside the craftable area — surfaces a prominent fix-it message next
  // to the case (desktop) and emphasises the Step 2 overlay warning (mobile).
  const [showOverlapWarning, setShowOverlapWarning] = useState(false)
  // Bumped on each blocked order attempt so the mobile overlay warning replays
  // its attention pulse even when the problem count is unchanged.
  const [warnPulse, setWarnPulse] = useState(0)

  // Mobile Step 2 overlay starts expanded so first-time customers read the
  // guidance, then auto-collapses to just the title after a few seconds. Tapping
  // the title toggles it back open.
  const [step2Open, setStep2Open] = useState(true)
  useEffect(() => {
    const timer = setTimeout(() => setStep2Open(false), 5000)
    return () => clearTimeout(timer)
  }, [])

  // Mobile only: the charm tray's share of the screen (% of the shell height).
  // A draggable splitter between the preview and the tray lets the customer
  // trade preview space for browsing space and back. Show complete charm rows
  // by default while giving the product more space.
  const [trayPct, setTrayPct] = useState(() => defaultMobileTrayPercent(findProduct(resolvedProduct)?.kind))
  const trayAdjusted = useRef(false)
  const mobileShellRef = useRef(null)
  const splitDrag = useRef(null)
  const [mobileSplitterGuideOpen, setMobileSplitterGuideOpen] = useState(false)
  const dismissMobileSplitterGuide = useCallback(() => {
    setMobileSplitterGuideOpen(false)
    try {
      window.localStorage.setItem(MOBILE_SPLITTER_GUIDE_KEY, '1')
    } catch {
      // Storage can be unavailable in private browsing; dismissal still works.
    }
  }, [])

  // Desktop only: the charm tray column width (px). A draggable divider on its
  // left edge lets the customer widen the tray (more, smaller charm cards per
  // row) or reclaim the space for the preview.
  const [trayWidth, setTrayWidth] = useState(384)
  const studioRef = useRef(null)
  const trayRef = useRef(null)
  const trayDrag = useRef(null)
  // On a too-narrow DESKTOP window the 3-column layout can push the charm tray
  // off-screen. Detect that and surface a top-right "widen the window" hint.
  const [trayClipped, setTrayClipped] = useState(false)
  useEffect(() => {
    if (isMobile) {
      setTrayClipped(false)
      return
    }
    const check = () => {
      const studio = studioRef.current
      const el = trayRef.current
      if (!studio || !el) return
      // Clipped when the 3-column grid overflows its own box (fixed side + tray
      // columns can't fit) or the tray has been squeezed below a usable width.
      const overflow = studio.scrollWidth > studio.clientWidth + 2
      setTrayClipped(overflow || el.getBoundingClientRect().width < 240)
    }
    check()
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(check) : null
    if (ro && studioRef.current) ro.observe(studioRef.current)
    window.addEventListener('resize', check)
    return () => {
      if (ro) ro.disconnect()
      window.removeEventListener('resize', check)
    }
  }, [isMobile, trayWidth, trayExpanded])

  const stageApi = useRef(null)

  const catalogProduct = findProduct(productId)
  const livePresentmentCasePrice = caseQuote?.productId === productId &&
    caseQuote?.caseId === caseColourId &&
    caseQuote?.gelId === gelColourId &&
    caseQuote?.contextKey === marketContextKey
    ? caseQuote.amount
    : null
  const presentmentCasePrice = livePresentmentCasePrice
  const product = useMemo(
    () => presentmentCasePrice
      ? { ...catalogProduct, presentmentPrice: presentmentCasePrice }
      : catalogProduct,
    [catalogProduct, presentmentCasePrice],
  )
  useEffect(() => {
    if (!zoomAdjusted.current) setZoom(defaultPreviewZoom(isMobile, product.kind))
    if (isMobile && !trayAdjusted.current) setTrayPct(defaultMobileTrayPercent(product.kind))
  }, [isMobile, product.kind])
  const color = useMemo(
    () => deriveColor(product, caseColourId, gelColourId),
    [product, caseColourId, gelColourId],
  )
  const geometryProduct = useMemo(() => {
    const obstacles = product.printable.obstaclesByCaseColour?.[caseColourId]
    if (!obstacles) return product
    return {
      ...product,
      printable: { ...product.printable, obstacles },
    }
  }, [product, caseColourId])

  useEffect(() => {
    analytics.start({
      productId: product.id,
      productName: product.name,
      productKind: product.kind,
      finish: [caseColourId, gelColourId].filter(Boolean).join(' / '),
    })
    setAnalyticsLink(analytics.link())
    return () => {
      setAnalyticsLink(null)
      analytics.stop()
    }
  }, [analytics]) // The tracker owns one session for this mounted customizer.

  useEffect(() => {
    analytics.updateContext({
      productId: product.id,
      productName: product.name,
      productKind: product.kind,
      finish: [caseColourId, gelColourId].filter(Boolean).join(' / '),
      finalDecorationCount: placed.length,
    })
  }, [analytics, product.id, product.name, product.kind, caseColourId, gelColourId, placed.length])

  useEffect(() => {
    if (typeof window === 'undefined' || !draftsReady) return
    if (!catalogProduct) {
      setCaseQuote(null)
      setPriceLookupFailed(false)
      return
    }
    const cfg = window.CharmeConfig || {}
    const variantId = productVariantId(
      catalogProduct,
      color.caseId || color.id,
      color.gelId,
      cfg.variantMap,
      BASE_PRODUCT_VARIANTS,
    )
    if (!variantId) {
      console.warn('charme_product_variant_missing', { product: catalogProduct.id, caseId: color.caseId, gelId: color.gelId })
      setCaseQuote(null)
      setPriceLookupFailed(true)
      return
    }
    const { country, currency: expectedCurrency } = shopifyMarketContext()
    const apiBase = API_BASE || window.location.origin
    const cacheKey = `${variantId}:${country}:${expectedCurrency}`
    const applyPrice = (price) => {
      if (String(price.currency || '').toUpperCase() !== expectedCurrency) {
        if (adoptMarketCurrency(country, expectedCurrency, String(price.currency || '').toUpperCase())) return
        throw new Error('contextual_price_currency_mismatch')
      }
      const currency = marketEstimateContext(price, {
        ...(window.Shopify?.currency || cfg.shopifyCurrency || {}),
        active: expectedCurrency,
      })
      if (!currency) throw new Error('contextual_price_invalid')
      window.CharmeConfig = { ...cfg, currency }
      setCaseQuote({
        productId,
        caseId: caseColourId,
        gelId: gelColourId,
        contextKey: marketContextKey,
        amount: Number(price.amount),
      })
      setPriceLookupFailed(false)
    }
    const cached = priceCacheRef.current.get(cacheKey)
    if (cached && cached.expires > Date.now()) {
      applyPrice(cached.price)
      return
    }
    setPriceLookupFailed(false)
    const controller = new AbortController()
    ;(async () => {
      try {
        const endpoint = new URL('/api/shopify/contextual-price', apiBase)
        endpoint.searchParams.set('variant', variantId)
        endpoint.searchParams.set('country', country)
        const price = await fetchContextualPrice(endpoint, { signal: controller.signal })
        if (!controller.signal.aborted) {
          priceCacheRef.current.set(cacheKey, { price, expires: Date.now() + MARKET_PRICE_CACHE_MS })
          applyPrice(price)
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          console.warn('charme_contextual_price_failed', { variant: variantId, country, attempts: 2, reason: error.message })
          setCaseQuote(null)
          setPriceLookupFailed(true)
        }
      }
    })()
    return () => controller.abort()
  }, [draftsReady, catalogProduct, productId, caseColourId, gelColourId, color.caseId, color.id, color.gelId, marketContextKey, priceRefresh])

  // Load every visible model's real Shopify price in one request so the desktop
  // dropdown never falls back to stale metaobject base prices.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const cfg = window.CharmeConfig || {}
    const { country, currency } = shopifyMarketContext()
    if (!/^[A-Z]{2}$/.test(country)) return

    const entries = PRODUCT_GROUPS.flatMap((group) => group.products)
      .map((candidate) => [candidate.id, productVariantId(candidate, caseColourId, candidate.gelColours ? gelColourId : candidate.colors?.[0]?.id, cfg.variantMap, BASE_PRODUCT_VARIANTS)])
      .filter(([, id]) => id)
    setLiveProductPrices({})
    const controller = new AbortController()
    ;(async () => {
      try {
        const quotes = await fetchContextualVariantPrices({
          apiBase: API_BASE || window.location.origin,
          country,
          currency,
          variantIds: entries.map(([, id]) => id),
          signal: controller.signal,
        })
        if (!controller.signal.aborted) {
          setLiveProductPrices(Object.fromEntries(entries
            .filter(([, id]) => quotes[id] != null)
            .map(([id, variant]) => [id, quotes[variant]])))
        }
      } catch (error) {
        if (!controller.signal.aborted && !adoptMarketCurrency(country, currency, error.actualCurrency)) {
          console.warn('charme_product_prices_failed', { country, currency, reason: error.message })
        }
      }
    })()
    return () => controller.abort()
  }, [caseColourId, gelColourId, marketContextKey, priceRefresh])

  // Apply a full saved arrangement (product + case/gel finish + placed charms).
  // Shared by the dev/QA seed hook and the production preset auto-loader. `opts`
  // lets the caller override the target phone / finish (e.g. the customer's chosen
  // model on the Shopify page); charms are re-fitted to that phone when it differs
  // from the one the design was authored on.
  const applyLayout = useCallback((layout = {}, opts = {}) => {
    const wantPid = opts.productId && findProduct(opts.productId) ? opts.productId : layout.productId
    if (wantPid) setProductId(wantPid)
    const caseId = opts.caseColourId || layout.caseColourId
    const gelId = opts.gelColourId || layout.gelColourId
    if (caseId) setCaseColourId(caseId)
    if (gelId) setGelColourId(gelId)
    const fromP = findProduct(layout.productId)
    const toP = findProduct(wantPid)
    const isToteLayout = toP?.kind === 'tote'
    const serializedCharms = layout.charms || []
    const frontSerialized = layout.front || (isToteLayout ? serializedCharms.filter((charm) => charm.toteSide !== 'back') : null)
    const backSerialized = layout.back || (isToteLayout ? serializedCharms.filter((charm) => charm.toteSide === 'back') : null)
    let placed = reviveCharms(isToteLayout ? frontSerialized : serializedCharms)
    if (fromP && toP && fromP !== toP && fromP.kind === 'phone' && toP.kind === 'phone') {
      placed = adaptLayoutToProduct(placed, fromP, toP)
    }
    if (isToteLayout) {
      toteSideStash.current = { front: placed, back: reviveCharms(backSerialized) }
      setToteSide('front')
    }
    setPlaced(placed)
    setWordGroups(layout.wordGroups || [])
    setSelectedUid(null)
  }, [])

  const snapshot = useCallback(() => designSnapshot({
    productId,
    caseColourId,
    gelColourId,
    placed,
    wordGroups,
  }), [productId, caseColourId, gelColourId, placed, wordGroups])
  const [recoverySaveState, setRecoverySaveState] = useState(null)
  const recoverySaveStarted = useRef(false)
  const recoverySaveStatusTimer = useRef(null)

  const hasExplicitStartSelection = Boolean(initialProductId || initialCaseColourId || initialGelColourId)

  useEffect(() => {
    const recovery = loadRecoveryDraft()
    setNamedDrafts(listDesignDrafts())
    // A shared or preset design takes priority. Otherwise restore this product's
    // own history even when the entry URL supplies a default model and finish.
    const hasInitialDesign = !!(initialLayout?.charms?.length || initialLayout?.front?.length || initialLayout?.back?.length)
    if (!hasInitialDesign) {
      const restored = product.kind === 'tote' ? restoreToteDesign() : restoreKindDesign(product.kind)
      if (!restored && recovery?.snapshot?.charms?.length &&
          findProduct(recovery.snapshot.productId)?.kind === product.kind) {
        applyLayout(recovery.snapshot)
        const savedGroup = PRODUCT_GROUPS.find((g) => g.products.some((p) => p.id === recovery.snapshot.productId))
        if (savedGroup) setGroupKey(savedGroup.key)
      }
    }
    setDraftsReady(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyLayout, hasExplicitStartSelection, initialLayout])

  useEffect(() => {
    if (!draftsReady) return
    const saved = saveRecoveryDraft(snapshot())
    if (!recoverySaveStarted.current) {
      recoverySaveStarted.current = true
      return
    }
    if (showDesignDrafts) return

    if (recoverySaveStatusTimer.current) clearTimeout(recoverySaveStatusTimer.current)
    setRecoverySaveState('saving')
    recoverySaveStatusTimer.current = setTimeout(() => {
      setRecoverySaveState(saved ? 'saved' : 'error')
    }, 180)
    return () => {
      if (recoverySaveStatusTimer.current) clearTimeout(recoverySaveStatusTimer.current)
    }
  }, [draftsReady, showDesignDrafts, snapshot])

  const refreshNamedDrafts = useCallback(() => setNamedDrafts(listDesignDrafts()), [])
  const saveNamedDraft = useCallback(() => {
    const saved = saveDraft({ name: draftName, snapshot: snapshot() })
    if (!saved) {
      message.error('Could not save this design on this device.')
      return
    }
    setDraftName('')
    refreshNamedDrafts()
    message.success('Design saved')
  }, [draftName, message, refreshNamedDrafts, snapshot])
  const loadNamedDraft = useCallback((draft) => {
    applyLayout(draft.snapshot)
    setDraftsOpen(false)
    message.success(`Loaded ${draft.name}`)
  }, [applyLayout, message])
  const newDesign = useCallback(() => {
    setPlaced([])
    setWordGroups([])
    setSelectedUid(null)
    clearRecoveryDraft()
    setDraftsOpen(false)
  }, [])

  // Production preset auto-load: when the Shopify placement supplies a digitised
  // design (fetched by product handle before the widget mounted), seed it once so
  // the customer opens onto that design and can refine it. Runs a single time.
  const seededPreset = useRef(false)
  useEffect(() => {
    if (seededPreset.current || !initialLayout || !(initialLayout.charms || []).length) return
    seededPreset.current = true
    applyLayout(initialLayout, {
      productId: initialProductId,
      caseColourId: initialCaseColourId,
      gelColourId: initialGelColourId,
    })
  }, [initialLayout, initialProductId, initialCaseColourId, initialGelColourId, applyLayout])

  // Dev/QA layout seeding hook. Lets tooling reproduce an exact arrangement
  // (e.g. a real reference photo) on the live site for screenshot comparison:
  //   window.__charmeSeedLayout({ productId, caseColourId, gelColourId, charms:
  //     [{ src, name, category, cxMm, cyMm, wMm, hMm, rot }] })
  // Available in dev, and in production ONLY when the page URL carries a `?seed`
  // flag (so normal visitors never expose it); otherwise it is inert.
  useEffect(() => {
    const seedEnabled =
      import.meta.env.DEV ||
      (typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('seed'))
    if (!seedEnabled || typeof window === 'undefined') return
    window.__charmeSeedLayout = (layout = {}) => applyLayout(layout)
    return () => {
      delete window.__charmeSeedLayout
    }
  }, [applyLayout])

  // Inline Step 1 dropdowns (mobile header), plus case + gel colour lists.
  const modelOptions = useMemo(() => {
    const group = PRODUCT_GROUPS.find((g) => g.key === groupKey) || PRODUCT_GROUPS[0]
    if (group.platform === 'android') {
      const { available, comingSoon } = productsByAvailability(group.products)
      return [
        {
          label: t('picker.availableNow'),
          options: available.map((p) => ({
            value: p.id,
            label: p.name,
          })),
        },
        {
          label: t('picker.comingSoon'),
          options: comingSoon.map((p) => ({
            value: p.id,
            label: `${p.name} · ${t('picker.comingSoon')}`,
            disabled: true,
          })),
        },
      ].filter((section) => section.options.length)
    }
    return group.products.map((p) => ({
      value: p.id,
      label: p.name,
      disabled: !hasCaseImage(p),
    }))
  }, [groupKey])
  const caseOptions = (product.caseColours || product.colors).map((c) => ({
    value: c.id,
    label: c.label,
    disabled: !!c.disabled,
  }))
  const gelOptions = product.gelColours?.map((g) => ({
    value: g.id,
    label: g.label,
    disabled: !!g.disabled,
  }))
  // Charm shape masks load lazily in the browser; bump this when one arrives so
  // the layout re-validates against the real cut-out shape (not just the OBB).
  const [maskVersion, setMaskVersion] = useState(0)
  useEffect(() => onMaskReady(() => setMaskVersion((v) => v + 1)), [])
  const validation = useMemo(() => {
    const base = validateLayout(placed, geometryProduct, {
      // Totes are checked against the COMBINED front+back count below — the
      // active side alone (e.g. 1 patch on front, 1 on back) must still count
      // as meeting the minimum.
      minCharms: product.kind === 'tote' ? 0 : MIN_CHARMS,
    })
    if (product.kind !== 'tote') return base
    const otherSide = toteSideStash.current[toteSide === 'front' ? 'back' : 'front'] || []
    const combinedCount = placed.length + otherSide.length
    const tooFew = combinedCount < TOTE_MIN_PATCHES
    return { ...base, count: combinedCount, tooFew, ok: base.geometryOk && !tooFew }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placed, geometryProduct, maskVersion, product.kind, toteSide])

  // Tray groups for the active product kind (4 categories for phones, 3 types
  // for totes) + the mobile category dropdown selection.
  const groups = useMemo(() => trayGroups(product.kind), [product.kind, catalogVersion])
  const [catKey, setCatKey] = useState(() => trayGroups('phone')[0].key)
  useEffect(() => {
    if (!groups.some((g) => g.key === catKey)) setCatKey(groups[0]?.key || 'gold')
  }, [groups, catKey])

  useEffect(() => {
    if (remoteCatalogFailed() || !remoteCatalog()) return
    const available = (item) => !!itemById(item.charmId)
    const next = placed.filter(available)
    let removed = placed.length - next.length
    for (const side of ['front', 'back']) {
      const previous = toteSideStash.current[side] || []
      const kept = previous.filter(available)
      removed += previous.length - kept.length
      toteSideStash.current[side] = kept
    }
    if (removed) {
      setPlaced(next)
      message.warning('Some decorations were removed or hidden by the shop and have been removed from your design.')
    }
  }, [catalogVersion, placed, message])

  const activePricingItems = useMemo(
    () => groups.find((group) => group.key === catKey)?.items || [],
    [groups, catKey],
  )
  const otherSidePricingItems = product.kind === 'tote'
    ? toteSideStash.current[toteSide === 'front' ? 'back' : 'front'] || []
    : []
  const decorationRequestKey = decorationPriceRequestKey(
    [...activePricingItems, ...placed, ...otherSidePricingItems],
    appSettings.charmPricingGroups,
    marketVariantMap,
  )

  useEffect(() => {
    if (!useMarketPrices) return
    const requestedIds = decorationRequestKey ? decorationRequestKey.split('|') : []
    const cachedPrices = {}
    const missingIds = []
    for (const id of requestedIds) {
      const key = `${marketContextKey}:${id}`
      const cached = MARKET_PRICE_CACHE.get(key)
      if (cached && cached.expires > Date.now()) cachedPrices[id] = cached.amount
      else missingIds.push(id)
    }
    setDecorationMarketQuotes((current) => ({
      contextKey: marketContextKey,
      prices: {
        ...(current.contextKey === marketContextKey ? current.prices : {}),
        ...cachedPrices,
      },
    }))
    setDecorationMarketStatus({ contextKey: marketContextKey, requestKey: decorationRequestKey, status: missingIds.length ? 'loading' : 'ready' })
    if (!missingIds.length) return

    const controller = new AbortController()
    ;(async () => {
      try {
        const prices = await fetchContextualVariantPrices({
          apiBase: API_BASE || window.location.origin,
          country: marketContext.country,
          currency: marketContext.currency,
          variantIds: missingIds,
          signal: controller.signal,
        })
        if (controller.signal.aborted) return
        for (const [id, amount] of Object.entries(prices)) {
          MARKET_PRICE_CACHE.set(`${marketContextKey}:${id}`, { amount, expires: Date.now() + MARKET_PRICE_CACHE_MS })
        }
        setDecorationMarketQuotes((current) => ({
          contextKey: marketContextKey,
          prices: {
            ...(current.contextKey === marketContextKey ? current.prices : {}),
            ...prices,
          },
        }))
        setDecorationMarketStatus({ contextKey: marketContextKey, requestKey: decorationRequestKey, status: 'ready' })
      } catch (error) {
        if (!controller.signal.aborted && !adoptMarketCurrency(marketContext.country, marketContext.currency, error.actualCurrency)) {
          console.warn('charme_decoration_market_prices_failed', {
            country: marketContext.country,
            currency: marketContext.currency,
            reason: error.message,
          })
          setDecorationMarketStatus({ contextKey: marketContextKey, requestKey: decorationRequestKey, status: 'error' })
        }
      }
    })()
    return () => controller.abort()
  }, [
    useMarketPrices,
    marketContextKey,
    marketContext.country,
    marketContext.currency,
    decorationRequestKey,
    priceRefresh,
  ])

  const marketDecorationPrices = decorationMarketQuotes.contextKey === marketContextKey
    ? decorationMarketQuotes.prices
    : {}
  const currentMarketPriceStatus = decorationMarketStatus.contextKey === marketContextKey &&
    decorationMarketStatus.requestKey === decorationRequestKey
    ? decorationMarketStatus.status
    : useMarketPrices ? 'loading' : 'ready'
  const marketPricingGroups = useMemo(
    () => appSettings.charmPricingGroups.map((group) => {
      const variantId = asShopifyVariantId(marketVariantMap.charmPricingGroups?.[group.id] || group.shopifyVariantId)
      const presentmentPrice = variantId ? marketDecorationPrices[variantId] : undefined
      return presentmentPrice == null ? group : { ...group, presentmentPrice }
    }),
    [appSettings.charmPricingGroups, marketDecorationPrices, marketVariantMap],
  )

  // keep the case/gel selection valid when switching products
  useEffect(() => {
    const caseList = product.caseColours || product.colors
    const currentCase = caseList.find((c) => c.id === caseColourId)
    if (!currentCase || currentCase.disabled) {
      setCaseColourId((caseList.find((c) => !c.disabled) || caseList[0]).id)
    }
    const currentGel = product.gelColours?.find((g) => g.id === gelColourId)
    if (product.gelColours && (!currentGel || currentGel.disabled)) {
      setGelColourId((product.gelColours.find((g) => !g.disabled) || product.gelColours[0]).id)
    }
  }, [product, caseColourId, gelColourId])

  // Integrated-gel models hide the case-colour control and let the gel colour
  // drive the finish; keep the (now hidden) case-colour state in sync so the
  // recorded order + any downstream consumer still reflect the right case.
  useEffect(() => {
    if (!product.gelRender) return
    const want = gelColourId === 'black' ? 'black' : 'white'
    if (caseColourId !== want) setCaseColourId(want)
  }, [product.gelRender, gelColourId, caseColourId])

  // ---- undo / recall history ------------------------------------------------
  // A bounded stack of `placed` snapshots. We checkpoint before every discrete
  // change (add / remove / clear) and at the start of a drag or resize gesture,
  // so a single Undo brings back an accidentally-cleared layout or a deleted
  // charm. History is dropped when the base product changes.
  const placedRef = useRef(placed)
  placedRef.current = placed
  const historyRef = useRef([])
  const [histLen, setHistLen] = useState(0)
  const pushHistory = useCallback(() => {
    historyRef.current = [...historyRef.current.slice(-29), placedRef.current]
    setHistLen(historyRef.current.length)
  }, [])
  const resetHistory = useCallback(() => {
    historyRef.current = []
    setHistLen(0)
  }, [])
  const undo = useCallback(() => {
    const h = historyRef.current
    if (!h.length) return
    const prev = h[h.length - 1]
    historyRef.current = h.slice(0, -1)
    setHistLen(historyRef.current.length)
    setPlaced(prev)
    setSelectedUid(null)
    setSelectedGroupId(null)
    setConfirmGroupId(null)
    analytics.track('undo')
  }, [analytics])
  const canUndo = histLen > 0

  // Switch between front and back of the tote — losslessly stashes the other side.
  const switchToteSide = useCallback((side) => {
    if (side === toteSide || product.kind !== 'tote') return
    toteSideStash.current[toteSide] = placedRef.current
    setPlaced(toteSideStash.current[side] || [])
    setToteSide(side)
    setSelectedUid(null)
    setSelectedGroupId(null)
    setConfirmGroupId(null)
    historyRef.current = []
    setHistLen(0)
    analytics.track('tote_side_changed')
  }, [analytics, toteSide, product.kind])

  // The tote design (front + back) is autosaved to its own localStorage slot on
  // every change, independent of the single-product recovery draft, so it
  // survives switching to a phone/frame and back (or a page reload).
  useEffect(() => {
    if (!draftsReady || product.kind !== 'tote') return
    const front = toteSide === 'front' ? placed : (toteSideStash.current.front || [])
    const back = toteSide === 'back' ? placed : (toteSideStash.current.back || [])
    saveToteDesign({ front: serializeCharms(front), back: serializeCharms(back) })
  }, [draftsReady, product.kind, placed, toteSide])

  // Restore a previously autosaved tote design (front + back) when the customer
  // (re)opens the tote after having designed one, instead of starting blank.
  const restoreToteDesign = useCallback(() => {
    const saved = loadToteDesign()
    const front = reviveCharms(saved?.front)
    const back = reviveCharms(saved?.back)
    if (!front.length && !back.length) return false
    toteSideStash.current = { front, back }
    setPlaced(front)
    setToteSide('front')
    return true
  }, [])

  // Same idea for phone/frame: autosave the in-progress design per KIND so
  // switching away (to a tote, or between phone<->frame) and back doesn't
  // silently discard it — mirrors the tote's own always-on-save slot above.
  useEffect(() => {
    if (!draftsReady || product.kind === 'tote') return
    // Never save a transient selection under the wrong phone platform.
    if (product.kind === 'phone' && !PRODUCT_GROUPS.find((g) => g.key === groupKey)?.products.some((p) => p.id === productId)) return
    const saved = {
      productId,
      caseColourId,
      gelColourId,
      charms: serializeCharms(placed),
      wordGroups,
    }
    saveKindDesign(product.kind, saved)
    if (product.kind === 'phone' && ['apple', 'android'].includes(groupKey)) {
      saveKindDesign(`phone.${groupKey}`, saved)
    }
  }, [draftsReady, product.kind, groupKey, productId, caseColourId, gelColourId, placed, wordGroups])

  const restoreKindDesign = (kind, requestedGroup) => {
    const legacy = loadKindDesign(kind)
    const matchingLegacy = !requestedGroup || kind !== 'phone' ||
      PRODUCT_GROUPS.find((group) => group.key === requestedGroup)?.products.some((p) => p.id === legacy?.productId)
    const saved = kind === 'phone' && requestedGroup
      ? loadKindDesign(`phone.${requestedGroup}`) || (matchingLegacy ? legacy : null)
      : legacy
    if (!saved || !Array.isArray(saved.charms)) return false
    let charms = reviveCharms(saved.charms)
    const savedGroup = PRODUCT_GROUPS.find((g) => g.products.some((p) => p.id === saved.productId))
    if (kind === 'phone' && requestedGroup && savedGroup?.key !== requestedGroup) return false
    const phoneGroup = kind === 'phone' ? PRODUCT_GROUPS.find((g) => g.key === (requestedGroup || savedGroup?.key)) : null
    const preferred = phoneGroup?.products.find((p) => p.id === loadPhoneModel(phoneGroup.key) && hasCaseImage(p))
    const savedProduct = findProduct(saved.productId)
    const target = preferred || savedProduct
    if (preferred && savedProduct && preferred.id !== savedProduct.id) {
      charms = adaptLayoutToProduct(charms, savedProduct, preferred)
    }
    if (target) {
      setProductId(target.id)
      const targetGroup = PRODUCT_GROUPS.find((g) => g.products.some((p) => p.id === target.id))
      if (targetGroup) setGroupKey(targetGroup.key)
    }
    if (saved.caseColourId) setCaseColourId(saved.caseColourId)
    if (saved.gelColourId) setGelColourId(saved.gelColourId)
    setPlaced(charms)
    setWordGroups(Array.isArray(saved.wordGroups) ? saved.wordGroups : [])
    return true
  }

  const saveCurrentDesign = () => {
    if (!draftsReady) return
    if (product.kind === 'phone' && !PRODUCT_GROUPS.find((g) => g.key === groupKey)?.products.some((p) => p.id === productId)) return
    if (product.kind === 'tote') {
      const front = toteSide === 'front' ? placedRef.current : (toteSideStash.current.front || [])
      const back = toteSide === 'back' ? placedRef.current : (toteSideStash.current.back || [])
      saveToteDesign({ front: serializeCharms(front), back: serializeCharms(back) })
    } else {
      const saved = { productId, caseColourId, gelColourId, charms: serializeCharms(placedRef.current), wordGroups }
      saveKindDesign(product.kind, saved)
      if (product.kind === 'phone' && ['apple', 'android'].includes(groupKey)) {
        saveKindDesign(`phone.${groupKey}`, saved)
      }
    }
  }

  const handleGroup = (g) => {
    // Re-clicking the group you're already on (e.g. tapping "Totes" again
    // while already designing a tote) must be a no-op — it was previously
    // re-selecting the group's default product and wiping the in-progress
    // design every time.
    if (g === groupKey) return
    const from = product
    setGroupKey(g)
    const group = PRODUCT_GROUPS.find((x) => x.key === g)
    // Apple defaults to the iPhone 16 Pro Max rather than the group's oldest model.
    const firstAvailable = group.products.find((item) => hasCaseImage(item)) || group.products[0]
    const rememberedId = ['apple', 'android'].includes(g)
      ? loadPhoneModel(g) || loadKindDesign(`phone.${g}`)?.productId
      : null
    const remembered = group.products.find((item) => item.id === rememberedId && hasCaseImage(item))
    const firstId = remembered?.id || (
      g === 'apple' && hasCaseImage(findProduct('iphone-16-pro-max'))
        ? 'iphone-16-pro-max'
        : firstAvailable.id
    )
    const to = findProduct(firstId)
    saveCurrentDesign()
    analytics.track('product_selected')
    setProductId(firstId)
    // Carry a design across to the new phone (re-fitted to its footprint + camera)
    // when both sides are phones; otherwise start the new product type fresh.
    setPlaced((prev) =>
      from?.kind === 'phone' && to?.kind === 'phone' ? adaptLayoutToProduct(prev, from, to) : [],
    )
    setSelectedUid(null)
    setSelectedGroupId(null)
    setConfirmGroupId(null)
    // Reset tote side state when switching product categories.
    setToteSide('front')
    toteSideStash.current = { front: [], back: [] }
    resetHistory()
    if (to?.kind !== from?.kind) {
      if (to?.kind === 'tote') restoreToteDesign()
      else restoreKindDesign(to.kind, to.kind === 'phone' ? g : undefined)
    } else if (to?.kind === 'phone') {
      restoreKindDesign('phone', g)
    }
  }
  const handleProduct = (id) => {
    const from = product
    const to = findProduct(id)
    if (!hasCaseImage(to)) return
    if (to.kind === 'phone' && ['apple', 'android'].includes(groupKey)) savePhoneModel(groupKey, id)
    if (to?.kind !== from?.kind) saveCurrentDesign()
    analytics.track('product_selected')
    setProductId(id)
    setPlaced((prev) => {
      if (from?.kind === 'phone' && to?.kind === 'phone') return adaptLayoutToProduct(prev, from, to)
      // Switching colour within the tote group (e.g. natural → navy) is a
      // different product id but the SAME kind — keep the in-progress patches
      // instead of wiping them like a genuine cross-kind switch.
      if (from?.kind === 'tote' && to?.kind === 'tote') return prev
      return []
    })
    setSelectedUid(null)
    setSelectedGroupId(null)
    setConfirmGroupId(null)
    // Reset tote side when switching to a different product kind.
    if (to?.kind !== from?.kind) {
      setToteSide('front')
      toteSideStash.current = { front: [], back: [] }
    }
    resetHistory()
    if (to?.kind !== from?.kind) {
      if (to?.kind === 'tote') restoreToteDesign()
      else restoreKindDesign(to.kind)
    }
  }

  const makePlaced = useCallback((charm, pos) => ({
    uid: uid(),
    charmId: charm.id,
    shopifyVariantId: charm.shopifyVariantId,
    type: charm.type,
    category: charm.category,
    collection: charm.collection,
    name: charm.name,
    src: charm.src,
    price: charm.price,
    // Legacy flat-price bundles still bill once per charm id, without a pick cap.
    bundle: !!charm.bundle,
    bundleMax: charm.bundleMax,
    baseWmm: charm.widthMm,
    baseHmm: charm.heightMm,
    minScale: charm.minScale,
    maxScale: charm.maxScale,
    scale: 1,
    rot: pos.rot || 0,
    cxMm: pos.cxMm,
    cyMm: pos.cyMm,
  }), [])

  // Keep a charm's whole footprint inside the printable area (strict boundary).
  const clampToPrintable = useCallback(
    (c) => {
      const { cx, cy } = clampCenter(charmFootprint(c), geometryProduct.printable, c)
      return { ...c, cxMm: cx, cyMm: cy }
    },
    [geometryProduct],
  )
  const constrainPosition = useCallback(
    (placedCharm) => product.kind === 'tote' ? placedCharm : clampToPrintable(placedCharm),
    [product.kind, clampToPrintable],
  )

  const commitPlaced = useCallback(
    (pc) => {
      pushHistory()
      setPlaced((p) => [...p, pc])
      setSelectedUid(pc.uid)
      analytics.track('decoration_add', { id: pc.charmId, name: pc.name })
    },
    [analytics, pushHistory],
  )

  const addAt = useCallback(
    (charm, mm) => {
      const pc = constrainPosition(
        makePlaced(charm, { cxMm: mm.xMm, cyMm: mm.yMm, rot: 0 }),
      )
      commitPlaced(pc)
    },
    [constrainPosition, makePlaced, commitPlaced],
  )

  // A relaxed "drop it anywhere" position for when the case is already busy:
  // stagger around the centre of the printable area so repeated taps don't
  // perfectly stack, then let clampToPrintable pull the whole footprint inside.
  // Lets the customer pile on every charm they like now and thin it out later.
  const fallbackSpot = useCallback(
    (prev, charm) => {
      const { outer } = product.printable
      const i = prev.length
      const radius = 4 + (i % 6) * 6
      const angle = i * 1.1
      return {
        cxMm: outer.xMm + outer.wMm / 2 + Math.cos(angle) * radius,
        cyMm: outer.yMm + outer.hMm / 2 + Math.sin(angle) * radius,
        rot: charm.type === 3 ? Math.round(Math.random() * 30 - 15) : 0,
      }
    },
    [product],
  )

  const addAuto = useCallback(
    (charm) => {
      const prev = placedRef.current
      // Letters & numbers chain off the previous one instead of scattering: the
      // first lands random-but-left-biased (free to move/rotate afterwards);
      // each next one sits beside the last-placed letter/number, same rotation.
      if (isTextCollection(charm.collection)) {
        const lastText = [...prev].reverse().find((c) => isTextCollection(c.collection))
        const spot = lastText
          ? nextTextCharmSpot(lastText, charm, { product: geometryProduct, placedCharms: prev })
          : findFirstTextSpot(geometryProduct, prev, charm)
        commitPlaced(constrainPosition(makePlaced(charm, spot || fallbackSpot(prev, charm))))
        return
      }
      // Prefer a clear, non-overlapping spot — fillers tumble, everything else
      // lands upright. If the case is busy and nothing is clear we still add the
      // charm (lightly staggered, overlap allowed) rather than refusing, so the
      // customer is never blocked from choosing the charms they want. Overlaps
      // are simply flagged for them to tidy before ordering.
      const spot =
        findScatterSpot(geometryProduct, prev, charm, charm.type === 3 ? {} : { rotMaxDeg: 0 }) ||
        fallbackSpot(prev, charm)
      commitPlaced(constrainPosition(makePlaced(charm, spot)))
    },
    [geometryProduct, makePlaced, commitPlaced, constrainPosition, fallbackSpot],
  )

  const activateCharm = useCallback((charm) => addAuto(charm), [addAuto])

  const moveCharm = useCallback(
    (id, patch) => {
      analytics.track('decoration_move')
      setPlaced((p) => {
        const moving = p.find((c) => c.uid === id)
        // Letters & numbers: while dragging, snap onto the nearest other letter's
        // baseline (its rotated centre-line) once close enough — keeps a typed
        // word visually aligned without locking the letters into one rigid group.
        if (moving && isTextCollection(moving.collection) && (patch.cxMm != null || patch.cyMm != null)) {
          const box = { cx: patch.cxMm ?? moving.cxMm, cy: patch.cyMm ?? moving.cyMm }
          const siblings = p.filter((c) => c.uid !== id && isTextCollection(c.collection))
          const aligned = alignToNearestTextCharm(box, siblings)
          patch = { ...patch, cxMm: aligned.cx, cyMm: aligned.cy }
        }
        return p.map((c) => (c.uid === id ? constrainPosition({ ...c, ...patch }) : c))
      })
    },
    [analytics, constrainPosition],
  )
  const transformCharm = moveCharm
  const removeCharm = useCallback(
    (id) => {
      pushHistory()
      setPlaced((p) => p.filter((c) => c.uid !== id))
      setSelectedUid((s) => (s === id ? null : s))
      analytics.track('decoration_remove')
    },
    [analytics, pushHistory],
  )
  const clearAll = () => {
    if (placedRef.current.length === 0) return
    pushHistory()
    setPlaced([])
    setSelectedUid(null)
    setWordGroups([])
    setSelectedGroupId(null)
    setConfirmGroupId(null)
    analytics.track('clear')
  }

  // ---- word-group helpers -------------------------------------------------
  // Select a whole typed-word group (via its tag or by tapping any of its
  // letters). Clears the single-charm selection so the group box shows instead
  // of a per-charm rotation dial.
  const selectGroup = useCallback((groupId) => {
    setSelectedGroupId(groupId)
    setSelectedUid(null)
    setConfirmGroupId(null)
  }, [])

  // Move an entire (non-broken) word group by a mm delta, clamping the group's
  // bounding box inside the printable outer so the whole word stays on the case.
  // `starts` is a Map<uid, {cx,cy}> captured at drag start.
  const moveGroup = useCallback(
    (groupId, dxMm, dyMm, starts) => {
      analytics.track('decoration_move')
      const outer = product.printable.outer
      setPlaced((p) => {
        const members = p.filter((c) => c.groupId === groupId)
        if (!members.length) return p
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
        for (const c of members) {
          const s = starts.get(c.uid)
          if (!s) continue
          const fw = c.baseWmm * (c.scale || 1)
          const fh = c.baseHmm * (c.scale || 1)
          minX = Math.min(minX, s.cx - fw / 2)
          maxX = Math.max(maxX, s.cx + fw / 2)
          minY = Math.min(minY, s.cy - fh / 2)
          maxY = Math.max(maxY, s.cy + fh / 2)
        }
        let ddx = dxMm
        let ddy = dyMm
        if (product.kind !== 'tote') {
          if (minX + ddx < outer.xMm) ddx = outer.xMm - minX
          if (maxX + ddx > outer.xMm + outer.wMm) ddx = outer.xMm + outer.wMm - maxX
          if (minY + ddy < outer.yMm) ddy = outer.yMm - minY
          if (maxY + ddy > outer.yMm + outer.hMm) ddy = outer.yMm + outer.hMm - maxY
        }
        return p.map((c) => {
          if (c.groupId !== groupId) return c
          const s = starts.get(c.uid)
          return s ? { ...c, cxMm: s.cx + ddx, cyMm: s.cy + ddy } : c
        })
      })
    },
    [analytics, product],
  )

  // Break a group apart: its letters become individually draggable and its tag
  // disappears from the type-a-word box. Called after the customer confirms.
  const breakGroup = useCallback((groupId) => {
    setWordGroups((gs) => gs.map((g) => (g.id === groupId ? { ...g, broken: true } : g)))
    setConfirmGroupId(null)
    setSelectedGroupId(null)
  }, [])

  // Prune word-group metadata once all of a group's letters have been removed.
  useEffect(() => {
    setWordGroups((gs) => {
      if (!gs.length) return gs
      const live = new Set(placed.map((c) => c.groupId).filter(Boolean))
      const next = gs.filter((g) => live.has(g.id))
      return next.length === gs.length ? gs : next
    })
  }, [placed])

  // ---- tray → stage drag (desktop precise placement) ----
  const [ghost, setGhost] = useState(null)
  const pending = useRef(null)

  const onWinMove = useCallback((e) => {
    const pn = pending.current
    if (!pn) return
    if (!pn.dragging) {
      if (Math.hypot(e.clientX - pn.x0, e.clientY - pn.y0) < 6) return
      pn.dragging = true
      const s = stageApi.current?.getScale?.() || 3
      pn.w = pn.charm.widthMm * s
      pn.h = pn.charm.heightMm * s
    }
    setGhost({ src: pn.charm.src, x: e.clientX, y: e.clientY, w: pn.w, h: pn.h })
  }, [])

  const onWinUp = useCallback(
    (e) => {
      const pn = pending.current
      window.removeEventListener('pointermove', onWinMove)
      window.removeEventListener('pointerup', onWinUp)
      pending.current = null
      setGhost(null)
      document.body.classList.remove('charme-no-select')
      if (pn && pn.dragging) {
        pn.suppressClick = true
        const api = stageApi.current
        if (api && api.isInsideDropArea(e.clientX, e.clientY)) {
          const mm = api.clientToMm(e.clientX, e.clientY)
          if (mm) addAt(pn.charm, mm)
        }
        // remember to swallow the click that follows a real drag
        suppressClick.current = true
        setTimeout(() => (suppressClick.current = false), 50)
      }
    },
    [onWinMove, addAt],
  )

  const suppressClick = useRef(false)

  const onTrayPointerDown = useCallback(
    (charm, e) => {
      if (e.button != null && e.button !== 0) return
      pending.current = { charm, x0: e.clientX, y0: e.clientY, dragging: false }
      // Dragging a patch/charm from the tray must never trigger a native
      // page text selection while the pointer moves over surrounding text.
      document.body.classList.add('charme-no-select')
      window.addEventListener('pointermove', onWinMove)
      window.addEventListener('pointerup', onWinUp)
    },
    [onWinMove, onWinUp],
  )

  const onTrayActivate = useCallback(
    (charm) => {
      if (suppressClick.current) return
      activateCharm(charm)
    },
    [activateCharm],
  )

  const recoverySaveIndicator = !showDesignDrafts && recoverySaveState && (
    <div
      className={`design-save-status design-save-status--${recoverySaveState}`}
      role="status"
      aria-live="polite"
    >
      <SaveOutlined />
      <span>
        {recoverySaveState === 'saving' ? 'Saving' : recoverySaveState === 'saved' ? 'Saved' : 'Could not save'}
      </span>
    </div>
  )

  const zoomDock = (
    <div className="zoom-dock">
      <Button
        size="small"
        shape="circle"
        icon={<UndoOutlined />}
        disabled={!canUndo}
        onClick={undo}
        title={t('action.undo')}
      />
      <Button
        size="small"
        shape="circle"
        icon={<DeleteOutlined />}
        disabled={placed.length === 0}
        onClick={clearAll}
        title={t('action.clearAll')}
      />
      <span className="zoom-dock__sep" />
      <Button
        size="small"
        shape="circle"
        icon={<ZoomInOutlined />}
        onClick={() => {
          analytics.track('zoom')
          zoomAdjusted.current = true
          setZoom((z) => clamp(+(z + 0.15).toFixed(2), 0.6, 2))
        }}
      />
      <Button
        size="small"
        shape="circle"
        icon={<ZoomOutOutlined />}
        onClick={() => {
          analytics.track('zoom')
          zoomAdjusted.current = true
          setZoom((z) => clamp(+(z - 0.15).toFixed(2), 0.6, 2))
        }}
      />
    </div>
  )

  const tray = (
    <CharmTray
      key={product.kind}
      kind={product.kind}
      compact={isMobile}
      rows
      activeKey={catKey}
      onActivate={onTrayActivate}
      onPointerDown={isMobile ? undefined : onTrayPointerDown}
      wordGroups={wordGroups}
      selectedGroupId={selectedGroupId}
      onSelectGroup={selectGroup}
      marketPrices={marketDecorationPrices}
      marketPricingEnabled={useMarketPrices}
      marketPriceLoading={currentMarketPriceStatus === 'loading'}
      pricingGroups={appSettings.charmPricingGroups}
      variantMap={marketVariantMap}
    />
  )
  // Short labels for the mobile category row (drop the trailing " charms" so all
  // four phone categories fit one row; tote group labels are already short).
  const categoryOptions = groups.map((g) => ({
    value: g.key,
    label: product.kind !== 'tote' ? g.label.replace(/ charms$/i, '') : g.label,
  }))
  const mobileTray = (
    <CharmTray
      key={`${product.kind}-${catKey}`}
      kind={product.kind}
      compact
      rows
      activeKey={catKey}
      onActivate={onTrayActivate}
      wordGroups={wordGroups}
      selectedGroupId={selectedGroupId}
      onSelectGroup={selectGroup}
      marketPrices={marketDecorationPrices}
      marketPricingEnabled={useMarketPrices}
      marketPriceLoading={currentMarketPriceStatus === 'loading'}
      pricingGroups={appSettings.charmPricingGroups}
      variantMap={marketVariantMap}
    />
  )

  // Order CTA handler. If the layout is valid we open the summary; otherwise we
  // surface the prominent overlap message beside the case instead of silently
  // doing nothing — so customers understand why they can't continue.
  const attemptOrder = () => {
    if (validation.ok) {
      setShowOverlapWarning(false)
      // Tote: if the customer has only customised one side, nudge them.
      if (product.kind === 'tote') {
        const otherSide = toteSide === 'front' ? 'back' : 'front'
        const otherCharms = toteSideStash.current[otherSide] || []
        if (placed.length > 0 && otherCharms.length === 0) {
          modal.confirm({
            className: 'tote-side-confirm',
            title: 'Would you like to customise the back of the bag too?',
            content: 'You\'ve only added charms to the ' + toteSide + ' so far. You can design both sides before checking out.',
            okText: 'Yes, I\'d like to',
            cancelText: 'No, go to checkout',
            onOk: () => switchToteSide(otherSide),
            onCancel: () => {
              analytics.track('summary_viewed')
              setSummaryOpen(true)
            },
          })
          return
        }
      }
      analytics.track('summary_viewed')
      setSummaryOpen(true)
      return
    }
    analytics.track('order_blocked')
    if (validation.tooFew) {
      message.warning(
        t('msg.addAtLeastHave', {
          min: product.kind === 'tote' ? TOTE_MIN_PATCHES : MIN_CHARMS,
          have: product.kind === 'tote' ? validation.count : placed.length,
          noun: t(product.kind === 'tote' ? 'patches.label' : 'charms.label').toLowerCase(),
        }),
      )
      return
    }
    setShowOverlapWarning(true)
    setWarnPulse((n) => n + 1)
  }

  // ---- cross-sell: after add-to-cart, offer a second product ----
  const crossSell = appSettings.crossSell || {}
  const crossSellOptions = Array.isArray(crossSell.options)
    ? crossSell.options.filter((o) => o && o.label)
    : []
  // Place the order via the host handler; in cart-drawer mode it resolves without
  // navigating away, so we can then surface the cross-sell popup.
  const handlePlaceOrder = async (payload) => {
    // When the cross-sell popup will be shown, tell the cart handler NOT to
    // surface the cart yet (no drawer / no redirect to /cart) — the customer
    // should see the popup first and only go to the cart if they decline it
    // ("No thanks" → goToCart). Otherwise add-to-cart behaves as before.
    const willCrossSell = !onGoToCart && crossSell.enabled && crossSellOptions.length > 0
    analytics.track('purchase_clicked')
    analytics.flush()
    try {
      if (onPlaceOrder) await onPlaceOrder(willCrossSell ? { ...payload, deferSurface: true } : payload)
      analytics.track('checkout_succeeded')
      analytics.flush(true)
    } catch (error) {
      analytics.track('checkout_failed')
      analytics.flush(true)
      throw error
    }
    if (willCrossSell) setCrossSellOpen(true)
  }
  // Pick a cross-sell product: apply the promo code (best-effort) and reopen the
  // customizer on the chosen product so the customer starts their second piece.
  const pickCrossSell = (opt) => {
    setCrossSellOpen(false)
    setIsSecondProduct(true)
    const fallbackProductId = opt.group === 'frame' ? 'frame-5x7' : undefined
    const targetProductId = opt.productId || fallbackProductId
    const code = (crossSell.discountCode || '').trim()
    if (code && typeof fetch !== 'undefined') {
      // /discount/<CODE> applies the code to the current cart session (store origin).
      fetch(`/discount/${encodeURIComponent(code)}`, { mode: 'no-cors' }).catch(() => {})
    }
    if (opt.group) handleGroup(opt.group)
    if (targetProductId) handleProduct(targetProductId)
    // Start the second product on a clean canvas (wins over the switch resets).
    setPlaced([])
    setSelectedUid(null)
    setSelectedGroupId(null)
    setConfirmGroupId(null)
  }
  // Skip the cross-sell and go straight to the cart to check out.
  const goToCart = () => {
    setCrossSellOpen(false)
    if (onGoToCart) {
      onGoToCart()
      return
    }
    if (typeof window !== 'undefined') {
      const cartUrl = (window.CharmeConfig && window.CharmeConfig.cartUrl) || '/cart'
      window.location.href = cartUrl
    }
  }

  // ---- mobile splitter: drag to resize the preview vs. tray split ----
  const onSplitDown = useCallback((e) => {
    e.preventDefault()
    trayAdjusted.current = true
    dismissMobileSplitterGuide()
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // Some browsers throw if the pointer is no longer active — safe to ignore.
    }
    splitDrag.current = { pointerId: e.pointerId }
  }, [dismissMobileSplitterGuide])
  const onSplitMove = useCallback((e) => {
    const d = splitDrag.current
    if (!d || d.pointerId !== e.pointerId) return
    const shell = mobileShellRef.current
    if (!shell) return
    const rect = shell.getBoundingClientRect()
    const pct = ((rect.bottom - e.clientY) / rect.height) * 100
    setTrayPct(clamp(+pct.toFixed(1), 12, 78))
  }, [])
  const onSplitUp = useCallback((e) => {
    const d = splitDrag.current
    if (!d || d.pointerId !== e.pointerId) return
    splitDrag.current = null
  }, [])

  // ---- desktop tray resizer: drag the divider to set the tray column width ----
  const onTrayResizeDown = useCallback((e) => {
    e.preventDefault()
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // Some browsers throw if the pointer is no longer active — safe to ignore.
    }
    trayDrag.current = { pointerId: e.pointerId }
  }, [])
  const onTrayResizeMove = useCallback((e) => {
    const d = trayDrag.current
    if (!d || d.pointerId !== e.pointerId) return
    const studio = studioRef.current
    if (!studio) return
    const rect = studio.getBoundingClientRect()
    setTrayWidth(clamp(Math.round(rect.right - e.clientX), 320, 620))
  }, [])
  const onTrayResizeUp = useCallback((e) => {
    const d = trayDrag.current
    if (!d || d.pointerId !== e.pointerId) return
    trayDrag.current = null
  }, [])

  const picker = (
    <ProductPicker
      groupKey={groupKey}
      productId={productId}
      caseColourId={caseColourId}
      gelColourId={gelColourId}
      presentmentPrice={presentmentCasePrice}
      presentmentPrices={liveProductPrices}
      onGroupChange={handleGroup}
      onProductChange={handleProduct}
      onCaseColourChange={(value) => {
        analytics.track('finish_changed')
        setCaseColourId(value)
      }}
      onGelColourChange={(value) => {
        analytics.track('finish_changed')
        setGelColourId(value)
      }}
    />
  )
  const charmCount = placed.length
  const stepTwoHint = (
    <>
      {t('step2.recommend', { min: REC_MIN, max: REC_MAX })}
      {charmCount > 0 && <strong>{t('step2.added', { n: charmCount })}</strong>}
    </>
  )

  // Order CTA total + noun (case / tote / frame) for the Step 3 bar.
  const orderNoun = t(product.kind === 'tote' ? 'noun.tote' : product.kind === 'frame' ? 'noun.frame' : 'noun.case')
  // For totes: combine front + back charms so both the price shown and the
  // submitted design reflect the full two-sided total, not just the active side.
  const summaryPlaced = useMemo(() => product.kind === 'tote'
    ? [
        ...placed.map((c) => ({ ...c, toteSide })),
        ...(toteSideStash.current[toteSide === 'front' ? 'back' : 'front'] || []).map((c) => ({
          ...c,
          toteSide: toteSide === 'front' ? 'back' : 'front',
        })),
      ]
    : placed, [product.kind, placed, toteSide])
  const pricedSummaryPlaced = useMemo(() => summaryPlaced.map((charm) => {
        const current = refreshPlacedLetterPrice(charm, itemById(charm.charmId))
        if (!useMarketPrices) return current
        const variantId = decorationVariantId(charm, marketVariantMap)
        const presentmentPrice = variantId ? marketDecorationPrices[variantId] : undefined
        return presentmentPrice == null ? current : { ...current, presentmentPrice }
      }), [useMarketPrices, summaryPlaced, marketVariantMap, marketDecorationPrices, catalogVersion])
  const chargeLines = charmChargeLines(summaryPlaced, appSettings.charmPricingGroups)
  const marketDecorationsReady = !useMarketPrices || (
    currentMarketPriceStatus === 'ready' &&
    chargeLines.every((line) => {
      const variantId = chargeLineVariantId(line, marketVariantMap)
      return !!variantId && marketDecorationPrices[variantId] != null
    })
  )
  const marketQuoteReady = !remoteCatalogFailed() && (!useMarketPrices || (livePresentmentCasePrice != null && marketDecorationsReady))
  useEffect(() => {
    analytics.updateContext({ finalDecorationCount: summaryPlaced.length })
  }, [analytics, summaryPlaced.length])
  const applyToteDiscount = !useMarketPrices
  const priceEstimate = designPriceEstimate(
    product,
    pricedSummaryPlaced,
    marketPricingGroups,
    { applyToteDiscount },
  )
  const pricingUnavailable = remoteCatalogFailed() || priceLookupFailed || (useMarketPrices && hasUnavailablePrices({
    productFailed: false,
    decorationStatus: currentMarketPriceStatus,
    items: [...activePricingItems, ...summaryPlaced],
    pricingGroups: appSettings.charmPricingGroups,
    prices: marketDecorationPrices,
    variantMap: marketVariantMap,
  }))
  const cartFallback = pricingUnavailable && typeof window !== 'undefined' && canUseShopifyCartFallback({
    cartBridge: new URLSearchParams(window.location.search).get('cart_bridge') === '1' && !!onPlaceOrder,
    catalogConfirmed: remoteCatalogHasSnapshot(), settingsConfirmed: hasLoadedSettings(),
    product, caseId: caseColourId, gelId: gelColourId, placed: summaryPlaced,
    // The standalone bridge uses its built-in map and per-item variants, not
    // arbitrary window.CharmeConfig mappings supplied by an embedded widget.
    pricingGroups: appSettings.charmPricingGroups, variantMap: EMPTY_VARIANT_MAP, baseVariants: BASE_PRODUCT_VARIANTS,
  })
  useEffect(() => {
    if (!pricingUnavailable) setPriceHelpDismissed(false)
  }, [pricingUnavailable])
  const retryPrices = () => {
    if (remoteCatalogFailed()) {
      window.location.reload()
      return
    }
    priceCacheRef.current.clear()
    MARKET_PRICE_CACHE.clear()
    setCaseQuote(null)
    setPriceLookupFailed(false)
    setDecorationMarketQuotes({ contextKey: '', prices: {} })
    setDecorationMarketStatus({ contextKey: '', status: 'idle' })
    setPriceHelpDismissed(false)
    setPriceRefresh((value) => value + 1)
  }
  useEffect(() => {
    if (!useMarketPrices) return
    const refresh = () => {
      if (document.visibilityState !== 'hidden') setPriceRefresh((value) => value + 1)
    }
    const timer = setInterval(refresh, MARKET_PRICE_CACHE_MS)
    window.addEventListener('focus', refresh)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', refresh)
    }
  }, [useMarketPrices])
  const priceNotice = cartFallback ? t('price.cartFallback') : pricingUnavailable || priceLookupFailed || (useMarketPrices && currentMarketPriceStatus === 'error') ||
    (useMarketPrices && currentMarketPriceStatus === 'ready' && !marketDecorationsReady)
    ? t('price.marketUnavailable', { currency: activeCurrency() })
    : !livePresentmentCasePrice || (useMarketPrices && currentMarketPriceStatus === 'loading')
      ? t('price.marketLoading', { currency: activeCurrency() })
      : ''
  const priceBar = (
    <PriceBar
      product={product}
      placed={pricedSummaryPlaced}
      pricingGroups={marketPricingGroups}
      validation={validation}
      onSubmit={attemptOrder}
      crossSellHint={appSettings.crossSellHint}
      compact={trayExpanded}
      isSecondProduct={isSecondProduct}
      priceNotice={priceNotice}
      applyToteDiscount={applyToteDiscount}
      canSubmit={marketQuoteReady || cartFallback}
      unconfirmedPrice={cartFallback}
    />
  )
  const orderTotal = formatPresentmentMoney(priceEstimate.total)

  // The Step 2 overlay is expanded when the user opened it, or forced open while
  // any charm needs attention (so the warning is never hidden).
  const step2Expanded = step2Open || validation.problems > 0

  // Prominent, fix-it message shown beside the case when the customer tries to
  // order with charms still overlapping or off the craftable area.
  const overlapAlert =
    showOverlapWarning && !validation.ok && placed.length > 0 ? (
      <div className="overlap-alert" role="alert">
        <WarningFilled className="overlap-alert__icon" />
        <p className="overlap-alert__text">
          {t('alert.overlap')}
        </p>
        <button
          type="button"
          className="overlap-alert__close"
          aria-label={t('action.dismiss')}
          onClick={() => setShowOverlapWarning(false)}
        >
          <CloseOutlined />
        </button>
      </div>
    ) : null

  const patchDiscountList = (
    <ul className="patch-discount-notice__list">
      {['discount.tier5', 'discount.tier8', 'discount.tier10'].map((key) => {
        const label = t(key)
        const [quantity, saving] = label.split(/\s*—\s*/)
        return <li key={key}>{saving ? <><span>{quantity}</span>{' '}<strong>{saving}</strong></> : label}</li>
      })}
    </ul>
  )
  const patchDiscountNotice = (
    <div className="patch-discount-notice" role="note">
      {patchDiscountList}
    </div>
  )
  // Front/Back toggle — shown only when the active product is a tote.
  const toteSideToggle = product.kind === 'tote' ? (
    <div className="tote-side-toggle" role="group" aria-label="Tote side">
      <button
        type="button"
        className={`tote-side-btn${toteSide === 'front' ? ' is-active' : ''}`}
        onClick={() => switchToteSide('front')}
      >
        {t('tote.front')}
      </button>
      <button
        type="button"
        className={`tote-side-btn${toteSide === 'back' ? ' is-active' : ''}`}
        onClick={() => switchToteSide('back')}
      >
        {t('tote.back')}
      </button>
    </div>
  ) : null

  const stageColor = product.kind === 'tote'
    ? {
        ...color,
        toteSide,
        imageSrc:
          product.blankImage?.[toteSide] ||
          product.blankImage?.[color.id] ||
          product.blankImage?.default ||
          color.imageSrc,
      }
    : color

  const stageNode = (
    <ProductStage
      ref={stageApi}
      product={geometryProduct}
      color={stageColor}
      placed={placed}
      flags={validation.flags}
      selectedUid={selectedUid}
      onSelect={setSelectedUid}
      onMove={moveCharm}
      onTransform={transformCharm}
      onRemove={removeCharm}
      onCheckpoint={pushHistory}
      wordGroups={wordGroups}
      selectedGroupId={selectedGroupId}
      confirmGroupId={confirmGroupId}
      onSelectGroup={selectGroup}
      onMoveGroup={moveGroup}
      onRequestBreak={setConfirmGroupId}
      onCancelBreak={() => setConfirmGroupId(null)}
      onBreakGroup={breakGroup}
      zoom={zoom}
      onZoomChange={(value) => { zoomAdjusted.current = true; setZoom(value) }}
      fitPadding={isMobile ? 34 : undefined}
    />
  )

  return (
    <>
      <Modal
        open={pricingUnavailable && !priceHelpDismissed && !cartFallback}
        onCancel={() => setPriceHelpDismissed(true)}
        title={t('price.helpTitle')}
        centered
        zIndex={2147483601}
        footer={[
          <Button key="close" onClick={() => setPriceHelpDismissed(true)}>{t('price.helpClose')}</Button>,
          <Button key="retry" type="primary" onClick={retryPrices}>{t('price.helpRetry')}</Button>,
        ]}
      >
        <div role="alert">
          <p>{t('price.helpBody')}</p>
          <p>{t('price.helpRecovery')}</p>
          <p>{t('price.helpBackup')}</p>
        </div>
      </Modal>
      {isMobile ? (
        <>
        <div
          className="mobile-shell"
          ref={mobileShellRef}
          onContextMenu={(event) => event.preventDefault()}
          onSelectStart={(event) => event.preventDefault()}
          onDragStart={(event) => event.preventDefault()}
        >
          <header className="mobile-head">
            <div className="mobile-head__top">
              <span className="mobile-head__step">
                {product.kind === 'tote' ? t('step1.mobileTote') : t('step1.mobile')}
              </span>
              <Segmented
                className="mobile-head__platform"
                size="small"
                value={groupKey}
                onChange={handleGroup}
                options={PRODUCT_GROUPS.map((g) => ({ label: g.label, value: g.key }))}
              />
            </div>
            <div className="mobile-head__selects">
              <label className="mobile-head__field mobile-head__field--model">
                <span className="mobile-head__label">
                  {product.kind === 'tote' ? t('picker.colour') : t('picker.model')}
                </span>
                <Select
                  className="mobile-head__sel"
                  size="small"
                  value={productId}
                  onChange={handleProduct}
                  showSearch
                  filterOption={(input, option) =>
                    String(option?.label || '').toLowerCase().includes(input.trim().toLowerCase())
                  }
                  options={modelOptions}
                  popupMatchSelectWidth={false}
                />
              </label>
              {product.kind !== 'tote' && !product.gelRender && !product.linkedFinish && (
                <label className="mobile-head__field">
                  <span className="mobile-head__label">{t('label.case')}</span>
                  <Select
                    className="mobile-head__sel"
                    size="small"
                    value={caseColourId}
                      onChange={(value) => {
                        analytics.track('finish_changed')
                        setCaseColourId(value)
                      }}
                    options={caseOptions}
                    popupMatchSelectWidth={false}
                  />
                </label>
              )}
              {gelOptions && (
                <label className="mobile-head__field">
                  <span className="mobile-head__label">{t('label.gel')}</span>
                  <Select
                    className="mobile-head__sel"
                    size="small"
                    value={gelColourId}
                    onChange={(value) => {
                      analytics.track('finish_changed')
                      setGelColourId(value)
                    }}
                    options={gelOptions}
                    popupMatchSelectWidth={false}
                  />
                </label>
              )}
            </div>
          </header>
          <div className="mobile-stage">
            {stageNode}
            {showDesignDrafts && (
              <Button
                className="mobile-drafts-button"
                size="small"
                icon={<FolderOpenOutlined />}
                onClick={() => setDraftsOpen(true)}
              >
                Design history
              </Button>
            )}
              {!showDesignDrafts && recoverySaveIndicator}
            {zoomDock}
            {toteSideToggle}
            <div
              className={'mobile-step-overlay' + (step2Expanded ? ' is-open' : '')}
            >
              <div className="mobile-step2-bar">
                <button
                  type="button"
                  className="mobile-step-overlay__title"
                  aria-expanded={mobileSplitterGuideOpen}
                  onClick={() => setMobileSplitterGuideOpen((open) => !open)}
                >
                  <span>{t(product.kind === 'tote' ? 'step2.mobileTitleTote' : 'step2.mobileTitle')}</span>
                  <InfoCircleOutlined className="mobile-step-overlay__chevron" />
                </button>
                {product.kind !== 'tote' && (
                  <div className="mobile-cat-bar">
                    <Segmented
                      size="small"
                      className="mobile-cat-seg"
                      value={catKey}
                      onChange={(value) => {
                        analytics.track('category_changed')
                        setCatKey(value)
                      }}
                      options={categoryOptions}
                    />
                  </div>
                )}
              </div>
            </div>
          </div>
          <div
            className="mobile-splitter"
            role="separator"
            aria-orientation="horizontal"
            aria-label={t('aria.splitter')}
            onPointerDown={onSplitDown}
            onPointerMove={onSplitMove}
            onPointerUp={onSplitUp}
            onPointerCancel={onSplitUp}
          >
            <span className="mobile-splitter__grip" />
            {mobileSplitterGuideOpen && (
              <div className="mobile-split-guide" role="status" aria-live="polite">
                <div className="mobile-split-guide__card">
                  <InfoCircleOutlined className="mobile-split-guide__info" />
                  <span>
                    <strong>Adjust your workspace</strong>
                    <small>Drag this bar to resize the preview and charm tray. Your design history is in the top-left corner.</small>
                  </span>
                  <button
                    type="button"
                    className="mobile-split-guide__close"
                    aria-label={t('action.dismiss')}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={dismissMobileSplitterGuide}
                  >
                    <CloseOutlined />
                  </button>
                </div>
                <div className="mobile-split-guide__motion" aria-hidden="true">
                  <UpOutlined className="mobile-split-guide__arrow mobile-split-guide__arrow--up" />
                  <span className="mobile-split-guide__track" />
                  <span className="mobile-split-guide__sample-grip" />
                  <DownOutlined className="mobile-split-guide__arrow mobile-split-guide__arrow--down" />
                </div>
              </div>
            )}
          </div>
          <div className="mobile-tray" style={{ flexBasis: `${trayPct}%` }}>
            <div className="mobile-tray-body">
              {product.kind === 'tote' && patchDiscountNotice}
              {mobileTray}
            </div>
            <div className="mobile-order-requirements" id="mobile-order-requirements" role="status">
              {!validation.ok && [
                validation.tooFew && t('price.addAtLeast', { n: product.kind === 'tote' ? TOTE_MIN_PATCHES : MIN_CHARMS, noun: t(product.kind === 'tote' ? 'patches.label' : 'charms.label').toLowerCase() }),
                validation.problems > 0 && tn('price.needAttention', validation.problems),
              ].filter(Boolean).join(' · ')}
              {priceNotice && <div className="mobile-order-price-note">{priceNotice}</div>}
            </div>
          </div>

          <div className="mobile-order-footer">
          <button
            type="button"
            className="mobile-order-bar"
            disabled={!validation.ok}
            aria-describedby={!validation.ok ? 'mobile-order-requirements' : undefined}
            onClick={attemptOrder}
          >
            {cartFallback ? t('cta.continueToCart') : <PriceText price={orderTotal} text={isSecondProduct
              ? t('cta.addSecondProduct', { price: orderTotal })
              : t('cta.addToCart', { noun: orderNoun, price: orderTotal })} />}
          </button>
          </div>
        </div>
        </>
      ) : (
        <div className="studio" ref={studioRef} style={{ '--tray-w': `${trayWidth}px` }}>
          {trayClipped && (
            <div className="tray-clip-hint" role="status">
              <WarningFilled />
              <span>{t('hint.widen')}</span>
            </div>
          )}
          <div className="panel panel--left">
            <Tips product={product} />
            {showDesignDrafts && (
              <Button block icon={<FolderOpenOutlined />} style={{ marginTop: 12 }} onClick={() => setDraftsOpen(true)}>
                My design drafts
              </Button>
            )}
            {!showDesignDrafts && recoverySaveIndicator}
            <div style={{ marginTop: 22 }}>{picker}</div>
          </div>
          <div style={{ position: 'relative', minHeight: 0 }}>
            {toteSideToggle}
            {stageNode}
            {zoomDock}
            {overlapAlert}
          </div>
          <div className={`panel--right${trayExpanded ? ' panel--right--expanded' : ''}`} ref={trayRef}>
            <div
              className="tray-resizer"
              role="separator"
              aria-orientation="vertical"
              aria-label={t('aria.trayResizer')}
              onPointerDown={onTrayResizeDown}
              onPointerMove={onTrayResizeMove}
              onPointerUp={onTrayResizeUp}
              onPointerCancel={onTrayResizeUp}
            >
              <span className="tray-resizer__grip" />
            </div>
            <div className="tray-head">
              {/* Enlarged mode = a focused "browse charms" view: hide the Step 2
                  header + the Charms/count bar (the price breakdown is hidden in
                  the PriceBar too), leaving just the category selector, the charm
                  grid and the add-to-cart button. */}
              {!trayExpanded && (
                <>
                  <p className="eyebrow" style={{ margin: 0 }}>{t(product.kind === 'tote' ? 'step2.desktopTitleTote' : 'step2.desktopTitle')}</p>
                  <p className="hint" style={{ marginTop: 4, marginBottom: 0 }}>
                    {product.kind === 'tote' ? t('step2.toteHint', { min: TOTE_MIN_PATCHES }) : t('step2.desktopHint', { min: REC_MIN, max: REC_MAX, min2: MIN_CHARMS })}
                  </p>
                  <div className="charms-bar">
                    <span className="charms-bar__title">{t(product.kind === 'tote' ? 'patches.label' : 'charms.label')}</span>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
                      <span className="charms-bar__count">{t('charms.selected', { n: placed.length })}</span>
                      <Button
                        size="small"
                        shape="circle"
                        icon={<ExpandOutlined />}
                        onClick={() => {
                          analytics.track('tray_expanded')
                          setTrayExpanded(true)
                        }}
                        title={t('charms.enlarge')}
                      />
                    </span>
                  </div>
                </>
              )}
              <div className="cat-swatches">
                {trayExpanded && (
                  <Button
                    size="small"
                    shape="circle"
                    icon={<CompressOutlined />}
                    onClick={() => setTrayExpanded(false)}
                    title={t('charms.shrink')}
                    style={{ flex: 'none' }}
                  />
                )}
                {groups.map((g) => (
                  <button
                    key={g.key}
                    type="button"
                    className={`cat-swatch${g.key === catKey ? ' is-active' : ''}`}
                    onClick={() => {
                      analytics.track('category_changed')
                      setCatKey(g.key)
                    }}
                  >
                    {product.kind !== 'tote' && (
                      <span className={`cat-swatch__dot cat-swatch__dot--${g.key}`} style={catDotStyle(g.key)} />
                    )}
                    <span className="cat-swatch__label">
                      {product.kind !== 'tote' ? g.label.replace(/ charms$/i, '') : g.label}
                    </span>
                  </button>
                ))}
              </div>
              {!trayExpanded && product.kind === 'tote' && patchDiscountNotice}
            </div>
            <div className="tray-scroll">{tray}</div>
            <div className="pricebox">{priceBar}</div>
          </div>
        </div>
      )}

      {ghost && (
        <div className="ghost-drag" style={{ left: ghost.x, top: ghost.y, width: ghost.w, height: ghost.h }}>
          <img src={ghost.src} alt="" style={{ width: '100%', height: '100%' }} />
        </div>
      )}

      <SummaryModal
        open={summaryOpen}
        product={product}
        color={color}
        placed={pricedSummaryPlaced}
        onClose={() => setSummaryOpen(false)}
        onPlaceOrder={handlePlaceOrder}
        pricingGroups={marketPricingGroups}
        applyToteDiscount={applyToteDiscount}
        canSubmit={marketQuoteReady || cartFallback}
        unconfirmedPrice={cartFallback}
        priceNotice={priceNotice}
        wordGroups={wordGroups}
      />

      {showDesignDrafts && (
        <Modal open={draftsOpen} title="My design drafts" onCancel={() => setDraftsOpen(false)} footer={null}>
          <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
            <Input value={draftName} maxLength={40} placeholder="Name this design" onChange={(event) => setDraftName(event.target.value)} onPressEnter={saveNamedDraft} />
            <Button type="primary" icon={<SaveOutlined />} onClick={saveNamedDraft}>Save</Button>
          </div>
          {namedDrafts.length ? namedDrafts.map((draft) => (
            <div key={draft.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '9px 0', borderTop: '1px solid var(--line)' }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <strong>{draft.name}</strong>
                <div className="hint">{new Date(draft.updatedAt).toLocaleString()}</div>
              </div>
              <Button size="small" onClick={() => loadNamedDraft(draft)}>Load</Button>
              <Button size="small" danger icon={<DeleteOutlined />} title="Delete draft" onClick={() => {
                deleteDesignDraft(draft.id)
                refreshNamedDrafts()
              }} />
            </div>
          )) : <p className="hint">Save a named copy of your current design here.</p>}
          <Button block style={{ marginTop: 16 }} onClick={newDesign}>Start a new blank design</Button>
        </Modal>
      )}

      <Modal
        open={crossSellOpen}
        onCancel={() => setCrossSellOpen(false)}
        footer={null}
        centered
        title={crossSellTitle(crossSell.title || t('crossSell.title'))}
      >
        <p style={{ marginTop: 0, color: 'var(--ink-soft)' }}>
          {t('crossSell.body')}
        </p>
        <div className="cross-sell-options">
          {crossSellOptions.map((opt, i) => (
            <article className="cross-sell-option" key={i}>
              {crossSellImage(opt, PRODUCT_GROUPS) && (
                <img className="cross-sell-option__image" src={crossSellImage(opt, PRODUCT_GROUPS)} alt="" />
              )}
              <Button type="primary" size="large" onClick={() => pickCrossSell(opt)}>
                {opt.buttonLabel || opt.label}
              </Button>
            </article>
          ))}
        </div>
        <div style={{ marginTop: 18, textAlign: 'center' }}>
          <Button type="link" size="large" onClick={goToCart}>
            {t('crossSell.noThanks')}
          </Button>
        </div>
      </Modal>
    </>
  )
}

function Tips({ product }) {
  const conciseTips = ['phone', 'frame', 'tote'].includes(product?.kind) && currentLang() === 'en'
  const tips = conciseTips
    ? product.kind === 'tote'
      ? [t('tips.toteShort1'), t('tips.toteShort2'), t('tips.toteShort3'), t('tips.short4')]
      : [t(product.kind === 'frame' ? 'tips.frameShort1' : 'tips.short1'), t('tips.short2'), t('tips.short3'), t('tips.short4')]
    : product?.kind === 'tote'
    ? [
        'Choose your base tote bag colour',
        'Browse patches by different categories',
        'Drag or tap a patch to add it to your tote.',
        'Tap a patch on the case to rotate or remove it.',
        'If a patch is highlighted, it’s overlapping or outside the bag - simply adjust it before ordering.',
        'Order your bespoke tote bag, we will customise for you.',
      ]
    : [t('tips.1'), t('tips.2'), t('tips.3'), t('tips.4'), t('tips.5'), t('tips.6')]
  return (
    <div className={['phone', 'frame', 'tote'].includes(product?.kind) ? 'product-tips' : undefined}>
      <p className="eyebrow">{t('tips.title')}</p>
      <ol className="hint" style={{ paddingLeft: 16, margin: 0, lineHeight: 1.7 }}>
        {tips.map((tip) => {
          const split = tip.indexOf(' ')
          return <li key={tip}>{conciseTips ? <><strong>{tip.slice(0, split)}</strong>{tip.slice(split)}</> : tip}</li>
        })}
      </ol>
    </div>
  )
}

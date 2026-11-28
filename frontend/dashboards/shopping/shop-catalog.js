/**
 * Shopping Hub Submodule — Interactive Product Catalog & DB Inspector Modals (shop-catalog.js) v1
 *
 * Role in UnifiedShoppingHub:
 *   Mixed onto `UnifiedShoppingHub.prototype` via `window.HubShoppingMixins.catalog`.
 *   Implements two `<hub-modal>` workspaces:
 *     - `shop-catalog`: Full-screen Product Catalog browser with sticky facet sidebar
 *       (Quick Views, Aisles, Stores, Brands, Dietary Claims), 5-tier search ranking,
 *       Grid/List toggle, bulk multi-select Add/Star, and inline active-list qty steppers.
 *     - `shop-catalog-detail`: Product DB inspector & editor (`update_history`, Open Food
 *       Facts enrichment, quick-add to list, and 2-step permanent catalog deletion).
 */
(() => {
  // Idempotent load guard so hot-reloads only overwrite when VER increases.
  const VER = 1;
  window.HubShoppingMixins = window.HubShoppingMixins || {};
  if ((window.HubShoppingMixins.__ver_catalog || 0) >= VER && window.HubShoppingMixins.catalog) return;
  window.HubShoppingMixins.__ver_catalog = VER;

  const { CLAIM_PRESET_CHIPS } = window.HubShoppingConst || {};

  class _ShopMixin_catalog {
  // ===========================================================================
  // Catalog State & Data Loading
  // ===========================================================================

  /** Canonical lowercase, whitespace-collapsed key used to join catalog entries with active items. */
  _normCatalogKey(entry) {
    return String((entry && (entry.key || entry.name)) || '').trim().toLowerCase().replace(/\s+/g, ' ');
  }

  /** Lazily initializes `_catalogState`, restoring Grid/List preference from sessionStorage. */
  _ensureCatalogState() {
    if (!this._catalogState || typeof this._catalogState !== 'object') {
      let savedCatView = 'grid';
      try {
        const sv = window.sessionStorage.getItem('hub_shop_cat_view');
        if (sv === 'list' || sv === 'grid') savedCatView = sv;
      } catch (_) {}
      this._catalogState = {
        loaded: false,
        loading: false,
        error: '',
        items: [],
        total: 0,
        q: '',
        quick: 'all',
        aisle: 'all',
        store: 'all',
        brand: '',
        claim: '',
        sort: 'popular',
        viewMode: savedCatView,
        selectMode: false,
        selectedKeys: new Set(),
        mobileFiltersOpen: false,
        applyStoreOverride: true,
        limit: 60,
        busyKeys: new Set(),
        bulkBusy: false,
      };
    }
    if (!(this._catalogState.selectedKeys instanceof Set)) this._catalogState.selectedKeys = new Set();
    if (!(this._catalogState.busyKeys instanceof Set)) this._catalogState.busyKeys = new Set();
    return this._catalogState;
  }

  /**
   * Opens `shop-catalog`, seeding immediately from cached `this._data.history` for instant
   * paint, then fetching the complete backend catalog if unloaded or if `history_total` drifted.
   */
  _openCatalogModal() {
    if (!window.HubModal) return;
    const st = this._ensureCatalogState();
    this._catalogOpen = true;
    if (!st.loaded && !st.items.length && this._data && Array.isArray(this._data.history)) {
      st.items = this._data.history.slice();
      st.total = Number(this._data.history_total != null ? this._data.history_total : st.items.length) || st.items.length;
    }
    this._renderCatalogModal();
    const expectedTotal = Number(this._data && this._data.history_total != null ? this._data.history_total : 0) || 0;
    if (!st.loaded || (expectedTotal > 0 && st.total !== expectedTotal)) {
      void this._loadCatalogData(false);
    }
  }

  _getCatalogModalRoot() {
    if (!this._catalogOpen || !this._catalogPortal || !this._catalogPortal.isOpen) return null;
    return this._catalogPortal.bodyEl || null;
  }

  /** Fetches the full product history catalog from backend and syncs `history_total` to topbar. */
  async _loadCatalogData(showToast = false) {
    const st = this._ensureCatalogState();
    if (st.loading) return;
    st.loading = true;
    st.error = '';
    if (this._catalogOpen) this._renderCatalogBody();
    try {
      const res = await this._apiCmd('catalog', {}, true);
      const items = Array.isArray(res && res.items) ? res.items : [];
      st.items = items;
      st.total = Number(res && res.total != null ? res.total : items.length) || items.length;
      st.loaded = true;
      st.loading = false;
      st.error = '';
      if (this._data) {
        this._data.history_total = st.total;
        this._renderTopbar();
      }
      if (this._catalogOpen) this._renderCatalogBody();
      if (showToast) {
        this._toast(`📚 Synced ${st.total} product${st.total === 1 ? '' : 's'} from database`, 'success');
      }
    } catch (err) {
      st.loading = false;
      st.error = (err && err.message) || 'Could not load product catalog';
      if (this._catalogOpen) this._renderCatalogBody();
      this._toast(`⚠️ ${st.error}`, 'error');
    }
  }

  // ===========================================================================
  // Facet Counting, Multi-Tier Search & Sorting
  // ===========================================================================

  /** Builds a normalized-name lookup of active list items so catalog cards can show live qty steppers. */
  _getCatalogActiveMap() {
    const map = new Map();
    const items = (this._data && Array.isArray(this._data.items)) ? this._data.items : [];
    for (const it of items) {
      const k = String((it && it.name) || '').trim().toLowerCase().replace(/\s+/g, ' ');
      if (!k) continue;
      map.set(k, {
        id: it.id,
        qty_num: this._displayQtyNum(it),
        checked: Boolean(it.checked),
      });
    }
    return map;
  }

  /**
   * Computes facet counts, applies active filters + multi-tier token search, sorts results,
   * and summarizes filtered price KPIs in a single pass.
   *
   * Search relevance tiers (lowest = best):
   *   0: exact or prefix match on product name
   *   1: all query tokens in product name
   *   2: all tokens in primary fields (name, brand, UPC, Walmart ID)
   *   3: all tokens in metadata (aisle, department, claims, store names)
   *   4: match only in ingredients/allergens (surfaces a `matchHint` badge)
   */
  _getFilteredCatalogData() {
    const st = this._ensureCatalogState();
    const rawItems = Array.isArray(st.items) ? st.items : [];
    const aisleMap = this._getAisleMap();
    const storeMap = this._getStoreMap();
    const activeMap = this._getCatalogActiveMap();

    const aisleCounts = new Map();
    const storeCounts = new Map();
    const brandCounts = new Map();
    const claimCounts = new Map();
    const quickCounts = {
      all: rawItems.length,
      staples: 0,
      not_on_list: 0,
      on_list: 0,
      priced: 0,
      multi_store: 0,
      has_claims: 0,
    };
    let unassignedStoreCount = 0;

    const prepared = rawItems.map((item) => {
      const key = this._normCatalogKey(item);
      const rawAisle = String((item && item.aisle) || '').trim().toLowerCase();
      const aisleId = (rawAisle && aisleMap[rawAisle]) ? rawAisle : 'other';
      const aisleMeta = aisleMap[aisleId] || { id: aisleId, name: aisleId, emoji: '🛒' };
      const brand = String((item && item.brand) || '').trim();
      const claims = this._getStapleClaims(item);
      const stores = Array.isArray(item && item.stores) ? item.stores : [];
      const sp = (item && item.store_prices && typeof item.store_prices === 'object') ? item.store_prices : {};
      const storeKeySet = new Set([...stores, ...Object.keys(sp)].map((s) => String(s || '').trim().toLowerCase()).filter(Boolean));
      const pricedStoreCount = Object.values(sp).filter((v) => {
        const p = this._parseStorePriceEntry(v);
        return Boolean(p && p.price > 0);
      }).length;
      const pInfo = this._resolveItemPrice(item, st.store === 'all' || st.store === 'any' ? 'all' : st.store, false);
      const anyPrice = this._resolveItemPrice(item, 'all', false);
      const onList = activeMap.get(key) || null;
      const isActiveOnList = Boolean(onList && !onList.checked);

      aisleCounts.set(aisleId, (aisleCounts.get(aisleId) || 0) + 1);
      if (!stores.length) unassignedStoreCount += 1;
      for (const sid of storeKeySet) storeCounts.set(sid, (storeCounts.get(sid) || 0) + 1);
      if (brand) brandCounts.set(brand, (brandCounts.get(brand) || 0) + 1);
      for (const c of claims) claimCounts.set(c, (claimCounts.get(c) || 0) + 1);

      if (item && item.is_staple) quickCounts.staples += 1;
      if (isActiveOnList) quickCounts.on_list += 1;
      else quickCounts.not_on_list += 1;
      if (anyPrice && anyPrice.price > 0) quickCounts.priced += 1;
      if (pricedStoreCount >= 2) quickCounts.multi_store += 1;
      if (claims.length > 0) quickCounts.has_claims += 1;

      return {
        item,
        key,
        aisleId,
        aisleMeta,
        brand,
        claims,
        stores,
        sp,
        storeKeySet,
        pricedStoreCount,
        pInfo,
        anyPrice,
        onList,
        isActiveOnList,
      };
    });

    // Self-heal stale facet selections if a catalog reload removed the last item for that facet.
    if (st.aisle !== 'all' && !aisleCounts.has(st.aisle)) st.aisle = 'all';
    if (st.claim && !claimCounts.has(st.claim)) st.claim = '';
    if (st.brand && !brandCounts.has(st.brand)) st.brand = '';
    if (st.store !== 'all' && st.store !== 'any' && !storeCounts.has(st.store)) st.store = 'all';

    const qTokens = String(st.q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    const qFull = qTokens.join(' ');
    const targetClaimLower = String(st.claim || '').trim().toLowerCase();
    const targetBrandLower = String(st.brand || '').trim().toLowerCase();

    const filtered = [];
    for (const entry of prepared) {
      const { item, aisleId, aisleMeta, brand, claims, stores, storeKeySet, pricedStoreCount, pInfo, anyPrice, isActiveOnList } = entry;
      if (st.quick === 'staples' && !(item && item.is_staple)) continue;
      if (st.quick === 'not_on_list' && isActiveOnList) continue;
      if (st.quick === 'on_list' && !isActiveOnList) continue;
      if (st.quick === 'priced' && !(anyPrice && anyPrice.price > 0)) continue;
      if (st.quick === 'multi_store' && pricedStoreCount < 2) continue;
      if (st.quick === 'has_claims' && !claims.length) continue;

      if (st.aisle !== 'all' && aisleId !== st.aisle) continue;
      if (st.store === 'any') {
        if (stores.length > 0) continue;
      } else if (st.store !== 'all') {
        if (!storeKeySet.has(st.store)) continue;
      }
      if (targetBrandLower && brand.toLowerCase() !== targetBrandLower) continue;
      if (targetClaimLower && !claims.some((c) => c.toLowerCase() === targetClaimLower)) continue;

      let matchTier = 0;
      let matchHint = '';
      if (qTokens.length) {
        const nameLow = String((item && item.name) || '').toLowerCase();
        const brandLow = brand.toLowerCase();
        const upcLow = String((item && item.upc) || '').toLowerCase();
        const usIdLow = String((item && (item.us_item_id || item.usItemId)) || '').toLowerCase();
        const primaryHay = `${nameLow} ${brandLow} ${upcLow} ${usIdLow}`;
        const storeLabels = Array.from(storeKeySet).map((sid) => {
          const sm = storeMap[sid];
          return sm ? `${sid} ${sm.short || ''} ${sm.name || ''}` : sid;
        }).join(' ').toLowerCase();
        const metaHay = [
          primaryHay,
          aisleMeta.name,
          aisleId,
          item && item.department,
          claims.join(' '),
          storeLabels,
        ].filter(Boolean).join(' ').toLowerCase();
        const ingLow = String((item && item.ingredients) || '').toLowerCase();
        const algLow = Array.isArray(item && item.allergens) ? item.allergens.join(' ').toLowerCase() : '';
        const fullHay = `${metaHay} ${ingLow} ${algLow}`;
        let allHit = true;
        for (const tok of qTokens) {
          if (!fullHay.includes(tok)) {
            allHit = false;
            break;
          }
        }
        if (!allHit) continue;
        if (nameLow === qFull || nameLow.startsWith(qFull)) {
          matchTier = 0;
        } else if (qTokens.every((t) => nameLow.includes(t))) {
          matchTier = 1;
        } else if (qTokens.every((t) => primaryHay.includes(t))) {
          matchTier = 2;
        } else if (qTokens.every((t) => metaHay.includes(t))) {
          matchTier = 3;
        } else {
          matchTier = 4;
          matchHint = qTokens.some((t) => ingLow.includes(t)) ? 'In ingredients' : 'In allergens';
        }
      }
      entry.matchTier = matchTier;
      entry.matchHint = matchHint;
      entry.sortPrice = pInfo && pInfo.price > 0 ? pInfo.price : 0;
      filtered.push(entry);
    }

    const sortMode = st.sort || 'popular';
    filtered.sort((a, b) => {
      if (sortMode === 'recent') {
        if (qTokens.length && a.matchTier !== b.matchTier) return a.matchTier - b.matchTier;
        const dt = (Number(b.item.last_used) || 0) - (Number(a.item.last_used) || 0);
        if (dt !== 0) return dt;
        const dc = (Number(b.item.count) || 0) - (Number(a.item.count) || 0);
        if (dc !== 0) return dc;
        return String(a.item.name || '').localeCompare(String(b.item.name || ''));
      }
      if (sortMode === 'name') {
        return String(a.item.name || '').localeCompare(String(b.item.name || ''));
      }
      if (sortMode === 'price_asc') {
        // Push unpriced items to the bottom in both ascending and descending price sorts.
        const ap = a.sortPrice > 0 ? a.sortPrice : Number.POSITIVE_INFINITY;
        const bp = b.sortPrice > 0 ? b.sortPrice : Number.POSITIVE_INFINITY;
        if (ap !== bp) return ap - bp;
        return String(a.item.name || '').localeCompare(String(b.item.name || ''));
      }
      if (sortMode === 'price_desc') {
        const aHas = a.sortPrice > 0;
        const bHas = b.sortPrice > 0;
        if (aHas !== bHas) return aHas ? -1 : 1;
        if (a.sortPrice !== b.sortPrice) return b.sortPrice - a.sortPrice;
        return String(a.item.name || '').localeCompare(String(b.item.name || ''));
      }
      if (sortMode === 'stores') {
        const ds = b.storeKeySet.size - a.storeKeySet.size;
        if (ds !== 0) return ds;
        const dp = b.pricedStoreCount - a.pricedStoreCount;
        if (dp !== 0) return dp;
        return (Number(b.item.count) || 0) - (Number(a.item.count) || 0);
      }
      if (qTokens.length && a.matchTier !== b.matchTier) return a.matchTier - b.matchTier;
      const dc = (Number(b.item.count) || 0) - (Number(a.item.count) || 0);
      if (dc !== 0) return dc;
      const dt = (Number(b.item.last_used) || 0) - (Number(a.item.last_used) || 0);
      if (dt !== 0) return dt;
      return String(a.item.name || '').localeCompare(String(b.item.name || ''));
    });

    let priceSum = 0;
    let priceCount = 0;
    let minPrice = Number.POSITIVE_INFINITY;
    let maxPrice = 0;
    for (const e of filtered) {
      if (e.sortPrice > 0) {
        priceSum += e.sortPrice;
        priceCount += 1;
        if (e.sortPrice < minPrice) minPrice = e.sortPrice;
        if (e.sortPrice > maxPrice) maxPrice = e.sortPrice;
      }
    }

    return {
      filtered,
      aisleCounts,
      storeCounts,
      brandCounts,
      claimCounts,
      quickCounts,
      unassignedStoreCount,
      totalCount: rawItems.length,
      avgPrice: priceCount ? Math.round((priceSum / priceCount) * 100) / 100 : 0,
      minPrice: priceCount ? minPrice : 0,
      maxPrice: priceCount ? maxPrice : 0,
    };
  }

  // ===========================================================================
  // Interactive Product Catalog Workspace Modal (shop-catalog)
  // ===========================================================================

  /**
   * Mounts the static `#catPageShell` frame once (keeping search `<input>` focus/caret intact
   * across filter changes) and delegates dynamic slot updates to `_renderCatalogBody()`.
   */
  _renderCatalogModal() {
    if (!window.HubModal) return;
    const st = this._ensureCatalogState();
    const portal = window.HubModal.getPortal('shop-catalog', {
      title: '📚 Product Catalog',
      maxWidth: 'min(1240px, 95vw)',
      flush: false,
      extraCss: this._getModalExtraCss(),
      onClose: () => {
        this._catalogOpen = false;
      },
    });
    this._catalogPortal = portal;
    portal.open();
    const root = portal.bodyEl;
    if (!root) return;

    if (!root.querySelector('#catPageShell')) {
      root.innerHTML = `
        <div class="cat-page" id="catPageShell">
          <div class="sh-shop-panel cat-cmd-card">
            <div class="cat-cmd-top">
              <div class="cat-search-wrap">
                <span style="font-size:15px;opacity:.85;">🔍</span>
                <input type="search" class="cat-search-input" id="catPageSearchInput" value="${this._esc(st.q)}" placeholder="Search all products by name, brand, UPC, aisle, store, claim, or ingredient..." autocomplete="off">
                <button type="button" class="dietary-clear-btn" id="catPageSearchClear" title="Clear search" style="${st.q ? '' : 'display:none;'}">✕</button>
              </div>
              <div class="cat-cmd-controls">
                <div class="cat-seg-toggle" role="group" aria-label="Catalog view layout">
                  <button type="button" class="cat-seg-btn ${st.viewMode === 'grid' ? 'active' : ''}" id="catViewGridBtn" title="Card Grid View">⊞ Grid</button>
                  <button type="button" class="cat-seg-btn ${st.viewMode === 'list' ? 'active' : ''}" id="catViewListBtn" title="Compact List View">☰ List</button>
                </div>
                <button type="button" class="shop-btn sm ${st.selectMode ? 'primary' : ''}" id="catSelectModeBtn">☑ Select</button>
                <button type="button" class="shop-btn sm cat-mobile-filter-btn ${st.mobileFiltersOpen ? 'primary' : ''}" id="catMobileFiltersBtn">🎛️ Filters</button>
                <button type="button" class="shop-btn sm" id="catRefreshDbBtn" title="Reload full product database">↻</button>
              </div>
            </div>
            <div class="cat-sort-row" id="catSortSlot"></div>
            <div id="catActiveChipsSlot"></div>
            <div id="catBulkBarSlot"></div>
          </div>

          <div class="cat-mobile-strips" id="catMobileStripsSlot"></div>

          <div class="cat-workspace">
            <aside class="cat-sidebar ${st.mobileFiltersOpen ? 'mobile-open' : ''}" id="catSidebarSlot"></aside>
            <div class="cat-stage" id="catStageSlot"></div>
          </div>
        </div>
      `;

      const searchIn = root.querySelector('#catPageSearchInput');
      const clearBtn = root.querySelector('#catPageSearchClear');
      if (searchIn) {
        searchIn.addEventListener('input', () => {
          st.q = searchIn.value;
          st.limit = 60;
          if (clearBtn) clearBtn.style.display = st.q ? '' : 'none';
          this._renderCatalogBody();
        });
        searchIn.addEventListener('keydown', (e) => {
          if (e.key === 'Escape' && st.q) {
            st.q = '';
            st.limit = 60;
            searchIn.value = '';
            if (clearBtn) clearBtn.style.display = 'none';
            this._renderCatalogBody();
          }
        });
      }
      if (clearBtn) {
        clearBtn.addEventListener('click', () => {
          st.q = '';
          st.limit = 60;
          if (searchIn) {
            searchIn.value = '';
            searchIn.focus();
          }
          clearBtn.style.display = 'none';
          this._renderCatalogBody();
        });
      }
      root.querySelector('#catViewGridBtn')?.addEventListener('click', () => {
        st.viewMode = 'grid';
        try { window.sessionStorage.setItem('hub_shop_cat_view', 'grid'); } catch (_) {}
        this._renderCatalogBody();
      });
      root.querySelector('#catViewListBtn')?.addEventListener('click', () => {
        st.viewMode = 'list';
        try { window.sessionStorage.setItem('hub_shop_cat_view', 'list'); } catch (_) {}
        this._renderCatalogBody();
      });
      root.querySelector('#catSelectModeBtn')?.addEventListener('click', () => {
        st.selectMode = !st.selectMode;
        if (!st.selectMode) st.selectedKeys.clear();
        this._renderCatalogBody();
      });
      root.querySelector('#catMobileFiltersBtn')?.addEventListener('click', () => {
        st.mobileFiltersOpen = !st.mobileFiltersOpen;
        this._renderCatalogBody();
      });
      root.querySelector('#catRefreshDbBtn')?.addEventListener('click', () => this._loadCatalogData(true));
      // Capture-phase error listener replaces broken product thumbnails with their aisle emoji fallback.
      root.addEventListener('error', (e) => {
        const img = e.target;
        if (!img || img.tagName !== 'IMG') return;
        if (img.classList.contains('cat-card-img')) {
          const emoji = img.getAttribute('data-fallback-emoji') || '🛒';
          const span = document.createElement('span');
          span.className = 'cat-card-emoji';
          span.textContent = emoji;
          img.replaceWith(span);
        } else if (img.classList.contains('cat-list-img')) {
          const emoji = img.getAttribute('data-fallback-emoji') || '🛒';
          const wrap = img.parentElement;
          if (wrap) wrap.innerHTML = `<span style="font-size:22px;line-height:1;">${this._esc(emoji)}</span>`;
        }
      }, true);
    } else {
      const searchIn = root.querySelector('#catPageSearchInput');
      const clearBtn = root.querySelector('#catPageSearchClear');
      if (searchIn && searchIn.value !== st.q) searchIn.value = st.q;
      if (clearBtn) clearBtn.style.display = st.q ? '' : 'none';
    }

    this._renderCatalogBody();
  }

  _resetCatalogFilters() {
    const st = this._ensureCatalogState();
    st.q = '';
    st.quick = 'all';
    st.aisle = 'all';
    st.store = 'all';
    st.brand = '';
    st.claim = '';
    st.limit = 60;
    const root = this._getCatalogModalRoot();
    const searchIn = root && root.querySelector('#catPageSearchInput');
    const clearBtn = root && root.querySelector('#catPageSearchClear');
    if (searchIn) searchIn.value = '';
    if (clearBtn) clearBtn.style.display = 'none';
    this._renderCatalogBody();
  }

  /**
   * Re-renders dynamic catalog slots (sort bar, active chips, bulk bar, mobile strips,
   * desktop facet sidebar, and paginated Grid/List stage) without disturbing the search box.
   */
  _renderCatalogBody() {
    const root = this._getCatalogModalRoot();
    if (!root || !root.querySelector('#catPageShell')) return;
    const st = this._ensureCatalogState();

    const aisles = this._getAisles();
    const aisleMap = this._getAisleMap();
    const settings = this._getSettings();
    const storeMap = this._getStoreMap();
    const selStore = (
      settings.store_mode &&
      this._selectedStore &&
      this._selectedStore !== 'all' &&
      this._selectedStore !== 'any' &&
      storeMap[this._selectedStore]
    ) ? this._selectedStore : '';
    const selStoreLabel = selStore ? (storeMap[selStore].short || storeMap[selStore].name) : '';

    const data = this._getFilteredCatalogData();
    const totalMatched = data.filtered.length;
    const shownEntries = data.filtered.slice(0, st.limit);
    const remaining = Math.max(0, totalMatched - shownEntries.length);

    // Sync top command toggle states
    root.querySelector('#catViewGridBtn')?.classList.toggle('active', st.viewMode === 'grid');
    root.querySelector('#catViewListBtn')?.classList.toggle('active', st.viewMode === 'list');
    const selBtn = root.querySelector('#catSelectModeBtn');
    if (selBtn) {
      selBtn.classList.toggle('primary', Boolean(st.selectMode));
      selBtn.textContent = st.selectMode ? `✓ Done (${st.selectedKeys.size})` : '☑ Select';
    }
    const mobBtn = root.querySelector('#catMobileFiltersBtn');
    const activeFilterCount =
      (st.quick !== 'all' ? 1 : 0) +
      (st.aisle !== 'all' ? 1 : 0) +
      (st.store !== 'all' ? 1 : 0) +
      (st.brand ? 1 : 0) +
      (st.claim ? 1 : 0);
    if (mobBtn) {
      mobBtn.classList.toggle('primary', Boolean(st.mobileFiltersOpen || activeFilterCount > 0));
      mobBtn.textContent = activeFilterCount > 0 ? `🎛️ Filters (${activeFilterCount})` : '🎛️ Filters';
    }
    const refBtn = root.querySelector('#catRefreshDbBtn');
    if (refBtn) {
      refBtn.disabled = Boolean(st.loading);
      refBtn.textContent = st.loading ? '…' : '↻';
    }
    const clearBtn = root.querySelector('#catPageSearchClear');
    if (clearBtn) clearBtn.style.display = st.q ? '' : 'none';

    // 1. Sort Pills Bar
    const sortSlot = root.querySelector('#catSortSlot');
    if (sortSlot) {
      const sortOpts = [
        ['popular', '🔥 Most Bought'],
        ['recent', '🕒 Recent'],
        ['name', '🔤 A–Z'],
        ['price_asc', '💲 Price ↑'],
        ['price_desc', '💎 Price ↓'],
        ['stores', '🏬 Most Stores'],
      ];
      sortSlot.innerHTML = `
        <div class="cat-sort-strip">
          ${sortOpts.map(([id, lbl]) => `
            <button type="button" class="cat-sort-pill ${st.sort === id ? 'active' : ''}" data-cat-sort="${id}">${lbl}</button>
          `).join('')}
        </div>
        ${st.loading ? `<span style="font-size:11.5px;font-weight:800;color:#7dd3fc;">⏳ Syncing full catalog...</span>` : ''}
      `;
      sortSlot.querySelectorAll('[data-cat-sort]').forEach((b) => {
        b.addEventListener('click', () => {
          st.sort = b.getAttribute('data-cat-sort') || 'popular';
          this._renderCatalogBody();
        });
      });
    }

    // 2. Active Filter Chips
    const chipsSlot = root.querySelector('#catActiveChipsSlot');
    if (chipsSlot) {
      const chips = [];
      const quickLabels = {
        staples: '⭐ Weekly Staples',
        not_on_list: '🛒 Not on List',
        on_list: '✅ On List Now',
        priced: '💲 Priced Only',
        multi_store: '⚖️ Multi-Store Compared',
        has_claims: '🧬 Has Claims',
      };
      if (st.quick !== 'all' && quickLabels[st.quick]) {
        chips.push({ kind: 'quick', label: quickLabels[st.quick] });
      }
      if (st.aisle !== 'all') {
        const am = aisleMap[st.aisle] || { emoji: '🛒', name: st.aisle };
        chips.push({ kind: 'aisle', label: `${am.emoji} ${am.name}` });
      }
      if (st.store !== 'all') {
        const sm = storeMap[st.store];
        chips.push({ kind: 'store', label: `🏬 ${st.store === 'any' ? 'Unassigned' : (sm ? (sm.short || sm.name) : st.store)}` });
      }
      if (st.brand) {
        chips.push({ kind: 'brand', label: `🏷️ ${st.brand}` });
      }
      if (st.claim) {
        const cs = this._claimBadgeStyle(st.claim);
        chips.push({ kind: 'claim', label: `${cs.emoji} ${st.claim}` });
      }
      if (String(st.q || '').trim()) {
        chips.push({ kind: 'q', label: `🔍 "${String(st.q).trim()}"` });
      }
      if (chips.length) {
        chipsSlot.innerHTML = `
          <div class="cat-active-chips">
            ${chips.map((c) => `<button type="button" class="cat-active-chip" data-cat-clear-chip="${c.kind}">${this._esc(c.label)} ✕</button>`).join('')}
            ${chips.length > 1 ? `<button type="button" class="cat-active-chip reset" id="catClearAllChipsBtn">Reset All</button>` : ''}
          </div>
        `;
        chipsSlot.querySelectorAll('[data-cat-clear-chip]').forEach((b) => {
          b.addEventListener('click', () => {
            const k = b.getAttribute('data-cat-clear-chip');
            if (k === 'quick') st.quick = 'all';
            else if (k === 'aisle') st.aisle = 'all';
            else if (k === 'store') st.store = 'all';
            else if (k === 'brand') st.brand = '';
            else if (k === 'claim') st.claim = '';
            else if (k === 'q') {
              st.q = '';
              const si = root.querySelector('#catPageSearchInput');
              if (si) si.value = '';
            }
            st.limit = 60;
            this._renderCatalogBody();
          });
        });
        chipsSlot.querySelector('#catClearAllChipsBtn')?.addEventListener('click', () => this._resetCatalogFilters());
      } else {
        chipsSlot.innerHTML = '';
      }
    }

    // 3. Bulk Multi-Select Bar
    const bulkSlot = root.querySelector('#catBulkBarSlot');
    if (bulkSlot) {
      if (st.selectMode) {
        const selCnt = st.selectedKeys.size;
        bulkSlot.innerHTML = `
          <div class="cat-bulk-bar">
            <span style="font-size:13px;font-weight:900;color:#f0f9ff;">☑ ${selCnt} product${selCnt === 1 ? '' : 's'} selected</span>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <button type="button" class="shop-btn sm success" id="catBulkAddBtn" ${st.bulkBusy || selCnt === 0 ? 'disabled' : ''}>
                ${st.bulkBusy ? '⏳ Adding...' : `➕ Add Selected (${selCnt})`}
              </button>
              <button type="button" class="shop-btn sm" id="catBulkStarBtn" ${st.bulkBusy || selCnt === 0 ? 'disabled' : ''}>⭐ Star Selected</button>
              <button type="button" class="shop-btn sm" id="catBulkAllVisBtn" ${st.bulkBusy || !shownEntries.length ? 'disabled' : ''}>Select Visible (${shownEntries.length})</button>
              <button type="button" class="shop-btn sm" id="catBulkClearBtn" ${st.bulkBusy || selCnt === 0 ? 'disabled' : ''}>Clear</button>
            </div>
          </div>
        `;
        bulkSlot.querySelector('#catBulkAddBtn')?.addEventListener('click', () => this._bulkAddSelectedCatalog(selStore && st.applyStoreOverride ? selStore : ''));
        bulkSlot.querySelector('#catBulkStarBtn')?.addEventListener('click', () => this._bulkStarSelectedCatalog());
        bulkSlot.querySelector('#catBulkAllVisBtn')?.addEventListener('click', () => {
          shownEntries.forEach((e) => st.selectedKeys.add(e.key));
          this._renderCatalogBody();
        });
        bulkSlot.querySelector('#catBulkClearBtn')?.addEventListener('click', () => {
          st.selectedKeys.clear();
          this._renderCatalogBody();
        });
      } else {
        bulkSlot.innerHTML = '';
      }
    }

    // 4. Mobile Fast Aisle & Store Strips (<= 1080px)
    const mobStrips = root.querySelector('#catMobileStripsSlot');
    if (mobStrips) {
      const presentAisles = aisles.filter((a) => data.aisleCounts.has(a.id));
      const presentStores = settings.stores.filter((s) => data.storeCounts.has(s.id));
      mobStrips.innerHTML = `
        <div class="cat-hstrip">
          <button type="button" class="cat-sort-pill ${st.aisle === 'all' ? 'active' : ''}" data-mob-aisle="all">All Aisles (${data.totalCount})</button>
          ${presentAisles.map((a) => `
            <button type="button" class="cat-sort-pill ${st.aisle === a.id ? 'active' : ''}" data-mob-aisle="${this._esc(a.id)}">${a.emoji} ${this._esc(a.name)} (${data.aisleCounts.get(a.id)})</button>
          `).join('')}
        </div>
        ${presentStores.length ? `
          <div class="cat-hstrip">
            <button type="button" class="cat-sort-pill ${st.store === 'all' ? 'active' : ''}" data-mob-store="all">All Stores</button>
            ${presentStores.map((s) => `
              <button type="button" class="cat-sort-pill ${st.store === s.id ? 'active' : ''}" data-mob-store="${this._esc(s.id)}">
                <span class="store-dot" style="background:${this._esc(s.color || '#38bdf8')};"></span>
                <span>${this._esc(s.short || s.name)}</span>
                <span class="pill-sub">${data.storeCounts.get(s.id)}</span>
              </button>
            `).join('')}
          </div>
        ` : ''}
      `;
      mobStrips.querySelectorAll('[data-mob-aisle]').forEach((b) => {
        b.addEventListener('click', () => {
          st.aisle = b.getAttribute('data-mob-aisle') || 'all';
          st.limit = 60;
          this._renderCatalogBody();
        });
      });
      mobStrips.querySelectorAll('[data-mob-store]').forEach((b) => {
        b.addEventListener('click', () => {
          const nextS = b.getAttribute('data-mob-store') || 'all';
          st.store = (st.store === nextS && nextS !== 'all') ? 'all' : nextS;
          st.limit = 60;
          this._renderCatalogBody();
        });
      });
    }

    // 5. Left Interactive Facet Sidebar
    const sidebar = root.querySelector('#catSidebarSlot');
    if (sidebar) {
      sidebar.classList.toggle('mobile-open', Boolean(st.mobileFiltersOpen));
      const sortedBrands = Array.from(data.brandCounts.entries()).sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]));
      const topBrands = sortedBrands.filter(([, cnt]) => cnt >= 2).slice(0, 10);
      const sortedClaims = Array.from(data.claimCounts.entries()).sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]));
      const presentAisles = aisles.filter((a) => data.aisleCounts.has(a.id));
      const presentStores = settings.stores.filter((s) => data.storeCounts.has(s.id));

      const quickItems = [
        ['all', '📦 All Products', data.quickCounts.all],
        ['staples', '⭐ Weekly Staples', data.quickCounts.staples],
        ['not_on_list', '🛒 Not on List', data.quickCounts.not_on_list],
        ['on_list', '✅ On List Now', data.quickCounts.on_list],
        ['priced', '💲 Priced Only', data.quickCounts.priced],
        ['multi_store', '⚖️ Multi-Store Compared', data.quickCounts.multi_store],
        ['has_claims', '🧬 Dietary Claims', data.quickCounts.has_claims],
      ];

      sidebar.innerHTML = `
        <div class="sh-shop-panel cat-facet-card">
          <div class="cat-facet-sec">
            <div class="cat-facet-title">
              <span>Quick Views</span>
              ${activeFilterCount > 0 ? `<button type="button" class="dietary-clear-btn" id="catSideResetBtn" title="Reset filters" style="width:auto;padding:0 8px;font-size:10.5px;">Reset</button>` : ''}
            </div>
            <div class="cat-facet-list">
              ${quickItems.map(([qid, lbl, cnt]) => `
                <button type="button" class="cat-facet-row ${st.quick === qid ? 'active' : ''}" data-side-quick="${qid}">
                  <span class="cat-facet-row-left">${lbl}</span>
                  <span class="cat-facet-cnt">${cnt}</span>
                </button>
              `).join('')}
            </div>
          </div>

          <div class="cat-facet-sec">
            <div class="cat-facet-title"><span>Aisles</span></div>
            <div class="cat-facet-list">
              <button type="button" class="cat-facet-row ${st.aisle === 'all' ? 'active' : ''}" data-side-aisle="all">
                <span class="cat-facet-row-left">🏪 All Aisles</span>
                <span class="cat-facet-cnt">${data.totalCount}</span>
              </button>
              ${presentAisles.map((a) => `
                <button type="button" class="cat-facet-row ${st.aisle === a.id ? 'active' : ''}" data-side-aisle="${this._esc(a.id)}">
                  <span class="cat-facet-row-left">${a.emoji} ${this._esc(a.name)}</span>
                  <span class="cat-facet-cnt">${data.aisleCounts.get(a.id)}</span>
                </button>
              `).join('')}
            </div>
          </div>

          ${presentStores.length || data.unassignedStoreCount ? `
            <div class="cat-facet-sec">
              <div class="cat-facet-title"><span>Stores</span></div>
              <div class="cat-facet-chips">
                <button type="button" class="cat-facet-chip ${st.store === 'all' ? 'active' : ''}" data-side-store="all">All</button>
                ${presentStores.map((s) => `
                  <button type="button" class="cat-facet-chip ${st.store === s.id ? 'active' : ''}" data-side-store="${this._esc(s.id)}">
                    <span class="store-dot" style="background:${this._esc(s.color || '#38bdf8')};width:7px;height:7px;"></span>
                    <span>${this._esc(s.short || s.name)}</span>
                    <span class="pill-sub">${data.storeCounts.get(s.id)}</span>
                  </button>
                `).join('')}
                ${data.unassignedStoreCount > 0 ? `
                  <button type="button" class="cat-facet-chip ${st.store === 'any' ? 'active' : ''}" data-side-store="any">Unassigned <span class="pill-sub">${data.unassignedStoreCount}</span></button>
                ` : ''}
              </div>
            </div>
          ` : ''}

          ${sortedBrands.length ? `
            <div class="cat-facet-sec">
              <div class="cat-facet-title"><span>Brands (${sortedBrands.length})</span></div>
              ${topBrands.length ? `
                <div class="cat-facet-chips">
                  ${topBrands.map(([br, cnt]) => `
                    <button type="button" class="cat-facet-chip ${st.brand === br ? 'active' : ''}" data-side-brand="${this._esc(br)}">
                      <span>${this._esc(br)}</span>
                      <span class="pill-sub">${cnt}</span>
                    </button>
                  `).join('')}
                </div>
              ` : ''}
              <select class="cat-brand-select" id="catBrandSelect" aria-label="Filter by brand">
                <option value="" ${!st.brand ? 'selected' : ''}>All Brands (${sortedBrands.length})</option>
                ${sortedBrands.map(([br, cnt]) => `
                  <option value="${this._esc(br)}" ${st.brand === br ? 'selected' : ''}>${this._esc(br)} (${cnt})</option>
                `).join('')}
              </select>
            </div>
          ` : ''}

          ${sortedClaims.length ? `
            <div class="cat-facet-sec">
              <div class="cat-facet-title"><span>Dietary &amp; Claims</span></div>
              <div class="cat-facet-chips">
                ${sortedClaims.map(([cl, cnt]) => {
                  const cs = this._claimBadgeStyle(cl);
                  const isOn = st.claim === cl;
                  return `
                    <button type="button" class="cat-facet-chip ${isOn ? 'active' : ''}" data-side-claim="${this._esc(cl)}" style="${isOn ? '' : `border-color:${cs.border};color:${cs.color};background:${cs.bg};`}">
                      <span>${cs.emoji} ${this._esc(cl)}</span>
                      <span class="pill-sub">${cnt}</span>
                    </button>
                  `;
                }).join('')}
              </div>
            </div>
          ` : ''}
        </div>
      `;

      sidebar.querySelector('#catSideResetBtn')?.addEventListener('click', () => this._resetCatalogFilters());
      sidebar.querySelectorAll('[data-side-quick]').forEach((b) => {
        b.addEventListener('click', () => {
          const qid = b.getAttribute('data-side-quick') || 'all';
          st.quick = (st.quick === qid && qid !== 'all') ? 'all' : qid;
          st.limit = 60;
          this._renderCatalogBody();
        });
      });
      sidebar.querySelectorAll('[data-side-aisle]').forEach((b) => {
        b.addEventListener('click', () => {
          const aid = b.getAttribute('data-side-aisle') || 'all';
          st.aisle = (st.aisle === aid && aid !== 'all') ? 'all' : aid;
          st.limit = 60;
          this._renderCatalogBody();
        });
      });
      sidebar.querySelectorAll('[data-side-store]').forEach((b) => {
        b.addEventListener('click', () => {
          const sid = b.getAttribute('data-side-store') || 'all';
          st.store = (st.store === sid && sid !== 'all') ? 'all' : sid;
          st.limit = 60;
          this._renderCatalogBody();
        });
      });
      sidebar.querySelectorAll('[data-side-brand]').forEach((b) => {
        b.addEventListener('click', () => {
          const br = b.getAttribute('data-side-brand') || '';
          st.brand = st.brand === br ? '' : br;
          st.limit = 60;
          this._renderCatalogBody();
        });
      });
      sidebar.querySelector('#catBrandSelect')?.addEventListener('change', (e) => {
        st.brand = e.target.value || '';
        st.limit = 60;
        this._renderCatalogBody();
      });
      sidebar.querySelectorAll('[data-side-claim]').forEach((b) => {
        b.addEventListener('click', () => {
          const cl = b.getAttribute('data-side-claim') || '';
          st.claim = st.claim === cl ? '' : cl;
          st.limit = 60;
          this._renderCatalogBody();
        });
      });
    }

    // 6. Right Main Interactive Stage (KPI Bar + Grid/List + Load More)
    const stage = root.querySelector('#catStageSlot');
    if (!stage) return;

    if (st.loading && !data.totalCount) {
      stage.innerHTML = `<div class="sh-shop-panel" style="align-items:center;text-align:center;padding:36px 18px;color:#94a3b8;font-weight:800;">⏳ Loading full product catalog...</div>`;
      return;
    }

    if (!totalMatched) {
      const typedQ = String(st.q || '').trim();
      stage.innerHTML = `
        <div class="sh-shop-panel" style="align-items:center;text-align:center;padding:34px 18px;">
          <div style="font-size:36px;">🔎</div>
          <div style="font-size:17px;font-weight:900;color:#ffffff;">No Matching Products</div>
          <div style="font-size:13px;color:#94a3b8;max-width:440px;">
            Try clearing a filter or searching by a different name, brand, UPC, store, or dietary claim.
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center;margin-top:6px;">
            ${activeFilterCount > 0 || typedQ ? `<button type="button" class="shop-btn" id="catEmptyResetBtn">✕ Reset Filters</button>` : ''}
            ${typedQ ? `<button type="button" class="shop-btn primary" id="catEmptyAddBtn">➕ Add "${this._esc(typedQ)}" to List</button>` : ''}
          </div>
        </div>
      `;
      stage.querySelector('#catEmptyResetBtn')?.addEventListener('click', () => this._resetCatalogFilters());
      stage.querySelector('#catEmptyAddBtn')?.addEventListener('click', async () => {
        const params = { name: typedQ, qty: '1', added_by: this._currentUserName() };
        if (selStore && st.applyStoreOverride) params.stores = selStore;
        try {
          await this._apiCmd('add', params);
          this._toast(`🛒 Added "${typedQ}" to list`, 'success');
          await this._loadCatalogData(false);
        } catch (err) {
          this._toast(`⚠️ ${err.message}`, 'error');
        }
      });
      return;
    }

    const listMetrics = this._getFilteredMetrics();
    const kpiBarHtml = `
      <div class="sh-shop-panel cat-kpi-bar">
        <div class="cat-kpi-stats">
          <span>Showing ${shownEntries.length} of ${totalMatched} product${totalMatched === 1 ? '' : 's'}${totalMatched !== data.totalCount ? ` (${data.totalCount} in DB)` : ''}</span>
          ${data.avgPrice > 0 ? `<span class="cat-kpi-sub">· Avg ${this._fmtMoney(data.avgPrice)} (${this._fmtMoney(data.minPrice)}–${this._fmtMoney(data.maxPrice)})</span>` : ''}
          <span class="cat-live-list-pill">🛒 ${listMetrics.activeCount} To Buy · ${this._fmtMoney(listMetrics.listTotal)}</span>
        </div>
        ${selStore ? `
          <label class="cat-store-tag-opt">
            <input type="checkbox" class="sm-chk" id="catStageStoreTagChk" ${st.applyStoreOverride ? 'checked' : ''} style="width:16px;height:16px;">
            <span>Tag added → <strong>${this._esc(selStoreLabel)}</strong></span>
          </label>
        ` : ''}
      </div>
    `;

    const renderActionControl = (entry, compact = false) => {
      const { key, onList, isActiveOnList } = entry;
      const isBusy = st.busyKeys.has(key);
      if (isActiveOnList && onList && onList.id) {
        const qNum = onList.qty_num || 1;
        return `
          <div class="cat-onlist-bar">
            <span class="cat-onlist-lbl">✓ On List</span>
            <div class="qty-stepper" style="border-color:rgba(52,211,153,0.45);">
              <button type="button" class="qty-step-btn${qNum <= 1 ? ' is-min' : ''}" data-cat-qty-dec="${this._esc(onList.id)}" ${qNum <= 1 ? 'disabled' : ''} title="Decrease quantity">−</button>
              <span class="qty-step-val">${qNum}</span>
              <button type="button" class="qty-step-btn" data-cat-qty-inc="${this._esc(onList.id)}" ${qNum >= 99 ? 'disabled' : ''} title="Increase quantity">+</button>
            </div>
          </div>
        `;
      }
      const lbl = isBusy ? 'Adding...' : (onList && onList.checked ? '🛒 In Cart · +1' : (compact ? '+ Add' : '+ Add to List'));
      return `<button type="button" class="cat-card-add-btn" data-cat-add="${this._esc(key)}" ${isBusy ? 'disabled' : ''}>${lbl}</button>`;
    };

    let itemsHtml = '';
    if (st.viewMode === 'list') {
      itemsHtml = `
        <div class="cat-list-view">
          ${shownEntries.map((entry) => {
            const { item, key, aisleMeta, brand, claims, stores, sp, pInfo, isActiveOnList } = entry;
            const isSelected = st.selectedKeys.has(key);
            const buys = Number(item.count) || 0;
            const bestStore = this._getBestStoreInfo(item, storeMap);
            const storeIds = Array.from(new Set([...stores, ...Object.keys(sp)])).filter(Boolean);
            return `
              <div class="cat-list-row ${isActiveOnList ? 'on-list' : ''} ${isSelected ? 'is-selected' : ''}">
                ${st.selectMode ? `<input type="checkbox" class="cat-sel-chk" data-cat-sel="${this._esc(key)}" ${isSelected ? 'checked' : ''}>` : ''}
                <div class="cat-list-thumb" data-cat-open="${this._esc(key)}">
                  ${item.image_url
                    ? `<img class="cat-list-img" src="${this._esc(item.image_url)}" alt="" loading="lazy" data-fallback-emoji="${this._esc(aisleMeta.emoji)}">`
                    : `<span style="font-size:22px;line-height:1;">${aisleMeta.emoji}</span>`}
                </div>
                <div class="cat-list-mid" data-cat-open="${this._esc(key)}">
                  <div class="shop-item-top">
                    <span class="shop-item-name">${this._esc(item.name)}</span>
                    ${brand ? `<span class="shop-brand-pill">${this._esc(brand)}</span>` : ''}
                  </div>
                  <div class="shop-item-meta">
                    <span>${aisleMeta.emoji} ${this._esc(aisleMeta.name)}</span>
                    ${pInfo ? `<span class="price-badge ${pInfo.source === 'exact' ? 'exact' : 'est'}">${pInfo.source === 'exact' ? '' : 'Est. '}$${pInfo.price.toFixed(2)}</span>` : ''}
                    ${bestStore ? `<span class="best-badge">Best: ${this._esc(bestStore.short)} $${bestStore.price.toFixed(2)}</span>` : ''}
                    ${storeIds.slice(0, 4).map((sid) => {
                      const sm = storeMap[sid];
                      const col = sm ? sm.color : '#38bdf8';
                      const lbl = sm ? (sm.short || sm.name) : sid;
                      const spE = this._parseStorePriceEntry(sp[sid]);
                      return `<span class="store-chip" style="border-color:${this._esc(col)}66;"><span class="store-dot" style="background:${this._esc(col)};width:6px;height:6px;"></span>${this._esc(lbl)}${spE ? ` $${spE.price.toFixed(2)}` : ''}</span>`;
                    }).join('')}
                    ${buys > 0 ? `<span style="color:#7dd3fc;font-weight:800;">Bought ${buys}×</span>` : ''}
                    ${entry.matchHint ? `<span class="shop-qty-pill" style="color:#fde68a;border-color:rgba(251,191,36,0.42);background:rgba(245,158,11,0.16);">${this._esc(entry.matchHint)}</span>` : ''}
                    ${claims.slice(0, 3).map((c) => this._renderClaimPill(c, true)).join('')}
                  </div>
                </div>
                <div class="cat-list-right">
                  <button type="button" class="cat-star-fab ${item.is_staple ? 'on' : ''}" data-cat-star="${this._esc(key)}" title="${item.is_staple ? 'Remove from Weekly Staples' : 'Pin to Weekly Staples'}">${item.is_staple ? '⭐' : '☆'}</button>
                  <div style="min-width:128px;display:flex;">${renderActionControl(entry, true)}</div>
                  <button type="button" class="cat-edit-btn" data-cat-open="${this._esc(key)}" title="Inspect / Edit product">✏️</button>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      `;
    } else {
      itemsHtml = `
        <div class="cat-grid">
          ${shownEntries.map((entry) => {
            const { item, key, aisleMeta, brand, claims, stores, sp, pInfo, isActiveOnList } = entry;
            const isSelected = st.selectedKeys.has(key);
            const buys = Number(item.count) || 0;
            const bestStore = this._getBestStoreInfo(item, storeMap);
            const storeIds = Array.from(new Set([...stores, ...Object.keys(sp)])).filter(Boolean);
            return `
              <div class="cat-grid-card ${isActiveOnList ? 'on-list' : ''} ${isSelected ? 'is-selected' : ''}">
                <div class="cat-card-media" data-cat-open="${this._esc(key)}">
                  ${item.image_url
                    ? `<img class="cat-card-img" src="${this._esc(item.image_url)}" alt="" loading="lazy" data-fallback-emoji="${this._esc(aisleMeta.emoji)}">`
                    : `<span class="cat-card-emoji">${aisleMeta.emoji}</span>`}
                  <div class="cat-media-tl">
                    ${buys > 0 ? `<span class="cat-freq-badge">🔥 ${buys}×</span>` : ''}
                    ${bestStore ? `<span class="cat-best-ribbon">Best: ${this._esc(bestStore.short)} $${bestStore.price.toFixed(2)}</span>` : ''}
                  </div>
                  <div class="cat-media-tr">
                    ${st.selectMode ? `<input type="checkbox" class="cat-sel-chk" data-cat-sel="${this._esc(key)}" ${isSelected ? 'checked' : ''}>` : ''}
                    <button type="button" class="cat-star-fab ${item.is_staple ? 'on' : ''}" data-cat-star="${this._esc(key)}" title="${item.is_staple ? 'Remove from Weekly Staples' : 'Pin to Weekly Staples'}">${item.is_staple ? '⭐' : '☆'}</button>
                  </div>
                </div>

                <div class="cat-card-body" data-cat-open="${this._esc(key)}">
                  <div class="cat-eyebrow">
                    <span class="cat-brand-lbl">${this._esc(brand || aisleMeta.name)}</span>
                    <span style="flex-shrink:0;">${aisleMeta.emoji}</span>
                  </div>
                  <div class="cat-card-title" title="${this._esc(item.name)}">${this._esc(item.name)}</div>
                  ${claims.length || entry.matchHint ? `
                    <div class="shop-item-meta">
                      ${entry.matchHint ? `<span class="shop-qty-pill" style="font-size:10px;color:#fde68a;border-color:rgba(251,191,36,0.42);background:rgba(245,158,11,0.16);">${this._esc(entry.matchHint)}</span>` : ''}
                      ${claims.slice(0, 2).map((c) => this._renderClaimPill(c, true)).join('')}
                      ${claims.length > 2 ? `<span style="font-size:10px;color:#94a3b8;">+${claims.length - 2}</span>` : ''}
                    </div>
                  ` : ''}
                  <div class="cat-card-prices">
                    ${pInfo ? `<span class="cat-price-main ${pInfo.source === 'exact' ? 'exact' : 'est'}">${pInfo.source === 'exact' ? '' : 'Est. '}$${pInfo.price.toFixed(2)}</span>` : '<span style="font-size:11.5px;color:#64748b;font-weight:700;">No price</span>'}
                    ${storeIds.slice(0, 2).map((sid) => {
                      const sm = storeMap[sid];
                      const col = sm ? sm.color : '#38bdf8';
                      const lbl = sm ? (sm.short || sm.name) : sid;
                      return `<span class="store-chip" style="border-color:${this._esc(col)}66;"><span class="store-dot" style="background:${this._esc(col)};width:6px;height:6px;"></span>${this._esc(lbl)}</span>`;
                    }).join('')}
                    ${storeIds.length > 2 ? `<span style="font-size:10.5px;color:#94a3b8;font-weight:800;">+${storeIds.length - 2}</span>` : ''}
                  </div>
                </div>

                <div class="cat-card-footer">
                  ${renderActionControl(entry, false)}
                  <button type="button" class="cat-edit-btn" data-cat-open="${this._esc(key)}" title="Inspect / Edit product">✏️</button>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      `;
    }

    stage.innerHTML = `
      ${kpiBarHtml}
      ${itemsHtml}
      ${remaining > 0 ? `
        <div class="cat-load-more">
          <button type="button" class="shop-btn primary" id="catLoadMoreBtn">Show ${Math.min(60, remaining)} More (${remaining} remaining)</button>
          ${remaining <= 350 ? `<button type="button" class="shop-btn" id="catShowAllBtn">Show All (${totalMatched})</button>` : ''}
        </div>
      ` : ''}
    `;

    const entryByKey = new Map(shownEntries.map((e) => [e.key, e]));

    stage.querySelector('#catStageStoreTagChk')?.addEventListener('change', (e) => {
      st.applyStoreOverride = Boolean(e.target.checked);
    });

    stage.querySelectorAll('[data-cat-sel]').forEach((chk) => {
      chk.addEventListener('click', (e) => e.stopPropagation());
      chk.addEventListener('change', () => {
        const k = chk.getAttribute('data-cat-sel');
        if (!k) return;
        if (chk.checked) st.selectedKeys.add(k);
        else st.selectedKeys.delete(k);
        this._renderCatalogBody();
      });
    });

    stage.querySelectorAll('[data-cat-open]').forEach((el) => {
      el.addEventListener('click', (e) => {
        if (e.target.closest('button, input, a')) return;
        e.stopPropagation();
        const k = el.getAttribute('data-cat-open');
        const entry = entryByKey.get(k);
        if (!entry) return;
        // In bulk selectMode, clicking a card body toggles selection; the explicit pencil button still opens details.
        if (st.selectMode && !el.classList.contains('cat-edit-btn')) {
          if (st.selectedKeys.has(k)) st.selectedKeys.delete(k);
          else st.selectedKeys.add(k);
          this._renderCatalogBody();
          return;
        }
        this._openCatalogDetailModal(entry);
      });
    });

    stage.querySelectorAll('[data-cat-star]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const k = btn.getAttribute('data-cat-star');
        const entry = entryByKey.get(k);
        if (!entry || st.busyKeys.has(k)) return;
        await this._toggleCatalogEntryStaple(entry);
      });
    });

    stage.querySelectorAll('[data-cat-add]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const k = btn.getAttribute('data-cat-add');
        const entry = entryByKey.get(k);
        if (!entry || st.busyKeys.has(k)) return;
        await this._addCatalogEntryToList(entry, selStore && st.applyStoreOverride ? selStore : '');
      });
    });

    stage.querySelectorAll('[data-cat-qty-dec]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this._adjustItemQty(btn.getAttribute('data-cat-qty-dec'), -1);
      });
    });

    stage.querySelectorAll('[data-cat-qty-inc]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this._adjustItemQty(btn.getAttribute('data-cat-qty-inc'), 1);
      });
    });

    stage.querySelector('#catLoadMoreBtn')?.addEventListener('click', () => {
      st.limit += 60;
      this._renderCatalogBody();
    });
    stage.querySelector('#catShowAllBtn')?.addEventListener('click', () => {
      st.limit = totalMatched;
      this._renderCatalogBody();
    });
  }

  // ===========================================================================
  // Catalog Mutations (Single Add, Bulk Add, Bulk Star & Staple Toggle)
  // ===========================================================================

  /**
   * Adds a catalog entry to the active shopping list, forwarding full rich metadata
   * (per-store prices/URLs, UPC, Walmart ID, department, claims, allergens, ingredients).
   */
  async _addCatalogEntryToList(entry, extraStoreId = '') {
    const st = this._ensureCatalogState();
    if (!entry || !entry.item) return;
    const it = entry.item;
    const key = entry.key;
    const storeSet = new Set(Array.isArray(it.stores) ? it.stores : []);
    if (extraStoreId) storeSet.add(extraStoreId);

    const params = {
      name: String(it.name || '').trim(),
      qty: '1',
      aisle: it.aisle || 'other',
      added_by: this._currentUserName(),
    };
    if (!params.name) return;
    if (it.brand) params.brand = it.brand;
    if (it.price != null && Number(it.price) > 0) {
      params.price = Number(it.price);
      params.price_source = it.price_source || 'est';
    }
    if (it.store_prices && typeof it.store_prices === 'object' && Object.keys(it.store_prices).length) {
      params.store_prices_json = JSON.stringify(it.store_prices);
    }
    if (it.store_urls && typeof it.store_urls === 'object' && Object.keys(it.store_urls).length) {
      params.store_urls_json = JSON.stringify(it.store_urls);
    }
    if (storeSet.size) params.stores = Array.from(storeSet).join(',');
    if (it.image_url) params.image_url = it.image_url;
    if (it.upc) params.upc = it.upc;
    if (it.us_item_id || it.usItemId) params.us_item_id = String(it.us_item_id || it.usItemId);
    if (it.department) params.department = it.department;
    if (it.ingredients) params.ingredients = it.ingredients;
    if (Array.isArray(it.nutrient_claims) && it.nutrient_claims.length) {
      params.nutrient_claims = it.nutrient_claims.join(', ');
    }
    if (Array.isArray(it.allergens) && it.allergens.length) {
      params.allergens = it.allergens.join(', ');
    }

    st.busyKeys.add(key);
    if (this._catalogOpen) this._renderCatalogBody();
    try {
      await this._apiCmd('add', params);
      it.count = (Number(it.count) || 0) + 1;
      it.last_used = Math.floor(Date.now() / 1000);
      if (extraStoreId && !(Array.isArray(it.stores) && it.stores.includes(extraStoreId))) {
        it.stores = [...(Array.isArray(it.stores) ? it.stores : []), extraStoreId];
      }
      this._toast(`🛒 Added ${params.name}`, 'success');
    } catch (err) {
      this._toast(`⚠️ ${err.message}`, 'error');
    } finally {
      st.busyKeys.delete(key);
      if (this._catalogOpen) this._renderCatalogBody();
    }
  }

  /** Bulk-adds all checked catalog entries to the active list in a single batched payload. */
  async _bulkAddSelectedCatalog(extraStoreId = '') {
    const st = this._ensureCatalogState();
    if (st.bulkBusy || !st.selectedKeys.size) return;
    const byKey = new Map(st.items.map((it) => [this._normCatalogKey(it), it]));
    const payloadItems = [];
    for (const k of st.selectedKeys) {
      const it = byKey.get(k);
      if (!it || !it.name) continue;
      const storeSet = new Set(Array.isArray(it.stores) ? it.stores : []);
      if (extraStoreId) storeSet.add(extraStoreId);
      payloadItems.push({
        name: it.name,
        qty: '1',
        aisle: it.aisle || 'other',
        brand: it.brand || '',
        price: Number(it.price) || 0,
        price_source: it.price_source || 'est',
        stores: Array.from(storeSet),
        store_prices: it.store_prices || {},
        image_url: it.image_url || '',
        upc: it.upc || '',
        us_item_id: it.us_item_id || it.usItemId || '',
        department: it.department || '',
        ingredients: it.ingredients || '',
        nutrient_claims: Array.isArray(it.nutrient_claims) ? it.nutrient_claims : [],
        allergens: Array.isArray(it.allergens) ? it.allergens : [],
      });
    }
    if (!payloadItems.length) return;
    st.bulkBusy = true;
    this._renderCatalogBody();
    try {
      await this._bulkAddItems(payloadItems, this._currentUserName());
      st.selectedKeys.clear();
      st.selectMode = false;
      this._toast(`🛒 Added ${payloadItems.length} catalog product${payloadItems.length === 1 ? '' : 's'} to list!`, 'success');
    } catch (err) {
      this._toast(`⚠️ ${err.message}`, 'error');
    } finally {
      st.bulkBusy = false;
      if (this._catalogOpen) this._renderCatalogBody();
    }
  }

  /** Pins all selected non-staple catalog items to Weekly Staples, deferring full re-render until done. */
  async _bulkStarSelectedCatalog() {
    const st = this._ensureCatalogState();
    if (st.bulkBusy || !st.selectedKeys.size) return;
    const byKey = new Map(st.items.map((it) => [this._normCatalogKey(it), it]));
    const targets = [];
    for (const k of st.selectedKeys) {
      const it = byKey.get(k);
      if (it && !it.is_staple) targets.push({ key: k, item: it });
    }
    if (!targets.length) {
      this._toast('All selected products are already Weekly Staples!', 'info');
      return;
    }
    st.bulkBusy = true;
    this._renderCatalogBody();
    try {
      for (const t of targets) {
        await this._apiCmd('toggle_staple', { key: t.key, name: t.item.name }, true);
        t.item.is_staple = true;
      }
      st.selectedKeys.clear();
      st.selectMode = false;
      this._renderContent();
      this._toast(`⭐ Pinned ${targets.length} product${targets.length === 1 ? '' : 's'} to Weekly Staples!`, 'success');
    } catch (err) {
      this._toast(`⚠️ ${err.message}`, 'error');
    } finally {
      st.bulkBusy = false;
      if (this._catalogOpen) this._renderCatalogBody();
    }
  }

  async _toggleCatalogEntryStaple(entry) {
    const st = this._ensureCatalogState();
    if (!entry || !entry.item) return;
    const it = entry.item;
    const key = entry.key;
    st.busyKeys.add(key);
    if (this._catalogOpen) this._renderCatalogBody();
    try {
      const res = await this._apiCmd('toggle_staple', { key, name: it.name });
      const nextFlag = res && res.action_result && res.action_result.is_staple !== undefined
        ? Boolean(res.action_result.is_staple)
        : !Boolean(it.is_staple);
      it.is_staple = nextFlag;
      this._toast(nextFlag ? `⭐ Pinned "${it.name}" to Weekly Staples` : `☆ Removed "${it.name}" from Weekly Staples`, 'info');
    } catch (err) {
      this._toast(`⚠️ ${err.message}`, 'error');
    } finally {
      st.busyKeys.delete(key);
      if (this._catalogOpen) this._renderCatalogBody();
    }
  }

  // ===========================================================================
  // Modal 7: Product Catalog Inspector & DB Editor (shop-catalog-detail)
  // ===========================================================================

  /** Clones a catalog history entry into `_catDetailDraft` and opens the product DB editor modal. */
  _openCatalogDetailModal(entry) {
    if (!window.HubModal || !entry || !entry.item) return;
    const it = entry.item;
    const spCopy = {};
    if (it.store_prices && typeof it.store_prices === 'object') {
      for (const [sid, v] of Object.entries(it.store_prices)) {
        const p = this._parseStorePriceEntry(v);
        if (p) spCopy[sid] = { price: p.price, source: p.source };
      }
    }
    this._clearCatPurgeTimer();
    this._catDetailDraft = {
      orig_key: entry.key,
      name: it.name || '',
      brand: it.brand || '',
      aisle: it.aisle || 'other',
      price: it.price != null && Number(it.price) > 0 ? String(Number(it.price).toFixed(2)) : '',
      price_source: it.price_source === 'exact' ? 'exact' : 'est',
      stores: Array.isArray(it.stores) ? it.stores.slice() : [],
      store_prices: spCopy,
      store_urls: (it.store_urls && typeof it.store_urls === 'object') ? { ...it.store_urls } : {},
      image_url: it.image_url || '',
      is_staple: Boolean(it.is_staple),
      count: Number(it.count) || 0,
      last_used: Number(it.last_used) || 0,
      department: String(it.department || '').trim(),
      upc: String(it.upc || '').trim(),
      us_item_id: String(it.us_item_id || it.usItemId || '').trim(),
      nutrient_claims: Array.isArray(it.nutrient_claims) ? it.nutrient_claims.slice() : [],
      allergens: Array.isArray(it.allergens) ? it.allergens.slice() : [],
      ingredients: String(it.ingredients || '').trim(),
      claimQuickAdd: '',
      busy: false,
      enriching: false,
      purgeArmed: false,
    };
    this._renderCatalogDetailModal();
  }

  /** Snapshots live inspector form inputs into `_catDetailDraft` before toggle-triggered re-renders. */
  _syncCatDetailFromDom(body) {
    const d = this._catDetailDraft;
    if (!body || !d) return;
    const g = (id) => body.querySelector(`#${id}`);
    if (g('cdName')) d.name = g('cdName').value;
    if (g('cdBrand')) d.brand = g('cdBrand').value;
    if (g('cdAisle')) d.aisle = g('cdAisle').value;
    if (g('cdPrice')) d.price = g('cdPrice').value;
    if (g('cdDepartment')) d.department = g('cdDepartment').value;
    if (g('cdUpc')) d.upc = g('cdUpc').value;
    if (g('cdUsItemId')) d.us_item_id = g('cdUsItemId').value;
    if (g('cdIngredients')) d.ingredients = g('cdIngredients').value;
    if (g('cdAllergens')) d.allergens = this._mergeDraftCsvList([], g('cdAllergens').value);
    if (g('cdClaimAddIn')) d.claimQuickAdd = g('cdClaimAddIn').value;
    body.querySelectorAll('[data-cd-sp]').forEach((inp) => {
      const sid = inp.getAttribute('data-cd-sp');
      const v = inp.value.trim();
      const num = Number.parseFloat(v);
      if (v && Number.isFinite(num) && num > 0) {
        d.store_prices[sid] = {
          price: num,
          // Keep 'est' provenance only if the user left the prefilled estimate untouched.
          source: inp.dataset.source === 'est' && inp.dataset.origVal === v ? 'est' : 'exact',
        };
      } else {
        delete d.store_prices[sid];
      }
    });
  }

  _renderCatalogDetailModal() {
    if (!window.HubModal) return;
    const d = this._catDetailDraft;
    if (!d) {
      window.HubModal.closePortal('shop-catalog-detail', true);
      return;
    }
    const aisles = this._getAisles();
    const aisleMap = this._getAisleMap();
    const settings = this._getSettings();
    const storeMap = this._getStoreMap();
    const aMeta = aisleMap[d.aisle] || { emoji: '🛒', name: d.aisle || 'Other' };
    const activeMap = this._getCatalogActiveMap();
    const onList = activeMap.get(d.orig_key) || null;
    const wmUrl = this._walmartProductUrl(d.us_item_id);
    const lastUsedTxt = d.last_used ? this._fmtRelativeTime(d.last_used) : '';

    const portal = window.HubModal.getPortal('shop-catalog-detail', {
      title: `📚 Product · ${d.name || 'Catalog Item'}`,
      maxWidth: '640px',
      flush: false,
      extraCss: this._getModalExtraCss(),
      onClose: () => {
        this._clearCatPurgeTimer();
        this._catDetailDraft = null;
      },
    });
    portal.open();
    const body = portal.bodyEl;
    const prevScrollTop = body.scrollTop || 0;

    const claimSetLower = new Set(d.nutrient_claims.map((c) => c.toLowerCase()));
    const chipClaims = CLAIM_PRESET_CHIPS.slice();
    for (const c of d.nutrient_claims) {
      if (!chipClaims.some((p) => p.toLowerCase() === c.toLowerCase())) chipClaims.unshift(c);
    }

    const storeLinks = [];
    for (const [sid, url] of Object.entries(d.store_urls || {})) {
      if (!url) continue;
      const sm = storeMap[sid];
      storeLinks.push({ label: (sm && (sm.short || sm.name)) || sid, url });
    }
    if (wmUrl && !storeLinks.some((l) => l.url === wmUrl)) {
      storeLinks.unshift({ label: 'Walmart', url: wmUrl });
    }

    body.innerHTML = `
      <div class="sm-form">
        <div class="catd-hero">
          <div class="catd-img-box">
            ${d.image_url ? `<img src="${this._esc(d.image_url)}" alt="">` : `<span>${aMeta.emoji}</span>`}
          </div>
          <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:5px;">
            <div style="font-size:15px;font-weight:900;color:#ffffff;line-height:1.25;">${this._esc(d.name)}</div>
            <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;font-size:11.5px;color:#94a3b8;font-weight:700;">
              <span>${aMeta.emoji} ${this._esc(aMeta.name)}</span>
              ${d.count > 0 ? `<span style="color:#7dd3fc;">🔥 Bought ${d.count}×</span>` : ''}
              ${lastUsedTxt ? `<span>· Last used ${this._esc(lastUsedTxt)}</span>` : ''}
              ${onList && !onList.checked ? `<span class="sm-pill-ok">✓ On List (${onList.qty_num})</span>` : ''}
            </div>
            <div class="catd-links">
              <button type="button" class="sm-btn success" id="cdQuickAddBtn" style="padding:5px 11px;font-size:12px;" ${d.busy ? 'disabled' : ''}>
                ${onList && !onList.checked ? '➕ Add +1 to List' : '🛒 Add to Shopping List'}
              </button>
              <button type="button" class="sm-btn" id="cdEnrichBtn" style="padding:5px 11px;font-size:12px;" ${d.enriching || d.busy ? 'disabled' : ''}>
                ${d.enriching ? '⏳ Looking up...' : '🔍 Open Food Facts'}
              </button>
              ${storeLinks.map((lnk) => `<a class="ed-wm-link" href="${this._esc(lnk.url)}" target="_blank" rel="noopener noreferrer">🔗 ${this._esc(lnk.label)} ↗</a>`).join('')}
            </div>
          </div>
        </div>

        <div class="sm-row">
          <div class="sm-field">
            <label class="sm-lbl" for="cdName">Product Name</label>
            <input class="sm-input" id="cdName" value="${this._esc(d.name)}">
          </div>
          <div class="sm-field">
            <label class="sm-lbl" for="cdBrand">Brand</label>
            <input class="sm-input" id="cdBrand" value="${this._esc(d.brand)}" placeholder="Optional">
          </div>
        </div>

        <div class="sm-row">
          <div class="sm-field">
            <label class="sm-lbl" for="cdAisle">Aisle</label>
            <select class="sm-select" id="cdAisle">
              ${aisles.map((a) => `<option value="${this._esc(a.id)}" ${d.aisle === a.id ? 'selected' : ''}>${a.emoji} ${this._esc(a.name)}</option>`).join('')}
            </select>
          </div>
          <div class="sm-field">
            <label class="sm-lbl" for="cdPrice">Default Price ($)</label>
            <input class="sm-input" id="cdPrice" type="number" step="0.01" min="0" value="${this._esc(d.price)}" placeholder="0.00">
          </div>
        </div>

        <div class="sm-toggle-row">
          <div>
            <div style="font-weight:800;color:#f8fafc;">⭐ Weekly Staple</div>
            <div style="font-size:11.5px;color:#94a3b8;">Pin to 1-tap Weekly Staples shelf</div>
          </div>
          <button type="button" class="sm-chip ${d.is_staple ? 'on' : ''}" id="cdStapleBtn">
            ${d.is_staple ? '⭐ Staple ON' : '☆ Staple OFF'}
          </button>
        </div>

        <div class="sm-card">
          <span class="sm-lbl">🏬 Stores &amp; Per-Store Prices</span>
          <div class="sm-chips">
            ${settings.stores.map((st) => {
              const on = d.stores.includes(st.id);
              return `
                <button type="button" class="sm-chip ${on ? 'on' : ''}" data-cd-store="${this._esc(st.id)}" style="--chip-col:${this._esc(st.color || '#38bdf8')};">
                  <span class="sm-dot" style="background:${this._esc(st.color || '#38bdf8')};"></span>
                  <span>${this._esc(st.short || st.name)}</span>
                </button>
              `;
            }).join('')}
          </div>
          ${d.stores.length ? `
            <div style="display:flex;flex-direction:column;gap:6px;margin-top:4px;">
              ${d.stores.map((sid) => {
                const sm = storeMap[sid] || { short: sid, color: '#38bdf8' };
                const sp = d.store_prices[sid];
                const valStr = sp && sp.price > 0 ? Number(sp.price).toFixed(2) : '';
                const src = sp ? sp.source : 'exact';
                return `
                  <div class="sm-store-price-row">
                    <span style="display:flex;align-items:center;gap:6px;font-weight:800;font-size:12.5px;">
                      <span class="sm-dot" style="background:${this._esc(sm.color || '#38bdf8')};"></span>
                      <span>${this._esc(sm.short || sm.name)}</span>
                    </span>
                    <input class="sm-input" type="number" step="0.01" min="0" placeholder="$0.00" data-cd-sp="${this._esc(sid)}" data-source="${this._esc(src)}" data-orig-val="${this._esc(valStr)}" value="${this._esc(valStr)}">
                    <span style="font-size:11px;font-weight:800;color:${src === 'exact' ? '#6ee7b7' : '#fde68a'};">${valStr ? (src === 'exact' ? 'EXACT' : 'EST') : '—'}</span>
                  </div>
                `;
              }).join('')}
            </div>
          ` : '<div style="font-size:12px;color:#94a3b8;">Tap any store above to assign stores &amp; enter exact prices.</div>'}
        </div>

        <div class="sm-card">
          <span class="sm-lbl">🧬 Department, Barcode, Claims &amp; Ingredients</span>
          <div class="sm-field">
            <label class="sm-lbl" for="cdDepartment">Department</label>
            <input class="sm-input" id="cdDepartment" value="${this._esc(d.department)}" placeholder="e.g. Food > Dairy & Eggs">
          </div>
          <div class="sm-row">
            <div class="sm-field">
              <label class="sm-lbl" for="cdUpc">UPC / Barcode</label>
              <input class="sm-input" id="cdUpc" value="${this._esc(d.upc)}" placeholder="e.g. 078742100456" inputmode="numeric">
            </div>
            <div class="sm-field">
              <label class="sm-lbl" for="cdUsItemId">Walmart Item ID</label>
              <input class="sm-input" id="cdUsItemId" value="${this._esc(d.us_item_id)}" placeholder="e.g. 10450114" inputmode="numeric">
            </div>
          </div>
          <div class="sm-field">
            <span class="sm-lbl">Dietary / Nutrient Claims</span>
            <div class="sm-chips">
              ${chipClaims.map((claim) => {
                const on = claimSetLower.has(claim.toLowerCase());
                const cs = this._claimBadgeStyle(claim);
                return `
                  <button type="button" class="sm-chip ${on ? 'on' : ''}" data-cd-claim="${this._esc(claim)}" style="--chip-col:${cs.color};padding:4px 9px;font-size:11.5px;">
                    <span>${cs.emoji} ${this._esc(claim)}</span>
                  </button>
                `;
              }).join('')}
            </div>
            <div style="display:flex;gap:6px;margin-top:4px;">
              <input class="sm-input" id="cdClaimAddIn" value="${this._esc(d.claimQuickAdd)}" placeholder="Quick-add claims (comma-separated)...">
              <button type="button" class="sm-btn" id="cdClaimAddBtn" style="padding:6px 11px;font-size:12px;flex-shrink:0;">+ Add</button>
            </div>
          </div>
          <div class="sm-field">
            <label class="sm-lbl" for="cdAllergens">Allergens</label>
            <input class="sm-input" id="cdAllergens" value="${this._esc(d.allergens.join(', '))}" placeholder="Comma-separated (e.g. Milk, Wheat, Soy)">
          </div>
          <div class="sm-field">
            <label class="sm-lbl" for="cdIngredients">Ingredients</label>
            <textarea class="sm-textarea" id="cdIngredients" style="min-height:72px;font-family:inherit;font-size:12.5px;" placeholder="Ingredients list...">${this._esc(d.ingredients)}</textarea>
          </div>
        </div>

        <div class="sm-actions">
          <button type="button" class="sm-btn danger${d.purgeArmed ? ' armed' : ''}" id="cdPurgeBtn" ${d.busy ? 'disabled' : ''}>
            ${d.purgeArmed ? '⚠️ Tap again to delete' : '🗑️ Delete from Catalog'}
          </button>
          <div style="display:flex;gap:8px;">
            <button type="button" class="sm-btn" id="cdCancelBtn">Cancel</button>
            <button type="button" class="sm-btn primary" id="cdSaveBtn" ${d.busy ? 'disabled' : ''}>💾 Save Product</button>
          </div>
        </div>
      </div>
    `;

    if (prevScrollTop > 0) body.scrollTop = prevScrollTop;

    body.querySelector('#cdQuickAddBtn')?.addEventListener('click', async () => {
      this._syncCatDetailFromDom(body);
      const st = this._ensureCatalogState();
      const matchedItem = st.items.find((x) => this._normCatalogKey(x) === d.orig_key) || {
        name: d.name,
        brand: d.brand,
        aisle: d.aisle,
        price: Number.parseFloat(d.price) || 0,
        price_source: d.price_source,
        stores: d.stores,
        store_prices: d.store_prices,
        store_urls: d.store_urls,
        image_url: d.image_url,
        upc: d.upc,
        us_item_id: d.us_item_id,
        department: d.department,
        ingredients: d.ingredients,
        nutrient_claims: d.nutrient_claims,
        allergens: d.allergens,
      };
      await this._addCatalogEntryToList({ key: d.orig_key, item: matchedItem }, '');
      if (this._catDetailDraft === d) this._renderCatalogDetailModal();
    });

    body.querySelector('#cdStapleBtn')?.addEventListener('click', () => {
      this._syncCatDetailFromDom(body);
      d.is_staple = !d.is_staple;
      this._renderCatalogDetailModal();
    });

    body.querySelectorAll('[data-cd-store]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this._syncCatDetailFromDom(body);
        const sid = btn.getAttribute('data-cd-store');
        const idx = d.stores.indexOf(sid);
        if (idx >= 0) d.stores.splice(idx, 1);
        else d.stores.push(sid);
        this._renderCatalogDetailModal();
      });
    });

    body.querySelectorAll('[data-cd-claim]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this._syncCatDetailFromDom(body);
        const claim = btn.getAttribute('data-cd-claim');
        if (!claim) return;
        const idx = d.nutrient_claims.findIndex((c) => c.toLowerCase() === claim.toLowerCase());
        if (idx >= 0) d.nutrient_claims.splice(idx, 1);
        else d.nutrient_claims.push(claim);
        this._renderCatalogDetailModal();
      });
    });

    const addClaimNow = () => {
      this._syncCatDetailFromDom(body);
      if (!String(d.claimQuickAdd || '').trim()) return;
      d.nutrient_claims = this._mergeDraftCsvList(d.nutrient_claims, d.claimQuickAdd);
      d.claimQuickAdd = '';
      this._renderCatalogDetailModal();
    };
    body.querySelector('#cdClaimAddBtn')?.addEventListener('click', addClaimNow);
    body.querySelector('#cdClaimAddIn')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addClaimNow();
      }
    });

    body.querySelector('#cdEnrichBtn')?.addEventListener('click', async () => {
      this._syncCatDetailFromDom(body);
      d.enriching = true;
      this._renderCatalogDetailModal();
      try {
        const res = await this._apiCmd('enrich_product', {
          history_key: d.orig_key,
          upc: d.upc.trim(),
          name: d.name.trim(),
        });
        const enr = (res && (res.enriched || (res.action_result && res.action_result.enriched))) || {};
        if (enr.brand && !d.brand.trim()) d.brand = enr.brand;
        if (enr.upc) d.upc = enr.upc;
        if (enr.department && !d.department.trim()) d.department = enr.department;
        if (enr.ingredients) d.ingredients = enr.ingredients;
        if (Array.isArray(enr.allergens) && enr.allergens.length) {
          d.allergens = this._mergeDraftCsvList(d.allergens, enr.allergens.join(', '));
        }
        if (Array.isArray(enr.nutrient_claims) && enr.nutrient_claims.length) {
          d.nutrient_claims = this._mergeDraftCsvList(d.nutrient_claims, enr.nutrient_claims.join(', '));
        }
        if (enr.image_url && !d.image_url) d.image_url = enr.image_url;
        this._toast('🧬 Enriched from Open Food Facts!', 'success');
        await this._loadCatalogData(false);
      } catch (err) {
        this._toast(`⚠️ ${err.message || 'No matching Open Food Facts details found'}`, 'warn');
      } finally {
        if (this._catDetailDraft === d) {
          d.enriching = false;
          this._renderCatalogDetailModal();
        }
      }
    });

    // --- 2-step catalog history deletion (4s arming window; preserves active list items) ---
    body.querySelector('#cdPurgeBtn')?.addEventListener('click', async () => {
      if (!d || d.busy) return;
      if (!d.purgeArmed) {
        d.purgeArmed = true;
        this._clearCatPurgeTimer();
        this._renderCatalogDetailModal();
        this._catPurgeTimer = setTimeout(() => {
          this._catPurgeTimer = null;
          if (this._catDetailDraft === d) {
            d.purgeArmed = false;
            this._renderCatalogDetailModal();
          }
        }, 4000);
        return;
      }
      this._clearCatPurgeTimer();
      d.busy = true;
      this._renderCatalogDetailModal();
      try {
        await this._apiCmd('delete_history', { key: d.orig_key, also_remove_active: '0' });
        const st = this._ensureCatalogState();
        st.items = st.items.filter((x) => this._normCatalogKey(x) !== d.orig_key);
        st.total = st.items.length;
        st.selectedKeys.delete(d.orig_key);
        if (this._data) this._data.history_total = st.total;
        this._catDetailDraft = null;
        window.HubModal.closePortal('shop-catalog-detail', true);
        this._renderContent();
        this._toast(`🗑️ Removed "${d.name}" from catalog`, 'info');
      } catch (err) {
        if (this._catDetailDraft === d) {
          d.busy = false;
          this._renderCatalogDetailModal();
        }
        this._toast(`⚠️ ${err.message}`, 'error');
      }
    });

    body.querySelector('#cdCancelBtn')?.addEventListener('click', () => {
      this._clearCatPurgeTimer();
      this._catDetailDraft = null;
      window.HubModal.closePortal('shop-catalog-detail', true);
    });

    body.querySelector('#cdSaveBtn')?.addEventListener('click', async () => {
      this._clearCatPurgeTimer();
      this._syncCatDetailFromDom(body);
      if (String(d.claimQuickAdd || '').trim()) {
        d.nutrient_claims = this._mergeDraftCsvList(d.nutrient_claims, d.claimQuickAdd);
        d.claimQuickAdd = '';
      }
      if (!d.name.trim()) {
        this._toast('Product name cannot be empty', 'warn');
        return;
      }
      d.busy = true;
      this._renderCatalogDetailModal();
      try {
        const pNum = Number.parseFloat(d.price);
        const params = {
          orig_key: d.orig_key,
          name: d.name.trim(),
          brand: d.brand.trim(),
          aisle: d.aisle,
          stores: d.stores.join(','),
          store_prices_json: JSON.stringify(d.store_prices),
          is_staple: d.is_staple ? '1' : '0',
          department: d.department.trim(),
          upc: d.upc.trim(),
          us_item_id: d.us_item_id.trim(),
          nutrient_claims: d.nutrient_claims.join(', '),
          allergens: d.allergens.join(', '),
          ingredients: d.ingredients.trim(),
        };
        if (d.price && Number.isFinite(pNum) && pNum > 0) {
          params.price = pNum;
          params.price_source = 'exact';
        } else if (Object.keys(d.store_prices).length === 0) {
          params.price = '0';
        }
        const res = await this._apiCmd('update_history', params);
        const updatedEntry = res && res.action_result && res.action_result.entry;
        const st = this._ensureCatalogState();
        // Replace entry in local catalog cache, deduplicating both old and renamed keys.
        if (updatedEntry && typeof updatedEntry === 'object') {
          const nextKey = this._normCatalogKey(updatedEntry);
          const filtered = st.items.filter((x) => {
            const xk = this._normCatalogKey(x);
            return xk !== d.orig_key && xk !== nextKey;
          });
          filtered.unshift(updatedEntry);
          st.items = filtered;
          st.total = filtered.length;
        }
        this._catDetailDraft = null;
        window.HubModal.closePortal('shop-catalog-detail', true);
        this._renderContent();
        this._toast(`💾 Saved "${params.name}" in catalog`, 'success');
      } catch (err) {
        if (this._catDetailDraft === d) {
          d.busy = false;
          this._renderCatalogDetailModal();
        }
        this._toast(`⚠️ ${err.message}`, 'error');
      }
    });
  }
  }

  // ===========================================================================
  // Mixin Registration & Live Custom-Element Prototype Upgrade
  // ===========================================================================
  // Extract prototype method descriptors and hot-patch UnifiedShoppingHub if already registered.
  const proto = _ShopMixin_catalog.prototype;
  const descriptors = {};
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name === 'constructor') continue;
    descriptors[name] = Object.getOwnPropertyDescriptor(proto, name);
  }
  window.HubShoppingMixins.catalog = descriptors;
  const Ctor = customElements.get('unified-shopping-hub');
  if (Ctor && Ctor.prototype) {
    Object.defineProperties(Ctor.prototype, descriptors);
  }
})();

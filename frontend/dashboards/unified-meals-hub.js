/**
 * Unified Meal Planning & Recipe Book Dashboard
 * Custom Lovelace Panel Card: custom:unified-meals-hub
 *
 * Shell coordinator for the three Meals Hub tabs backed by Mealie v3 and
 * Home Assistant `meals_hub` / `shopping_hub` endpoints:
 *  - Recipe Book (`meals-book.js`): faceted kitchen tool (uses/exclude/on-hand),
 *    protein, course, diet, and cook-time filters + open cookbook reader w/ Cook Mode.
 *  - Meal Calendar (`meals-calendar.js`): 14-day planner with missing-ingredient
 *    shopping list sync and Walmart cart export.
 *  - AI Chef & Meal Planner (`meals-import-ai.js`, `meals-ai-planner.js`): Gemini
 *    recipe creation, constraint-based day/week meal planner, and sitemap bulk import.
 *  - Walmart Match Review (`meals-walmart-review.js`): modal for resolving unmatched
 *    ingredients ranked by recipe frequency.
 */

const MEALS_HUB_VER = 13;

// === Shared Constants & Taxonomy Fallbacks ===

const MEAL_SLOTS = [
  { id: 'breakfast', label: 'Breakfast', emoji: '🌅', color: '#fbbf24', bg: 'rgba(245, 158, 11, 0.18)', border: 'rgba(251, 191, 36, 0.45)' },
  { id: 'lunch',     label: 'Lunch',     emoji: '🥪', color: '#38bdf8', bg: 'rgba(14, 165, 233, 0.18)', border: 'rgba(56, 189, 248, 0.45)' },
  { id: 'dinner',    label: 'Dinner',    emoji: '🍽️', color: '#a78bfa', bg: 'rgba(139, 92, 246, 0.22)', border: 'rgba(167, 139, 250, 0.48)' },
  { id: 'side',      label: 'Side',      emoji: '🥗', color: '#34d399', bg: 'rgba(16, 185, 129, 0.18)', border: 'rgba(52, 211, 153, 0.45)' },
  { id: 'snack',     label: 'Snack',     emoji: '🥨', color: '#fb7185', bg: 'rgba(244, 63, 94, 0.18)',  border: 'rgba(251, 113, 133, 0.45)' },
  { id: 'dessert',   label: 'Dessert',   emoji: '🍰', color: '#f472b6', bg: 'rgba(236, 72, 153, 0.18)', border: 'rgba(244, 114, 182, 0.45)' },
];

const FALLBACK_TOOLS = [
  { id: 'oven', label: 'Oven / Bake', emoji: '🔥' },
  { id: 'stovetop', label: 'Stovetop / Skillet', emoji: '🍳' },
  { id: 'blender', label: 'Blender', emoji: '🌀' },
  { id: 'food_processor', label: 'Food Processor', emoji: '⚙️' },
  { id: 'slow_cooker', label: 'Slow Cooker', emoji: '🍲' },
  { id: 'instant_pot', label: 'Instant Pot', emoji: '⏱️' },
  { id: 'air_fryer', label: 'Air Fryer', emoji: '💨' },
  { id: 'microwave', label: 'Microwave', emoji: '📡' },
  { id: 'grill', label: 'Grill', emoji: '🥩' },
  { id: 'mixer', label: 'Mixer', emoji: '🥣' },
  { id: 'no_cook', label: 'No-Cook', emoji: '❄️' },
];

const FALLBACK_PROTEINS = [
  { id: 'chicken', label: 'Chicken', emoji: '🍗' },
  { id: 'beef', label: 'Beef', emoji: '🥩' },
  { id: 'pork', label: 'Pork & Sausage', emoji: '🥓' },
  { id: 'turkey', label: 'Turkey', emoji: '🦃' },
  { id: 'seafood', label: 'Fish & Seafood', emoji: '🐟' },
  { id: 'lamb', label: 'Lamb', emoji: '🐑' },
  { id: 'eggs', label: 'Eggs', emoji: '🥚' },
  { id: 'meatless', label: 'Meatless', emoji: '🥬' },
];

const FALLBACK_COURSES = [
  { id: 'breakfast', label: 'Breakfast', emoji: '🌅' },
  { id: 'lunch', label: 'Lunch', emoji: '🥪' },
  { id: 'dinner', label: 'Dinner', emoji: '🍽️' },
  { id: 'side', label: 'Side', emoji: '🥦' },
  { id: 'snack', label: 'Snack', emoji: '🥨' },
  { id: 'dessert', label: 'Dessert', emoji: '🍰' },
  { id: 'drink', label: 'Drink', emoji: '🥤' },
  { id: 'alcohol', label: 'Alcohol', emoji: '🍸' },
  { id: 'salad', label: 'Salads & Bowls', emoji: '🥗' },
  { id: 'soup', label: 'Soups & Stews', emoji: '🍲' },
  { id: 'sauce', label: 'Sauces & Dips', emoji: '🥫' },
];

const FALLBACK_DIETS = [
  { id: 'gluten_free', label: 'Gluten-Free', emoji: '🌾' },
  { id: 'dairy_free', label: 'Dairy-Free', emoji: '🥛' },
  { id: 'paleo', label: 'Paleo', emoji: '🥑' },
  { id: 'whole30', label: 'Whole30', emoji: '🌿' },
  { id: 'low_carb', label: 'Low-Carb / Keto', emoji: '⚡' },
  { id: 'vegan', label: 'Vegan', emoji: '🌱' },
  { id: 'one_pan', label: 'One-Pan / Sheet-Pan', emoji: '🍳' },
];

const AISLE_EMOJI_MAP = {
  produce: '🥬',
  dairy: '🥛',
  meat: '🥩',
  bakery: '🍞',
  frozen: '🧊',
  pantry: '🥫',
  drinks: '🧃',
  snacks: '🥨',
  household: '🧻',
  personal: '🧴',
  other: '🔧',
};

const AI_MEAL_PRESETS = [
  '🌮 Gluten-Free Taco Bowls',
  '🍗 Lemon Herb Sheet-Pan Chicken',
  '🍲 Cozy Turkey & Veggie Chili',
  '🐟 Garlic Butter Baked Salmon',
  '🥗 Greek Chicken Meal Prep Bowls',
  '🥞 Fluffy Almond Flour Pancakes',
];

const AI_DIETARY_PRESETS = [
  { value: 'gluten-free', label: 'Gluten-Free', emoji: '🌾' },
  { value: 'gluten-free, dairy-free', label: 'GF + Dairy-Free', emoji: '🥛' },
  { value: 'gluten-free, paleo', label: 'Paleo', emoji: '🥑' },
  { value: 'gluten-free, quick 30-minute', label: 'Quick ≤ 30m', emoji: '⚡' },
  { value: 'gluten-free, slow cooker', label: 'Slow Cooker', emoji: '🍲' },
];

const DEFAULT_DOWNSHIFTOLOGY_SITEMAP = 'https://downshiftology.com/recipes-sitemap.xml';
const MEALS_PORTAL_IDS = ['meals-reader', 'meals-import', 'meals-quick-plan', 'meals-plan-ings', 'meals-walmart-cart', 'meals-walmart-review'];

// Expose immutable lookup tables so lazy-loaded meal submodules share one taxonomy definition.
window.HubMealsConst = Object.freeze({
  MEAL_SLOTS,
  FALLBACK_TOOLS,
  FALLBACK_PROTEINS,
  FALLBACK_COURSES,
  FALLBACK_DIETS,
  AISLE_EMOJI_MAP,
  AI_MEAL_PRESETS,
  AI_DIETARY_PRESETS,
  DEFAULT_DOWNSHIFTOLOGY_SITEMAP,
});

// === Lazy Submodule Loader & Prototype Mixin Wiring ===

const MEALS_SUBMODULES = [
  ['hub-meals-book-v9', '/local/hub/dashboards/meals/meals-book.js?v=9'],
  ['hub-meals-calendar-v4', '/local/hub/dashboards/meals/meals-calendar.js?v=4'],
  ['hub-meals-import-ai-v3', '/local/hub/dashboards/meals/meals-import-ai.js?v=3'],
  ['hub-meals-ai-planner-v5', '/local/hub/dashboards/meals/meals-ai-planner.js?v=5'],
  ['hub-meals-walmart-review-v2', '/local/hub/dashboards/meals/meals-walmart-review.js?v=2'],
];

let _mealsModulesPromise = null;
// Attaches mixin property descriptors onto the live custom element prototype so
// mounted and hot-upgraded instances immediately inherit submodule render/modal methods.
function _applyLoadedMealsMixins(TargetCtor) {
  const Ctor = TargetCtor || customElements.get('unified-meals-hub');
  const mixins = window.HubMealsMixins;
  if (!Ctor || !Ctor.prototype || !mixins) return;
  for (const key of ['book', 'calendar', 'importAi', 'aiPlanner', 'walmartReview']) {
    if (mixins[key]) {
      try { Object.defineProperties(Ctor.prototype, mixins[key]); } catch (_) {}
    }
  }
}

// Loads all feature submodule scripts once in parallel; clears cached promise on failure to allow retries.
function _loadMealsSubmodules() {
  if (!_mealsModulesPromise) {
    _mealsModulesPromise = Promise.all(
      MEALS_SUBMODULES.map(([id, src]) => window.HubCore.loadScriptOnce(id, src))
    ).then(() => {
      _applyLoadedMealsMixins();
    }).catch((err) => {
      _mealsModulesPromise = null;
      throw err;
    });
  }
  return _mealsModulesPromise;
}

class UnifiedMealsHub extends (window.HubCardBase || HTMLElement) {
  // === Lifecycle & State Initialization ===

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._hass = null;
    this._config = {};
    this._mealsHubVersion = MEALS_HUB_VER;
    this._initialized = false;
    this._layout = 'desktop';
    this._layoutUnbind = null;
    this._searchTimer = null;
    this._calRecSearchTimer = null;
    this._importPollTimer = null;
    this._wakeLockSentinel = null;

    // Tab & View state
    this._tab = 'book'; // 'book' | 'calendar' | 'ai'
    this._viewMode = 'gallery'; // 'gallery' | 'index'
    this._filtersExpanded = true;
    this._showAllTools = false;
    this._toolFilterMode = 'use'; // 'use' | 'exclude'
    this._sort = 'name';
    try {
      const savedTab = window.sessionStorage.getItem('hub_meals_tab');
      if (savedTab && ['book', 'calendar', 'ai'].includes(savedTab)) this._tab = savedTab;
      const savedView = window.sessionStorage.getItem('hub_meals_view');
      if (savedView === 'gallery' || savedView === 'index') this._viewMode = savedView;
      const savedFO = window.sessionStorage.getItem('hub_meals_filters_open');
      if (savedFO === '0') this._filtersExpanded = false;
      else if (savedFO === '1') this._filtersExpanded = true;
      else if (window.innerWidth && window.innerWidth <= 760) this._filtersExpanded = false;
    } catch (_) {}

    // Recipe Book state
    this._status = null;
    this._mealieHost = '';
    this._taxonomies = null;
    this._recipes = [];
    this._recipesTotal = 0;
    this._libraryTotal = 0;
    this._glutenFreeTotal = 0;
    this._indexedDetailed = 0;
    this._indexing = false;
    this._indexerProcessed = 0;
    this._indexerTotal = 0;
    this._hasMoreRecipes = false;
    this._page = 1;
    this._perPage = 60;
    this._recipesLoading = false;
    this._loadMoreObserver = null;
    this._recipesError = '';
    this._facets = {};
    this._onHandTools = { count: 0, ids: [], names: [], matching_recipes: 0 };
    this._filters = {
      q: '',
      tools: new Set(),
      excludeTools: new Set(),
      onHandToolsOnly: false,
      proteins: new Set(),
      courses: new Set(),
      diets: new Set(),
      maxMinutes: 0,
      favoritesOnly: false,
      source: '',
    };

    // Meal Calendar state
    this._mealplanDays = [];
    this._mealplanStart = '';
    this._mealplanEnd = '';
    this._mealplanLoading = false;
    this._mealplanLoaded = false;
    this._mealplanError = '';
    this._calPlanningDate = '';
    this._calPlanSlot = 'dinner';
    this._calPlanRecipeId = '';
    this._calPlanTitle = '';
    this._calRecSearchQ = '';
    this._calRecMatches = [];
    this._calPlanSaving = false;
    this._planIngLoading = false;
    this._planIngData = null;
    this._planIngBusy = false;

    // AI Chef & Import state
    this._aiMode = 'plan'; // 'plan' | 'create'
    this._aiPrompt = '';
    this._aiDietary = 'gluten-free';
    this._aiLoading = false;
    this._aiError = '';
    this._aiRecipe = null;
    this._aiSaving = false;
    this._aiAddingShop = false;
    // AI Meal Planner state
    this._aiPlanScope = 'week'; // 'day' | 'week'
    this._aiPlanStartDate = '';
    this._aiPlanSlots = new Set(['dinner']);
    this._aiPlanSpecs = '';
    this._aiPlanAvoidIng = '';
    this._aiPlanExcProt = new Set();
    this._aiPlanToolMode = 'only'; // 'only' | 'exclude'
    this._aiPlanOnlyTools = new Set();
    this._aiPlanExcludeTools = new Set();
    this._aiPlanDiets = new Set();
    this._aiPlanMaxMin = 0;
    this._aiPlanFavFirst = false;
    this._aiPlanFiltersOpen = false;
    this._aiPlanLoading = false;
    this._aiPlanError = '';
    this._aiPlanResult = null;
    this._aiPlanApplying = false;
    this._aiPlanAppliedRange = null;
    this._aiPlanReplaceExisting = false;
    this._importJob = null;
    this._importDraft = null;
    this._readerDraft = null;
    this._wmCartDraft = null;
    this._wmReviewDraft = null;
  }

  setConfig(config) {
    this._config = config || {};
  }

  getCardSize() {
    return 12;
  }

  // === Formatting, Scaling & API Helpers ===

  _stripTrailingSlashes(url) {
    let s = String(url || '');
    while (s.endsWith('/')) s = s.slice(0, -1);
    return s;
  }

  _todayLocalYmd() {
    const dt = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
  }

  _currentUserName() {
    const u = this._hass && this._hass.user;
    if (!u || !u.name) return 'Family';
    const first = String(u.name).trim().split(/\s+/)[0];
    return first ? first.charAt(0).toUpperCase() + first.slice(1) : 'Family';
  }

  // Resolves a recipe thumbnail URL, falling back to the backend Mealie image proxy when only an image token exists.
  _recipeImageUrl(rec) {
    if (!rec || typeof rec !== 'object') return '';
    const raw = String(rec.image_url || '').trim();
    const rid = String(rec.id || '').trim();
    if (raw) return raw;
    if (rid && rec.image && !/^(none|null|false|no image)$/i.test(String(rec.image).trim())) {
      return this._apiUrl('meals_hub', { cmd: 'image', recipe_id: rid }, { nocache: false });
    }
    return '';
  }

  // Formats decimal quantities as common kitchen fractions (1/4..3/4) within a ±0.04 tolerance.
  _formatScaledQty(num) {
    const n = Number(num);
    if (!Number.isFinite(n) || n <= 0) return '';
    const fracs = [
      [0.25, '1/4'], [0.33, '1/3'], [0.5, '1/2'], [0.67, '2/3'], [0.75, '3/4'],
    ];
    const whole = Math.floor(n + 1e-6);
    const rem = n - whole;
    for (const [val, lbl] of fracs) {
      if (Math.abs(rem - val) < 0.04) {
        return whole > 0 ? `${whole} ${lbl}` : lbl;
      }
    }
    return String(Math.round(n * 100) / 100);
  }

  // Scales an ingredient quantity by the servings multiplier, parsing mixed/fractional text if qty_num is absent.
  _scaleIngredient(ing, scale = 1) {
    if (!ing) return { qtyDisplay: '', nameDisplay: '' };
    const unit = String(ing.unit || '').trim();
    const name = String(ing.name || ing.raw || '').trim();
    let qtyNum = Number(ing.qty_num || 0);
    const rawQty = String(ing.qty || '').trim();
    if (!(qtyNum > 0) && rawQty) {
      const mMix = rawQty.match(/^(\d+)\s+(\d+)\/(\d+)/);
      const mFrac = rawQty.match(/^(\d+)\/(\d+)/);
      const mDec = rawQty.match(/^(\d+(?:\.\d+)?)/);
      if (mMix) qtyNum = Number(mMix[1]) + Number(mMix[2]) / Number(mMix[3]);
      else if (mFrac) qtyNum = Number(mFrac[1]) / Number(mFrac[2]);
      else if (mDec) qtyNum = Number(mDec[1]);
    }
    if (qtyNum > 0) {
      const scaledStr = this._formatScaledQty(qtyNum * scale);
      if (unit) return { qtyDisplay: `${scaledStr} ${unit}`.trim(), nameDisplay: name };
      if (rawQty && /^\d/.test(rawQty)) {
        const rest = rawQty.replace(/^\d+(?:\s+\d+\/\d+|\/\d+|\.\d+)?\s*/, '').trim();
        return { qtyDisplay: rest ? `${scaledStr} ${rest}` : scaledStr, nameDisplay: name };
      }
      return { qtyDisplay: scaledStr, nameDisplay: name };
    }
    return { qtyDisplay: rawQty, nameDisplay: name };
  }

  // Sends a `meals_hub` GET command, omitting empty filter params and throwing on backend error envelopes.
  async _apiCmd(cmd, params = {}) {
    const clean = { cmd };
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && v !== '') clean[k] = String(v);
    }
    const json = await this._apiGet('meals_hub', clean);
    if (!json || json.ok === false) {
      throw new Error((json && (json.error || json.note)) || `Meals command ${cmd} failed`);
    }
    return json;
  }

  // Pushes selected recipe/plan ingredients into the Shopping Hub via WS service with POST fallback.
  async _bulkAddToShoppingList(items) {
    if (!items || !items.length) return;
    return this._apiServiceOrPost(
      'shopping_bulk_add',
      'shopping_hub',
      'bulk_add',
      { items, added_by: this._currentUserName() }
    );
  }

  _ensureMealsModules() {
    return _loadMealsSubmodules();
  }

  // Renders the shell immediately, then loads lazy feature mixins before fetching Mealie data.
  connectedCallback() {
    this._installPullToRefreshBlocker({
      ignoreSelector: '.rb-chip-wrap, .bk-ing-list, .mc-rec-matches',
    });
    this._bindResponsiveLayout((layout) => {
      this._layout = layout;
    });
    if (!this._initialized) {
      this._renderShell();
      this._initialized = true;
    }
    void this._ensureMealsModules().then(() => {
      this._renderHeader();
      this._renderContent();
      void this._bootstrapData();
    }).catch((err) => {
      this._toast(`⚠️ Failed loading Meal Planner modules: ${err.message || err}`, 'error');
    });
  }

  // Cleans up debounce/poll timers, infinite-scroll observer, Cook Mode wake lock, and modal portals.
  disconnectedCallback() {
    this._unbindResponsiveLayout();
    if (this._searchTimer) { clearTimeout(this._searchTimer); this._searchTimer = null; }
    if (this._calRecSearchTimer) { clearTimeout(this._calRecSearchTimer); this._calRecSearchTimer = null; }
    if (this._importPollTimer) { clearTimeout(this._importPollTimer); this._importPollTimer = null; }
    if (this._loadMoreObserver) { try { this._loadMoreObserver.disconnect(); } catch (_) {} this._loadMoreObserver = null; }
    if (typeof this._releaseCookWakeLock === 'function') this._releaseCookWakeLock();
    this._readerDraft = null;
    this._importDraft = null;
    this._planIngData = null;
    this._wmCartDraft = null;
    this._wmReviewDraft = null;
    this._closePortals(MEALS_PORTAL_IDS);
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first && this._initialized) {
      void this._bootstrapData();
    }
  }

  // === Data Bootstrap, Recipe Pagination & Tab Routing ===

  // Loads Mealie health/taxonomies/indexer state, kicks off background polling if jobs are running,
  // fetches page 1 of recipes, and prefetches planned meal counts for the header badge.
  async _bootstrapData() {
    try {
      const st = await this._apiCmd('status', {});
      this._status = st;
      if (st.mealie && st.mealie.host) this._mealieHost = this._stripTrailingSlashes(st.mealie.host);
      if (st.taxonomies) this._taxonomies = st.taxonomies;
      if (st.on_hand_tools) this._onHandTools = st.on_hand_tools;
      if (st.import_job) this._importJob = st.import_job;
      if (st.index) {
        this._libraryTotal = Number(st.index.total || 0);
        this._indexedDetailed = Number(st.index.detailed || 0);
        if (st.index.indexer) {
          this._indexing = Boolean(st.index.indexer.running);
          this._indexerProcessed = Number(st.index.indexer.processed || 0);
          this._indexerTotal = Number(st.index.indexer.total || 0);
        }
      }
      if ((this._importJob && this._importJob.running) || this._indexing) {
        if (typeof this._scheduleImportPoll === 'function') this._scheduleImportPoll();
      }
      this._renderHeader();
    } catch (_) {}

    await this._fetchRecipes(true);
    if (this._tab === 'calendar' && typeof this._loadMealplan === 'function') {
      void this._loadMealplan(false);
    } else if (typeof this._loadMealplan === 'function' && !this._mealplanLoaded) {
      // Quietly prefetch planned count for header pill
      void this._loadMealplan(false);
    }
  }

  // Queries filtered Mealie recipes; reset=true restarts at page 1, while reset=false appends
  // the next page in place without re-rendering the grid mid-scroll.
  async _fetchRecipes(reset = true, opts = {}) {
    if (!reset && this._recipesLoading) return;
    if (reset) this._page = 1;
    this._recipesLoading = true;
    this._recipesError = '';
    if (this._tab === 'book' && reset) {
      this._renderContent();
    } else if (this._tab === 'book' && !reset) {
      const btn = this.shadowRoot && this.shadowRoot.getElementById('rbLoadMoreBtn');
      if (btn) {
        btn.disabled = true;
        btn.textContent = `⏳ Loading more recipes… (${this._recipes.length} of ${this._recipesTotal})`;
      }
    }

    const f = this._filters;
    const params = {
      q: f.q || '',
      tools: Array.from(f.tools).join(','),
      exclude_tools: Array.from(f.excludeTools).join(','),
      on_hand_tools: f.onHandToolsOnly ? '1' : '',
      proteins: Array.from(f.proteins).join(','),
      courses: Array.from(f.courses).join(','),
      diets: Array.from(f.diets).join(','),
      max_minutes: f.maxMinutes > 0 ? String(f.maxMinutes) : '',
      source: f.source || '',
      favorites: f.favoritesOnly ? '1' : '',
      sort: this._sort || 'name',
      page: String(this._page),
      per_page: String(this._perPage),
    };
    if (opts.force) params.force = '1';

    try {
      const res = await this._apiCmd('recipes', params);
      const list = Array.isArray(res.recipes) ? res.recipes : [];
      this._recipes = reset ? list : this._recipes.concat(list);
      this._recipesTotal = Number(res.total ?? this._recipes.length);
      this._libraryTotal = Number(res.library_total ?? this._recipesTotal);
      if (res.gluten_free_total !== undefined) {
        this._glutenFreeTotal = Number(res.gluten_free_total || 0);
      }
      this._indexedDetailed = Number(res.indexed_detailed ?? this._indexedDetailed);
      this._indexing = Boolean(res.indexing);
      if (res.indexer) {
        this._indexerProcessed = Number(res.indexer.processed || 0);
        this._indexerTotal = Number(res.indexer.total || 0);
      }
      this._hasMoreRecipes = Boolean(res.has_more);
      if (res.facets) this._facets = res.facets;
      if (res.taxonomies) this._taxonomies = res.taxonomies;
      if (res.on_hand_tools) this._onHandTools = res.on_hand_tools;
      if (res.host) this._mealieHost = this._stripTrailingSlashes(res.host);
      if (res.import_job) this._importJob = res.import_job;
      if ((this._indexing || (this._importJob && this._importJob.running)) && typeof this._scheduleImportPoll === 'function') {
        this._scheduleImportPoll();
      }
    } catch (err) {
      this._recipesError = err.message || 'Could not load recipes from Mealie';
    } finally {
      this._recipesLoading = false;
      this._renderHeader();
      if (this._tab === 'book') this._renderContent();
    }
  }

  _switchTab(nextTab) {
    if (!nextTab || !['book', 'calendar', 'ai'].includes(nextTab)) return;
    if (this._tab === nextTab) return;
    this._tab = nextTab;
    try { window.sessionStorage.setItem('hub_meals_tab', nextTab); } catch (_) {}
    this._renderHeader();
    this._renderContent();
    if (nextTab === 'calendar' && !this._mealplanLoaded && typeof this._loadMealplan === 'function') {
      void this._loadMealplan(false);
    }
  }

  // === Shell Header, Tab Dispatch & Submodule Fallback Proxies ===

  _renderHeader() {
    const slot = this.shadowRoot && this.shadowRoot.getElementById('mealsHeaderSlot');
    if (!slot) return;

    const libTotal = Number(this._libraryTotal || (this._status && this._status.mealie && this._status.mealie.recipes_total) || 0);
    const gfCount = Number(this._glutenFreeTotal || (this._facets && this._facets.diets && this._facets.diets.gluten_free) || 0);
    const favCount = Number((this._status && this._status.favorites_count) || 0);
    const plannedCount = (this._mealplanDays || []).reduce((acc, day) => acc + ((day.entries && day.entries.length) || 0), 0);
    const job = this._importJob || {};
    const jobRunning = Boolean(job.running);

    slot.innerHTML = `
      <div class="mh-masthead">
        <div class="mh-brand">
          <div class="mh-title-row">
            <h1 class="mh-title">📖 Family Recipe Book &amp; Meal Planner</h1>
            ${jobRunning ? `<button type="button" class="mh-live-pill" id="mhLiveJobBtn">🌿 Importing ${Number(job.imported || 0)}/${Number(job.queued || 0)}…</button>` : ''}
          </div>
          <div class="hub-kpi-row" style="margin-top:6px;">
            <span class="hub-pill warn">📚 ${libTotal} Recipe${libTotal === 1 ? '' : 's'}</span>
            ${gfCount > 0 ? `<span class="hub-pill ok">🌾 ${gfCount} Gluten-Free</span>` : ''}
            <span class="hub-pill purple">📅 ${plannedCount} Planned</span>
            ${favCount > 0 ? `<span class="hub-pill">⭐ ${favCount} Favorite${favCount === 1 ? '' : 's'}</span>` : ''}
          </div>
        </div>

        <div class="mh-top-actions">
          <button type="button" class="hub-btn mwm-day-btn sm" id="mhMatchReviewBtn" title="Review missing Walmart ingredient matches sorted by recipe count">🔵 Match Review</button>
          <button type="button" class="hub-btn gold sm" id="mhImportBtn">🌿 Import Recipes</button>
          <button type="button" class="hub-btn sm" id="mhGoShoppingBtn">🛒 Shopping List ↗</button>
        </div>
      </div>

      <div class="mh-tabs-bar">
        <button type="button" class="mh-tab ${this._tab === 'book' ? 'active' : ''}" data-mh-tab="book">📖 Recipe Book</button>
        <button type="button" class="mh-tab ${this._tab === 'calendar' ? 'active' : ''}" data-mh-tab="calendar">📅 Meal Calendar${plannedCount > 0 ? `<span class="mh-tab-badge">${plannedCount}</span>` : ''}</button>
        <button type="button" class="mh-tab ${this._tab === 'ai' ? 'active' : ''}" data-mh-tab="ai">✨ AI Chef</button>
      </div>
    `;

    slot.querySelectorAll('[data-mh-tab]').forEach((b) => {
      b.addEventListener('click', () => this._switchTab(b.getAttribute('data-mh-tab')));
    });
    slot.querySelector('#mhMatchReviewBtn')?.addEventListener('click', () => this._openWalmartMissingReview());
    slot.querySelector('#mhImportBtn')?.addEventListener('click', () => this._openImportModal());
    slot.querySelector('#mhLiveJobBtn')?.addEventListener('click', () => this._openImportModal());
    slot.querySelector('#mhGoShoppingBtn')?.addEventListener('click', () => this._navigate('/dashboard-shopping'));
  }

  // Dispatches active tab rendering to the loaded submodule mixin, showing a spinner until ready.
  _renderContent() {
    const slot = this.shadowRoot && this.shadowRoot.getElementById('mealsMainSlot');
    if (!slot) return;
    if (this._tab === 'book') {
      if (typeof this._renderRecipeBookTab === 'function') this._renderRecipeBookTab(slot);
      else slot.innerHTML = `<div class="rb-empty-box"><span class="hub-spinner"></span></div>`;
    } else if (this._tab === 'calendar') {
      if (typeof this._renderMealCalendarTab === 'function') this._renderMealCalendarTab(slot);
      else slot.innerHTML = `<div class="rb-empty-box"><span class="hub-spinner"></span></div>`;
    } else {
      if (typeof this._renderAiChefTab === 'function') this._renderAiChefTab(slot);
      else slot.innerHTML = `<div class="rb-empty-box"><span class="hub-spinner"></span></div>`;
    }
  }

  // Submodule fallback proxies: if triggered before lazy scripts finish loading, wait for
  // mixins to attach and re-invoke only after the prototype method identity has been replaced.
  _openImportModal(...args) {
    const proxy = this._openImportModal;
    void this._ensureMealsModules().then(() => {
      if (this._openImportModal !== proxy) this._openImportModal(...args);
    });
  }

  _openRecipeReader(...args) {
    const proxy = this._openRecipeReader;
    void this._ensureMealsModules().then(() => {
      if (this._openRecipeReader !== proxy) this._openRecipeReader(...args);
    });
  }

  _openWalmartMissingReview(...args) {
    const proxy = this._openWalmartMissingReview;
    void this._ensureMealsModules().then(() => {
      if (this._openWalmartMissingReview !== proxy) this._openWalmartMissingReview(...args);
    });
  }

  // === Scoped & Modal Styles ===

  _getModalExtraCss() {
    return `
      .bk-spread {
        display: grid;
        grid-template-columns: minmax(0, 1.05fr) minmax(0, 1fr);
        gap: 16px;
        align-items: start;
      }
      @media (max-width: 760px) {
        .bk-spread { grid-template-columns: minmax(0, 1fr); }
      }
      .bk-page {
        background: linear-gradient(160deg, rgba(24, 31, 50, 0.92), rgba(12, 17, 30, 0.96));
        border: 1px solid rgba(251, 191, 36, 0.22);
        border-radius: 18px;
        padding: 15px;
        display: flex;
        flex-direction: column;
        gap: 13px;
        box-shadow: inset 0 1px 0 rgba(254, 243, 199, 0.08);
      }
      .bk-page-right {
        border-color: rgba(148, 163, 184, 0.22);
      }
      .bk-hero { display: flex; flex-direction: column; gap: 12px; }
      .bk-hero-img {
        width: 100%; max-height: 250px; object-fit: cover; border-radius: 14px;
        border: 1px solid rgba(251, 191, 36, 0.24);
      }
      .bk-hero-head { display: flex; flex-direction: column; gap: 8px; }
      .bk-title {
        margin: 0; font-family: Georgia, "Iowan Old Style", "Palatino Linotype", serif;
        font-size: 22px; font-weight: 700; color: #fef3c7; line-height: 1.22;
      }
      .bk-desc { margin: 0; font-size: 13px; color: #cbd5e1; line-height: 1.5; }
      .bk-fav-btn {
        appearance: none; flex-shrink: 0; padding: 6px 11px; border-radius: 999px;
        border: 1px solid rgba(251, 191, 36, 0.35); background: rgba(251, 191, 36, 0.08);
        color: #fde68a; font-size: 12px; font-weight: 800; cursor: pointer;
      }
      .bk-fav-btn.on {
        background: linear-gradient(135deg, #d97706, #f59e0b); color: #0f172a; border-color: #fef08a;
      }
      .bk-meta-pills, .bk-badge-strip, .bk-ext-links {
        display: flex; flex-wrap: wrap; gap: 6px; align-items: center;
      }
      .bk-mpill {
        font-size: 11.5px; font-weight: 800; padding: 3px 9px; border-radius: 999px;
        background: rgba(255, 255, 255, 0.06); border: 1px solid rgba(148, 163, 184, 0.22); color: #e2e8f0;
      }
      .bk-mpill.time {
        background: rgba(245, 158, 11, 0.16); border-color: rgba(251, 191, 36, 0.40); color: #fde68a;
      }
      .bk-tag {
        font-size: 11px; font-weight: 800; padding: 3px 8px; border-radius: 999px;
        background: rgba(56, 189, 248, 0.14); border: 1px solid rgba(56, 189, 248, 0.34); color: #bae6fd;
      }
      .bk-tag.tool { background: rgba(245, 158, 11, 0.16); border-color: rgba(251, 191, 36, 0.42); color: #fde68a; }
      .bk-tag.prot { background: rgba(244, 63, 94, 0.16); border-color: rgba(251, 113, 133, 0.42); color: #fecdd3; }
      .bk-tag.diet { background: rgba(16, 185, 129, 0.18); border-color: rgba(52, 211, 153, 0.46); color: #a7f3d0; }
      .bk-tag.subtle { background: rgba(255, 255, 255, 0.05); border-color: rgba(148, 163, 184, 0.2); color: #cbd5e1; }
      .bk-box {
        background: rgba(2, 6, 23, 0.42); border: 1px solid rgba(148, 163, 184, 0.16);
        border-radius: 14px; padding: 11px 12px; display: flex; flex-direction: column; gap: 9px;
      }
      .bk-box-head {
        display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
      }
      .bk-box-title {
        font-size: 12px; font-weight: 900; text-transform: uppercase; letter-spacing: 0.05em; color: #cbd5e1;
      }
      .bk-sched-row { display: flex; gap: 7px; flex-wrap: wrap; align-items: center; }
      .bk-scale-row { display: flex; gap: 4px; align-items: center; flex-wrap: wrap; }
      .bk-scale-btn {
        appearance: none; border: 1px solid rgba(148, 163, 184, 0.28); background: rgba(255, 255, 255, 0.05);
        color: #cbd5e1; border-radius: 8px; padding: 3px 8px; font-size: 11px; font-weight: 800; cursor: pointer;
      }
      .bk-scale-btn.on {
        background: rgba(245, 158, 11, 0.24); border-color: #fbbf24; color: #fef3c7;
      }
      .bk-ing-actions {
        display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
      }
      .bk-ing-list { display: flex; flex-direction: column; gap: 5px; }
      .bk-ing-row {
        display: flex; align-items: center; gap: 8px; padding: 7px 9px; border-radius: 10px;
        background: rgba(255, 255, 255, 0.035); border: 1px solid rgba(148, 163, 184, 0.14);
        cursor: pointer; font-size: 13px; color: #f1f5f9;
      }
      .bk-ing-row.on-list { opacity: 0.72; }
      .bk-chk { width: 17px; height: 17px; accent-color: #10b981; flex-shrink: 0; cursor: pointer; }
      .bk-ing-text { flex: 1 1 auto; min-width: 0; line-height: 1.35; }
      .bk-ing-qty { color: #fde68a; }
      .bk-ing-right { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
      .bk-price { font-size: 11.5px; font-weight: 800; color: #fde68a; }
      .bk-steps-list {
        list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px;
      }
      .bk-step-item {
        display: flex; align-items: flex-start; gap: 10px; padding: 10px 11px; border-radius: 12px;
        background: rgba(255, 255, 255, 0.04); border: 1px solid rgba(148, 163, 184, 0.16);
        cursor: pointer; transition: background 0.15s ease, opacity 0.15s ease, border-color 0.15s ease;
      }
      .bk-step-item:hover { border-color: rgba(251, 191, 36, 0.42); background: rgba(251, 191, 36, 0.06); }
      .bk-step-item.done { opacity: 0.5; text-decoration: line-through; border-color: rgba(52, 211, 153, 0.35); }
      .bk-step-item.heading {
        background: rgba(245, 158, 11, 0.10); border-color: rgba(251, 191, 36, 0.30);
        font-weight: 800; color: #fef3c7;
      }
      .bk-step-num {
        width: 24px; height: 24px; border-radius: 50%; flex-shrink: 0;
        display: inline-flex; align-items: center; justify-content: center;
        font-size: 11.5px; font-weight: 900;
        background: rgba(245, 158, 11, 0.22); border: 1px solid rgba(251, 191, 36, 0.5); color: #fef3c7;
      }
      .bk-step-item.done .bk-step-num {
        background: rgba(16, 185, 129, 0.28); border-color: #34d399; color: #a7f3d0;
      }
      .bk-step-txt { font-size: 13.5px; line-height: 1.55; color: #e2e8f0; flex: 1; }
      .bk-footer-tags {
        display: flex; flex-wrap: wrap; gap: 5px; align-items: center;
        padding-top: 8px; border-top: 1px solid rgba(148, 163, 184, 0.14);
      }
      .imp-preview-box, .imp-progress-card {
        padding: 10px 12px; border-radius: 12px; background: rgba(2, 6, 23, 0.55);
        border: 1px solid rgba(148, 163, 184, 0.2); display: flex; flex-direction: column; gap: 8px;
      }
      .imp-bar-track {
        width: 100%; height: 8px; border-radius: 999px; background: rgba(148, 163, 184, 0.2); overflow: hidden;
      }
      .imp-bar-fill {
        height: 100%; border-radius: 999px;
        background: linear-gradient(90deg, #10b981, #fbbf24);
        transition: width 0.35s ease;
      }
      .mwm-banner {
        display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
        padding: 12px 14px; border-radius: 15px;
        background: linear-gradient(135deg, rgba(0, 113, 220, 0.28), rgba(14, 165, 233, 0.14));
        border: 1px solid rgba(56, 189, 248, 0.45);
      }
      .mwm-cta-btn {
        background: linear-gradient(135deg, #0071dc, #0284c7) !important;
        border-color: #38bdf8 !important;
        color: #ffffff !important;
        box-shadow: 0 4px 16px rgba(0, 113, 220, 0.36);
      }
      .mwm-cta-btn.disabled { opacity: 0.45; pointer-events: none; }
      .mwm-day-btn {
        background: rgba(0, 113, 220, 0.24) !important;
        border-color: rgba(56, 189, 248, 0.5) !important;
        color: #bae6fd !important;
      }
      .mwm-item-row {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        padding: 9px 10px; border-radius: 12px;
        background: rgba(255, 255, 255, 0.04); border: 1px solid rgba(148, 163, 184, 0.16);
      }
      .mwm-thumb {
        width: 38px; height: 38px; border-radius: 8px; object-fit: cover; flex-shrink: 0;
        background: rgba(255, 255, 255, 0.08);
      }
      .mwm-stepper {
        display: inline-flex; align-items: center; gap: 4px;
        background: rgba(2, 6, 23, 0.6); border: 1px solid rgba(148, 163, 184, 0.25);
        border-radius: 9px; padding: 2px;
      }
      .mwm-step-btn {
        appearance: none; border: none; background: rgba(255, 255, 255, 0.08); color: #f8fafc;
        width: 24px; height: 24px; border-radius: 7px; font-weight: 900; cursor: pointer;
      }
      .mwm-step-val { min-width: 20px; text-align: center; font-size: 12px; font-weight: 900; color: #fff; }
      .mwm-unmatched-row {
        display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
        padding: 7px 9px; border-radius: 10px;
        background: rgba(2, 6, 23, 0.45); border: 1px solid rgba(148, 163, 184, 0.14);
      }
      .mwm-pick-row {
        appearance: none; width: 100%; display: flex; align-items: center; gap: 8px;
        padding: 7px 9px; border-radius: 10px;
        background: rgba(2, 6, 23, 0.55); border: 1px solid rgba(148, 163, 184, 0.2);
        cursor: pointer; color: #fff;
      }
      .mwm-pick-row:hover { border-color: #38bdf8; background: rgba(14, 165, 233, 0.16); }
      .rb-mini-tag.wm { background: rgba(0, 113, 220, 0.2); border-color: rgba(56, 189, 248, 0.42); color: #bae6fd; }
      .wmr-wrap { display: flex; flex-direction: column; gap: 11px; min-width: 0; }
      .wmr-sticky-bar {
        position: sticky; top: 0; z-index: 4;
        display: flex; flex-direction: column; gap: 6px;
        padding: 10px 12px; border-radius: 14px;
        background: rgba(15, 23, 42, 0.96);
        border: 1px solid rgba(56, 189, 248, 0.32);
        box-shadow: 0 8px 20px rgba(2, 6, 23, 0.55);
      }
      .wmr-search-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .wmr-feedback {
        padding: 10px 12px; border-radius: 13px;
        background: rgba(16, 185, 129, 0.12); border: 1px solid rgba(52, 211, 153, 0.4);
        display: flex; flex-direction: column; gap: 6px;
      }
      .wmr-fb-chips { display: flex; flex-wrap: wrap; gap: 5px; }
      .wmr-list { display: flex; flex-direction: column; gap: 8px; }
      .wmr-row {
        display: flex; flex-direction: column; gap: 6px;
        padding: 10px 12px; border-radius: 13px;
        background: rgba(2, 6, 23, 0.48);
        border: 1px solid rgba(148, 163, 184, 0.18);
        transition: border-color 0.14s ease, background 0.14s ease;
      }
      .wmr-row.has-link {
        border-color: rgba(52, 211, 153, 0.55);
        background: rgba(16, 185, 129, 0.08);
      }
      .wmr-row-head {
        display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
      }
      .wmr-row-info { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1 1 200px; flex-wrap: wrap; }
      .wmr-cnt-badge {
        display: inline-flex; align-items: center; padding: 2px 9px; border-radius: 999px;
        background: rgba(245, 158, 11, 0.22); border: 1px solid rgba(251, 191, 36, 0.48);
        color: #fef3c7; font-size: 11.5px; font-weight: 900; white-space: nowrap;
        font-variant-numeric: tabular-nums;
      }
      .wmr-ing-name { font-weight: 800; font-size: 13.5px; color: #f8fafc; overflow-wrap: anywhere; }
      .wmr-recipes-line { font-size: 11.5px; color: #94a3b8; line-height: 1.35; overflow-wrap: anywhere; }
      .wmr-link-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .wmr-link-in { flex: 1 1 240px; padding: 7px 10px !important; font-size: 12.5px !important; min-width: 0; }
      .wmr-row-status { flex-shrink: 0; }
      .wmr-id-pill { font-size: 10.5px; padding: 2px 8px; white-space: nowrap; }
    `;
  }

  _getStyles() {
    const customCss = `
      :host {
        padding: 14px 16px 36px;
      }
      @media (max-width: 680px) {
        :host { padding: 10px 10px 30px; }
      }
      .mh-shell {
        width: 100%;
        max-width: 1380px;
        margin: 0 auto;
        display: flex;
        flex-direction: column;
        gap: 14px;
        min-width: 0;
      }
      .mh-header-card {
        background:
          radial-gradient(circle at 0% 0%, rgba(245, 158, 11, 0.16) 0%, transparent 45%),
          radial-gradient(circle at 100% 0%, rgba(16, 185, 129, 0.12) 0%, transparent 42%),
          var(--hub-surface);
        border: 1px solid rgba(251, 191, 36, 0.28);
        border-radius: 22px;
        padding: 16px 18px 14px;
        box-shadow: 0 14px 36px rgba(2, 6, 23, 0.42);
        display: flex;
        flex-direction: column;
        gap: 14px;
      }
      .mh-masthead {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 12px;
        flex-wrap: wrap;
      }
      .mh-title-row {
        display: flex;
        align-items: center;
        gap: 10px;
        flex-wrap: wrap;
      }
      .mh-title {
        margin: 0;
        font-family: Georgia, "Iowan Old Style", "Palatino Linotype", serif;
        font-size: clamp(20px, 2.6vw, 27px);
        font-weight: 700;
        color: #fef3c7;
        letter-spacing: -0.01em;
        text-shadow: 0 2px 14px rgba(245, 158, 11, 0.22);
      }
      .mh-live-pill {
        appearance: none;
        border: 1px solid rgba(52, 211, 153, 0.55);
        background: rgba(16, 185, 129, 0.2);
        color: #a7f3d0;
        border-radius: 999px;
        padding: 4px 10px;
        font-size: 11.5px;
        font-weight: 800;
        cursor: pointer;
        animation: hubPulse 1.8s ease-in-out infinite;
      }
      .mh-top-actions {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
        align-items: center;
      }
      .mh-tabs-bar {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
        border-top: 1px solid rgba(148, 163, 184, 0.16);
        padding-top: 12px;
      }
      .mh-tab {
        appearance: none;
        display: inline-flex;
        align-items: center;
        gap: 7px;
        padding: 9px 16px;
        border-radius: 13px;
        border: 1px solid rgba(148, 163, 184, 0.22);
        background: rgba(255, 255, 255, 0.05);
        color: #cbd5e1;
        font-size: 13.5px;
        font-weight: 800;
        cursor: pointer;
        transition: all 0.16s ease;
      }
      .mh-tab:hover { background: rgba(255, 255, 255, 0.1); color: #fff; }
      .mh-tab.active {
        background: linear-gradient(135deg, rgba(217, 119, 6, 0.88), rgba(245, 158, 11, 0.92));
        border-color: #fef08a;
        color: #0f172a;
        box-shadow: 0 6px 20px rgba(245, 158, 11, 0.34);
      }
      .mh-tab-badge {
        padding: 1px 7px;
        border-radius: 999px;
        font-size: 11px;
        font-weight: 900;
        background: rgba(15, 23, 42, 0.35);
        color: inherit;
      }

      /* Search & Faceted Filter Shelf */
      .rb-search-panel {
        background: var(--hub-surface);
        border: 1px solid var(--hub-border);
        border-radius: 20px;
        padding: 14px 16px;
        display: flex;
        flex-direction: column;
        gap: 12px;
        box-shadow: 0 10px 28px rgba(2, 6, 23, 0.35);
      }
      .rb-search-top {
        display: flex;
        gap: 10px;
        flex-wrap: wrap;
        align-items: center;
      }
      .rb-search-input-wrap {
        flex: 1 1 300px;
        position: relative;
        display: flex;
        align-items: center;
      }
      .rb-search-ico {
        position: absolute;
        left: 13px;
        font-size: 14px;
        pointer-events: none;
        opacity: 0.8;
      }
      .rb-search-input {
        width: 100%;
        padding: 11px 36px 11px 38px;
        border-radius: 14px;
        border: 1.5px solid rgba(251, 191, 36, 0.28);
        background: rgba(2, 6, 23, 0.62);
        color: #f8fafc;
        font-size: 14px;
        font-weight: 600;
        outline: none;
        transition: border-color 0.15s ease, box-shadow 0.15s ease;
      }
      .rb-search-input:focus {
        border-color: #fbbf24;
        box-shadow: 0 0 0 3px rgba(251, 191, 36, 0.18);
      }
      .rb-search-clear {
        position: absolute;
        right: 10px;
        appearance: none;
        border: none;
        background: rgba(148, 163, 184, 0.22);
        color: #f8fafc;
        width: 22px;
        height: 22px;
        border-radius: 50%;
        cursor: pointer;
        font-size: 11px;
        font-weight: 900;
      }
      .rb-search-controls {
        display: flex;
        gap: 8px;
        align-items: center;
        flex-wrap: wrap;
      }
      .rb-ctrl-btn {
        appearance: none;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 9px 13px;
        border-radius: 12px;
        border: 1px solid rgba(148, 163, 184, 0.26);
        background: rgba(255, 255, 255, 0.06);
        color: #f8fafc;
        font-size: 12.5px;
        font-weight: 800;
        cursor: pointer;
      }
      .rb-ctrl-btn.active {
        background: rgba(245, 158, 11, 0.2);
        border-color: rgba(251, 191, 36, 0.55);
        color: #fef3c7;
      }
      .rb-pill-cnt {
        padding: 1px 6px;
        border-radius: 999px;
        background: #f59e0b;
        color: #0f172a;
        font-size: 11px;
        font-weight: 900;
      }
      .rb-sort-select {
        padding: 9px 11px;
        border-radius: 12px;
        border: 1px solid rgba(148, 163, 184, 0.26);
        background: rgba(2, 6, 23, 0.62);
        color: #f8fafc;
        font-size: 12.5px;
        font-weight: 700;
        outline: none;
      }
      .rb-view-seg, .rb-tool-mode-seg {
        display: inline-flex;
        border-radius: 11px;
        border: 1px solid rgba(148, 163, 184, 0.26);
        background: rgba(2, 6, 23, 0.55);
        padding: 2px;
        gap: 2px;
      }
      .rb-view-btn, .rb-seg-btn {
        appearance: none;
        border: none;
        background: transparent;
        color: #94a3b8;
        padding: 5px 10px;
        border-radius: 9px;
        font-size: 12px;
        font-weight: 800;
        cursor: pointer;
      }
      .rb-view-btn.on, .rb-seg-btn.on {
        background: rgba(245, 158, 11, 0.26);
        color: #fef3c7;
      }
      .rb-seg-btn.on.exc {
        background: rgba(239, 68, 68, 0.28);
        color: #fecaca;
      }

      .rb-filter-shelf {
        display: none;
        flex-direction: column;
        gap: 11px;
        padding-top: 10px;
        border-top: 1px solid rgba(148, 163, 184, 0.14);
      }
      .rb-filter-shelf.open { display: flex; }
      .rb-filter-grid-2 {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 12px;
      }
      @media (max-width: 820px) {
        .rb-filter-grid-2 { grid-template-columns: minmax(0, 1fr); }
      }
      .rb-filter-group {
        display: flex;
        flex-direction: column;
        gap: 7px;
        background: rgba(2, 6, 23, 0.34);
        border: 1px solid rgba(148, 163, 184, 0.13);
        border-radius: 14px;
        padding: 9px 11px;
      }
      .rb-filter-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 8px;
      }
      .rb-filter-actions {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }
      .rb-onhand-btn {
        appearance: none;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 4px 10px;
        border-radius: 999px;
        border: 1px solid rgba(52, 211, 153, 0.36);
        background: rgba(16, 185, 129, 0.1);
        color: #a7f3d0;
        font-size: 11.5px;
        font-weight: 800;
        cursor: pointer;
        transition: all 0.14s ease;
      }
      .rb-onhand-btn:hover {
        background: rgba(16, 185, 129, 0.2);
        border-color: rgba(52, 211, 153, 0.65);
      }
      .rb-onhand-btn.on {
        background: rgba(16, 185, 129, 0.3);
        border-color: #34d399;
        color: #ecfdf5;
        box-shadow: 0 0 12px rgba(16, 185, 129, 0.3);
      }
      .rb-oh-dot {
        width: 6px;
        height: 6px;
        border-radius: 999px;
        background: #34d399;
        box-shadow: 0 0 6px rgba(52, 211, 153, 0.7);
        flex-shrink: 0;
      }
      .rb-onhand-hint {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 8px;
        margin-top: 8px;
        padding: 7px 11px;
        border-radius: 10px;
        background: rgba(16, 185, 129, 0.08);
        border: 1px solid rgba(52, 211, 153, 0.24);
        color: #cbd5e1;
        font-size: 11.5px;
        line-height: 1.4;
      }
      .rb-onhand-hint strong { color: #ecfdf5; }
      .rb-onhand-link {
        color: #6ee7b7;
        font-weight: 800;
        text-decoration: none;
        white-space: nowrap;
      }
      .rb-onhand-link:hover { text-decoration: underline; }
      .rb-filter-title {
        font-size: 11px;
        font-weight: 900;
        text-transform: uppercase;
        letter-spacing: 0.06em;
        color: #cbd5e1;
      }
      .rb-chip-wrap {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
      }
      .rb-fchip {
        appearance: none;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 5px 10px;
        border-radius: 999px;
        border: 1px solid rgba(148, 163, 184, 0.22);
        background: rgba(255, 255, 255, 0.045);
        color: #e2e8f0;
        font-size: 12px;
        font-weight: 700;
        cursor: pointer;
        transition: all 0.13s ease;
      }
      .rb-fchip.more-toggle {
        border-style: dashed;
        border-color: rgba(251, 191, 36, 0.38);
        color: #fde68a;
        background: rgba(245, 158, 11, 0.08);
      }
      .rb-fchip.more-toggle:hover {
        background: rgba(245, 158, 11, 0.18);
        border-color: rgba(251, 191, 36, 0.65);
      }
      .rb-fchip:hover { background: rgba(255, 255, 255, 0.11); border-color: rgba(251, 191, 36, 0.45); }
      .rb-fchip.zero { opacity: 0.46; }
      .rb-fchip.on {
        background: rgba(56, 189, 248, 0.22);
        border-color: #38bdf8;
        color: #e0f2fe;
        box-shadow: 0 2px 10px rgba(56, 189, 248, 0.22);
      }
      .rb-fchip.on.tool {
        background: rgba(245, 158, 11, 0.26);
        border-color: #fbbf24;
        color: #fef3c7;
        box-shadow: 0 2px 10px rgba(245, 158, 11, 0.24);
      }
      .rb-fchip.on.exc {
        background: rgba(239, 68, 68, 0.24);
        border-color: #f87171;
        color: #fecaca;
        text-decoration: line-through;
      }
      .rb-fchip.on.exclude {
        background: rgba(239, 68, 68, 0.24);
        border-color: #f87171;
        color: #fecaca;
        box-shadow: 0 2px 10px rgba(239, 68, 68, 0.22);
      }
      .rb-fchip.on.prot {
        background: rgba(244, 63, 94, 0.24);
        border-color: #fb7185;
        color: #ffe4e6;
      }
      .rb-fchip.on.diet {
        background: rgba(16, 185, 129, 0.24);
        border-color: #34d399;
        color: #d1fae5;
      }
      .rb-fchip.on.fav {
        background: rgba(250, 204, 21, 0.25);
        border-color: #facc15;
        color: #fef9c3;
      }
      .rb-fchip-cnt {
        font-size: 10.5px;
        font-weight: 800;
        opacity: 0.78;
        font-variant-numeric: tabular-nums;
      }

      .rb-active-bar {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        align-items: center;
      }
      .rb-active-chip {
        appearance: none;
        border: 1px solid rgba(56, 189, 248, 0.45);
        background: rgba(56, 189, 248, 0.16);
        color: #e0f2fe;
        border-radius: 999px;
        padding: 4px 10px;
        font-size: 11.5px;
        font-weight: 800;
        cursor: pointer;
      }
      .rb-active-chip.tool { background: rgba(245, 158, 11, 0.2); border-color: #fbbf24; color: #fef3c7; }
      .rb-active-chip.exc { background: rgba(239, 68, 68, 0.22); border-color: #f87171; color: #fecaca; }
      .rb-active-chip.prot { background: rgba(244, 63, 94, 0.2); border-color: #fb7185; color: #ffe4e6; }
      .rb-active-chip.diet { background: rgba(16, 185, 129, 0.2); border-color: #34d399; color: #d1fae5; }
      .rb-active-chip.fav { background: rgba(250, 204, 21, 0.22); border-color: #facc15; color: #fef9c3; }
      .rb-clear-all {
        appearance: none;
        border: none;
        background: transparent;
        color: #94a3b8;
        font-size: 12px;
        font-weight: 800;
        cursor: pointer;
        text-decoration: underline;
        padding: 4px 6px;
      }
      .rb-clear-all:hover { color: #fff; }

      .rb-results-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        flex-wrap: wrap;
        padding: 0 4px;
      }
      .rb-results-meta {
        display: flex;
        align-items: center;
        gap: 10px;
        flex-wrap: wrap;
      }
      .rb-results-count { font-size: 13px; color: #cbd5e1; }
      .rb-results-count strong { color: #fef3c7; }
      .rb-indexing-pill {
        font-size: 11.5px; font-weight: 800; padding: 3px 9px; border-radius: 999px;
        background: rgba(56, 189, 248, 0.16); border: 1px solid rgba(56, 189, 248, 0.42); color: #bae6fd;
      }
      .rb-mini-btn {
        appearance: none;
        border: 1px solid rgba(148, 163, 184, 0.26);
        background: rgba(255, 255, 255, 0.06);
        color: #f1f5f9;
        border-radius: 9px;
        padding: 5px 10px;
        font-size: 11.5px;
        font-weight: 800;
        cursor: pointer;
        white-space: nowrap;
      }
      .rb-mini-btn:hover { background: rgba(255, 255, 255, 0.13); border-color: rgba(251, 191, 36, 0.5); }
      .rb-mini-btn.active { background: rgba(245, 158, 11, 0.24); border-color: #fbbf24; color: #fef3c7; }

      /* Editorial Cookbook Gallery Grid */
      .rb-gallery-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(275px, 1fr));
        gap: 14px;
      }
      @media (max-width: 680px) {
        .rb-gallery-grid { grid-template-columns: minmax(0, 1fr); gap: 12px; }
      }
      .rb-book-card {
        display: flex;
        flex-direction: column;
        background: linear-gradient(160deg, rgba(20, 28, 48, 0.92), rgba(11, 16, 30, 0.96));
        border: 1px solid rgba(251, 191, 36, 0.18);
        border-radius: 19px;
        overflow: hidden;
        cursor: pointer;
        box-shadow: 0 10px 26px rgba(2, 6, 23, 0.42);
        transition: transform 0.16s ease, border-color 0.18s ease, box-shadow 0.18s ease;
      }
      .rb-book-card:hover {
        transform: translateY(-3px);
        border-color: rgba(251, 191, 36, 0.58);
        box-shadow: 0 16px 34px rgba(2, 6, 23, 0.56), 0 0 18px rgba(245, 158, 11, 0.16);
      }
      .rb-card-media {
        position: relative;
        width: 100%;
        aspect-ratio: 16 / 10;
        background: linear-gradient(135deg, #1e293b, #0f172a);
        overflow: hidden;
      }
      .rb-card-img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        display: block;
        transition: transform 0.35s ease;
      }
      .rb-book-card:hover .rb-card-img { transform: scale(1.04); }
      .rb-card-fb {
        width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; font-size: 46px;
        background: radial-gradient(circle at 50% 40%, rgba(245, 158, 11, 0.22), rgba(15, 23, 42, 0.95));
      }
      .rb-card-media-grad {
        position: absolute;
        inset: 0;
        background: linear-gradient(180deg, rgba(2, 6, 23, 0.42) 0%, transparent 40%, rgba(2, 6, 23, 0.82) 100%);
        pointer-events: none;
      }
      .rb-card-top-badges {
        position: absolute;
        top: 9px;
        left: 9px;
        right: 9px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
      }
      .rb-ribbon-gf {
        font-size: 10.5px;
        font-weight: 900;
        padding: 3px 8px;
        border-radius: 999px;
        background: rgba(6, 78, 59, 0.88);
        border: 1px solid rgba(52, 211, 153, 0.65);
        color: #d1fae5;
        backdrop-filter: blur(6px);
      }
      .rb-star-btn {
        appearance: none;
        width: 32px;
        height: 32px;
        border-radius: 50%;
        border: 1px solid rgba(255, 255, 255, 0.28);
        background: rgba(15, 23, 42, 0.68);
        color: #e2e8f0;
        font-size: 16px;
        line-height: 1;
        cursor: pointer;
        backdrop-filter: blur(6px);
      }
      .rb-star-btn.on {
        background: rgba(245, 158, 11, 0.92);
        border-color: #fef08a;
        color: #0f172a;
      }
      .rb-card-media-meta {
        position: absolute;
        bottom: 8px;
        left: 9px;
        right: 9px;
        display: flex;
        flex-wrap: wrap;
        gap: 5px;
        align-items: center;
      }
      .rb-media-pill {
        font-size: 10.5px;
        font-weight: 800;
        padding: 2px 7px;
        border-radius: 999px;
        background: rgba(15, 23, 42, 0.76);
        border: 1px solid rgba(255, 255, 255, 0.2);
        color: #f8fafc;
        backdrop-filter: blur(6px);
      }
      .rb-media-pill.src { color: #fde68a; border-color: rgba(251, 191, 36, 0.35); margin-left: auto; }

      .rb-card-body {
        padding: 13px 14px 10px;
        display: flex;
        flex-direction: column;
        gap: 7px;
        flex: 1 1 auto;
      }
      .rb-card-title {
        margin: 0;
        font-family: Georgia, "Iowan Old Style", "Palatino Linotype", serif;
        font-size: 17px;
        font-weight: 700;
        color: #fef3c7;
        line-height: 1.25;
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
      }
      .rb-card-desc {
        margin: 0;
        font-size: 12.2px;
        color: #94a3b8;
        line-height: 1.45;
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
      }
      .rb-card-tags {
        display: flex;
        flex-wrap: wrap;
        gap: 5px;
        margin-top: auto;
        padding-top: 4px;
      }
      .rb-mini-tag {
        font-size: 10.5px;
        font-weight: 800;
        padding: 2px 7px;
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.06);
        border: 1px solid rgba(148, 163, 184, 0.2);
        color: #cbd5e1;
      }
      .rb-mini-tag.prot { background: rgba(244, 63, 94, 0.14); border-color: rgba(251, 113, 133, 0.34); color: #fecdd3; }
      .rb-mini-tag.tool { background: rgba(245, 158, 11, 0.13); border-color: rgba(251, 191, 36, 0.32); color: #fde68a; }
      .rb-card-foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 9px 14px 11px;
        border-top: 1px solid rgba(148, 163, 184, 0.12);
        background: rgba(2, 6, 23, 0.26);
      }
      .rb-read-cue { font-size: 12px; font-weight: 800; color: #fde68a; }

      /* Compact Cookbook Index View */
      .rb-index-list { display: flex; flex-direction: column; gap: 7px; }
      .rb-index-row {
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 9px 12px;
        border-radius: 15px;
        background: var(--hub-surface);
        border: 1px solid var(--hub-border);
        cursor: pointer;
        transition: border-color 0.14s ease, background 0.14s ease;
      }
      .rb-index-row:hover { border-color: rgba(251, 191, 36, 0.55); }
      .rb-idx-thumb {
        width: 54px; height: 54px; border-radius: 11px; overflow: hidden; flex-shrink: 0;
        background: rgba(15, 23, 42, 0.9); display: flex; align-items: center; justify-content: center;
      }
      .rb-idx-thumb img { width: 100%; height: 100%; object-fit: cover; }
      .rb-thumb-fb { font-size: 24px; display: flex; align-items: center; justify-content: center; width: 100%; height: 100%; }
      .rb-idx-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 5px; }
      .rb-idx-title {
        font-family: Georgia, serif; font-size: 15.5px; font-weight: 700; color: #fef3c7;
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .rb-idx-meta { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; font-size: 11.5px; color: #94a3b8; }
      .rb-badge-gf {
        font-size: 10px; font-weight: 900; padding: 1px 6px; border-radius: 999px;
        background: rgba(16, 185, 129, 0.2); border: 1px solid rgba(52, 211, 153, 0.5); color: #a7f3d0;
      }
      .rb-idx-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
      .rb-icon-btn {
        appearance: none; width: 30px; height: 30px; border-radius: 9px;
        border: 1px solid rgba(148, 163, 184, 0.24); background: rgba(255, 255, 255, 0.05);
        color: #cbd5e1; font-size: 15px; cursor: pointer;
      }
      .rb-icon-btn.fav-on { background: rgba(245, 158, 11, 0.28); border-color: #fbbf24; color: #fef08a; }

      .rb-load-more-wrap { display: flex; justify-content: center; padding: 14px 0 4px; }
      .rb-empty-box {
        text-align: center;
        padding: 34px 18px;
        border-radius: 20px;
        background: var(--hub-surface);
        border: 1px solid var(--hub-border);
      }
      .rb-empty-box.err { border-color: rgba(248, 113, 113, 0.45); }

      /* Meal Calendar Tab */
      .mc-toolbar {
        display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
        padding: 13px 16px; border-radius: 18px;
        background: var(--hub-surface); border: 1px solid var(--hub-border);
      }
      .mc-days-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(305px, 1fr));
        gap: 12px;
      }
      @media (max-width: 680px) {
        .mc-days-grid { grid-template-columns: minmax(0, 1fr); }
      }
      .mc-day-card {
        display: flex; flex-direction: column; gap: 8px; padding: 13px;
        border-radius: 17px; background: var(--hub-surface); border: 1px solid var(--hub-border);
        min-width: 0;
      }
      .mc-day-card.is-today {
        border-color: #fbbf24;
        background: linear-gradient(155deg, rgba(245, 158, 11, 0.14), rgba(15, 23, 42, 0.92));
        box-shadow: 0 0 0 1px rgba(251, 191, 36, 0.25) inset;
      }
      .mc-day-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .mc-day-title { font-family: Georgia, serif; font-weight: 700; font-size: 15px; color: #fef3c7; display: flex; align-items: center; gap: 7px; }
      .mc-today-pill {
        font-family: inherit; font-size: 10px; font-weight: 900; padding: 2px 7px; border-radius: 999px;
        background: rgba(245, 158, 11, 0.28); border: 1px solid #fbbf24; color: #fef3c7;
      }
      .mc-day-empty { font-size: 12px; color: #64748b; padding: 4px 0; font-style: italic; }
      .mc-entry-row {
        display: flex; align-items: center; gap: 8px; padding: 7px 9px;
        border-radius: 12px; background: rgba(2, 6, 23, 0.45); border: 1px solid rgba(148, 163, 184, 0.15);
        min-width: 0;
      }
      .mc-slot-pill {
        flex-shrink: 0; font-size: 10.5px; font-weight: 800; padding: 2px 7px; border-radius: 999px;
        background: var(--slot-bg); border: 1px solid var(--slot-bd); color: var(--slot-col); white-space: nowrap;
      }
      .mc-entry-thumb { width: 34px; height: 34px; border-radius: 8px; object-fit: cover; flex-shrink: 0; }
      .mc-entry-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
      .mc-entry-title { font-size: 13px; font-weight: 800; color: #f8fafc; overflow-wrap: anywhere; }
      .mc-entry-title.clickable { color: #fde68a; cursor: pointer; text-decoration: underline dotted rgba(253, 230, 138, 0.5); }
      .mc-del-btn {
        appearance: none; border: none; background: rgba(255, 255, 255, 0.06); color: #94a3b8;
        width: 24px; height: 24px; border-radius: 7px; cursor: pointer; flex-shrink: 0; font-size: 11px; font-weight: 900;
      }
      .mc-del-btn:hover { background: rgba(239, 68, 68, 0.28); color: #fecaca; }
      .mc-inline-plan {
        display: flex; flex-direction: column; gap: 7px; padding: 9px;
        border-radius: 12px; background: rgba(15, 23, 42, 0.85); border: 1px solid rgba(251, 191, 36, 0.36);
      }
      .mc-rec-matches {
        display: flex; flex-direction: column; gap: 4px; max-height: 150px; overflow-y: auto;
      }
      .mc-rec-pick {
        appearance: none; text-align: left; width: 100%; display: flex; justify-content: space-between;
        align-items: center; gap: 8px; padding: 6px 8px; border-radius: 8px;
        border: 1px solid rgba(148, 163, 184, 0.16); background: rgba(255, 255, 255, 0.04);
        color: #e2e8f0; font-size: 12px; font-weight: 700; cursor: pointer;
      }
      .mc-rec-pick.on, .mc-rec-pick:hover {
        background: rgba(245, 158, 11, 0.2); border-color: #fbbf24; color: #fef3c7;
      }

      /* AI Chef Tab & AI Meal Planner */
      .ai-hero-card, .ai-recipe-spread {
        background: var(--hub-surface);
        border: 1px solid var(--hub-border);
        border-radius: 20px;
        padding: 16px 18px;
        display: flex;
        flex-direction: column;
        gap: 12px;
      }
      .ai-input-row { display: flex; gap: 8px; flex-wrap: wrap; }
      .ai-rec-head {
        display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap;
        padding-bottom: 12px; border-bottom: 1px solid rgba(148, 163, 184, 0.16);
      }
      .ai-mode-tabs {
        display: inline-flex;
        padding: 4px;
        border-radius: 13px;
        background: rgba(2, 6, 23, 0.55);
        border: 1px solid rgba(148, 163, 184, 0.24);
        gap: 4px;
        flex-wrap: wrap;
      }
      .ai-mode-btn {
        appearance: none;
        border: 1px solid transparent;
        background: transparent;
        color: #cbd5e1;
        font-size: 12px;
        font-weight: 800;
        padding: 6px 12px;
        border-radius: 9px;
        cursor: pointer;
        white-space: nowrap;
        transition: all 0.15s ease;
      }
      .ai-mode-btn.active {
        background: linear-gradient(135deg, rgba(245, 158, 11, 0.3), rgba(217, 119, 6, 0.22));
        border-color: rgba(251, 191, 36, 0.6);
        color: #fef3c7;
      }
      .aip-controls { display: flex; flex-direction: column; gap: 10px; }
      .aip-top-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
      .aip-scope-group, .aip-date-wrap, .aip-slots-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .aip-lbl {
        font-size: 11px; font-weight: 800; text-transform: uppercase;
        letter-spacing: 0.05em; color: #94a3b8;
      }
      .aip-filter-drawer {
        display: flex; flex-direction: column; gap: 10px;
        padding: 12px 14px; border-radius: 14px;
        background: rgba(2, 6, 23, 0.42);
        border: 1px solid rgba(148, 163, 184, 0.2);
      }
      .aip-fblock { display: flex; flex-direction: column; gap: 6px; }
      .aip-chip-grid { display: flex; flex-wrap: wrap; gap: 6px; }
      .aip-summary-head {
        display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; flex-wrap: wrap;
        padding-bottom: 10px; border-bottom: 1px solid rgba(148, 163, 184, 0.16);
      }
      .aip-note-banner {
        margin-top: 8px; padding: 8px 11px; border-radius: 10px;
        background: rgba(14, 165, 233, 0.12); border: 1px solid rgba(56, 189, 248, 0.35);
        color: #bae6fd; font-size: 12px; line-height: 1.4;
      }
      .aip-meal-row {
        display: flex; align-items: flex-start; gap: 8px; padding: 8px 9px;
        border-radius: 12px; background: rgba(2, 6, 23, 0.48);
        border: 1px solid rgba(148, 163, 184, 0.16); min-width: 0;
      }
      .aip-meal-row.unchecked { opacity: 0.48; }
      .aip-action-bar {
        display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
        padding-top: 10px; border-top: 1px solid rgba(148, 163, 184, 0.16);
      }
      ${this._getModalExtraCss()}
    `;
    return window.HubUI ? window.HubUI.baseCss(customCss) : customCss;
  }

  _renderShell() {
    this.shadowRoot.innerHTML = `
      <style>${this._getStyles()}</style>
      <div class="mh-shell">
        <header class="mh-header-card" id="mealsHeaderSlot"></header>
        <main id="mealsMainSlot"></main>
      </div>
    `;
    this._renderHeader();
    this._renderContent();
  }
}

// === Custom Element Registration & Hot-Upgrade Hook ===

window.HubCore.registerCard(
  'unified-meals-hub',
  UnifiedMealsHub,
  MEALS_HUB_VER,
  {
    name: 'Unified Meal Planning & Recipe Book',
    description: 'Editorial Recipe Book with Kitchen Tool & Meat Filters, 14-Day Meal Calendar, AI Chef, and Downshiftology Importer.',
  },
  (el, ver) => {
    _applyLoadedMealsMixins();
    if ((el._mealsHubVersion || 0) < ver) {
      el._mealsHubVersion = ver;
      el._renderShell();
      void el._bootstrapData();
    }
  }
);
// Re-apply already-loaded mixins on hot-upgrade and eagerly warm submodule scripts in the background.
_applyLoadedMealsMixins();
void _loadMealsSubmodules().catch(() => {});

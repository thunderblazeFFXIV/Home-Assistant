/**
 * Meals Hub Submodule — 14-Day Meal Calendar, Shopping Sync & Walmart Cart Handoff (meals-calendar.js) v4
 *
 * Mixed into UnifiedMealsHub via window.HubMealsMixins.calendar.
 * Owns the Meal Calendar tab and shopping/cart handoff modals:
 *   - Loading, displaying, adding, and deleting Mealie 14-day meal plan entries
 *   - Inline per-day meal assignment with live debounced recipe search and random picker
 *   - Meal Plan Ingredients modal (`meals-plan-ings`) to sync date-range ingredients to Shopping List
 *   - Walmart Express Cart Handoff modal (`meals-walmart-cart`) with quantity steppers, inline
 *     catalog search, and manual Walmart URL / Item ID alignment saving
 */
(() => {
  const VER = 4;
  window.HubMealsMixins = window.HubMealsMixins || {};
  if ((window.HubMealsMixins.__ver_calendar || 0) >= VER && window.HubMealsMixins.calendar) return;
  window.HubMealsMixins.__ver_calendar = VER;

  const { MEAL_SLOTS, AISLE_EMOJI_MAP } = window.HubMealsConst || {};

  class _MealsMixin_calendar {
    // === Meal Slot Metadata & Calendar Data Fetching ===

    /** Looks up display metadata (emoji, label, badge colors) for a Mealie meal-plan entry type. */
    _getMealSlotMeta(entryType) {
      const t = String(entryType || 'dinner').trim().toLowerCase();
      return (MEAL_SLOTS || []).find((s) => s.id === t) || (MEAL_SLOTS && MEAL_SLOTS[2]) || {
        id: 'dinner',
        label: 'Dinner',
        emoji: '🍽️',
        color: '#a78bfa',
        bg: 'rgba(139, 92, 246, 0.22)',
        border: 'rgba(167, 139, 250, 0.48)',
      };
    }

    /** Fetches the 14-day Mealie meal plan window and refreshes header badges and calendar grid. */
    async _loadMealplan(force = true) {
      if (this._mealplanLoading && !force) return;
      this._mealplanLoading = true;
      this._mealplanError = '';
      if (this._tab === 'calendar') this._renderContent();
      try {
        const res = await this._apiCmd('mealplan', {});
        this._mealplanDays = Array.isArray(res.days) ? res.days : [];
        this._mealplanStart = res.start_date || '';
        this._mealplanEnd = res.end_date || '';
        this._mealplanLoaded = true;
        if (res.host) this._mealieHost = this._stripTrailingSlashes(res.host);
      } catch (err) {
        this._mealplanError = err.message || 'Could not load Mealie meal calendar';
      } finally {
        this._mealplanLoading = false;
        this._renderHeader();
        if (this._tab === 'calendar') this._renderContent();
      }
    }

    // === Meal Plan Ingredients Modal (Shopping List Sync) ===

    /** Aggregates recipe ingredients across a planned date range and opens the Shopping List selection modal. */
    async _loadMealplanIngredients(startDate, endDate, label) {
      this._planIngLoading = true;
      if (this._tab === 'calendar') this._renderContent();
      try {
        const res = await this._apiCmd('mealplan_ingredients', {
          start_date: startDate || this._mealplanStart || '',
          end_date: endDate || this._mealplanEnd || '',
        });
        const list = Array.isArray(res.ingredients) ? res.ingredients : [];
        if (!list.length) {
          this._toast('No linked recipe ingredients found in this date range', 'warn');
          this._planIngData = null;
        } else {
          this._planIngData = {
            label: label || `${res.recipes_count || 0} Meal${res.recipes_count === 1 ? '' : 's'}`,
            recipeNames: Array.isArray(res.recipe_names) ? res.recipe_names : [],
            ingredients: list.map((ing) => ({
              ...ing,
              selected: !Boolean(ing.already_on_list),
            })),
          };
          this._openPlanIngredientsModal();
        }
      } catch (err) {
        this._toast(`⚠️ ${err.message || 'Could not load meal plan ingredients'}`, 'error');
      } finally {
        this._planIngLoading = false;
        if (this._tab === 'calendar') this._renderContent();
      }
    }

    /** Renders the checklist modal for adding aggregated meal-plan ingredients to the HA Shopping List. */
    _openPlanIngredientsModal() {
      if (!window.HubModal || !this._planIngData) return;
      const d = this._planIngData;
      const selCount = d.ingredients.filter((i) => i.selected).length;

      const portal = window.HubModal.getPortal('meals-plan-ings', {
        title: `🛒 Ingredients · ${d.label}`,
        maxWidth: '640px',
        flush: false,
        extraCss: this._getModalExtraCss(),
        onClose: () => { this._planIngData = null; },
      });
      portal.open();
      const body = portal.bodyEl;

      body.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:12px;">
          ${d.recipeNames.length ? `<div style="font-size:12.5px;color:#cbd5e1;">From: <strong style="color:#fef3c7;">${this._esc(d.recipeNames.join(', '))}</strong></div>` : ''}
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
            <div style="display:flex;gap:6px;">
              <button type="button" class="hub-btn xs" id="mpIngAllBtn">All</button>
              <button type="button" class="hub-btn xs" id="mpIngMissingBtn">Missing Only</button>
              <button type="button" class="hub-btn xs" id="mpIngNoneBtn">None</button>
            </div>
            <button type="button" class="hub-btn ok sm" id="mpIngAddBtn" ${this._planIngBusy || selCount === 0 ? 'disabled' : ''}>
              ${this._planIngBusy ? '⏳ Adding…' : `🛒 Add Selected to Shopping List (${selCount})`}
            </button>
          </div>
          <div class="bk-ing-list" style="max-height:420px;overflow-y:auto;">
            ${d.ingredients.map((ing, idx) => {
              const aEmo = (AISLE_EMOJI_MAP && AISLE_EMOJI_MAP[ing.aisle]) || '🛒';
              const fromTxt = Array.isArray(ing.from_recipes) && ing.from_recipes.length ? ing.from_recipes.join(', ') : '';
              return `
                <label class="bk-ing-row ${ing.already_on_list ? 'on-list' : ''}">
                  <input type="checkbox" class="bk-chk" data-mp-ing="${idx}" ${ing.selected ? 'checked' : ''}>
                  <span class="bk-ing-text">
                    <div>
                      <strong>${this._esc(ing.name)}</strong>
                      ${ing.qty ? `<span style="color:#bae6fd;font-size:12px;font-weight:700;"> (${this._esc(ing.qty)})</span>` : ''}
                    </div>
                    ${fromTxt ? `<div style="font-size:11px;color:#94a3b8;">${aEmo} ${this._esc(fromTxt)}</div>` : ''}
                  </span>
                  <span class="bk-ing-right">
                    ${ing.already_on_list ? `<span class="hub-pill ok" style="font-size:10px;padding:2px 6px;">✓ On list</span>` : ''}
                    ${Number(ing.price) > 0 ? `<span class="bk-price">$${Number(ing.price).toFixed(2)}</span>` : ''}
                  </span>
                </label>
              `;
            }).join('')}
          </div>
        </div>
      `;

      body.querySelectorAll('[data-mp-ing]').forEach((chk) => {
        chk.addEventListener('change', () => {
          const idx = Number(chk.getAttribute('data-mp-ing'));
          if (d.ingredients[idx]) d.ingredients[idx].selected = chk.checked;
          const cnt = d.ingredients.filter((i) => i.selected).length;
          const ab = body.querySelector('#mpIngAddBtn');
          if (ab) {
            ab.disabled = this._planIngBusy || cnt === 0;
            ab.textContent = `🛒 Add Selected to Shopping List (${cnt})`;
          }
        });
      });
      body.querySelector('#mpIngAllBtn')?.addEventListener('click', () => {
        d.ingredients.forEach((i) => { i.selected = true; });
        this._openPlanIngredientsModal();
      });
      body.querySelector('#mpIngMissingBtn')?.addEventListener('click', () => {
        d.ingredients.forEach((i) => { i.selected = !Boolean(i.already_on_list); });
        this._openPlanIngredientsModal();
      });
      body.querySelector('#mpIngNoneBtn')?.addEventListener('click', () => {
        d.ingredients.forEach((i) => { i.selected = false; });
        this._openPlanIngredientsModal();
      });
      body.querySelector('#mpIngAddBtn')?.addEventListener('click', async () => {
        const chosen = d.ingredients.filter((i) => i.selected).map((i) => ({
          name: i.name,
          qty: i.qty || '1',
          aisle: i.aisle || 'other',
          price: Number(i.price) || 0,
          price_source: 'est',
          stores: Array.isArray(i.stores) ? i.stores : [],
        }));
        if (!chosen.length) return;
        this._planIngBusy = true;
        this._openPlanIngredientsModal();
        try {
          await this._bulkAddToShoppingList(chosen);
          this._toast(`🛒 Added ${chosen.length} meal plan ingredient${chosen.length === 1 ? '' : 's'} to Shopping List!`, 'success');
          d.ingredients.forEach((i) => {
            if (i.selected) { i.already_on_list = true; i.selected = false; }
          });
        } catch (err) {
          this._toast(`⚠️ ${err.message}`, 'error');
        } finally {
          this._planIngBusy = false;
          if (this._planIngData) this._openPlanIngredientsModal();
        }
      });
    }

    // === Inline Day-Planner Recipe Search ===

    /** Queries up to 12 cookbook recipes for the inline per-day calendar planner dropdown. */
    async _searchInlinePlanRecipes(query) {
      this._calRecSearchQ = query;
      try {
        const res = await this._apiCmd('recipes', { q: query, page: 1, per_page: 12, sort: 'name' });
        this._calRecMatches = Array.isArray(res.recipes) ? res.recipes : [];
      } catch (_) {
        this._calRecMatches = [];
      }
      const listEl = this.shadowRoot && this.shadowRoot.getElementById('calRecMatchList');
      if (listEl) this._renderInlineRecMatches(listEl);
    }

    _renderInlineRecMatches(listEl) {
      if (!listEl) return;
      const matches = this._calRecMatches || [];
      if (!matches.length) {
        listEl.innerHTML = `<div style="font-size:11.5px;color:#94a3b8;padding:4px 6px;">No recipes matched — you can save a freeform meal title below.</div>`;
        return;
      }
      listEl.innerHTML = matches.map((r) => `
        <button type="button" class="mc-rec-pick ${this._calPlanRecipeId === r.id ? 'on' : ''}" data-pick-rec-id="${this._esc(r.id)}" data-pick-rec-name="${this._esc(r.name)}">
          <span>📖 ${this._esc(r.name)}</span>
          ${r.totalTime ? `<span style="opacity:.75;font-size:10.5px;">⏱️ ${this._esc(r.totalTime)}</span>` : ''}
        </button>
      `).join('');
      listEl.querySelectorAll('[data-pick-rec-id]').forEach((b) => {
        b.addEventListener('click', () => {
          this._calPlanRecipeId = b.getAttribute('data-pick-rec-id') || '';
          this._calPlanTitle = b.getAttribute('data-pick-rec-name') || '';
          const tIn = this.shadowRoot && this.shadowRoot.getElementById('calPlanTitleIn');
          if (tIn) tIn.value = this._calPlanTitle;
          this._renderInlineRecMatches(listEl);
        });
      });
    }

    // === Walmart Cart URL Helpers & Alignment API Actions ===

    /** Builds a Walmart multi-item `addToCart` deep link (using `itemId|qty` for qty > 1), preferring HubApi. */
    _buildMealsWalmartCartUrl(entries) {
      const selected = (entries || []).filter((e) => e && e.selected !== false && e.us_item_id);
      if (window.HubApi && typeof window.HubApi.walmartCartUrl === 'function') {
        return window.HubApi.walmartCartUrl(selected);
      }
      const parts = selected.map((e) => {
        const q = Math.max(1, Math.min(99, Number.parseInt(e.qty, 10) || 1));
        const id = encodeURIComponent(e.us_item_id);
        return q > 1 ? `${id}|${q}` : id;
      });
      return parts.length ? `https://www.walmart.com/sc/cart/addToCart?items=${parts.join(',')}` : '';
    }

    _mealsWalmartSearchUrl(query) {
      if (window.HubApi && typeof window.HubApi.walmartSearchUrl === 'function') {
        return window.HubApi.walmartSearchUrl(query);
      }
      return `https://www.walmart.com/search?q=${encodeURIComponent(String(query || ''))}`;
    }

    /** Extracts a 5–15 digit Walmart `us_item_id` from either a `/ip/.../<id>` URL or a pasted numeric ID. */
    _extractWalmartIdInput(raw) {
      const s = String(raw || '').trim();
      const mIp = s.match(/\/ip\/(?:[^/?#]+\/)?(\d{5,15})\b/);
      if (mIp) return mIp[1];
      const digits = s.replace(/\D+/g, '');
      return (digits.length >= 5 && digits.length <= 15) ? digits : '';
    }

    /** Opens the Walmart Express Cart Handoff modal for either a single recipe (`slug`) or a planned date range. */
    async _openMealsWalmartCartModal({ slug = '', startDate = '', endDate = '', label = '' } = {}) {
      if (!window.HubModal) return;
      this._wmCartDraft = {
        slug,
        startDate,
        endDate,
        label: label || (slug ? 'Recipe' : 'Meal Plan'),
        loading: true,
        error: '',
        recipeNames: [],
        ready: [],
        unmatched: [],
        skipped: [],
        summary: {},
        editingKey: '',
        editingLabel: '',
        catalogQuery: '',
        catalogHits: [],
        catalogLoading: false,
        manualIdInput: '',
        manualNameInput: '',
        savingAlign: false,
        addingShop: false,
      };
      this._renderMealsWalmartCartModal();
      await this._reloadMealsWalmartCartData();
    }

    async _reloadMealsWalmartCartData() {
      const d = this._wmCartDraft;
      if (!d) return;
      d.loading = true;
      d.error = '';
      this._renderMealsWalmartCartModal();
      try {
        const params = {};
        if (d.slug) params.slug = d.slug;
        else {
          if (d.startDate) params.start_date = d.startDate;
          if (d.endDate) params.end_date = d.endDate;
        }
        if (d.label) params.label = d.label;
        const res = await this._apiCmd('walmart_cart', params);
        if (!this._wmCartDraft) return;
        d.label = res.label || d.label;
        d.recipeNames = Array.isArray(res.recipe_names) ? res.recipe_names : [];
        d.ready = (Array.isArray(res.ready) ? res.ready : []).map((it) => ({
          ...it,
          qty: Math.max(1, Number(it.qty) || 1),
          selected: true,
        }));
        d.unmatched = Array.isArray(res.unmatched) ? res.unmatched : [];
        d.skipped = Array.isArray(res.skipped) ? res.skipped : [];
        d.summary = res.summary || {};
      } catch (err) {
        if (this._wmCartDraft) d.error = err.message || 'Could not align items to Walmart';
      } finally {
        if (this._wmCartDraft) {
          d.loading = false;
          this._renderMealsWalmartCartModal();
        }
      }
    }

    async _searchWalmartCatalogForAlign(query) {
      const d = this._wmCartDraft;
      if (!d) return;
      d.catalogQuery = query;
      d.catalogLoading = true;
      this._renderMealsWalmartCartModal();
      try {
        const res = await this._apiCmd('walmart_catalog_search', { q: query });
        if (this._wmCartDraft) {
          this._wmCartDraft.catalogHits = Array.isArray(res.items) ? res.items : [];
        }
      } catch (_) {
        if (this._wmCartDraft) this._wmCartDraft.catalogHits = [];
      } finally {
        if (this._wmCartDraft) {
          this._wmCartDraft.catalogLoading = false;
          this._renderMealsWalmartCartModal();
        }
      }
    }

    /** Persists a pinned ingredient-to-Walmart-item match and refreshes both the cart modal and any open Recipe Reader. */
    async _saveWalmartAlignChoice(ingredientKey, item) {
      const d = this._wmCartDraft;
      if (!d || !ingredientKey || !item || !item.us_item_id) return;
      d.savingAlign = true;
      this._renderMealsWalmartCartModal();
      try {
        await this._apiCmd('walmart_align_save', {
          ingredient: ingredientKey,
          us_item_id: item.us_item_id,
          name: item.name || ingredientKey,
          brand: item.brand || '',
          price: item.price != null ? String(item.price) : '',
          image_url: item.image_url || '',
        });
        this._toast(`🔵 Aligned "${ingredientKey}" → ${item.name} (saved for all recipes!)`, 'success');
        d.editingKey = '';
        d.editingLabel = '';
        d.manualIdInput = '';
        d.manualNameInput = '';
        await this._reloadMealsWalmartCartData();
        if (this._readerDraft && this._readerDraft.slug) {
          void this._openRecipeReader(this._readerDraft.slug);
        }
      } catch (err) {
        this._toast(`⚠️ ${err.message || 'Could not save Walmart match'}`, 'error');
      } finally {
        if (this._wmCartDraft) {
          this._wmCartDraft.savingAlign = false;
          this._renderMealsWalmartCartModal();
        }
      }
    }

    // === Walmart Express Cart Handoff Modal ===

    /** Renders matched/unmatched Walmart items, inline alignment picker, quantity steppers, and deep-link cart CTA. */
    _renderMealsWalmartCartModal() {
      if (!window.HubModal) return;
      if (!this._wmCartDraft) {
        window.HubModal.closePortal('meals-walmart-cart', true);
        return;
      }
      const d = this._wmCartDraft;
      const selReady = d.ready.filter((e) => e.selected);
      const selCount = selReady.length;
      const cartUrl = this._buildMealsWalmartCartUrl(d.ready);
      const estSum = selReady.reduce((acc, e) => acc + ((Number(e.price) || 0) * (Number(e.qty) || 1)), 0);

      const portal = window.HubModal.getPortal('meals-walmart-cart', {
        title: `🔵 Walmart Cart · ${d.label}`,
        maxWidth: '720px',
        flush: false,
        extraCss: this._getModalExtraCss(),
        onClose: () => { this._wmCartDraft = null; },
      });
      portal.open();
      const body = portal.bodyEl;
      const prevScroll = body.scrollTop || 0;

      if (d.loading) {
        body.innerHTML = `<div class="hub-empty"><span class="hub-spinner"></span><div style="margin-top:10px;">Aligning ingredients to your Walmart catalog…</div></div>`;
        return;
      }
      if (d.error) {
        body.innerHTML = `<div class="hub-empty" style="color:#fecaca;">⚠️ ${this._esc(d.error)}</div>`;
        return;
      }

      // Patch the cart CTA href/count/subtotal in-place on checkbox or stepper changes to avoid re-rendering the modal
      const refreshCta = () => {
        const sList = d.ready.filter((e) => e.selected);
        const sCnt = sList.length;
        const sEst = sList.reduce((acc, e) => acc + ((Number(e.price) || 0) * (Number(e.qty) || 1)), 0);
        const url = this._buildMealsWalmartCartUrl(d.ready);
        const link = body.querySelector('#mwmOpenCartLink');
        if (link) {
          link.href = sCnt ? url : '#';
          link.textContent = `🛒 Open Walmart Cart (${sCnt} item${sCnt === 1 ? '' : 's'}${sEst > 0 ? ` · ~$${sEst.toFixed(2)}` : ''}) ↗`;
          link.classList.toggle('disabled', sCnt === 0);
        }
      };

      const noRecipesPlanned = !d.slug && !d.recipeNames.length && !d.ready.length && !d.unmatched.length;

      body.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:12px;">
          <div class="mwm-banner">
            <div style="min-width:0;flex:1;">
              <div style="font-weight:900;font-size:14.5px;color:#fff;">🔵 Walmart Express Cart Handoff</div>
              <div style="font-size:12px;color:#bae6fd;margin-top:2px;">
                ${d.ready.length} matched to Walmart${d.unmatched.length ? ` · ${d.unmatched.length} unmatched` : ''}${estSum > 0 ? ` · Est. $${estSum.toFixed(2)}` : ''}
              </div>
              ${d.recipeNames.length ? `<div style="font-size:11.5px;color:#e0f2fe;opacity:.88;margin-top:3px;">Meals: ${this._esc(d.recipeNames.join(', '))}</div>` : ''}
            </div>
            ${d.ready.length ? `
              <div style="display:flex;gap:5px;flex-wrap:wrap;">
                <button type="button" class="hub-btn xs" id="mwmAllBtn">All</button>
                <button type="button" class="hub-btn xs" id="mwmMissingBtn">Not on List</button>
                <button type="button" class="hub-btn xs" id="mwmNoneBtn">None</button>
              </div>
            ` : ''}
          </div>

          ${noRecipesPlanned ? `
            <div class="hub-empty">No linked recipes planned in this date window yet. Click <strong>+ Plan</strong> on any day first!</div>
          ` : ''}

          ${d.editingKey ? `
            <div class="hub-ctrl-group" style="border-color:rgba(56,189,248,0.55);background:rgba(14,165,233,0.09);">
              <div class="hub-ctrl-label">
                <span style="color:#bae6fd;">🔗 Align "${this._esc(d.editingLabel || d.editingKey)}" to a Walmart Item</span>
                <button type="button" class="hub-btn xs ghost" id="mwmCloseAlignBtn">✕ Close</button>
              </div>
              <div style="display:flex;gap:7px;flex-wrap:wrap;">
                <input type="search" class="hub-input" id="mwmCatSearchIn" value="${this._esc(d.catalogQuery)}" placeholder="Search your Walmart catalog..." style="flex:1 1 200px;">
                <button type="button" class="hub-btn sm" id="mwmCatSearchBtn">🔍 Search</button>
                <a class="hub-btn sm ghost" href="${this._esc(this._mealsWalmartSearchUrl(d.editingLabel || d.editingKey))}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;">Walmart.com ↗</a>
              </div>
              <div style="display:flex;flex-direction:column;gap:5px;max-height:190px;overflow-y:auto;">
                ${d.catalogLoading ? `<div style="font-size:12px;color:#94a3b8;">Searching catalog…</div>` : (
                  d.catalogHits.length ? d.catalogHits.map((h, hidx) => `
                    <button type="button" class="mwm-pick-row" data-mwm-pick="${hidx}">
                      ${h.image_url ? `<img src="${this._esc(h.image_url)}" alt="" class="mwm-thumb" onerror="this.style.display='none';">` : ''}
                      <span style="flex:1;min-width:0;text-align:left;">
                        <div style="font-weight:800;font-size:12.5px;color:#fff;">${this._esc(h.name)}</div>
                        <div style="font-size:11px;color:#94a3b8;">ID: ${this._esc(h.us_item_id)}${h.price ? ` · $${Number(h.price).toFixed(2)}` : ''}${h.is_gf ? ' · 🌾 GF' : ''}</div>
                      </span>
                      <span class="hub-pill sky">Select</span>
                    </button>
                  `).join('') : `<div style="font-size:12px;color:#94a3b8;">No matching item in your Walmart catalog yet — paste a Walmart product URL or Item ID below.</div>`
                )}
              </div>
              <div style="display:flex;gap:7px;flex-wrap:wrap;padding-top:6px;border-top:1px solid rgba(148,163,184,0.16);">
                <input type="text" class="hub-input" id="mwmManualIdIn" value="${this._esc(d.manualIdInput)}" placeholder="Paste Walmart URL or Item ID (e.g. 10450115)" style="flex:1 1 210px;">
                <input type="text" class="hub-input" id="mwmManualNameIn" value="${this._esc(d.manualNameInput)}" placeholder="Label (optional)" style="flex:1 1 150px;">
                <button type="button" class="hub-btn primary sm" id="mwmManualSaveBtn" ${d.savingAlign ? 'disabled' : ''}>${d.savingAlign ? '⏳…' : '💾 Pin Match'}</button>
              </div>
            </div>
          ` : ''}

          ${d.ready.length ? `
            <div style="display:flex;flex-direction:column;gap:7px;max-height:360px;overflow-y:auto;">
              ${d.ready.map((it, idx) => `
                <div class="mwm-item-row">
                  <label style="display:flex;align-items:center;gap:9px;min-width:0;flex:1;cursor:pointer;">
                    <input type="checkbox" class="bk-chk" data-mwm-chk="${idx}" ${it.selected ? 'checked' : ''}>
                    ${it.image_url ? `<img class="mwm-thumb" src="${this._esc(it.image_url)}" alt="" onerror="this.style.display='none';">` : ''}
                    <span style="min-width:0;flex:1;">
                      <div style="font-weight:800;color:#fff;font-size:13px;overflow-wrap:anywhere;">${this._esc(it.name)}</div>
                      <div style="font-size:11px;color:#94a3b8;display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:2px;">
                        <span>ID: ${this._esc(it.us_item_id)}</span>
                        ${it.price ? `<span style="color:#6ee7b7;font-weight:800;">$${Number(it.price).toFixed(2)}</span>` : ''}
                        ${it.match_source === 'pinned' ? `<span class="hub-pill ok" style="font-size:10px;padding:1px 6px;">📌 Pinned</span>` : ''}
                        ${it.already_on_list ? `<span class="hub-pill" style="font-size:10px;padding:1px 6px;">✓ On List</span>` : ''}
                      </div>
                      ${Array.isArray(it.for_ingredients) && it.for_ingredients.length ? `
                        <div style="font-size:11px;color:#fde68a;margin-top:2px;overflow-wrap:anywhere;">For: ${this._esc(it.for_ingredients.join(', '))}</div>
                      ` : ''}
                    </span>
                  </label>
                  <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
                    <button type="button" class="hub-btn xs ghost" data-mwm-swap="${idx}" title="Change Walmart match">🔄</button>
                    <div class="mwm-stepper">
                      <button type="button" class="mwm-step-btn" data-mwm-dec="${idx}">−</button>
                      <span class="mwm-step-val" data-mwm-val="${idx}">${it.qty}</span>
                      <button type="button" class="mwm-step-btn" data-mwm-inc="${idx}">+</button>
                    </div>
                  </div>
                </div>
              `).join('')}
            </div>

            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;padding-top:4px;">
              <button type="button" class="hub-btn sm" id="mwmAlsoShopBtn" ${d.addingShop || selCount === 0 ? 'disabled' : ''}>
                ${d.addingShop ? '⏳ Adding…' : `➕ Also Add to Shopping List (${selCount})`}
              </button>
              <a id="mwmOpenCartLink" class="hub-btn mwm-cta-btn ${selCount === 0 ? 'disabled' : ''}" href="${selCount ? this._esc(cartUrl) : '#'}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;">
                🛒 Open Walmart Cart (${selCount} item${selCount === 1 ? '' : 's'}${estSum > 0 ? ` · ~$${estSum.toFixed(2)}` : ''}) ↗
              </a>
            </div>
          ` : ''}

          ${d.unmatched.length ? `
            <div class="hub-ctrl-group" style="gap:7px;">
              <div class="hub-ctrl-label">
                <span>🔍 Ingredients Not Yet Aligned to Walmart (${d.unmatched.length})</span>
                <button type="button" class="hub-btn xs ghost" id="mwmOpenReviewAllBtn">📊 Review All Cookbook Missing ↗</button>
              </div>
              <div style="display:flex;flex-direction:column;gap:6px;max-height:220px;overflow-y:auto;">
                ${d.unmatched.map((u, uidx) => `
                  <div class="mwm-unmatched-row">
                    <div style="min-width:0;flex:1 1 170px;">
                      <div style="font-weight:800;font-size:12.5px;color:#f8fafc;">${this._esc(u.name)}${u.qty ? ` <span style="color:#bae6fd;font-weight:700;">(${this._esc(u.qty)})</span>` : ''}</div>
                      ${Array.isArray(u.from_recipes) && u.from_recipes.length ? `<div style="font-size:11px;color:#94a3b8;">${this._esc(u.from_recipes.join(', '))}</div>` : ''}
                    </div>
                    <div style="display:flex;gap:5px;flex-shrink:0;">
                      <button type="button" class="hub-btn xs primary" data-mwm-match-u="${uidx}">🔗 Match</button>
                      <a class="hub-btn xs ghost" href="${this._esc(this._mealsWalmartSearchUrl(u.name))}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;">Search ↗</a>
                    </div>
                  </div>
                `).join('')}
              </div>
            </div>
          ` : ''}
        </div>
      `;

      if (prevScroll > 0) body.scrollTop = prevScroll;

      // Bindings
      body.querySelectorAll('[data-mwm-chk]').forEach((chk) => {
        chk.addEventListener('change', () => {
          const idx = Number(chk.getAttribute('data-mwm-chk'));
          if (d.ready[idx]) d.ready[idx].selected = chk.checked;
          refreshCta();
        });
      });
      body.querySelectorAll('[data-mwm-dec]').forEach((b) => {
        b.addEventListener('click', () => {
          const idx = Number(b.getAttribute('data-mwm-dec'));
          if (d.ready[idx] && d.ready[idx].qty > 1) {
            d.ready[idx].qty -= 1;
            const v = body.querySelector(`[data-mwm-val="${idx}"]`);
            if (v) v.textContent = String(d.ready[idx].qty);
            refreshCta();
          }
        });
      });
      body.querySelectorAll('[data-mwm-inc]').forEach((b) => {
        b.addEventListener('click', () => {
          const idx = Number(b.getAttribute('data-mwm-inc'));
          if (d.ready[idx] && d.ready[idx].qty < 99) {
            d.ready[idx].qty += 1;
            const v = body.querySelector(`[data-mwm-val="${idx}"]`);
            if (v) v.textContent = String(d.ready[idx].qty);
            refreshCta();
          }
        });
      });
      body.querySelector('#mwmAllBtn')?.addEventListener('click', () => {
        d.ready.forEach((e) => { e.selected = true; });
        this._renderMealsWalmartCartModal();
      });
      body.querySelector('#mwmMissingBtn')?.addEventListener('click', () => {
        d.ready.forEach((e) => { e.selected = !Boolean(e.already_on_list); });
        this._renderMealsWalmartCartModal();
      });
      body.querySelector('#mwmNoneBtn')?.addEventListener('click', () => {
        d.ready.forEach((e) => { e.selected = false; });
        this._renderMealsWalmartCartModal();
      });
      body.querySelector('#mwmOpenCartLink')?.addEventListener('click', (e) => {
        if (!d.ready.some((x) => x.selected)) {
          e.preventDefault();
          this._toast('Select at least 1 Walmart item', 'warn');
        }
      });
      body.querySelector('#mwmAlsoShopBtn')?.addEventListener('click', async () => {
        const chosen = d.ready.filter((e) => e.selected).map((e) => ({
          name: e.name,
          brand: e.brand || '',
          qty: String(e.qty || 1),
          aisle: e.aisle || 'other',
          price: Number(e.price) || 0,
          price_source: 'exact',
          stores: ['walmart'],
          us_item_id: e.us_item_id,
          image_url: e.image_url || '',
        }));
        if (!chosen.length) return;
        d.addingShop = true;
        this._renderMealsWalmartCartModal();
        try {
          await this._bulkAddToShoppingList(chosen);
          this._toast(`🛒 Added ${chosen.length} Walmart item${chosen.length === 1 ? '' : 's'} to Shopping List!`, 'success');
          d.ready.forEach((e) => { if (e.selected) e.already_on_list = true; });
        } catch (err) {
          this._toast(`⚠️ ${err.message}`, 'error');
        } finally {
          if (this._wmCartDraft) {
            this._wmCartDraft.addingShop = false;
            this._renderMealsWalmartCartModal();
          }
        }
      });

      body.querySelector('#mwmOpenReviewAllBtn')?.addEventListener('click', () => {
        if (typeof this._openWalmartMissingReview === 'function') {
          void this._openWalmartMissingReview();
        }
      });

      // Swap / Match picker triggers
      body.querySelectorAll('[data-mwm-swap]').forEach((b) => {
        b.addEventListener('click', () => {
          const idx = Number(b.getAttribute('data-mwm-swap'));
          const it = d.ready[idx];
          if (!it) return;
          d.editingKey = it.walmart_key || it.name;
          d.editingLabel = (it.for_ingredients && it.for_ingredients[0]) || it.name;
          d.manualIdInput = it.us_item_id || '';
          d.manualNameInput = it.name || '';
          void this._searchWalmartCatalogForAlign(d.editingKey);
        });
      });
      body.querySelectorAll('[data-mwm-match-u]').forEach((b) => {
        b.addEventListener('click', () => {
          const idx = Number(b.getAttribute('data-mwm-match-u'));
          const u = d.unmatched[idx];
          if (!u) return;
          d.editingKey = u.walmart_key || u.name;
          d.editingLabel = u.name;
          d.manualIdInput = '';
          d.manualNameInput = u.name;
          void this._searchWalmartCatalogForAlign(d.editingKey);
        });
      });

      if (d.editingKey) {
        body.querySelector('#mwmCloseAlignBtn')?.addEventListener('click', () => {
          d.editingKey = '';
          this._renderMealsWalmartCartModal();
        });
        const sIn = body.querySelector('#mwmCatSearchIn');
        if (sIn) {
          sIn.addEventListener('input', () => { d.catalogQuery = sIn.value; });
          sIn.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void this._searchWalmartCatalogForAlign(sIn.value.trim());
            }
          });
        }
        body.querySelector('#mwmCatSearchBtn')?.addEventListener('click', () => {
          void this._searchWalmartCatalogForAlign((d.catalogQuery || '').trim());
        });
        body.querySelectorAll('[data-mwm-pick]').forEach((b) => {
          b.addEventListener('click', () => {
            const h = d.catalogHits[Number(b.getAttribute('data-mwm-pick'))];
            if (h) void this._saveWalmartAlignChoice(d.editingKey, h);
          });
        });
        body.querySelector('#mwmManualIdIn')?.addEventListener('input', (e) => { d.manualIdInput = e.target.value; });
        body.querySelector('#mwmManualNameIn')?.addEventListener('input', (e) => { d.manualNameInput = e.target.value; });
        body.querySelector('#mwmManualSaveBtn')?.addEventListener('click', () => {
          const uid = this._extractWalmartIdInput(d.manualIdInput);
          if (!uid) {
            this._toast('Paste a valid Walmart product URL or 5–15 digit Item ID', 'warn');
            return;
          }
          void this._saveWalmartAlignChoice(d.editingKey, {
            us_item_id: uid,
            name: (d.manualNameInput || d.editingLabel || d.editingKey).trim(),
          });
        });
      }
    }

    // === 14-Day Meal Calendar Tab Rendering & Bindings ===

    /** Renders the 14-day meal grid, top action toolbar, inline day planner form, and entry controls. */
    _renderMealCalendarTab(container) {
      const days = this._mealplanDays || [];
      const rangeLbl = (this._mealplanStart && this._mealplanEnd)
        ? `${this._mealplanStart} → ${this._mealplanEnd}`
        : 'Next 14 Days';
      const plannedCount = days.reduce((acc, day) => acc + ((day.entries && day.entries.length) || 0), 0);
      // Cap the "Send Week to Walmart Cart" CTA to the first 7 days even though the grid displays 14 days
      const weekEndDate = days.length >= 7 ? days[6].date : (days.length ? days[days.length - 1].date : this._mealplanEnd);

      container.innerHTML = `
        <div class="mc-toolbar">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span style="font-family:Georgia,serif;font-weight:700;color:#fef3c7;font-size:17px;">📅 14-Day Meal Calendar</span>
            <span class="hub-pill sky">${this._esc(rangeLbl)}</span>
            <span class="hub-pill">${plannedCount} Planned Meal${plannedCount === 1 ? '' : 's'}</span>
          </div>
          <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;">
            <button type="button" class="hub-btn gold sm" id="calAiPlanBtn">
              ✨ AI Plan Week / Day
            </button>
            <button type="button" class="hub-btn mwm-cta-btn sm" id="calWeekWalmartBtn" ${this._mealplanLoading ? 'disabled' : ''}>
              🔵 Send Week to Walmart Cart
            </button>
            <button type="button" class="hub-btn ok sm" id="calWeekIngBtn" ${this._planIngLoading || this._mealplanLoading ? 'disabled' : ''}>
              ${this._planIngLoading ? '⏳ Gathering…' : "🛒 Add Week's Ingredients"}
            </button>
            ${this._mealieHost ? `<a class="hub-btn sm ghost" href="${this._esc(this._mealieHost)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;">Open Mealie ↗</a>` : ''}
            <button type="button" class="hub-btn sm" id="calRefreshBtn" ${this._mealplanLoading ? 'disabled' : ''}>↻ Refresh</button>
          </div>
        </div>

        ${this._mealplanLoading && !days.length ? `<div class="rb-empty-box"><span class="hub-spinner"></span><div style="margin-top:10px;">Loading 14-day meal calendar…</div></div>` : ''}
        ${this._mealplanError ? `
          <div class="rb-empty-box err">
            <div style="font-weight:900;color:#fecaca;">⚠️ ${this._esc(this._mealplanError)}</div>
            <button type="button" class="hub-btn sm" id="calRetryBtn" style="margin-top:10px;">↻ Retry</button>
          </div>
        ` : ''}

        ${days.length ? `
          <div class="mc-days-grid">
            ${days.map((day) => {
              const entries = Array.isArray(day.entries) ? day.entries : [];
              const hasRecipe = entries.some((e) => Boolean(e && (e.recipeId || (e.recipe && e.recipe.slug))));
              const isPlanning = this._calPlanningDate === day.date;
              return `
                <div class="mc-day-card ${day.is_today ? 'is-today' : ''}">
                  <div class="mc-day-head">
                    <div class="mc-day-title">
                      <span>${this._esc(day.label || `${day.weekday || ''} ${day.date}`)}</span>
                      ${day.is_today ? `<span class="mc-today-pill">Today</span>` : ''}
                    </div>
                    <div style="display:flex;align-items:center;gap:5px;">
                      ${hasRecipe ? `<button type="button" class="rb-mini-btn mwm-day-btn" data-day-walmart="${this._esc(day.date)}" data-day-label="${this._esc(day.label || day.date)}" title="Send this day's recipes to Walmart Cart">🔵 Walmart</button>` : ''}
                      ${hasRecipe ? `<button type="button" class="rb-mini-btn" data-day-cart="${this._esc(day.date)}" data-day-label="${this._esc(day.label || day.date)}" title="Add this day's missing ingredients to Shopping List">🛒</button>` : ''}
                      <button type="button" class="rb-mini-btn ${isPlanning ? 'active' : ''}" data-day-plan="${this._esc(day.date)}">${isPlanning ? '✕' : '+ Plan'}</button>
                    </div>
                  </div>

                  ${entries.length ? entries.map((en) => {
                    const sm = this._getMealSlotMeta(en.entryType);
                    const rec = en.recipe || null;
                    const recImg = this._recipeImageUrl(rec);
                    const title = (rec && rec.name) || en.title || en.text || 'Planned Meal';
                    const subTxt = (en.text && en.text !== title) ? en.text : '';
                    return `
                      <div class="mc-entry-row">
                        <span class="mc-slot-pill" style="--slot-bg:${sm.bg};--slot-bd:${sm.border};--slot-col:${sm.color};">${sm.emoji} ${this._esc(sm.label)}</span>
                        ${recImg ? `<img class="mc-entry-thumb" src="${this._esc(recImg)}" alt="" loading="lazy" onerror="this.style.display='none';">` : ''}
                        <div class="mc-entry-main">
                          ${rec && rec.slug
                            ? `<span class="mc-entry-title clickable" data-cal-open-recipe="${this._esc(rec.slug)}" title="Open in Recipe Book">${this._esc(title)}</span>`
                            : `<span class="mc-entry-title">${this._esc(title)}</span>`}
                          ${subTxt ? `<span style="font-size:11px;color:#94a3b8;overflow-wrap:anywhere;">${this._esc(subTxt)}</span>` : ''}
                        </div>
                        <button type="button" class="mc-del-btn" data-cal-del="${this._esc(en.id)}" title="Remove planned meal">✕</button>
                      </div>
                    `;
                  }).join('') : `<div class="mc-day-empty">No meals planned yet</div>`}

                  ${isPlanning ? `
                    <div class="mc-inline-plan">
                      <div style="display:flex;gap:6px;flex-wrap:wrap;">
                        <select class="hub-select" id="calPlanSlotSel" style="flex:0 0 132px;padding:6px 8px;font-size:12px;">
                          ${(MEAL_SLOTS || []).map((s) => `<option value="${this._esc(s.id)}" ${this._calPlanSlot === s.id ? 'selected' : ''}>${s.emoji} ${this._esc(s.label)}</option>`).join('')}
                        </select>
                        <input type="search" class="hub-input" id="calRecSearchIn" value="${this._esc(this._calRecSearchQ)}" placeholder="Search cookbook recipes…" style="flex:1 1 140px;padding:6px 9px;font-size:12px;">
                      </div>
                      <div class="mc-rec-matches" id="calRecMatchList"></div>
                      <input class="hub-input" id="calPlanTitleIn" value="${this._esc(this._calPlanTitle)}" placeholder="Meal title (or pick a recipe above)…" style="padding:7px 9px;font-size:12.5px;">
                      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                        <button type="button" class="hub-btn xs ghost" id="calPlanRandBtn">🎲 Random</button>
                        <div style="display:flex;gap:6px;">
                          <button type="button" class="hub-btn xs ghost" id="calPlanCancelBtn">Cancel</button>
                          <button type="button" class="hub-btn xs primary" id="calPlanSaveBtn" ${this._calPlanSaving ? 'disabled' : ''}>${this._calPlanSaving ? '⏳…' : 'Save'}</button>
                        </div>
                      </div>
                    </div>
                  ` : ''}
                </div>
              `;
            }).join('')}
          </div>
        ` : ''}
      `;

      // Bindings
      container.querySelector('#calAiPlanBtn')?.addEventListener('click', () => {
        if (typeof this._openAiMealPlanner === 'function') {
          this._openAiMealPlanner({ scope: 'week', startDate: this._mealplanStart || this._todayLocalYmd() });
        } else {
          this._switchTab('ai');
        }
      });
      container.querySelector('#calRefreshBtn')?.addEventListener('click', () => void this._loadMealplan(true));
      container.querySelector('#calRetryBtn')?.addEventListener('click', () => void this._loadMealplan(true));
      container.querySelector('#calWeekWalmartBtn')?.addEventListener('click', () => {
        void this._openMealsWalmartCartModal({
          startDate: this._mealplanStart || this._todayLocalYmd(),
          endDate: weekEndDate || this._mealplanEnd || '',
          label: 'This Week (7 Days)',
        });
      });
      container.querySelector('#calWeekIngBtn')?.addEventListener('click', () => {
        void this._loadMealplanIngredients(this._mealplanStart, this._mealplanEnd, 'Next 14 Days');
      });

      container.querySelectorAll('[data-day-walmart]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const dt = btn.getAttribute('data-day-walmart');
          const lbl = btn.getAttribute('data-day-label') || dt;
          void this._openMealsWalmartCartModal({
            startDate: dt,
            endDate: dt,
            label: lbl,
          });
        });
      });

      container.querySelectorAll('[data-day-cart]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const dt = btn.getAttribute('data-day-cart');
          const lbl = btn.getAttribute('data-day-label') || dt;
          void this._loadMealplanIngredients(dt, dt, lbl);
        });
      });

      container.querySelectorAll('[data-cal-open-recipe]').forEach((el) => {
        el.addEventListener('click', () => {
          const slug = el.getAttribute('data-cal-open-recipe');
          if (slug) void this._openRecipeReader(slug);
        });
      });

      container.querySelectorAll('[data-cal-del]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const pid = btn.getAttribute('data-cal-del');
          if (!pid) return;
          btn.disabled = true;
          try {
            await this._apiCmd('mealplan_delete', { id: pid });
            this._toast('Removed meal from calendar', 'info', 2000);
            await this._loadMealplan(true);
          } catch (err) {
            this._toast(`⚠️ ${err.message}`, 'error');
            btn.disabled = false;
          }
        });
      });

      container.querySelectorAll('[data-day-plan]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const dt = btn.getAttribute('data-day-plan');
          if (this._calPlanningDate === dt) {
            this._calPlanningDate = '';
          } else {
            this._calPlanningDate = dt;
            this._calPlanSlot = 'dinner';
            this._calPlanRecipeId = '';
            this._calPlanTitle = '';
            this._calRecSearchQ = '';
            this._calRecMatches = this._recipes.slice(0, 10);
          }
          this._renderContent();
        });
      });

      if (this._calPlanningDate) {
        const matchList = container.querySelector('#calRecMatchList');
        if (matchList) this._renderInlineRecMatches(matchList);
        container.querySelector('#calPlanSlotSel')?.addEventListener('change', (e) => {
          this._calPlanSlot = e.target.value;
        });
        const rSearch = container.querySelector('#calRecSearchIn');
        if (rSearch) {
          rSearch.addEventListener('input', () => {
            if (this._calRecSearchTimer) clearTimeout(this._calRecSearchTimer);
            this._calRecSearchTimer = setTimeout(() => {
              void this._searchInlinePlanRecipes(rSearch.value.trim());
            }, 220);
          });
        }
        container.querySelector('#calPlanTitleIn')?.addEventListener('input', (e) => {
          this._calPlanTitle = e.target.value;
        });
        container.querySelector('#calPlanRandBtn')?.addEventListener('click', () => {
          const pool = this._calRecMatches.length ? this._calRecMatches : this._recipes;
          if (!pool.length) return;
          const pick = pool[Math.floor(Math.random() * pool.length)];
          if (pick) {
            this._calPlanRecipeId = pick.id || '';
            this._calPlanTitle = pick.name || '';
            const tIn = container.querySelector('#calPlanTitleIn');
            if (tIn) tIn.value = this._calPlanTitle;
            this._renderInlineRecMatches(container.querySelector('#calRecMatchList'));
          }
        });
        container.querySelector('#calPlanCancelBtn')?.addEventListener('click', () => {
          this._calPlanningDate = '';
          this._renderContent();
        });
        container.querySelector('#calPlanSaveBtn')?.addEventListener('click', async () => {
          const title = (this._calPlanTitle || '').trim();
          const rid = (this._calPlanRecipeId || '').trim();
          if (!rid && !title) {
            this._toast('Pick a recipe or enter a meal title', 'warn');
            return;
          }
          this._calPlanSaving = true;
          this._renderContent();
          try {
            await this._apiCmd('mealplan_add', {
              date: this._calPlanningDate,
              entry_type: this._calPlanSlot || 'dinner',
              recipe_id: rid,
              title,
            });
            this._calPlanningDate = '';
            this._calPlanRecipeId = '';
            this._calPlanTitle = '';
            this._toast('📅 Meal added to calendar!', 'success');
            await this._loadMealplan(true);
          } catch (err) {
            this._toast(`⚠️ ${err.message}`, 'error');
          } finally {
            this._calPlanSaving = false;
            if (this._tab === 'calendar') this._renderContent();
          }
        });
      }
    }
  }

  // === Mixin Descriptor Export ===

  const desc = Object.getOwnPropertyDescriptors(_MealsMixin_calendar.prototype);
  delete desc.constructor;
  window.HubMealsMixins.calendar = desc;
})();

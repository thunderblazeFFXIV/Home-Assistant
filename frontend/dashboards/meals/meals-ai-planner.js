/**
 * Meals Hub Submodule — AI Chef Day/Week Meal Planner From Cookbook (meals-ai-planner.js) v5
 *
 * Mixed into UnifiedMealsHub via window.HubMealsMixins.aiPlanner.
 * Owns the "Plan Day / Week" mode inside the AI Chef tab:
 *   - Structured constraint state (scope, start date, meal slots, avoided ingredients,
 *     excluded proteins, kitchen tool include/exclude, on-hand tools, diets, max time)
 *   - Calling the backend `ai_plan` endpoint to curate meals strictly from the Mealie cookbook
 *   - Swapping individual planned meals from pre-filtered slot alternatives
 *   - Bulk-applying selected meals to the Mealie Meal Calendar (with Walmart cart handoff)
 */
(() => {
  const VER = 5;
  window.HubMealsMixins = window.HubMealsMixins || {};
  if ((window.HubMealsMixins.__ver_aiPlanner || 0) >= VER && window.HubMealsMixins.aiPlanner) return;
  window.HubMealsMixins.__ver_aiPlanner = VER;

  // === Constants & Quick-Filter Definitions ===

  const {
    MEAL_SLOTS,
    FALLBACK_TOOLS,
    FALLBACK_PROTEINS,
    FALLBACK_DIETS,
  } = window.HubMealsConst || {};

  const SLOT_ORDER = ['breakfast', 'lunch', 'dinner', 'side', 'snack', 'dessert'];
  const MEAT_PROTEIN_IDS = ['chicken', 'beef', 'pork', 'turkey', 'seafood', 'lamb'];

  // Quick Specs toggle the structured visual filters directly (never writing into #aipSpecsInput)
  const AI_PLAN_QUICK_SPECS = [
    { id: 'on_hand_tools',    label: '✅ Tools We Have',     kind: 'on_hand_tools', val: '',          activeCls: 'on diet' },
    { id: 'gluten_free',      label: '🌾 Gluten-Free',      kind: 'diet',      val: 'gluten_free', activeCls: 'on diet' },
    { id: 'dairy_free',       label: '🥛 Dairy-Free',       kind: 'diet',      val: 'dairy_free',  activeCls: 'on diet' },
    { id: 'slow_cooker_only', label: '🍲 Slow Cooker Only', kind: 'only_tool', val: 'slow_cooker', activeCls: 'on tool' },
    { id: 'no_cook_only',     label: '❄️ No-Cook Only',     kind: 'only_tool', val: 'no_cook',     activeCls: 'on tool' },
    { id: 'no_oven',          label: '🚫 No Oven',          kind: 'exclude_tool', val: 'oven',     activeCls: 'on exclude' },
    { id: 'no_garlic',        label: '🚫 No Garlic',        kind: 'avoid_ing', val: 'garlic',      activeCls: 'on exclude' },
    { id: 'no_chicken',       label: '🚫 No Chicken',       kind: 'exc_prot',  val: 'chicken',     activeCls: 'on exclude' },
    { id: 'meatless',         label: '🥬 Meatless',         kind: 'meatless',  val: '',            activeCls: 'on diet' },
    { id: 'quick_35',         label: '⚡ Quick ≤ 35m',      kind: 'max_min',   val: 35,            activeCls: 'on' },
  ];

  class _MealsMixin_aiPlanner {
    // === Constraint State & Quick-Spec Helpers ===

    /** Lazily initializes planner constraint Sets so methods work regardless of tab entry path. */
    _ensureAiPlanSets() {
      if (!this._aiPlanSlots) this._aiPlanSlots = new Set(['dinner']);
      if (!this._aiPlanExcProt) this._aiPlanExcProt = new Set();
      if (!this._aiPlanOnlyTools) this._aiPlanOnlyTools = new Set();
      if (!this._aiPlanExcludeTools) this._aiPlanExcludeTools = new Set();
      if (!this._aiPlanDiets) this._aiPlanDiets = new Set();
    }

    _getAvoidIngTokens() {
      return String(this._aiPlanAvoidIng || '')
        .split(/[,;\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    }

    _hasAvoidIngToken(tok) {
      const want = String(tok || '').trim().toLowerCase();
      if (!want) return false;
      return this._getAvoidIngTokens().some((t) => t.toLowerCase() === want);
    }

    _toggleAvoidIngToken(tok) {
      const want = String(tok || '').trim();
      if (!want) return;
      const low = want.toLowerCase();
      const cur = this._getAvoidIngTokens();
      const filtered = cur.filter((t) => t.toLowerCase() !== low);
      if (filtered.length === cur.length) filtered.push(want);
      this._aiPlanAvoidIng = filtered.join(', ');
    }

    _isQuickSpecActive(q) {
      this._ensureAiPlanSets();
      if (!q) return false;
      if (q.kind === 'on_hand_tools') return Boolean(this._aiPlanOnHandTools);
      if (q.kind === 'only_tool') return this._aiPlanOnlyTools.has(q.val);
      if (q.kind === 'exclude_tool') return this._aiPlanExcludeTools.has(q.val);
      if (q.kind === 'avoid_ing') return this._hasAvoidIngToken(q.val);
      if (q.kind === 'exc_prot') return this._aiPlanExcProt.has(q.val);
      if (q.kind === 'diet') return this._aiPlanDiets.has(q.val);
      if (q.kind === 'meatless') return MEAT_PROTEIN_IDS.every((p) => this._aiPlanExcProt.has(p));
      if (q.kind === 'max_min') return Number(this._aiPlanMaxMin || 0) === Number(q.val);
      return false;
    }

    /** Toggles a quick-filter chip against its underlying structured constraint set, keeping tool include/exclude mutually exclusive. */
    _toggleQuickSpec(q) {
      this._ensureAiPlanSets();
      if (!q) return;
      if (q.kind === 'on_hand_tools') {
        const ohCnt = Number((this._onHandTools && this._onHandTools.count) || 0);
        if (!this._aiPlanOnHandTools && ohCnt === 0) {
          this._toast('Mark your kitchen tools as "On Hand" in Mealie first.', 'warn', 4000);
          return;
        }
        this._aiPlanOnHandTools = !this._aiPlanOnHandTools;
      } else if (q.kind === 'only_tool') {
        if (this._aiPlanOnlyTools.has(q.val)) this._aiPlanOnlyTools.delete(q.val);
        else {
          this._aiPlanExcludeTools.delete(q.val);
          this._aiPlanOnlyTools.add(q.val);
        }
      } else if (q.kind === 'exclude_tool') {
        if (this._aiPlanExcludeTools.has(q.val)) this._aiPlanExcludeTools.delete(q.val);
        else {
          this._aiPlanOnlyTools.delete(q.val);
          this._aiPlanExcludeTools.add(q.val);
        }
      } else if (q.kind === 'avoid_ing') {
        this._toggleAvoidIngToken(q.val);
      } else if (q.kind === 'exc_prot') {
        if (this._aiPlanExcProt.has(q.val)) this._aiPlanExcProt.delete(q.val);
        else this._aiPlanExcProt.add(q.val);
      } else if (q.kind === 'diet') {
        if (this._aiPlanDiets.has(q.val)) this._aiPlanDiets.delete(q.val);
        else this._aiPlanDiets.add(q.val);
      } else if (q.kind === 'meatless') {
        const allOn = MEAT_PROTEIN_IDS.every((p) => this._aiPlanExcProt.has(p));
        if (allOn) MEAT_PROTEIN_IDS.forEach((p) => this._aiPlanExcProt.delete(p));
        else MEAT_PROTEIN_IDS.forEach((p) => this._aiPlanExcProt.add(p));
      } else if (q.kind === 'max_min') {
        this._aiPlanMaxMin = Number(this._aiPlanMaxMin || 0) === Number(q.val) ? 0 : Number(q.val);
      }
      this._renderContent();
    }

    // === AI Planner API Actions (Generate, Swap & Apply to Calendar) ===

    /** Opens the AI Chef tab directly in planner mode with an optional scope ('day'|'week') and start date. */
    _openAiMealPlanner({ scope = 'week', startDate = '' } = {}) {
      this._aiMode = 'plan';
      if (scope === 'day' || scope === 'week') this._aiPlanScope = scope;
      if (startDate) this._aiPlanStartDate = startDate;
      else if (!this._aiPlanStartDate) this._aiPlanStartDate = this._todayLocalYmd();
      this._switchTab('ai');
    }

    /** Sends structured constraints and freeform notes to `ai_plan` and hydrates selectable planned meals. */
    async _runAiMealPlanner() {
      this._ensureAiPlanSets();
      this._aiPlanLoading = true;
      this._aiPlanError = '';
      this._aiPlanAppliedRange = null;
      this._renderContent();
      try {
        const slots = Array.from(this._aiPlanSlots || []).sort((a, b) => {
          const ia = SLOT_ORDER.indexOf(a);
          const ib = SLOT_ORDER.indexOf(b);
          return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
        });
        const onlyToolsArr = Array.from(this._aiPlanOnlyTools);
        const excToolsArr = Array.from(this._aiPlanExcludeTools);
        const params = {
          scope: this._aiPlanScope || 'week',
          start_date: this._aiPlanStartDate || this._todayLocalYmd(),
          slots: slots.length ? slots.join(',') : (this._aiPlanScope === 'day' ? 'breakfast,lunch,dinner' : 'dinner'),
          specs: (this._aiPlanSpecs || '').trim(),
          avoid_ingredients: (this._aiPlanAvoidIng || '').trim(),
          exclude_proteins: Array.from(this._aiPlanExcProt).join(','),
          diets: Array.from(this._aiPlanDiets).join(','),
          favorites_first: this._aiPlanFavFirst ? '1' : '0',
        };
        if (onlyToolsArr.length) params.only_tools = onlyToolsArr.join(',');
        if (excToolsArr.length) params.exclude_tools = excToolsArr.join(',');
        if (this._aiPlanOnHandTools) params.on_hand_tools = '1';
        if (Number(this._aiPlanMaxMin) > 0) {
          params.max_minutes = String(this._aiPlanMaxMin);
        }

        const res = await this._apiCmd('ai_plan', params);
        const days = (Array.isArray(res.days) ? res.days : []).map((d) => ({
          ...d,
          meals: (Array.isArray(d.meals) ? d.meals : []).map((m) => ({
            ...m,
            selected: true,
          })),
        }));
        this._aiPlanResult = {
          ...res,
          days,
        };
      } catch (err) {
        this._aiPlanError = err.message || 'Could not generate meal plan';
        this._aiPlanResult = null;
        this._toast(`⚠️ ${this._aiPlanError}`, 'error');
      } finally {
        this._aiPlanLoading = false;
        if (this._tab === 'ai') this._renderContent();
      }
    }

    /**
     * Replaces one planned meal with the next compliant alternative for its slot,
     * preferring recipes not yet used elsewhere in the current plan before cycling duplicates.
     */
    _swapAiPlannedMeal(dayIdx, mealIdx) {
      const res = this._aiPlanResult;
      if (!res || !res.days || !res.days[dayIdx]) return;
      const meal = res.days[dayIdx].meals && res.days[dayIdx].meals[mealIdx];
      if (!meal) return;
      const alts = (res.alternatives_by_slot && res.alternatives_by_slot[meal.slot]) || [];
      if (!alts.length) {
        this._toast('No other matching recipes left for this slot with your current filters', 'warn');
        return;
      }

      const usedNow = new Set();
      res.days.forEach((d) => (d.meals || []).forEach((m) => { if (m.slug) usedNow.add(m.slug); }));

      const curIdx = alts.findIndex((a) => a.slug === meal.slug);
      let nextAlt = null;
      // Prefer an unused compliant recipe first
      for (let step = 1; step <= alts.length; step++) {
        const cand = alts[(curIdx + step) % alts.length];
        if (cand && cand.slug !== meal.slug && !usedNow.has(cand.slug)) {
          nextAlt = cand;
          break;
        }
      }
      // Fall back to next alternative in list if all are already in plan
      if (!nextAlt) {
        for (let step = 1; step <= alts.length; step++) {
          const cand = alts[(curIdx + step) % alts.length];
          if (cand && cand.slug !== meal.slug) {
            nextAlt = cand;
            break;
          }
        }
      }
      if (!nextAlt) {
        this._toast('No other distinct matching recipe available for this slot', 'warn');
        return;
      }
      res.days[dayIdx].meals[mealIdx] = {
        ...nextAlt,
        slot: meal.slot,
        selected: meal.selected !== false,
      };
      this._aiPlanAppliedRange = null;
      this._renderContent();
    }

    /** Bulk-writes checked meals from the generated plan to Mealie via `meals_bulk_plan` and refreshes calendar state. */
    async _applyAiMealPlanToCalendar() {
      const res = this._aiPlanResult;
      if (!res || !Array.isArray(res.days)) return;
      const entries = [];
      for (const day of res.days) {
        for (const m of (day.meals || [])) {
          if (m.selected === false) continue;
          entries.push({
            date: day.date,
            entry_type: m.slot || 'dinner',
            recipe_id: m.recipe_id || '',
            title: m.name || '',
          });
        }
      }
      if (!entries.length) {
        this._toast('Select at least one meal to apply to your calendar', 'warn');
        return;
      }

      this._aiPlanApplying = true;
      this._renderContent();
      try {
        const out = await this._apiServiceOrPost(
          'meals_bulk_plan',
          'meals_hub',
          'mealplan_bulk_add',
          {
            entries,
            replace_existing: Boolean(this._aiPlanReplaceExisting),
          }
        );
        const addedCnt = Number(out.added || entries.length);
        const remCnt = Number(out.removed || 0);
        this._aiPlanAppliedRange = {
          startDate: out.start_date || res.start_date,
          endDate: out.end_date || res.end_date,
          label: res.scope === 'day' ? `AI Plan · ${res.start_date}` : `AI Week · ${res.start_date} → ${res.end_date}`,
          added: addedCnt,
        };
        this._toast(
          `📅 Added ${addedCnt} meal${addedCnt === 1 ? '' : 's'} to your Meal Calendar${remCnt ? ` (replaced ${remCnt})` : ''}!`,
          'success',
          4200
        );
        void this._loadMealplan(true);
      } catch (err) {
        this._toast(`⚠️ ${err.message || 'Could not apply meal plan'}`, 'error');
      } finally {
        this._aiPlanApplying = false;
        if (this._tab === 'ai') this._renderContent();
      }
    }

    // === AI Planner UI Rendering & Control Bindings ===

    /** Renders planner controls, collapsible visual filter drawer, generated day/week grid, and calendar apply bar. */
    _renderAiPlannerSection(container) {
      this._ensureAiPlanSets();
      const toolsList = ((this._taxonomies && this._taxonomies.tools) || FALLBACK_TOOLS || []).filter((t) => t.tier !== 'more');
      const protsList = ((this._taxonomies && this._taxonomies.proteins) || FALLBACK_PROTEINS || []).filter((p) => p.id !== 'meatless');
      const dietsList = (this._taxonomies && this._taxonomies.diets) || FALLBACK_DIETS || [];
      const res = this._aiPlanResult;
      const startVal = this._aiPlanStartDate || this._todayLocalYmd();

      let selectedMealsCount = 0;
      if (res && Array.isArray(res.days)) {
        res.days.forEach((d) => (d.meals || []).forEach((m) => { if (m.selected !== false) selectedMealsCount++; }));
      }

      const activeFilterCount =
        this._getAvoidIngTokens().length +
        this._aiPlanExcProt.size +
        this._aiPlanOnlyTools.size +
        this._aiPlanExcludeTools.size +
        (this._aiPlanOnHandTools ? 1 : 0) +
        this._aiPlanDiets.size +
        (Number(this._aiPlanMaxMin) > 0 ? 1 : 0) +
        (this._aiPlanFavFirst ? 1 : 0);

      const appliedBadges = [];
      if (res && res.applied_constraints) {
        const ac = res.applied_constraints;
        (ac.avoid_ingredients || []).forEach((t) => appliedBadges.push({ cls: 'err', txt: `🚫 No ${t}` }));
        (ac.exclude_proteins || []).forEach((p) => appliedBadges.push({ cls: 'err', txt: `🚫 No ${p}` }));
        (ac.only_tools || []).forEach((t) => appliedBadges.push({ cls: 'warn', txt: `🔧 Only ${t.replace(/_/g, ' ')}` }));
        (ac.exclude_tools || []).forEach((t) => appliedBadges.push({ cls: 'err', txt: `🚫 No ${t.replace(/_/g, ' ')}` }));
        if (ac.on_hand_tools) appliedBadges.push({ cls: 'ok', txt: '✅ Tools We Have' });
        (ac.diets || []).forEach((d) => appliedBadges.push({ cls: 'ok', txt: `🌿 ${d.replace(/_/g, ' ')}` }));
        if (ac.max_minutes) appliedBadges.push({ cls: 'sky', txt: `⏱️ ≤ ${ac.max_minutes}m` });
      }

      container.innerHTML = `
        <div class="aip-controls">
          <div class="aip-top-row">
            <div class="aip-scope-group">
              <button type="button" class="rb-fchip ${this._aiPlanScope === 'day' ? 'on' : ''}" data-aip-scope="day">📅 Plan 1 Day</button>
              <button type="button" class="rb-fchip ${this._aiPlanScope !== 'day' ? 'on' : ''}" data-aip-scope="week">🗓️ Plan Full Week (7 Days)</button>
            </div>
            <div class="aip-date-wrap">
              <label style="font-size:11px;font-weight:800;color:#94a3b8;text-transform:uppercase;letter-spacing:.04em;" for="aipStartDateIn">Start:</label>
              <input type="date" class="hub-input" id="aipStartDateIn" value="${this._esc(startVal)}" style="padding:6px 10px;font-size:12.5px;width:auto;">
            </div>
          </div>

          <div class="aip-slots-row">
            <span class="aip-lbl">Meals:</span>
            ${(MEAL_SLOTS || []).map((s) => `
              <button type="button" class="rb-fchip ${this._aiPlanSlots.has(s.id) ? 'on' : ''}" data-aip-slot="${this._esc(s.id)}">
                ${s.emoji} ${this._esc(s.label)}
              </button>
            `).join('')}
            <button type="button" class="hub-btn xs ghost" id="aipPresetDinners">Dinners Only</button>
            <button type="button" class="hub-btn xs ghost" id="aipPresetBLD">B + L + D</button>
          </div>

          <div class="ai-input-row">
            <input
              type="text"
              class="hub-input"
              id="aipSpecsInput"
              value="${this._esc(this._aiPlanSpecs || '')}"
              placeholder="Optional notes or cravings (e.g. Cozy fall soups, Mexican night, avoid mushrooms...)"
              style="flex:1 1 280px;"
            >
            <button type="button" class="hub-btn gold" id="aipGenerateBtn" ${this._aiPlanLoading ? 'disabled' : ''}>
              ${this._aiPlanLoading ? '⏳ Planning…' : `✨ Plan ${this._aiPlanScope === 'day' ? 'Day' : 'Week'}`}
            </button>
          </div>

          <div class="aip-slots-row">
            <span class="aip-lbl">Quick Filters:</span>
            ${AI_PLAN_QUICK_SPECS.map((q, idx) => {
              const on = this._isQuickSpecActive(q);
              return `<button type="button" class="rb-fchip ${on ? q.activeCls : ''}" data-aip-quick="${idx}">${this._esc(q.label)}</button>`;
            }).join('')}
          </div>

          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <button type="button" class="hub-btn xs ghost" id="aipToggleFiltersBtn">
              🎛️ ${this._aiPlanFiltersOpen ? 'Hide' : 'Show'} Visual Filters${activeFilterCount ? ` (${activeFilterCount} active)` : ''}
            </button>
            ${activeFilterCount || (this._aiPlanSpecs || '').trim() ? `
              <button type="button" class="hub-btn xs ghost" id="aipResetSpecsBtn">✕ Clear All Filters</button>
            ` : ''}
          </div>

          ${this._aiPlanFiltersOpen ? `
            <div class="aip-filter-drawer">
              <div class="aip-fblock">
                <span class="aip-lbl">🚫 Avoid Ingredients (comma-separated):</span>
                <input
                  type="text"
                  class="hub-input"
                  id="aipAvoidIngIn"
                  value="${this._esc(this._aiPlanAvoidIng || '')}"
                  placeholder="e.g. garlic, onion, mushrooms, cilantro, peanuts, dairy"
                  style="padding:7px 10px;font-size:12.5px;"
                >
              </div>

              <div class="aip-fblock">
                <span class="aip-lbl">🚫 Avoid Meats / Proteins:</span>
                <div class="aip-chip-grid">
                  ${protsList.map((p) => `
                    <button type="button" class="rb-fchip ${this._aiPlanExcProt.has(p.id) ? 'on exclude' : ''}" data-aip-exc-prot="${this._esc(p.id)}">
                      ${p.emoji} No ${this._esc(p.label)}
                    </button>
                  `).join('')}
                </div>
              </div>

              <div class="aip-fblock">
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                  <span class="aip-lbl">🔧 Kitchen Tools:</span>
                  <div class="rb-tool-mode-seg" role="group" aria-label="Kitchen tool filter mode">
                    <button type="button" class="rb-seg-btn ${this._aiPlanToolMode !== 'exclude' ? 'on' : ''}" data-aip-tmode="only">Only Selected</button>
                    <button type="button" class="rb-seg-btn ${this._aiPlanToolMode === 'exclude' ? 'on exc' : ''}" data-aip-tmode="exclude">Avoid Selected</button>
                  </div>
                </div>
                <div class="aip-chip-grid">
                  ${toolsList.map((t) => {
                    const isOnly = this._aiPlanOnlyTools.has(t.id);
                    const isExc = this._aiPlanExcludeTools.has(t.id);
                    const cls = isOnly ? 'on tool' : (isExc ? 'on exc' : '');
                    const prefix = isOnly ? '✓ ' : (isExc ? '🚫 ' : '');
                    return `<button type="button" class="rb-fchip ${cls}" data-aip-tool="${this._esc(t.id)}">${prefix}${t.emoji} ${this._esc(t.label)}</button>`;
                  }).join('')}
                </div>
              </div>

              <div class="aip-fblock">
                <span class="aip-lbl">🌿 Dietary, Time &amp; Preference:</span>
                <div class="aip-chip-grid">
                  ${dietsList.map((d) => `
                    <button type="button" class="rb-fchip ${this._aiPlanDiets.has(d.id) ? 'on diet' : ''}" data-aip-diet="${this._esc(d.id)}">
                      ${d.emoji} ${this._esc(d.label)}
                    </button>
                  `).join('')}
                  ${[0, 20, 35, 45, 60].map((m) => `
                    <button type="button" class="rb-fchip ${Number(this._aiPlanMaxMin || 0) === m ? 'on' : ''}" data-aip-maxmin="${m}">
                      ${m === 0 ? '⏱️ Any Time' : `⏱️ ≤ ${m}m`}
                    </button>
                  `).join('')}
                  <button type="button" class="rb-fchip ${this._aiPlanFavFirst ? 'on fav' : ''}" id="aipFavToggle">★ Prefer Favorites</button>
                </div>
              </div>
            </div>
          ` : ''}
        </div>

        ${this._aiPlanLoading ? `
          <div class="rb-empty-box" style="margin-top:12px;">
            <span class="hub-spinner"></span>
            <div style="margin-top:10px;color:#fef3c7;font-weight:800;">
              ✨ Filtering your ${this._libraryTotal || 803}-recipe cookbook &amp; curating your ${this._aiPlanScope === 'day' ? 'day' : 'week'}…
            </div>
          </div>
        ` : ''}

        ${this._aiPlanError && !this._aiPlanLoading ? `
          <div class="rb-empty-box err" style="margin-top:12px;">
            <div style="font-weight:800;color:#fecaca;">⚠️ ${this._esc(this._aiPlanError)}</div>
          </div>
        ` : ''}

        ${res && !this._aiPlanLoading ? `
          <section class="ai-recipe-spread" style="margin-top:12px;">
            <div class="aip-summary-head">
              <div style="min-width:0;flex:1;">
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                  <h2 style="margin:0;font-family:Georgia,serif;font-size:20px;color:#fef3c7;">
                    🗓️ Your ${res.scope === 'day' ? 'Day' : '7-Day'} Cookbook Plan
                  </h2>
                  <span class="hub-pill sky">${this._esc(res.start_date)}${res.end_date && res.end_date !== res.start_date ? ` → ${this._esc(res.end_date)}` : ''}</span>
                  <span class="hub-pill ok">📚 ${res.matching_pool_count} / ${res.library_total} Matching Recipes</span>
                  ${res.used_ai ? `<span class="hub-pill" style="border-color:rgba(251,191,36,0.5);color:#fde68a;">✨ Gemini Curated</span>` : ''}
                </div>
                ${res.chef_summary ? `<p style="margin:6px 0 0;font-size:13px;color:#cbd5e1;line-height:1.45;">${this._esc(res.chef_summary)}</p>` : ''}
                ${appliedBadges.length ? `
                  <div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:8px;">
                    ${appliedBadges.map((b) => `<span class="hub-pill ${b.cls}" style="font-size:10.5px;padding:2px 8px;">${this._esc(b.txt)}</span>`).join('')}
                  </div>
                ` : ''}
                ${Array.isArray(res.relaxed_notes) && res.relaxed_notes.length ? `
                  <div class="aip-note-banner">ℹ️ ${this._esc(res.relaxed_notes.join(' '))}</div>
                ` : ''}
              </div>
              <div style="display:flex;gap:7px;flex-wrap:wrap;align-items:center;">
                <button type="button" class="hub-btn sm" id="aipRegenBtn" ${this._aiPlanLoading ? 'disabled' : ''}>↻ Regenerate</button>
              </div>
            </div>

            <div class="mc-days-grid">
              ${(res.days || []).map((day, dIdx) => `
                <div class="mc-day-card">
                  <div class="mc-day-head">
                    <div class="mc-day-title">
                      <span>${this._esc(day.label || day.date)}</span>
                      <span style="font-family:inherit;font-size:11px;color:#94a3b8;font-weight:700;">${this._esc(day.weekday || '')}</span>
                    </div>
                  </div>
                  ${(day.meals || []).length ? (day.meals || []).map((m, mIdx) => {
                    const sm = this._getMealSlotMeta(m.slot);
                    const img = this._recipeImageUrl(m);
                    return `
                      <div class="aip-meal-row ${m.selected === false ? 'unchecked' : ''}">
                        <input type="checkbox" class="bk-chk" data-aip-chk="${dIdx}:${mIdx}" ${m.selected !== false ? 'checked' : ''} style="margin-top:2px;">
                        ${img ? `<img class="mc-entry-thumb" src="${this._esc(img)}" alt="" loading="lazy" onerror="this.style.display='none';">` : ''}
                        <div class="mc-entry-main">
                          <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
                            <span class="mc-slot-pill" style="--slot-bg:${sm.bg};--slot-bd:${sm.border};--slot-col:${sm.color};">${sm.emoji} ${this._esc(sm.label)}</span>
                            ${m.totalTime ? `<span style="font-size:10.5px;color:#94a3b8;font-weight:700;">⏱️ ${this._esc(m.totalTime)}</span>` : ''}
                            ${m.walmart_pct > 0 ? `<span style="font-size:10.5px;color:#7dd3fc;font-weight:800;">🔵 ${m.walmart_pct}%</span>` : ''}
                          </div>
                          <span class="mc-entry-title clickable" data-aip-open="${this._esc(m.slug)}" title="Open recipe in Cookbook Reader">${this._esc(m.name)}</span>
                          ${m.reason ? `<span style="font-size:11px;color:#94a3b8;line-height:1.35;">${this._esc(m.reason)}</span>` : ''}
                        </div>
                        <button type="button" class="rb-mini-btn" data-aip-swap="${dIdx}:${mIdx}" title="Swap with another matching recipe">🔀</button>
                      </div>
                    `;
                  }).join('') : `<div class="mc-day-empty">No meals generated for this day</div>`}
                </div>
              `).join('')}
            </div>

            <div class="aip-action-bar">
              <label style="display:inline-flex;align-items:center;gap:7px;font-size:12px;color:#cbd5e1;cursor:pointer;font-weight:700;">
                <input type="checkbox" class="bk-chk" id="aipReplaceChk" ${this._aiPlanReplaceExisting ? 'checked' : ''}>
                Replace existing meals on these dates
              </label>
              <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
                <button type="button" class="hub-btn gold" id="aipApplyCalBtn" ${this._aiPlanApplying || selectedMealsCount === 0 ? 'disabled' : ''}>
                  ${this._aiPlanApplying ? '⏳ Saving to Calendar…' : `📅 Apply to Meal Calendar (${selectedMealsCount})`}
                </button>
                ${this._aiPlanAppliedRange ? `
                  <button type="button" class="hub-btn mwm-cta-btn" id="aipSendWalmartBtn">
                    🔵 Send Planned Meals to Walmart Cart
                  </button>
                  <button type="button" class="hub-btn ok" id="aipViewCalBtn">
                    📅 Open Meal Calendar
                  </button>
                ` : ''}
              </div>
            </div>
          </section>
        ` : ''}
      `;

      // Bindings
      container.querySelectorAll('[data-aip-scope]').forEach((b) => {
        b.addEventListener('click', () => {
          const nextScope = b.getAttribute('data-aip-scope') || 'week';
          if (nextScope !== this._aiPlanScope) {
            this._aiPlanScope = nextScope;
            if (!this._aiPlanSlots || !this._aiPlanSlots.size) {
              this._aiPlanSlots = new Set(nextScope === 'day' ? ['breakfast', 'lunch', 'dinner'] : ['dinner']);
            }
            this._renderContent();
          }
        });
      });
      container.querySelector('#aipStartDateIn')?.addEventListener('change', (e) => {
        this._aiPlanStartDate = e.target.value || this._todayLocalYmd();
      });
      container.querySelectorAll('[data-aip-slot]').forEach((b) => {
        b.addEventListener('click', () => {
          const sl = b.getAttribute('data-aip-slot');
          if (!sl) return;
          if (!this._aiPlanSlots) this._aiPlanSlots = new Set(['dinner']);
          if (this._aiPlanSlots.has(sl)) {
            // Keep at least one meal slot selected so planner requests always have a target
            if (this._aiPlanSlots.size > 1) this._aiPlanSlots.delete(sl);
          } else {
            this._aiPlanSlots.add(sl);
          }
          this._renderContent();
        });
      });
      container.querySelector('#aipPresetDinners')?.addEventListener('click', () => {
        this._aiPlanSlots = new Set(['dinner']);
        this._renderContent();
      });
      container.querySelector('#aipPresetBLD')?.addEventListener('click', () => {
        this._aiPlanSlots = new Set(['breakfast', 'lunch', 'dinner']);
        this._renderContent();
      });

      const specIn = container.querySelector('#aipSpecsInput');
      if (specIn) {
        specIn.addEventListener('input', () => { this._aiPlanSpecs = specIn.value; });
        specIn.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            void this._runAiMealPlanner();
          }
        });
      }
      container.querySelector('#aipGenerateBtn')?.addEventListener('click', () => void this._runAiMealPlanner());
      container.querySelector('#aipRegenBtn')?.addEventListener('click', () => void this._runAiMealPlanner());

      container.querySelectorAll('[data-aip-quick]').forEach((b) => {
        b.addEventListener('click', () => {
          const q = AI_PLAN_QUICK_SPECS[Number(b.getAttribute('data-aip-quick'))];
          if (!q) return;
          this._toggleQuickSpec(q);
        });
      });

      container.querySelector('#aipToggleFiltersBtn')?.addEventListener('click', () => {
        this._aiPlanFiltersOpen = !this._aiPlanFiltersOpen;
        this._renderContent();
      });
      container.querySelector('#aipResetSpecsBtn')?.addEventListener('click', () => {
        this._aiPlanSpecs = '';
        this._aiPlanAvoidIng = '';
        this._aiPlanExcProt = new Set();
        this._aiPlanOnlyTools = new Set();
        this._aiPlanExcludeTools = new Set();
        this._aiPlanOnHandTools = false;
        this._aiPlanDiets = new Set();
        this._aiPlanMaxMin = 0;
        this._aiPlanFavFirst = false;
        this._aiPlanToolMode = 'only';
        this._renderContent();
      });

      if (this._aiPlanFiltersOpen) {
        container.querySelector('#aipAvoidIngIn')?.addEventListener('input', (e) => {
          this._aiPlanAvoidIng = e.target.value;
          // Keep avoid_ing Quick Filter chips synced in-place without losing input focus
          AI_PLAN_QUICK_SPECS.forEach((q, idx) => {
            if (q.kind !== 'avoid_ing') return;
            const chip = container.querySelector(`[data-aip-quick="${idx}"]`);
            if (!chip) return;
            const on = this._isQuickSpecActive(q);
            chip.className = `rb-fchip ${on ? q.activeCls : ''}`;
          });
        });
        container.querySelectorAll('[data-aip-exc-prot]').forEach((b) => {
          b.addEventListener('click', () => {
            const pid = b.getAttribute('data-aip-exc-prot');
            if (!pid) return;
            this._ensureAiPlanSets();
            if (this._aiPlanExcProt.has(pid)) this._aiPlanExcProt.delete(pid);
            else this._aiPlanExcProt.add(pid);
            this._renderContent();
          });
        });
        container.querySelectorAll('[data-aip-tmode]').forEach((b) => {
          b.addEventListener('click', () => {
            this._aiPlanToolMode = b.getAttribute('data-aip-tmode') || 'only';
            this._renderContent();
          });
        });
        container.querySelectorAll('[data-aip-tool]').forEach((b) => {
          b.addEventListener('click', () => {
            const tid = b.getAttribute('data-aip-tool');
            if (!tid) return;
            this._ensureAiPlanSets();
            if (this._aiPlanToolMode === 'exclude') {
              if (this._aiPlanExcludeTools.has(tid)) this._aiPlanExcludeTools.delete(tid);
              else {
                this._aiPlanOnlyTools.delete(tid);
                this._aiPlanExcludeTools.add(tid);
              }
            } else if (this._aiPlanOnlyTools.has(tid)) {
              this._aiPlanOnlyTools.delete(tid);
            } else {
              this._aiPlanExcludeTools.delete(tid);
              this._aiPlanOnlyTools.add(tid);
            }
            this._renderContent();
          });
        });
        container.querySelectorAll('[data-aip-diet]').forEach((b) => {
          b.addEventListener('click', () => {
            const did = b.getAttribute('data-aip-diet');
            if (!did) return;
            if (!this._aiPlanDiets) this._aiPlanDiets = new Set();
            if (this._aiPlanDiets.has(did)) this._aiPlanDiets.delete(did);
            else this._aiPlanDiets.add(did);
            this._renderContent();
          });
        });
        container.querySelectorAll('[data-aip-maxmin]').forEach((b) => {
          b.addEventListener('click', () => {
            this._aiPlanMaxMin = Number(b.getAttribute('data-aip-maxmin') || 0);
            this._renderContent();
          });
        });
        container.querySelector('#aipFavToggle')?.addEventListener('click', () => {
          this._aiPlanFavFirst = !this._aiPlanFavFirst;
          this._renderContent();
        });
      }

      if (res) {
        container.querySelectorAll('[data-aip-open]').forEach((el) => {
          el.addEventListener('click', () => {
            const slug = el.getAttribute('data-aip-open');
            if (slug) void this._openRecipeReader(slug);
          });
        });
        container.querySelectorAll('[data-aip-swap]').forEach((b) => {
          b.addEventListener('click', () => {
            const [dIdx, mIdx] = (b.getAttribute('data-aip-swap') || '').split(':').map(Number);
            this._swapAiPlannedMeal(dIdx, mIdx);
          });
        });
        container.querySelectorAll('[data-aip-chk]').forEach((chk) => {
          chk.addEventListener('change', () => {
            const [dIdx, mIdx] = (chk.getAttribute('data-aip-chk') || '').split(':').map(Number);
            if (res.days[dIdx] && res.days[dIdx].meals[mIdx]) {
              res.days[dIdx].meals[mIdx].selected = chk.checked;
              this._renderContent();
            }
          });
        });
        container.querySelector('#aipReplaceChk')?.addEventListener('change', (e) => {
          this._aiPlanReplaceExisting = Boolean(e.target.checked);
        });
        container.querySelector('#aipApplyCalBtn')?.addEventListener('click', () => void this._applyAiMealPlanToCalendar());
        container.querySelector('#aipSendWalmartBtn')?.addEventListener('click', () => {
          const ar = this._aiPlanAppliedRange;
          if (!ar) return;
          void this._openMealsWalmartCartModal({
            startDate: ar.startDate,
            endDate: ar.endDate,
            label: ar.label,
          });
        });
        container.querySelector('#aipViewCalBtn')?.addEventListener('click', () => {
          this._switchTab('calendar');
        });
      }
    }
  }

  // === Mixin Descriptor Export ===

  const desc = Object.getOwnPropertyDescriptors(_MealsMixin_aiPlanner.prototype);
  delete desc.constructor;
  window.HubMealsMixins.aiPlanner = desc;
})();

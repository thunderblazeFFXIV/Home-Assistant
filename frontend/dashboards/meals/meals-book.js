/**
 * Meals Hub Submodule — Editorial Recipe Book, Faceted Filters & Open-Book Reader (meals-book.js) v9
 *
 * Mixed into UnifiedMealsHub via window.HubMealsMixins.book.
 * Owns the Recipe Book tab and recipe reader modals:
 *   - Multi-facet cookbook filtering (search, on-hand/include/exclude tools, proteins,
 *     courses, diets, cook time, favorites) with debounced search & infinite scroll
 *   - Gallery and compact Index views plus "Surprise Me" random pick & favorite toggling
 *   - Two-page Open Cookbook Reader modal (`meals-reader`) with serving scaling, Cook Mode
 *     Screen Wake Lock, step checkoffs, calendar scheduling, and shopping/Walmart handoffs
 *   - Quick Schedule modal (`meals-quick-plan`) triggered from recipe card "+ Plan" buttons
 */
(() => {
  const VER = 9;
  window.HubMealsMixins = window.HubMealsMixins || {};
  if ((window.HubMealsMixins.__ver_book || 0) >= VER && window.HubMealsMixins.book) return;
  window.HubMealsMixins.__ver_book = VER;

  const {
    MEAL_SLOTS,
    FALLBACK_TOOLS,
    FALLBACK_PROTEINS,
    FALLBACK_COURSES,
    FALLBACK_DIETS,
    AISLE_EMOJI_MAP,
  } = window.HubMealsConst || {};

  class _MealsMixin_book {
    // === Taxonomy & Filter State Helpers ===

    /** Returns live backend taxonomy entries for `key`, falling back to HubMealsConst defaults before load. */
    _getTaxonomy(key) {
      const tax = (this._taxonomies && this._taxonomies[key]) || null;
      if (Array.isArray(tax) && tax.length) return tax;
      if (key === 'tools') return FALLBACK_TOOLS || [];
      if (key === 'proteins') return FALLBACK_PROTEINS || [];
      if (key === 'courses') return FALLBACK_COURSES || [];
      if (key === 'diets') return FALLBACK_DIETS || [];
      return [];
    }

    _taxonomyMap(key) {
      const m = {};
      for (const entry of this._getTaxonomy(key)) {
        if (entry && entry.id) m[entry.id] = entry;
      }
      return m;
    }

    _activeFilterCount() {
      const f = this._filters;
      let n = 0;
      if ((f.q || '').trim()) n += 1;
      n += f.tools.size + f.excludeTools.size + f.proteins.size + f.courses.size + f.diets.size;
      if (f.onHandToolsOnly) n += 1;
      if (f.maxMinutes > 0) n += 1;
      if (f.favoritesOnly) n += 1;
      if (f.source) n += 1;
      return n;
    }

    _clearAllFilters() {
      const f = this._filters;
      f.q = '';
      f.tools.clear();
      f.excludeTools.clear();
      f.onHandToolsOnly = false;
      f.proteins.clear();
      f.courses.clear();
      f.diets.clear();
      f.maxMinutes = 0;
      f.favoritesOnly = false;
      f.source = '';
      this._page = 1;
      this._renderContent();
      void this._fetchRecipes(true);
    }

    /** Toggles a tool in either include (`tools`) or exclude (`excludeTools`) mode, keeping the two sets disjoint. */
    _toggleToolChip(toolId) {
      if (!toolId) return;
      const f = this._filters;
      if (this._toolFilterMode === 'exclude') {
        if (f.excludeTools.has(toolId)) {
          f.excludeTools.delete(toolId);
        } else {
          f.tools.delete(toolId);
          f.excludeTools.add(toolId);
        }
      } else if (f.tools.has(toolId)) {
        f.tools.delete(toolId);
      } else {
        f.excludeTools.delete(toolId);
        f.tools.add(toolId);
      }
      this._page = 1;
      void this._fetchRecipes(true);
    }

    _toggleSetFilter(setObj, val) {
      if (!val || !setObj) return;
      if (setObj.has(val)) setObj.delete(val);
      else setObj.add(val);
      this._page = 1;
      void this._fetchRecipes(true);
    }

    // === Filter Shelf & Active Chip Markup Builders ===

    /** Builds removable chip pills for all active search/facet filters plus an on-hand tools hint banner. */
    _renderActiveFilterChipsHtml() {
      const f = this._filters;
      const toolMap = this._taxonomyMap('tools');
      const protMap = this._taxonomyMap('proteins');
      const courseMap = this._taxonomyMap('courses');
      const dietMap = this._taxonomyMap('diets');
      const chips = [];

      if ((f.q || '').trim()) {
        chips.push(`<button type="button" class="rb-active-chip" data-rm-filter="q">🔍 "${this._esc(f.q.trim())}" ✕</button>`);
      }
      if (f.onHandToolsOnly) {
        const ohCnt = Number((this._onHandTools && this._onHandTools.count) || 0);
        chips.push(`<button type="button" class="rb-active-chip diet" data-rm-filter="onhand">✅ Tools We Have (${ohCnt} on hand in Mealie) ✕</button>`);
      }
      for (const tid of f.tools) {
        const t = toolMap[tid] || { emoji: '🔧', label: tid };
        chips.push(`<button type="button" class="rb-active-chip tool" data-rm-filter="tool:${this._esc(tid)}">${t.emoji} Uses ${this._esc(t.label)} ✕</button>`);
      }
      for (const tid of f.excludeTools) {
        const t = toolMap[tid] || { emoji: '🚫', label: tid };
        chips.push(`<button type="button" class="rb-active-chip exc" data-rm-filter="exctool:${this._esc(tid)}">🚫 No ${this._esc(t.label)} ✕</button>`);
      }
      for (const pid of f.proteins) {
        const p = protMap[pid] || { emoji: '🥩', label: pid };
        chips.push(`<button type="button" class="rb-active-chip prot" data-rm-filter="protein:${this._esc(pid)}">${p.emoji} ${this._esc(p.label)} ✕</button>`);
      }
      for (const cid of f.courses) {
        const c = courseMap[cid] || { emoji: '🍽️', label: cid };
        chips.push(`<button type="button" class="rb-active-chip" data-rm-filter="course:${this._esc(cid)}">${c.emoji} ${this._esc(c.label)} ✕</button>`);
      }
      for (const did of f.diets) {
        const d = dietMap[did] || { emoji: '🌿', label: did };
        chips.push(`<button type="button" class="rb-active-chip diet" data-rm-filter="diet:${this._esc(did)}">${d.emoji} ${this._esc(d.label)} ✕</button>`);
      }
      if (f.maxMinutes > 0) {
        chips.push(`<button type="button" class="rb-active-chip" data-rm-filter="time">⏱️ ≤ ${f.maxMinutes} min ✕</button>`);
      }
      if (f.favoritesOnly) {
        chips.push(`<button type="button" class="rb-active-chip fav" data-rm-filter="fav">⭐ Favorites ✕</button>`);
      }
      if (f.source) {
        chips.push(`<button type="button" class="rb-active-chip" data-rm-filter="source">🌐 ${this._esc(f.source)} ✕</button>`);
      }
      if (!chips.length) return '';
      const topMissing = (f.onHandToolsOnly && this._onHandTools && Array.isArray(this._onHandTools.top_missing))
        ? this._onHandTools.top_missing.slice(0, 6)
        : [];
      const mealieToolsUrl = this._mealieHost ? `${this._mealieHost}/household/tools` : '';
      return `
        <div class="rb-active-bar">
          ${chips.join('')}
          <button type="button" class="rb-clear-all" id="rbClearAllBtn">Clear all</button>
        </div>
        ${topMissing.length ? `
          <div class="rb-onhand-hint">
            <span>💡 Most recipes hidden by tools not marked <strong>On Hand</strong> in Mealie: ${topMissing.map((m) => `<strong>${this._esc(m.name)}</strong> (${m.recipe_count})`).join(', ')}</span>
            ${mealieToolsUrl ? `<a class="rb-onhand-link" href="${this._esc(mealieToolsUrl)}" target="_blank" rel="noopener noreferrer">Update in Mealie ↗</a>` : ''}
          </div>
        ` : ''}
      `;
    }

    /** Builds the collapsible multi-facet filter shelf (tools, meats/proteins, courses, diets & cook time). */
    _renderFilterShelfHtml() {
      const f = this._filters;
      const facets = this._facets || {};
      const toolCounts = facets.tools || {};
      const protCounts = facets.proteins || {};
      const courseCounts = facets.courses || {};
      const dietCounts = facets.diets || {};
      const tools = this._getTaxonomy('tools');
      const coreTools = tools.filter((t) => t.tier !== 'more');
      const moreTools = tools.filter((t) => t.tier === 'more');
      const visibleTools = this._showAllTools
        ? tools
        : coreTools.concat(moreTools.filter((t) => f.tools.has(t.id) || f.excludeTools.has(t.id)));
      const hiddenMoreCount = Math.max(0, tools.length - visibleTools.length);
      const ohMeta = this._onHandTools || {};
      const ohToolCnt = Number(ohMeta.count || tools.filter((t) => t.on_hand).length || 0);
      const ohRecipeCnt = Number((facets.quick && facets.quick.on_hand_tools) ?? ohMeta.matching_recipes ?? 0);
      const proteins = this._getTaxonomy('proteins');
      const courses = this._getTaxonomy('courses');
      const diets = this._getTaxonomy('diets');

      return `
        <div class="rb-filter-shelf ${this._filtersExpanded ? 'open' : ''}">
          <div class="rb-filter-group">
            <div class="rb-filter-head">
              <span class="rb-filter-title">🍳 Kitchen Tools Needed</span>
              <div class="rb-filter-actions">
                <button
                  type="button"
                  class="rb-onhand-btn ${f.onHandToolsOnly ? 'on' : ''}"
                  id="rbOnHandToolsBtn"
                  title="${ohToolCnt > 0 ? `Auto-filter to recipes using only the ${ohToolCnt} tools marked On Hand in Mealie` : 'Mark tools as On Hand in Mealie to auto-filter recipes you can make'}"
                >
                  <span>✅</span>
                  <span>Tools We Have</span>
                  ${ohToolCnt > 0 ? `<span class="rb-fchip-cnt">${ohRecipeCnt > 0 ? ohRecipeCnt : ohToolCnt}</span>` : ''}
                </button>
                <div class="rb-tool-mode-seg" role="group" aria-label="Tool filter mode">
                  <button type="button" class="rb-seg-btn ${this._toolFilterMode === 'use' ? 'on' : ''}" data-tool-mode="use" title="Show recipes that use selected tool">Uses</button>
                  <button type="button" class="rb-seg-btn ${this._toolFilterMode === 'exclude' ? 'on exc' : ''}" data-tool-mode="exclude" title="Exclude recipes that require selected tool (e.g. No Oven)">Without</button>
                </div>
              </div>
            </div>
            <div class="rb-chip-wrap">
              ${visibleTools.map((t) => {
                const cnt = Number(toolCounts[t.id] || 0);
                const isUse = f.tools.has(t.id);
                const isExc = f.excludeTools.has(t.id);
                const cls = isUse ? 'on tool' : (isExc ? 'on exc' : '');
                return `
                  <button type="button" class="rb-fchip ${cls} ${cnt === 0 && !isUse && !isExc ? 'zero' : ''}" data-tool-id="${this._esc(t.id)}" title="${t.on_hand ? 'On hand in Mealie' : 'Not marked on hand in Mealie'}">
                    ${t.on_hand ? '<span class="rb-oh-dot"></span>' : ''}
                    <span>${t.emoji}</span>
                    <span>${this._esc(t.label)}</span>
                    ${cnt > 0 ? `<span class="rb-fchip-cnt">${cnt}</span>` : ''}
                  </button>
                `;
              }).join('')}
              ${moreTools.length > 0 ? `
                <button type="button" class="rb-fchip more-toggle" id="rbToggleMoreToolsBtn" title="Toggle all cookware, bakeware &amp; utensils synced from Mealie">
                  <span>${this._showAllTools ? '▲' : '＋'}</span>
                  <span>${this._showAllTools ? 'Show Fewer Tools' : `${hiddenMoreCount} More Mealie Tools`}</span>
                </button>
              ` : ''}
            </div>
          </div>

          <div class="rb-filter-group">
            <div class="rb-filter-head">
              <span class="rb-filter-title">🥩 Meat &amp; Protein</span>
            </div>
            <div class="rb-chip-wrap">
              ${proteins.map((p) => {
                const cnt = Number(protCounts[p.id] || 0);
                const on = f.proteins.has(p.id);
                return `
                  <button type="button" class="rb-fchip ${on ? 'on prot' : ''} ${cnt === 0 && !on ? 'zero' : ''}" data-protein-id="${this._esc(p.id)}">
                    <span>${p.emoji}</span>
                    <span>${this._esc(p.label)}</span>
                    ${cnt > 0 ? `<span class="rb-fchip-cnt">${cnt}</span>` : ''}
                  </button>
                `;
              }).join('')}
            </div>
          </div>

          <div class="rb-filter-grid-2">
            <div class="rb-filter-group">
              <div class="rb-filter-head">
                <span class="rb-filter-title">🍽️ Course &amp; Dish Type</span>
              </div>
              <div class="rb-chip-wrap">
                ${courses.map((c) => {
                  const cnt = Number(courseCounts[c.id] || 0);
                  const on = f.courses.has(c.id);
                  return `
                    <button type="button" class="rb-fchip ${on ? 'on' : ''} ${cnt === 0 && !on ? 'zero' : ''}" data-course-id="${this._esc(c.id)}">
                      <span>${c.emoji}</span>
                      <span>${this._esc(c.label)}</span>
                      ${cnt > 0 ? `<span class="rb-fchip-cnt">${cnt}</span>` : ''}
                    </button>
                  `;
                }).join('')}
              </div>
            </div>

            <div class="rb-filter-group">
              <div class="rb-filter-head">
                <span class="rb-filter-title">🌿 Diet, Time &amp; Quick Picks</span>
              </div>
              <div class="rb-chip-wrap">
                <button type="button" class="rb-fchip ${f.favoritesOnly ? 'on fav' : ''}" id="rbFavFilterBtn">
                  <span>⭐</span><span>Favorites</span>
                </button>
                ${[20, 30, 60].map((mins) => `
                  <button type="button" class="rb-fchip ${f.maxMinutes === mins ? 'on' : ''}" data-max-mins="${mins}">
                    <span>⏱️</span><span>≤ ${mins}m</span>
                  </button>
                `).join('')}
                ${diets.map((d) => {
                  const cnt = Number(dietCounts[d.id] || 0);
                  const on = f.diets.has(d.id);
                  return `
                    <button type="button" class="rb-fchip ${on ? 'on diet' : ''} ${cnt === 0 && !on ? 'zero' : ''}" data-diet-id="${this._esc(d.id)}">
                      <span>${d.emoji}</span>
                      <span>${this._esc(d.label)}</span>
                      ${cnt > 0 ? `<span class="rb-fchip-cnt">${cnt}</span>` : ''}
                    </button>
                  `;
                }).join('')}
              </div>
            </div>
          </div>
        </div>
      `;
    }

    // === Recipe Book Tab Rendering & Infinite-Scroll Cards ===

    /** Mounts the persistent search/sort/view shell once, then refreshes dynamic filter and card slots. */
    _renderRecipeBookTab(container) {
      const f = this._filters;

      // Mount the persistent search shell once so typing in #rbSearchInput never loses focus on iOS/desktop
      if (!container.querySelector('[data-rb-shell="1"]')) {
        container.innerHTML = `
          <section class="rb-search-panel" data-rb-shell="1">
            <div class="rb-search-top">
              <div class="rb-search-input-wrap">
                <span class="rb-search-ico">🔍</span>
                <input
                  type="search"
                  class="rb-search-input"
                  id="rbSearchInput"
                  value="${this._esc(f.q)}"
                  placeholder="Search recipes, ingredients (e.g. avocado, salmon, squash), tools, or tags..."
                  autocomplete="off"
                >
                <button type="button" class="rb-search-clear" id="rbSearchClearBtn" title="Clear search" style="${f.q ? '' : 'display:none;'}">✕</button>
              </div>

              <div class="rb-search-controls">
                <button type="button" class="rb-ctrl-btn ${this._filtersExpanded ? 'active' : ''}" id="rbToggleFiltersBtn">
                  🎛️ Filters
                </button>
                <select class="rb-sort-select" id="rbSortSelect" aria-label="Sort recipes">
                  <option value="name" ${this._sort === 'name' ? 'selected' : ''}>Sort: A – Z</option>
                  <option value="quickest" ${this._sort === 'quickest' ? 'selected' : ''}>Sort: ⚡ Quickest</option>
                  <option value="newest" ${this._sort === 'newest' ? 'selected' : ''}>Sort: ✨ Newest</option>
                  <option value="favorites" ${this._sort === 'favorites' ? 'selected' : ''}>Sort: ⭐ Favorites First</option>
                </select>
                <div class="rb-view-seg" role="group" aria-label="View mode">
                  <button type="button" class="rb-view-btn ${this._viewMode === 'gallery' ? 'on' : ''}" data-view-mode="gallery" title="Cookbook Gallery">📖</button>
                  <button type="button" class="rb-view-btn ${this._viewMode === 'index' ? 'on' : ''}" data-view-mode="index" title="Compact Index">📚</button>
                </div>
              </div>
            </div>

            <div id="rbFilterShelfMount"></div>
            <div id="rbActiveChipsMount"></div>
          </section>

          <div id="rbResultsBarMount"></div>
          <div id="rbCardsSlot"></div>
        `;

        // Bind persistent shell controls once
        const searchIn = container.querySelector('#rbSearchInput');
        const clearBtn = container.querySelector('#rbSearchClearBtn');
        if (searchIn) {
          searchIn.addEventListener('input', () => {
            this._filters.q = searchIn.value;
            if (clearBtn) clearBtn.style.display = searchIn.value ? '' : 'none';
            if (this._searchTimer) clearTimeout(this._searchTimer);
            this._searchTimer = setTimeout(() => {
              this._page = 1;
              void this._fetchRecipes(true);
            }, 220);
          });
        }
        clearBtn?.addEventListener('click', () => {
          this._filters.q = '';
          if (searchIn) searchIn.value = '';
          if (clearBtn) clearBtn.style.display = 'none';
          if (this._searchTimer) { clearTimeout(this._searchTimer); this._searchTimer = null; }
          this._page = 1;
          void this._fetchRecipes(true);
          if (searchIn) searchIn.focus();
        });

        container.querySelector('#rbToggleFiltersBtn')?.addEventListener('click', () => {
          this._filtersExpanded = !this._filtersExpanded;
          try { window.sessionStorage.setItem('hub_meals_filters_open', this._filtersExpanded ? '1' : '0'); } catch (_) {}
          const shelf = container.querySelector('.rb-filter-shelf');
          const btn = container.querySelector('#rbToggleFiltersBtn');
          if (shelf) shelf.classList.toggle('open', this._filtersExpanded);
          if (btn) btn.classList.toggle('active', this._filtersExpanded);
        });

        container.querySelector('#rbSortSelect')?.addEventListener('change', (e) => {
          this._sort = e.target.value || 'name';
          this._page = 1;
          void this._fetchRecipes(true);
        });

        container.querySelectorAll('[data-view-mode]').forEach((b) => {
          b.addEventListener('click', () => {
            const vm = b.getAttribute('data-view-mode');
            if (!vm || vm === this._viewMode) return;
            this._viewMode = vm;
            try { window.sessionStorage.setItem('hub_meals_view', vm); } catch (_) {}
            this._renderRecipeCardsOnly(
              container,
              this._taxonomyMap('tools'),
              this._taxonomyMap('proteins'),
              Boolean(this._hasMoreRecipes)
            );
            container.querySelectorAll('[data-view-mode]').forEach((x) => {
              x.classList.toggle('on', x.getAttribute('data-view-mode') === vm);
            });
          });
        });
      }

      this._updateRecipeBookDynamic(container);
    }

    /** Re-renders dynamic filter facets, active chips, results count bar, and recipe cards without replacing the search input. */
    _updateRecipeBookDynamic(container) {
      const f = this._filters;
      const activeCount = this._activeFilterCount();
      const toolMap = this._taxonomyMap('tools');
      const protMap = this._taxonomyMap('proteins');

      const totalMatched = Number(this._recipesTotal || 0);
      const libTotal = Number(this._libraryTotal || totalMatched);
      const hasMore = Boolean(this._hasMoreRecipes);

      // Keep search box value in sync ONLY when not actively focused (e.g. Clear All or chip removal)
      const searchIn = container.querySelector('#rbSearchInput');
      const activeEl = this.shadowRoot && this.shadowRoot.activeElement;
      if (searchIn && activeEl !== searchIn && searchIn.value !== (f.q || '')) {
        searchIn.value = f.q || '';
      }
      const clearBtn = container.querySelector('#rbSearchClearBtn');
      if (clearBtn) clearBtn.style.display = f.q ? '' : 'none';

      const toggleBtn = container.querySelector('#rbToggleFiltersBtn');
      if (toggleBtn) {
        toggleBtn.classList.toggle('active', Boolean(this._filtersExpanded));
        toggleBtn.innerHTML = `🎛️ Filters${activeCount > 0 ? `<span class="rb-pill-cnt">${activeCount}</span>` : ''}`;
      }
      const sortSel = container.querySelector('#rbSortSelect');
      if (sortSel && sortSel.value !== this._sort) sortSel.value = this._sort || 'name';
      container.querySelectorAll('[data-view-mode]').forEach((x) => {
        x.classList.toggle('on', x.getAttribute('data-view-mode') === this._viewMode);
      });

      // Dynamic Filter Shelf
      const shelfMount = container.querySelector('#rbFilterShelfMount');
      if (shelfMount) {
        shelfMount.innerHTML = this._renderFilterShelfHtml();
        shelfMount.querySelectorAll('[data-tool-mode]').forEach((b) => {
          b.addEventListener('click', () => {
            const m = b.getAttribute('data-tool-mode');
            if (!m || m === this._toolFilterMode) return;
            this._toolFilterMode = m;
            shelfMount.querySelectorAll('[data-tool-mode]').forEach((x) => {
              const xm = x.getAttribute('data-tool-mode');
              x.classList.toggle('on', xm === m);
              x.classList.toggle('exc', xm === m && m === 'exclude');
            });
          });
        });
        shelfMount.querySelector('#rbOnHandToolsBtn')?.addEventListener('click', () => {
          const ohCnt = Number((this._onHandTools && this._onHandTools.count) || 0);
          if (!this._filters.onHandToolsOnly && ohCnt === 0) {
            this._toast('Mark your kitchen tools as "On Hand" in Mealie first to auto-filter recipes.', 'warn', 4200);
            return;
          }
          this._filters.onHandToolsOnly = !this._filters.onHandToolsOnly;
          this._page = 1;
          void this._fetchRecipes(true);
        });
        shelfMount.querySelectorAll('[data-tool-id]').forEach((b) => {
          b.addEventListener('click', () => this._toggleToolChip(b.getAttribute('data-tool-id')));
        });
        shelfMount.querySelector('#rbToggleMoreToolsBtn')?.addEventListener('click', () => {
          this._showAllTools = !this._showAllTools;
          this._updateRecipeBookDynamic(container);
        });
        shelfMount.querySelectorAll('[data-protein-id]').forEach((b) => {
          b.addEventListener('click', () => this._toggleSetFilter(this._filters.proteins, b.getAttribute('data-protein-id')));
        });
        shelfMount.querySelectorAll('[data-course-id]').forEach((b) => {
          b.addEventListener('click', () => this._toggleSetFilter(this._filters.courses, b.getAttribute('data-course-id')));
        });
        shelfMount.querySelectorAll('[data-diet-id]').forEach((b) => {
          b.addEventListener('click', () => this._toggleSetFilter(this._filters.diets, b.getAttribute('data-diet-id')));
        });
        shelfMount.querySelectorAll('[data-max-mins]').forEach((b) => {
          b.addEventListener('click', () => {
            const mins = Number(b.getAttribute('data-max-mins') || 0);
            this._filters.maxMinutes = this._filters.maxMinutes === mins ? 0 : mins;
            this._page = 1;
            void this._fetchRecipes(true);
          });
        });
        shelfMount.querySelector('#rbFavFilterBtn')?.addEventListener('click', () => {
          this._filters.favoritesOnly = !this._filters.favoritesOnly;
          this._page = 1;
          void this._fetchRecipes(true);
        });
      }

      // Dynamic Active Filter Chips
      const chipsMount = container.querySelector('#rbActiveChipsMount');
      if (chipsMount) {
        chipsMount.innerHTML = this._renderActiveFilterChipsHtml();
        chipsMount.querySelectorAll('[data-rm-filter]').forEach((b) => {
          b.addEventListener('click', () => {
            const spec = b.getAttribute('data-rm-filter') || '';
            if (spec === 'q') {
              this._filters.q = '';
              if (searchIn) searchIn.value = '';
              if (clearBtn) clearBtn.style.display = 'none';
            }
            else if (spec === 'time') this._filters.maxMinutes = 0;
            else if (spec === 'fav') this._filters.favoritesOnly = false;
            else if (spec === 'source') this._filters.source = '';
            else if (spec === 'onhand') this._filters.onHandToolsOnly = false;
            else if (spec.startsWith('tool:')) this._filters.tools.delete(spec.slice(5));
            else if (spec.startsWith('exctool:')) this._filters.excludeTools.delete(spec.slice(8));
            else if (spec.startsWith('protein:')) this._filters.proteins.delete(spec.slice(8));
            else if (spec.startsWith('course:')) this._filters.courses.delete(spec.slice(7));
            else if (spec.startsWith('diet:')) this._filters.diets.delete(spec.slice(5));
            this._page = 1;
            void this._fetchRecipes(true);
          });
        });
        chipsMount.querySelector('#rbClearAllBtn')?.addEventListener('click', () => this._clearAllFilters());
      }

      // Dynamic Results Bar
      const resMount = container.querySelector('#rbResultsBarMount');
      if (resMount) {
        resMount.innerHTML = `
          <div class="rb-results-bar">
            <div class="rb-results-meta">
              <span class="rb-results-count">
                Showing <strong>${this._recipes.length}</strong> of <strong>${totalMatched}</strong>
                ${totalMatched !== libTotal ? `matching recipes (${libTotal} in cookbook)` : `recipe${totalMatched === 1 ? '' : 's'}`}
              </span>
              ${this._indexing ? `<span class="rb-indexing-pill">⏳ Indexing tools &amp; meats (${this._indexerProcessed}/${this._indexerTotal})…</span>` : ''}
            </div>
            <div style="display:flex;gap:7px;align-items:center;flex-wrap:wrap;">
              ${this._recipes.length > 0 ? `<button type="button" class="rb-mini-btn" id="rbSurpriseBtn">🎲 Surprise Me</button>` : ''}
              <button type="button" class="rb-mini-btn" id="rbRefreshRecipesBtn" ${this._recipesLoading ? 'disabled' : ''}>${this._recipesLoading ? '⏳' : '↻ Sync'}</button>
            </div>
          </div>
        `;
        resMount.querySelector('#rbSurpriseBtn')?.addEventListener('click', () => this._openSurpriseRecipe());
        resMount.querySelector('#rbRefreshRecipesBtn')?.addEventListener('click', () => {
          void this._fetchRecipes(true, { force: true });
        });
      }

      this._renderRecipeCardsOnly(container, toolMap, protMap, hasMore);
    }

    /** Renders either Gallery cards or compact Index rows and attaches an IntersectionObserver for infinite pagination. */
    _renderRecipeCardsOnly(container, toolMap, protMap, hasMore) {
      const slot = container.querySelector('#rbCardsSlot');
      if (!slot) return;
      if (this._loadMoreObserver) {
        try { this._loadMoreObserver.disconnect(); } catch (_) {}
        this._loadMoreObserver = null;
      }

      if (this._recipesLoading && !this._recipes.length) {
        slot.innerHTML = `<div class="rb-empty-box"><span class="hub-spinner"></span><div style="margin-top:10px;">Opening your Recipe Book…</div></div>`;
        return;
      }
      if (this._recipesError) {
        slot.innerHTML = `
          <div class="rb-empty-box err">
            <div style="font-weight:900;color:#fecaca;">⚠️ ${this._esc(this._recipesError)}</div>
            <button type="button" class="hub-btn sm" id="rbRetryBtn" style="margin-top:10px;">↻ Retry</button>
          </div>
        `;
        slot.querySelector('#rbRetryBtn')?.addEventListener('click', () => void this._fetchRecipes(true, { force: true }));
        return;
      }
      if (!this._recipes.length) {
        const hasFilters = this._activeFilterCount() > 0;
        slot.innerHTML = `
          <div class="rb-empty-box">
            <div style="font-size:38px;margin-bottom:6px;">📖</div>
            <div style="font-family:Georgia,serif;font-size:20px;font-weight:700;color:#fef3c7;">
              ${hasFilters ? 'No recipes match those filters' : 'Your Recipe Book is Ready'}
            </div>
            <div style="font-size:13px;color:#cbd5e1;max-width:460px;margin:6px auto 14px;">
              ${hasFilters
                ? 'Try clearing a tool, meat, or search filter to explore more pages of your cookbook.'
                : 'Import all ~798 Gluten-Free recipes from Downshiftology in one click, paste any URL, or craft a recipe with AI Chef.'}
            </div>
            <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">
              ${hasFilters
                ? `<button type="button" class="hub-btn primary" id="rbEmptyClearBtn">Clear Filters</button>`
                : `<button type="button" class="hub-btn gold" id="rbEmptyImportBtn">🌿 Import Downshiftology</button>
                   <button type="button" class="hub-btn" id="rbEmptyAiBtn">✨ Try AI Chef</button>`}
            </div>
          </div>
        `;
        slot.querySelector('#rbEmptyClearBtn')?.addEventListener('click', () => this._clearAllFilters());
        slot.querySelector('#rbEmptyImportBtn')?.addEventListener('click', () => this._openImportModal());
        slot.querySelector('#rbEmptyAiBtn')?.addEventListener('click', () => this._switchTab('ai'));
        return;
      }

      if (this._viewMode === 'index') {
        slot.innerHTML = `
          <div class="rb-index-list">
            ${this._recipes.map((r) => {
              const img = this._recipeImageUrl(r);
              const isGf = Array.isArray(r.diets) && r.diets.includes('gluten_free');
              const timeLbl = r.totalTime || (r.total_minutes ? `${r.total_minutes} min` : '');
              const prots = (r.proteins || []).slice(0, 2).map((pid) => protMap[pid]).filter(Boolean);
              const tools = (r.tools || []).slice(0, 3).map((tid) => toolMap[tid]).filter(Boolean);
              return `
                <div class="rb-index-row" data-open-recipe="${this._esc(r.slug)}">
                  <div class="rb-idx-thumb">
                    ${img
                      ? `<img src="${this._esc(img)}" alt="" loading="lazy" onerror="this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.style.display='flex';"><span class="rb-thumb-fb" style="display:none;">🍲</span>`
                      : `<span class="rb-thumb-fb">🍲</span>`}
                  </div>
                  <div class="rb-idx-main">
                    <div class="rb-idx-title">${this._esc(r.name)}</div>
                    <div class="rb-idx-meta">
                      ${isGf ? `<span class="rb-badge-gf">🌾 GF</span>` : ''}
                      ${timeLbl ? `<span>⏱️ ${this._esc(timeLbl)}</span>` : ''}
                      ${r.recipeServings ? `<span>🍽️ ${this._esc(String(r.recipeServings))}</span>` : ''}
                      ${prots.map((p) => `<span class="rb-mini-tag prot">${p.emoji} ${this._esc(p.label)}</span>`).join('')}
                      ${tools.map((t) => `<span class="rb-mini-tag tool">${t.emoji} ${this._esc(t.label)}</span>`).join('')}
                    </div>
                  </div>
                  <div class="rb-idx-actions">
                    <button type="button" class="rb-icon-btn ${r.is_favorite ? 'fav-on' : ''}" data-fav-id="${this._esc(r.id)}" data-fav-slug="${this._esc(r.slug)}" title="Favorite">${r.is_favorite ? '★' : '☆'}</button>
                    <button type="button" class="rb-mini-btn" data-quick-plan="${this._esc(r.id)}" data-quick-name="${this._esc(r.name)}" title="Schedule on Meal Calendar">+ Plan</button>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
          ${hasMore ? `<div class="rb-load-more-wrap"><button type="button" class="hub-btn" id="rbLoadMoreBtn" ${this._recipesLoading ? 'disabled' : ''}>${this._recipesLoading ? '⏳ Loading…' : `📖 Turn Page · Load More (${this._recipes.length} of ${this._recipesTotal})`}</button></div>` : ''}
        `;
      } else {
        slot.innerHTML = `
          <div class="rb-gallery-grid">
            ${this._recipes.map((r) => {
              const img = this._recipeImageUrl(r);
              const isGf = Array.isArray(r.diets) && r.diets.includes('gluten_free');
              const timeLbl = r.totalTime || (r.total_minutes ? `${r.total_minutes} min` : '');
              const prots = (r.proteins || []).slice(0, 2).map((pid) => protMap[pid]).filter(Boolean);
              const tools = (r.tools || []).slice(0, 3).map((tid) => toolMap[tid]).filter(Boolean);
              return `
                <article class="rb-book-card" data-open-recipe="${this._esc(r.slug)}">
                  <div class="rb-card-media">
                    ${img
                      ? `<img class="rb-card-img" src="${this._esc(img)}" alt="" loading="lazy" onerror="this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.style.display='flex';"><div class="rb-card-fb" style="display:none;">🍲</div>`
                      : `<div class="rb-card-fb">🍲</div>`}
                    <div class="rb-card-media-grad"></div>
                    <div class="rb-card-top-badges">
                      ${isGf ? `<span class="rb-ribbon-gf">🌾 Gluten-Free</span>` : '<span></span>'}
                      <button type="button" class="rb-star-btn ${r.is_favorite ? 'on' : ''}" data-fav-id="${this._esc(r.id)}" data-fav-slug="${this._esc(r.slug)}" title="Toggle Favorite">${r.is_favorite ? '★' : '☆'}</button>
                    </div>
                    <div class="rb-card-media-meta">
                      ${timeLbl ? `<span class="rb-media-pill">⏱️ ${this._esc(timeLbl)}</span>` : ''}
                      ${r.recipeServings ? `<span class="rb-media-pill">🍽️ ${this._esc(String(r.recipeServings))}</span>` : ''}
                      ${r.source_name ? `<span class="rb-media-pill src">${this._esc(r.source_name)}</span>` : ''}
                    </div>
                  </div>
                  <div class="rb-card-body">
                    <h3 class="rb-card-title">${this._esc(r.name)}</h3>
                    ${r.description ? `<p class="rb-card-desc">${this._esc(r.description)}</p>` : ''}
                    <div class="rb-card-tags">
                      ${prots.map((p) => `<span class="rb-mini-tag prot">${p.emoji} ${this._esc(p.label)}</span>`).join('')}
                      ${tools.map((t) => `<span class="rb-mini-tag tool">${t.emoji} ${this._esc(t.label)}</span>`).join('')}
                      ${Number(r.walmart_matched) > 0 ? `<span class="rb-mini-tag wm">🔵 ${r.walmart_matched}/${r.walmart_total} WM</span>` : ''}
                    </div>
                  </div>
                  <div class="rb-card-foot">
                    <span class="rb-read-cue">📖 Read Recipe →</span>
                    <button type="button" class="rb-mini-btn" data-quick-plan="${this._esc(r.id)}" data-quick-name="${this._esc(r.name)}">+ 📅 Plan</button>
                  </div>
                </article>
              `;
            }).join('')}
          </div>
          ${hasMore ? `<div class="rb-load-more-wrap"><button type="button" class="hub-btn" id="rbLoadMoreBtn" ${this._recipesLoading ? 'disabled' : ''}>${this._recipesLoading ? '⏳ Loading…' : `📖 Turn Page · Load More (${this._recipes.length} of ${this._recipesTotal})`}</button></div>` : ''}
        `;
      }

      // Bind card clicks (open reader), star toggle, quick plan, and load more
      slot.querySelectorAll('[data-open-recipe]').forEach((el) => {
        el.addEventListener('click', (e) => {
          if (e.target && e.target.closest && (e.target.closest('[data-fav-id]') || e.target.closest('[data-quick-plan]'))) {
            return;
          }
          const slug = el.getAttribute('data-open-recipe');
          if (slug) void this._openRecipeReader(slug);
        });
      });
      slot.querySelectorAll('[data-fav-id]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          void this._toggleRecipeFavorite(btn.getAttribute('data-fav-id'), btn.getAttribute('data-fav-slug'));
        });
      });
      slot.querySelectorAll('[data-quick-plan]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          this._openQuickPlanModal(btn.getAttribute('data-quick-plan'), btn.getAttribute('data-quick-name'));
        });
      });
      slot.querySelector('#rbLoadMoreBtn')?.addEventListener('click', () => {
        if (this._recipesLoading || !this._hasMoreRecipes) return;
        this._page += 1;
        void this._fetchRecipes(false);
      });

      // Infinite scroll: pre-fetch the next page 480px before the sentinel enters view, disconnecting immediately to prevent duplicate loads
      const loadMoreWrap = slot.querySelector('.rb-load-more-wrap');
      if (hasMore && loadMoreWrap && typeof IntersectionObserver === 'function') {
        this._loadMoreObserver = new IntersectionObserver(
          (entries) => {
            if (!entries || !entries.some((e) => e.isIntersecting)) return;
            if (this._recipesLoading || !this._hasMoreRecipes || this._tab !== 'book') return;
            if (this._loadMoreObserver) {
              try { this._loadMoreObserver.disconnect(); } catch (_) {}
              this._loadMoreObserver = null;
            }
            this._page += 1;
            void this._fetchRecipes(false);
          },
          { root: null, rootMargin: '480px 0px', threshold: 0 }
        );
        this._loadMoreObserver.observe(loadMoreWrap);
      }
    }

    // === Surprise Pick & Favorite Toggling ===

    /** Opens a random recipe from the currently filtered cookbook result set. */
    _openSurpriseRecipe() {
      if (!this._recipes.length) return;
      const pick = this._recipes[Math.floor(Math.random() * this._recipes.length)];
      if (pick && pick.slug) {
        this._toast(`🎲 Tonight's pick: ${pick.name}`, 'info', 2500);
        void this._openRecipeReader(pick.slug);
      }
    }

    /** Persists a favorite toggle to Mealie and syncs the star state across the grid, header, and open reader modal. */
    async _toggleRecipeFavorite(id, slug) {
      try {
        const res = await this._apiCmd('toggle_favorite', { id: id || '', slug: slug || '' });
        const isFav = Boolean(res.is_favorite);
        for (const r of this._recipes) {
          if ((id && r.id === id) || (slug && r.slug === slug)) {
            r.is_favorite = isFav;
          }
        }
        if (this._readerDraft && this._readerDraft.recipe) {
          const rr = this._readerDraft.recipe;
          if ((id && rr.id === id) || (slug && rr.slug === slug)) {
            rr.is_favorite = isFav;
            this._renderRecipeReaderModal();
          }
        }
        if (this._status) this._status.favorites_count = Number(res.favorites_count || 0);
        this._renderHeader();
        const tabSlot = this.shadowRoot && this.shadowRoot.getElementById('mealsMainSlot');
        if (tabSlot && this._tab === 'book') {
          this._renderRecipeCardsOnly(tabSlot, this._taxonomyMap('tools'), this._taxonomyMap('proteins'), this._hasMoreRecipes);
        }
        this._toast(isFav ? '⭐ Saved to Favorites' : 'Removed from Favorites', 'success', 2000);
      } catch (err) {
        this._toast(`⚠️ ${err.message || 'Could not update favorite'}`, 'error');
      }
    }

    // === Two-Page Open Cookbook Reader Modal & Cook Mode Wake Lock ===

    /** Fetches full recipe detail from Mealie and opens the two-page reader modal with ingredient selection state. */
    async _openRecipeReader(slug) {
      if (!window.HubModal || !slug) return;
      this._readerDraft = {
        slug,
        loading: true,
        error: '',
        recipe: null,
        scale: 1,
        ingredients: [],
        doneSteps: new Set(),
        planDate: this._todayLocalYmd(),
        planSlot: 'dinner',
        planBusy: false,
        addBusy: false,
        wakeLockActive: false,
      };
      this._renderRecipeReaderModal();
      try {
        const res = await this._apiCmd('recipe_detail', { slug });
        if (!this._readerDraft || this._readerDraft.slug !== slug) return;
        const rec = res.recipe || res;
        this._readerDraft.recipe = rec;
        this._readerDraft.loading = false;
        this._readerDraft.ingredients = (Array.isArray(rec.ingredients) ? rec.ingredients : []).map((ing) => ({
          ...ing,
          selected: !Boolean(ing.already_on_list),
        }));
        if (res.host) this._mealieHost = this._stripTrailingSlashes(res.host);
      } catch (err) {
        if (this._readerDraft) {
          this._readerDraft.loading = false;
          this._readerDraft.error = err.message || 'Could not load recipe';
        }
      } finally {
        if (this._readerDraft) this._renderRecipeReaderModal();
      }
    }

    /** Toggles the Screen Wake Lock API for hands-free cooking, syncing UI state if the browser revokes the lock. */
    async _toggleCookWakeLock() {
      const d = this._readerDraft;
      if (!d) return;
      if (this._wakeLockSentinel) {
        try { await this._wakeLockSentinel.release(); } catch (_) {}
        this._wakeLockSentinel = null;
        d.wakeLockActive = false;
        this._renderRecipeReaderModal();
        this._toast('Screen sleep restored', 'info', 2000);
        return;
      }
      if (!navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') {
        this._toast('Keep-awake is not supported in this browser', 'warn', 2600);
        return;
      }
      try {
        this._wakeLockSentinel = await navigator.wakeLock.request('screen');
        d.wakeLockActive = true;
        this._wakeLockSentinel.addEventListener('release', () => {
          this._wakeLockSentinel = null;
          if (this._readerDraft) {
            this._readerDraft.wakeLockActive = false;
            this._renderRecipeReaderModal();
          }
        });
        this._renderRecipeReaderModal();
        this._toast('☀️ Cook Mode: Screen will stay awake', 'success', 2500);
      } catch (_) {
        this._toast('Could not lock screen awake', 'warn', 2500);
      }
    }

    _releaseCookWakeLock() {
      const sentinel = this._wakeLockSentinel;
      this._wakeLockSentinel = null;
      if (sentinel && typeof sentinel.release === 'function') {
        Promise.resolve().then(() => sentinel.release()).catch(() => {});
      }
    }

    /** Renders the open-book spread modal, preserving scroll position across ingredient/step toggles. */
    _renderRecipeReaderModal() {
      if (!window.HubModal) return;
      if (!this._readerDraft) {
        this._releaseCookWakeLock();
        window.HubModal.closePortal('meals-reader', true);
        return;
      }
      const d = this._readerDraft;
      const r = d.recipe;
      const portal = window.HubModal.getPortal('meals-reader', {
        title: r ? `📖 ${r.name}` : '📖 Opening Recipe…',
        maxWidth: '1060px',
        flush: false,
        extraCss: this._getModalExtraCss(),
        onClose: () => {
          this._releaseCookWakeLock();
          this._readerDraft = null;
        },
      });
      portal.open();
      const body = portal.bodyEl;
      const prevScroll = body.scrollTop || 0;

      if (d.loading) {
        body.innerHTML = `<div class="hub-empty"><span class="hub-spinner"></span><div style="margin-top:10px;">Opening recipe pages…</div></div>`;
        return;
      }
      if (d.error || !r) {
        body.innerHTML = `<div class="hub-empty" style="color:#fecaca;">⚠️ ${this._esc(d.error || 'Recipe unavailable')}</div>`;
        return;
      }

      const toolMap = this._taxonomyMap('tools');
      const protMap = this._taxonomyMap('proteins');
      const dietMap = this._taxonomyMap('diets');
      const img = this._recipeImageUrl(r);
      const baseServ = Number(r.recipeServings || 0);
      const scaledServ = baseServ > 0 ? this._formatScaledQty(baseServ * d.scale) : '';
      const selCount = d.ingredients.filter((i) => i.selected).length;
      const instList = Array.isArray(r.instructions) ? r.instructions : [];
      const mealieRecUrl = (this._mealieHost && r.slug) ? `${this._mealieHost}/g/home/r/${encodeURIComponent(r.slug)}` : '';
      const canWakeLock = Boolean(typeof navigator !== 'undefined' && navigator.wakeLock);

      body.innerHTML = `
        <div class="bk-spread">
          <!-- LEFT PAGE: Photo, Metadata, Tools/Meat, Servings Scaler, Ingredients & Schedule -->
          <div class="bk-page bk-page-left">
            <div class="bk-hero">
              ${img ? `<img class="bk-hero-img" src="${this._esc(img)}" alt="" onerror="this.style.display='none';">` : ''}
              <div class="bk-hero-head">
                <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:10px;">
                  <h2 class="bk-title">${this._esc(r.name)}</h2>
                  <button type="button" class="bk-fav-btn ${r.is_favorite ? 'on' : ''}" id="bkFavBtn" title="Favorite">${r.is_favorite ? '★ Saved' : '☆ Favorite'}</button>
                </div>
                ${r.description ? `<p class="bk-desc">${this._esc(r.description)}</p>` : ''}
                <div class="bk-meta-pills">
                  ${r.prepTime ? `<span class="bk-mpill">Prep ${this._esc(r.prepTime)}</span>` : ''}
                  ${r.cookTime ? `<span class="bk-mpill">Cook ${this._esc(r.cookTime)}</span>` : ''}
                  ${r.totalTime ? `<span class="bk-mpill time">⏱️ ${this._esc(r.totalTime)}</span>` : ''}
                  ${scaledServ ? `<span class="bk-mpill">🍽️ ${this._esc(scaledServ)} servings</span>` : ''}
                </div>
                <div class="bk-badge-strip">
                  ${(r.diets || []).map((did) => {
                    const m = dietMap[did];
                    return m ? `<span class="bk-tag diet">${m.emoji} ${this._esc(m.label)}</span>` : '';
                  }).join('')}
                  ${(r.proteins || []).map((pid) => {
                    const m = protMap[pid];
                    return m ? `<span class="bk-tag prot">${m.emoji} ${this._esc(m.label)}</span>` : '';
                  }).join('')}
                  ${(r.tools || []).map((tid) => {
                    const m = toolMap[tid];
                    return m ? `<span class="bk-tag tool">${m.emoji} ${this._esc(m.label)}</span>` : '';
                  }).join('')}
                </div>
                ${Array.isArray(r.mealie_tools) && r.mealie_tools.length ? `
                  <div class="bk-box" style="padding:8px 10px;gap:6px;margin-top:4px;">
                    <span class="bk-box-title">🍳 Tools &amp; Equipment (${r.mealie_tools.length})</span>
                    <div class="bk-badge-strip">
                      ${r.mealie_tools.map((tn) => `<span class="bk-tag subtle">${this._esc(tn)}</span>`).join('')}
                    </div>
                  </div>
                ` : ''}
                <div class="bk-ext-links">
                  ${r.orgURL ? `<a class="hub-btn xs ghost" href="${this._esc(r.orgURL)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;">🌐 ${this._esc(r.source_name || 'Original Recipe')} ↗</a>` : ''}
                  ${mealieRecUrl ? `<a class="hub-btn xs ghost" href="${this._esc(mealieRecUrl)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;">Open in Mealie ↗</a>` : ''}
                </div>
              </div>
            </div>

            <div class="bk-box">
              <div class="bk-box-head">
                <span class="bk-box-title">📅 Schedule on Meal Calendar</span>
              </div>
              <div class="bk-sched-row">
                <input type="date" class="hub-input" id="bkPlanDate" value="${this._esc(d.planDate)}" style="flex:1 1 140px;">
                <select class="hub-select" id="bkPlanSlot" style="flex:1 1 130px;">
                  ${(MEAL_SLOTS || []).map((s) => `<option value="${this._esc(s.id)}" ${d.planSlot === s.id ? 'selected' : ''}>${s.emoji} ${this._esc(s.label)}</option>`).join('')}
                </select>
                <button type="button" class="hub-btn primary sm" id="bkPlanBtn" ${d.planBusy ? 'disabled' : ''}>${d.planBusy ? '⏳…' : '📅 Schedule'}</button>
              </div>
            </div>

            <div class="bk-box">
              <div class="bk-box-head">
                <span class="bk-box-title">🧾 Ingredients (${d.ingredients.length})</span>
                <div class="bk-scale-row">
                  <span style="font-size:11px;color:#94a3b8;font-weight:700;">Scale:</span>
                  ${[0.5, 1, 1.5, 2, 3].map((sc) => `
                    <button type="button" class="bk-scale-btn ${d.scale === sc ? 'on' : ''}" data-bk-scale="${sc}">${sc}×</button>
                  `).join('')}
                </div>
              </div>

              ${d.ingredients.length ? `
                <div class="bk-ing-actions">
                  <div style="display:flex;gap:5px;flex-wrap:wrap;">
                    <button type="button" class="hub-btn xs" id="bkIngAllBtn">All</button>
                    <button type="button" class="hub-btn xs" id="bkIngMissingBtn">Missing Only</button>
                    <button type="button" class="hub-btn xs" id="bkIngNoneBtn">None</button>
                  </div>
                  <div style="display:flex;gap:6px;flex-wrap:wrap;">
                    <button type="button" class="hub-btn mwm-cta-btn sm" id="bkWalmartBtn">
                      🔵 Walmart Cart${r.walmart_summary && r.walmart_summary.matched ? ` (${r.walmart_summary.matched}/${r.walmart_summary.buyable})` : ''}
                    </button>
                    <button type="button" class="hub-btn ok sm" id="bkAddShopBtn" ${d.addBusy || selCount === 0 ? 'disabled' : ''}>
                      ${d.addBusy ? '⏳ Adding…' : `🛒 Add to List (${selCount})`}
                    </button>
                  </div>
                </div>
                <div class="bk-ing-list">
                  ${d.ingredients.map((ing, idx) => {
                    const scaled = this._scaleIngredient(ing, d.scale);
                    const aEmo = (AISLE_EMOJI_MAP && AISLE_EMOJI_MAP[ing.aisle]) || '🛒';
                    const wm = ing.walmart || null;
                    return `
                      <label class="bk-ing-row ${ing.already_on_list ? 'on-list' : ''}">
                        <input type="checkbox" class="bk-chk" data-bk-ing="${idx}" ${ing.selected ? 'checked' : ''}>
                        <span class="bk-ing-text">
                          <div>
                            ${scaled.qtyDisplay ? `<strong class="bk-ing-qty">${this._esc(scaled.qtyDisplay)}</strong> ` : ''}
                            <span>${this._esc(scaled.nameDisplay)}</span>
                          </div>
                          ${wm ? `<div style="font-size:11px;color:#7dd3fc;margin-top:2px;">🔵 ${this._esc(wm.name)}${wm.price ? ` · $${Number(wm.price).toFixed(2)}` : ''}</div>` : ''}
                        </span>
                        <span class="bk-ing-right">
                          <span title="${this._esc(ing.aisle || 'other')}">${aEmo}</span>
                          ${ing.already_on_list ? `<span class="hub-pill ok" style="font-size:10px;padding:2px 6px;">✓ On list</span>` : ''}
                          ${Number(ing.price) > 0 ? `<span class="bk-price">$${Number(ing.price).toFixed(2)}</span>` : ''}
                        </span>
                      </label>
                    `;
                  }).join('')}
                </div>
              ` : `<div style="font-size:12.5px;color:#94a3b8;">No parsed ingredients on this recipe.</div>`}
            </div>
          </div>

          <!-- RIGHT PAGE: Cook Mode Instructions -->
          <div class="bk-page bk-page-right">
            <div class="bk-box-head" style="margin-bottom:4px;">
              <span class="bk-box-title" style="font-size:13.5px;color:#fef3c7;">👩‍🍳 Preparation &amp; Instructions (${d.doneSteps.size}/${instList.length})</span>
              <div style="display:flex;gap:6px;align-items:center;">
                ${d.doneSteps.size > 0 ? `<button type="button" class="hub-btn xs ghost" id="bkResetStepsBtn">Reset Steps</button>` : ''}
                ${canWakeLock ? `<button type="button" class="hub-btn xs ${d.wakeLockActive ? 'warn' : 'ghost'}" id="bkWakeLockBtn">${d.wakeLockActive ? '☀️ Screen Awake' : '🌙 Keep Awake'}</button>` : ''}
              </div>
            </div>
            <div style="font-size:11.5px;color:#94a3b8;margin-bottom:8px;">Tap any step while cooking to check it off.</div>

            ${instList.length ? `
              <ol class="bk-steps-list">
                ${instList.map((st, idx) => {
                  const txt = typeof st === 'string' ? st : (st.text || '');
                  const done = d.doneSteps.has(idx);
                  // Treat short punctuation-free instruction entries as sub-section headings
                  const isHeading = txt.length < 42 && !txt.endsWith('.') && !txt.includes(',');
                  return `
                    <li class="bk-step-item ${done ? 'done' : ''} ${isHeading ? 'heading' : ''}" data-bk-step="${idx}">
                      <span class="bk-step-num">${done ? '✓' : (idx + 1)}</span>
                      <span class="bk-step-txt">${this._esc(txt)}</span>
                    </li>
                  `;
                }).join('')}
              </ol>
            ` : `<div class="hub-empty">No written instructions on this recipe. Use Original Recipe ↗ to view on the blog.</div>`}

            ${Array.isArray(r.tags) && r.tags.length ? `
              <div class="bk-footer-tags">
                <span style="font-size:11px;font-weight:800;color:#94a3b8;text-transform:uppercase;letter-spacing:.05em;">Tags:</span>
                ${r.tags.slice(0, 12).map((t) => `<span class="bk-tag subtle">${this._esc(t)}</span>`).join('')}
              </div>
            ` : ''}
          </div>
        </div>
      `;

      if (prevScroll > 0) body.scrollTop = prevScroll;

      // Bindings
      body.querySelector('#bkFavBtn')?.addEventListener('click', () => {
        void this._toggleRecipeFavorite(r.id, r.slug);
      });
      body.querySelectorAll('[data-bk-scale]').forEach((b) => {
        b.addEventListener('click', () => {
          d.scale = Number(b.getAttribute('data-bk-scale')) || 1;
          this._renderRecipeReaderModal();
        });
      });
      body.querySelector('#bkPlanDate')?.addEventListener('change', (e) => { d.planDate = e.target.value; });
      body.querySelector('#bkPlanSlot')?.addEventListener('change', (e) => { d.planSlot = e.target.value; });
      body.querySelector('#bkPlanBtn')?.addEventListener('click', async () => {
        if (!r.id) {
          this._toast('Recipe ID missing', 'warn');
          return;
        }
        d.planBusy = true;
        this._renderRecipeReaderModal();
        try {
          await this._apiCmd('mealplan_add', {
            date: d.planDate || this._todayLocalYmd(),
            entry_type: d.planSlot || 'dinner',
            recipe_id: r.id,
            title: r.name,
          });
          this._toast(`📅 Scheduled "${r.name}" for ${d.planDate}!`, 'success');
          this._mealplanLoaded = false;
          if (this._tab === 'calendar') void this._loadMealplan(true);
        } catch (err) {
          this._toast(`⚠️ ${err.message}`, 'error');
        } finally {
          if (this._readerDraft) {
            this._readerDraft.planBusy = false;
            this._renderRecipeReaderModal();
          }
        }
      });

      body.querySelectorAll('[data-bk-ing]').forEach((chk) => {
        chk.addEventListener('change', () => {
          const idx = Number(chk.getAttribute('data-bk-ing'));
          if (d.ingredients[idx]) d.ingredients[idx].selected = chk.checked;
          const cnt = d.ingredients.filter((i) => i.selected).length;
          const addBtn = body.querySelector('#bkAddShopBtn');
          if (addBtn) {
            addBtn.disabled = d.addBusy || cnt === 0;
            addBtn.textContent = `🛒 Add to Shopping List (${cnt})`;
          }
        });
      });
      body.querySelector('#bkIngAllBtn')?.addEventListener('click', () => {
        d.ingredients.forEach((i) => { i.selected = true; });
        this._renderRecipeReaderModal();
      });
      body.querySelector('#bkIngMissingBtn')?.addEventListener('click', () => {
        d.ingredients.forEach((i) => { i.selected = !Boolean(i.already_on_list); });
        this._renderRecipeReaderModal();
      });
      body.querySelector('#bkIngNoneBtn')?.addEventListener('click', () => {
        d.ingredients.forEach((i) => { i.selected = false; });
        this._renderRecipeReaderModal();
      });
      body.querySelector('#bkWalmartBtn')?.addEventListener('click', () => {
        if (typeof this._openMealsWalmartCartModal === 'function') {
          void this._openMealsWalmartCartModal({ slug: r.slug, label: r.name });
        }
      });
      body.querySelector('#bkAddShopBtn')?.addEventListener('click', async () => {
        const chosen = d.ingredients.filter((i) => i.selected).map((i) => {
          const sc = this._scaleIngredient(i, d.scale);
          return {
            name: sc.nameDisplay || i.name,
            qty: sc.qtyDisplay || i.qty || '1',
            aisle: i.aisle || 'other',
            price: Number(i.price) || 0,
            price_source: 'est',
            stores: Array.isArray(i.stores) ? i.stores : [],
          };
        });
        if (!chosen.length) return;
        d.addBusy = true;
        this._renderRecipeReaderModal();
        try {
          await this._bulkAddToShoppingList(chosen);
          this._toast(`🛒 Added ${chosen.length} ingredient${chosen.length === 1 ? '' : 's'} to Shopping List!`, 'success');
          if (this._readerDraft) {
            this._readerDraft.ingredients.forEach((i) => {
              if (i.selected) { i.already_on_list = true; i.selected = false; }
            });
          }
        } catch (err) {
          this._toast(`⚠️ ${err.message}`, 'error');
        } finally {
          if (this._readerDraft) {
            this._readerDraft.addBusy = false;
            this._renderRecipeReaderModal();
          }
        }
      });

      body.querySelectorAll('[data-bk-step]').forEach((li) => {
        li.addEventListener('click', () => {
          const idx = Number(li.getAttribute('data-bk-step'));
          if (d.doneSteps.has(idx)) d.doneSteps.delete(idx);
          else d.doneSteps.add(idx);
          this._renderRecipeReaderModal();
        });
      });
      body.querySelector('#bkResetStepsBtn')?.addEventListener('click', () => {
        d.doneSteps.clear();
        this._renderRecipeReaderModal();
      });
      body.querySelector('#bkWakeLockBtn')?.addEventListener('click', () => {
        void this._toggleCookWakeLock();
      });
    }

    // === Quick Schedule Modal ===

    /** Opens a compact date + meal-slot modal to add a single recipe directly from its cookbook card. */
    _openQuickPlanModal(recipeId, recipeName) {
      if (!window.HubModal || !recipeId) return;
      let chosenDate = this._todayLocalYmd();
      let chosenSlot = 'dinner';
      let busy = false;

      const render = () => {
        const portal = window.HubModal.getPortal('meals-quick-plan', {
          title: `📅 Schedule Recipe`,
          maxWidth: '440px',
          flush: false,
          extraCss: this._getModalExtraCss(),
        });
        portal.open();
        const body = portal.bodyEl;
        body.innerHTML = `
          <div style="display:flex;flex-direction:column;gap:12px;">
            <div style="font-family:Georgia,serif;font-size:17px;font-weight:700;color:#fef3c7;">${this._esc(recipeName || 'Selected Recipe')}</div>
            <div class="hub-form-grid">
              <div class="hub-field">
                <label>Date</label>
                <input type="date" class="hub-input" id="qpDateIn" value="${this._esc(chosenDate)}">
              </div>
              <div class="hub-field">
                <label>Meal Slot</label>
                <select class="hub-select" id="qpSlotSel">
                  ${(MEAL_SLOTS || []).map((s) => `<option value="${this._esc(s.id)}" ${chosenSlot === s.id ? 'selected' : ''}>${s.emoji} ${this._esc(s.label)}</option>`).join('')}
                </select>
              </div>
            </div>
            <div class="hub-form-actions">
              <button type="button" class="hub-btn ghost" id="qpCancelBtn">Cancel</button>
              <button type="button" class="hub-btn primary" id="qpSaveBtn" ${busy ? 'disabled' : ''}>${busy ? '⏳ Saving…' : '📅 Add to Calendar'}</button>
            </div>
          </div>
        `;
        body.querySelector('#qpDateIn')?.addEventListener('change', (e) => { chosenDate = e.target.value; });
        body.querySelector('#qpSlotSel')?.addEventListener('change', (e) => { chosenSlot = e.target.value; });
        body.querySelector('#qpCancelBtn')?.addEventListener('click', () => window.HubModal.closePortal('meals-quick-plan', true));
        body.querySelector('#qpSaveBtn')?.addEventListener('click', async () => {
          busy = true;
          render();
          try {
            await this._apiCmd('mealplan_add', {
              date: chosenDate || this._todayLocalYmd(),
              entry_type: chosenSlot || 'dinner',
              recipe_id: recipeId,
              title: recipeName || '',
            });
            this._toast(`📅 Scheduled "${recipeName}" for ${chosenDate}!`, 'success');
            this._mealplanLoaded = false;
            window.HubModal.closePortal('meals-quick-plan', true);
            if (this._tab === 'calendar') void this._loadMealplan(true);
          } catch (err) {
            busy = false;
            render();
            this._toast(`⚠️ ${err.message}`, 'error');
          }
        });
      };
      render();
    }
  }

  // === Mixin Descriptor Export ===

  const desc = Object.getOwnPropertyDescriptors(_MealsMixin_book.prototype);
  delete desc.constructor;
  window.HubMealsMixins.book = desc;
})();

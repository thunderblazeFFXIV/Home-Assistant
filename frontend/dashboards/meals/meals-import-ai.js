/**
 * Meals Hub Submodule — AI Chef Tab & Bulk Downshiftology / URL Importer Modal (meals-import-ai.js) v3
 *
 * Mixed into UnifiedMealsHub via window.HubMealsMixins.importAi.
 * Owns the AI Chef tab shell and the Recipe Importer modal (`meals-import`):
 *   - AI Chef mode switcher: delegates "Plan Day / Week" to the aiPlanner mixin or runs
 *     Gemini "Create New Recipe" (`ai_suggest`) with one-click Mealie save & Shopping sync
 *   - Single-URL Mealie recipe scraping (`import_url`)
 *   - Site XML sitemap preview, deduplicated background bulk import, and live status polling
 *   - Full-cookbook Walmart alignment and tool/meat metadata re-indexing triggers
 */
(() => {
  const VER = 3;
  window.HubMealsMixins = window.HubMealsMixins || {};
  if ((window.HubMealsMixins.__ver_importAi || 0) >= VER && window.HubMealsMixins.importAi) return;
  window.HubMealsMixins.__ver_importAi = VER;

  const {
    AI_MEAL_PRESETS,
    AI_DIETARY_PRESETS,
    DEFAULT_DOWNSHIFTOLOGY_SITEMAP,
    AISLE_EMOJI_MAP,
  } = window.HubMealsConst || {};

  class _MealsMixin_importAi {
    // === AI Chef Tab: Mode Switcher & Gemini Recipe Generator ===

    /** Requests a new recipe from Gemini (`ai_suggest`) with optional preset prompt override. */
    async _runAiChefSuggest(promptOverride = null) {
      if (promptOverride !== null) this._aiPrompt = promptOverride;
      const meal = (this._aiPrompt || '').trim();
      if (!meal) {
        this._toast('Enter a meal idea or ingredients first', 'warn');
        return;
      }
      this._aiLoading = true;
      this._aiError = '';
      this._renderContent();
      try {
        const res = await this._apiCmd('ai_suggest', {
          meal,
          dietary: this._aiDietary || 'gluten-free',
        });
        const rec = res.recipe || null;
        if (!rec) throw new Error('AI Chef returned an empty recipe');
        this._aiRecipe = {
          ...rec,
          ingredients: (Array.isArray(rec.ingredients) ? rec.ingredients : []).map((i) => ({
            ...i,
            selected: true,
          })),
        };
      } catch (err) {
        this._aiError = err.message || 'Could not generate recipe';
        this._toast(`⚠️ ${this._aiError}`, 'error');
      } finally {
        this._aiLoading = false;
        if (this._tab === 'ai') this._renderContent();
      }
    }

    /** Renders the AI Chef tab shell, delegating planner mode to meals-ai-planner or displaying the Gemini generator. */
    _renderAiChefTab(container) {
      const mode = this._aiMode === 'create' ? 'create' : 'plan';
      const rec = this._aiRecipe;
      const selCount = rec ? rec.ingredients.filter((i) => i.selected).length : 0;

      container.innerHTML = `
        <section class="ai-hero-card">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
            <div>
              <div style="font-family:Georgia,serif;font-size:20px;font-weight:700;color:#fef3c7;">✨ AI Kitchen Chef</div>
              <div style="font-size:12.5px;color:#cbd5e1;">
                ${mode === 'plan'
                  ? 'Plan a day or full week strictly from your existing cookbook — specify ingredients to avoid, meat exclusions, or exact kitchen tools (e.g. slow cooker only).'
                  : 'Describe a craving or list ingredients in your fridge — Gemini writes a brand-new gluten-free recipe ready to save to your cookbook or shopping list.'}
              </div>
            </div>
            <div class="ai-mode-tabs">
              <button type="button" class="ai-mode-btn ${mode === 'plan' ? 'active' : ''}" data-ai-mode="plan">🗓️ Plan Day / Week</button>
              <button type="button" class="ai-mode-btn ${mode === 'create' ? 'active' : ''}" data-ai-mode="create">✨ Create New Recipe</button>
            </div>
          </div>

          <div id="aiChefModeBody"></div>
        </section>
        <div id="aiChefResultSlot"></div>
      `;

      container.querySelectorAll('[data-ai-mode]').forEach((b) => {
        b.addEventListener('click', () => {
          const next = b.getAttribute('data-ai-mode') || 'plan';
          if (next !== this._aiMode) {
            this._aiMode = next;
            this._renderContent();
          }
        });
      });

      const modeBody = container.querySelector('#aiChefModeBody');
      const resultSlot = container.querySelector('#aiChefResultSlot');

      if (mode === 'plan') {
        // Delegate Day/Week planner UI to the aiPlanner mixin inside the shared hero card
        if (typeof this._renderAiPlannerSection === 'function' && modeBody) {
          this._renderAiPlannerSection(modeBody);
        }
        return;
      }

      if (modeBody) {
        modeBody.innerHTML = `
          <div class="ai-input-row">
            <input
              type="text"
              class="hub-input"
              id="aiMealInput"
              value="${this._esc(this._aiPrompt)}"
              placeholder="e.g. Lemon garlic chicken thighs with roasted asparagus, or Crispy GF Fish Tacos..."
              style="flex:1 1 260px;"
            >
            <button type="button" class="hub-btn primary" id="aiGenerateBtn" ${this._aiLoading ? 'disabled' : ''}>
              ${this._aiLoading ? '⏳ Creating…' : '✨ Create Recipe'}
            </button>
          </div>

          <div style="display:flex;flex-direction:column;gap:8px;margin-top:10px;">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <span style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.05em;color:#94a3b8;">Style:</span>
              ${(AI_DIETARY_PRESETS || []).map((dp) => `
                <button type="button" class="rb-fchip ${this._aiDietary === dp.value ? 'on diet' : ''}" data-ai-diet="${this._esc(dp.value)}">${dp.emoji} ${this._esc(dp.label)}</button>
              `).join('')}
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <span style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.05em;color:#94a3b8;">Ideas:</span>
              ${(AI_MEAL_PRESETS || []).map((p) => `
                <button type="button" class="rb-fchip" data-ai-preset="${this._esc(p)}">${this._esc(p)}</button>
              `).join('')}
            </div>
          </div>
        `;
      }

      if (resultSlot) {
        resultSlot.innerHTML = `
        ${this._aiLoading ? `
          <div class="rb-empty-box" style="margin-top:12px;">
            <span class="hub-spinner"></span>
            <div style="margin-top:10px;color:#fef3c7;font-weight:800;">✨ Writing your recipe &amp; estimating Upstate NY ingredient prices…</div>
          </div>
        ` : ''}

        ${this._aiError && !this._aiLoading ? `
          <div class="rb-empty-box err" style="margin-top:12px;">
            <div style="font-weight:800;color:#fecaca;">⚠️ ${this._esc(this._aiError)}</div>
          </div>
        ` : ''}

        ${rec && !this._aiLoading ? `
          <article class="ai-recipe-spread" style="margin-top:12px;">
            <div class="ai-rec-head">
              <div>
                <h2 style="margin:0;font-family:Georgia,serif;font-size:22px;color:#fef3c7;">${this._esc(rec.name)}</h2>
                ${rec.description ? `<p style="margin:5px 0 0;font-size:13px;color:#cbd5e1;">${this._esc(rec.description)}</p>` : ''}
                <div class="bk-meta-pills" style="margin-top:8px;">
                  ${rec.prepTime ? `<span class="bk-mpill">Prep ${this._esc(rec.prepTime)}</span>` : ''}
                  ${rec.cookTime ? `<span class="bk-mpill">Cook ${this._esc(rec.cookTime)}</span>` : ''}
                  ${rec.totalTime ? `<span class="bk-mpill time">⏱️ ${this._esc(rec.totalTime)}</span>` : ''}
                  ${rec.servings ? `<span class="bk-mpill">🍽️ ${this._esc(String(rec.servings))} servings</span>` : ''}
                  ${Array.isArray(rec.tools) ? rec.tools.map((t) => `<span class="bk-tag tool">🍳 ${this._esc(t)}</span>`).join('') : ''}
                </div>
              </div>
              <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
                <button type="button" class="hub-btn gold" id="aiSaveMealieBtn" ${this._aiSaving ? 'disabled' : ''}>
                  ${this._aiSaving ? '⏳ Saving…' : '💾 Save to Recipe Book'}
                </button>
                <button type="button" class="hub-btn ok" id="aiAddShopBtn" ${this._aiAddingShop || selCount === 0 ? 'disabled' : ''}>
                  ${this._aiAddingShop ? '⏳ Adding…' : `🛒 Add Selected (${selCount})`}
                </button>
              </div>
            </div>

            <div class="bk-spread" style="margin-top:14px;">
              <div class="bk-page bk-page-left">
                <div class="bk-box-head">
                  <span class="bk-box-title">🧾 Ingredients (${rec.ingredients.length})</span>
                  <div style="display:flex;gap:5px;">
                    <button type="button" class="hub-btn xs" id="aiIngAllBtn">All</button>
                    <button type="button" class="hub-btn xs" id="aiIngNoneBtn">None</button>
                  </div>
                </div>
                <div class="bk-ing-list">
                  ${rec.ingredients.map((ing, idx) => {
                    const aEmo = (AISLE_EMOJI_MAP && AISLE_EMOJI_MAP[ing.aisle]) || '🛒';
                    return `
                      <label class="bk-ing-row">
                        <input type="checkbox" class="bk-chk" data-ai-ing="${idx}" ${ing.selected ? 'checked' : ''}>
                        <span class="bk-ing-text">
                          ${ing.qty ? `<strong class="bk-ing-qty">${this._esc(ing.qty)}</strong> ` : ''}
                          <span>${this._esc(ing.name)}</span>
                        </span>
                        <span class="bk-ing-right">
                          <span>${aEmo}</span>
                          ${Number(ing.est_price) > 0 ? `<span class="bk-price">$${Number(ing.est_price).toFixed(2)}</span>` : ''}
                        </span>
                      </label>
                    `;
                  }).join('')}
                </div>
              </div>

              <div class="bk-page bk-page-right">
                <div class="bk-box-head">
                  <span class="bk-box-title" style="color:#fef3c7;">👩‍🍳 Instructions (${(rec.instructions || []).length} steps)</span>
                </div>
                <ol class="bk-steps-list">
                  ${(rec.instructions || []).map((st, idx) => `
                    <li class="bk-step-item">
                      <span class="bk-step-num">${idx + 1}</span>
                      <span class="bk-step-txt">${this._esc(st)}</span>
                    </li>
                  `).join('')}
                </ol>
              </div>
            </div>
          </article>
        ` : ''}
        `;
      }

      // Bindings
      const input = container.querySelector('#aiMealInput');
      if (input) {
        input.addEventListener('input', () => { this._aiPrompt = input.value; });
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            void this._runAiChefSuggest();
          }
        });
      }
      container.querySelector('#aiGenerateBtn')?.addEventListener('click', () => void this._runAiChefSuggest());
      container.querySelectorAll('[data-ai-diet]').forEach((b) => {
        b.addEventListener('click', () => {
          this._aiDietary = b.getAttribute('data-ai-diet') || 'gluten-free';
          this._renderContent();
        });
      });
      container.querySelectorAll('[data-ai-preset]').forEach((b) => {
        b.addEventListener('click', () => {
          // Strip leading display emoji before sending preset chip text as a recipe prompt
          const val = (b.getAttribute('data-ai-preset') || '').replace(/^[^\w]+/, '').trim();
          void this._runAiChefSuggest(val);
        });
      });

      if (rec) {
        container.querySelectorAll('[data-ai-ing]').forEach((chk) => {
          chk.addEventListener('change', () => {
            const idx = Number(chk.getAttribute('data-ai-ing'));
            if (rec.ingredients[idx]) rec.ingredients[idx].selected = chk.checked;
            const c = rec.ingredients.filter((i) => i.selected).length;
            const btn = container.querySelector('#aiAddShopBtn');
            if (btn) {
              btn.disabled = this._aiAddingShop || c === 0;
              btn.textContent = `🛒 Add Selected (${c})`;
            }
          });
        });
        container.querySelector('#aiIngAllBtn')?.addEventListener('click', () => {
          rec.ingredients.forEach((i) => { i.selected = true; });
          this._renderContent();
        });
        container.querySelector('#aiIngNoneBtn')?.addEventListener('click', () => {
          rec.ingredients.forEach((i) => { i.selected = false; });
          this._renderContent();
        });
        container.querySelector('#aiAddShopBtn')?.addEventListener('click', async () => {
          const chosen = rec.ingredients.filter((i) => i.selected).map((i) => ({
            name: i.name,
            qty: i.qty || '1',
            aisle: i.aisle || 'other',
            price: Number(i.est_price) || 0,
            price_source: 'est',
            stores: [],
          }));
          if (!chosen.length) return;
          this._aiAddingShop = true;
          this._renderContent();
          try {
            await this._bulkAddToShoppingList(chosen);
            this._toast(`🛒 Added ${chosen.length} ingredients to Shopping List!`, 'success');
          } catch (err) {
            this._toast(`⚠️ ${err.message}`, 'error');
          } finally {
            this._aiAddingShop = false;
            if (this._tab === 'ai') this._renderContent();
          }
        });
        container.querySelector('#aiSaveMealieBtn')?.addEventListener('click', async () => {
          this._aiSaving = true;
          this._renderContent();
          try {
            const payload = {
              name: rec.name,
              description: rec.description || 'Created with Home Hub AI Chef',
              servings: rec.servings || 4,
              ingredients: rec.ingredients.map((i) => ({ name: i.name, qty: i.qty || '1' })),
              instructions: rec.instructions || [],
            };
            const res = await this._apiServiceOrPost('meals_save_recipe', 'meals_hub', 'save_recipe', payload);
            this._toast(`💾 Saved "${rec.name}" to your Recipe Book!`, 'success');
            void this._fetchRecipes(true, { force: true });
            if (res && res.slug) {
              void this._openRecipeReader(res.slug);
            }
          } catch (err) {
            this._toast(`⚠️ ${err.message || 'Could not save recipe'}`, 'error');
          } finally {
            this._aiSaving = false;
            if (this._tab === 'ai') this._renderContent();
          }
        });
      }
    }

    // === Import Modal Lifecycle & Background Job Polling ===

    /** Initializes draft state, opens the `meals-import` modal, and triggers an immediate job status check. */
    _openImportModal() {
      if (!window.HubModal) return;
      this._importDraft = {
        singleUrl: '',
        singleBusy: false,
        sitemapUrl: DEFAULT_DOWNSHIFTOLOGY_SITEMAP || 'https://downshiftology.com/recipes-sitemap.xml',
        previewLoading: false,
        preview: null,
        starting: false,
        reindexing: false,
      };
      this._renderImportModal();
      void this._pollImportStatus();
    }

    /** Polls backend bulk-import and cookbook indexer progress, re-scheduling every 2.8s while either job runs. */
    async _pollImportStatus() {
      try {
        const res = await this._apiCmd('sitemap_import_status', {});
        if (res.import_job) this._importJob = res.import_job;
        if (res.indexer) {
          this._indexing = Boolean(res.indexer.running);
          this._indexerProcessed = Number(res.indexer.processed || 0);
          this._indexerTotal = Number(res.indexer.total || 0);
        }
        this._renderHeader();
        if (this._importDraft) this._renderImportModal();
        if ((this._importJob && this._importJob.running) || this._indexing) {
          this._scheduleImportPoll();
        } else {
          this._clearImportPoll();
        }
      } catch (_) {}
    }

    _scheduleImportPoll() {
      if (this._importPollTimer) return;
      this._importPollTimer = setTimeout(() => {
        this._importPollTimer = null;
        void this._pollImportStatus();
      }, 2800);
    }

    _clearImportPoll() {
      if (this._importPollTimer) {
        clearTimeout(this._importPollTimer);
        this._importPollTimer = null;
      }
    }

    // === Recipe & Sitemap Importer Modal Rendering & Actions ===

    /** Renders single-URL import, XML sitemap preview/bulk import progress, and Walmart/cookbook index actions. */
    _renderImportModal() {
      if (!window.HubModal) return;
      if (!this._importDraft) {
        window.HubModal.closePortal('meals-import', true);
        return;
      }
      const d = this._importDraft;
      const job = this._importJob || {};
      const isRunning = Boolean(job.running);
      const queued = Number(job.queued || 0);
      const doneCnt = Number(job.imported || 0) + Number(job.failed || 0) + Number(job.skipped || 0);
      const pct = queued > 0 ? Math.min(100, Math.round((doneCnt / queued) * 100)) : 0;

      const portal = window.HubModal.getPortal('meals-import', {
        title: '📥 Import Recipes & Downshiftology Library',
        maxWidth: '720px',
        flush: false,
        extraCss: this._getModalExtraCss(),
        onClose: () => { this._importDraft = null; },
      });
      portal.open();
      const body = portal.bodyEl;

      body.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:14px;">
          <!-- 1. Single URL Import -->
          <div class="hub-ctrl-group">
            <div class="hub-ctrl-label"><span>🔗 Import a Single Recipe URL</span></div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <input type="url" class="hub-input" id="impSingleUrlIn" value="${this._esc(d.singleUrl)}" placeholder="https://downshiftology.com/recipes/..." style="flex:1 1 260px;">
              <button type="button" class="hub-btn primary" id="impSingleBtn" ${d.singleBusy ? 'disabled' : ''}>
                ${d.singleBusy ? '⏳ Importing…' : 'Import Recipe'}
              </button>
            </div>
          </div>

          <!-- 2. Downshiftology / Site Sitemap Bulk Importer -->
          <div class="hub-ctrl-group" style="border-color:rgba(52,211,153,0.42);background:linear-gradient(155deg,rgba(16,185,129,0.10),rgba(15,23,42,0.85));">
            <div class="hub-ctrl-label">
              <span style="color:#a7f3d0;">🌿 Bulk Import Entire Site (Downshiftology · 100% Gluten-Free)</span>
              <span class="hub-pill ok">Auto-Deduplicated</span>
            </div>
            <div style="font-size:12.5px;color:#cbd5e1;line-height:1.45;">
              Reads the site's recipe sitemap, automatically skips every recipe already in Mealie, imports all new recipes gently in the background, and tags every recipe's kitchen tools &amp; meats automatically.
            </div>

            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <input type="url" class="hub-input" id="impSitemapUrlIn" value="${this._esc(d.sitemapUrl)}" placeholder="https://downshiftology.com/recipes-sitemap.xml" style="flex:1 1 280px;" ${isRunning ? 'disabled' : ''}>
              <button type="button" class="hub-btn" id="impPreviewBtn" ${d.previewLoading || isRunning ? 'disabled' : ''}>
                ${d.previewLoading ? '⏳ Checking…' : '🔍 Check Count'}
              </button>
            </div>

            ${d.preview ? `
              <div class="imp-preview-box">
                <div class="hub-kpi-row">
                  <span class="hub-pill sky">📚 ${d.preview.total_found} Found on Site</span>
                  <span class="hub-pill ok">✓ ${d.preview.already_existing} Already in Cookbook</span>
                  <span class="hub-pill warn">⬇️ ${d.preview.new_to_import} New to Import</span>
                </div>
                ${d.preview.new_to_import > 0 ? `
                  <div style="font-size:11.5px;color:#cbd5e1;margin-top:6px;">
                    Ready to pull <strong>${d.preview.new_to_import}</strong> new recipes into Mealie in the background (you can close this popup and browse while they stream in!).
                  </div>
                ` : `<div style="font-size:12px;color:#a7f3d0;font-weight:800;margin-top:6px;">🎉 You already have every recipe from this sitemap!</div>`}
              </div>
            ` : ''}

            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
              ${!isRunning ? `
                <button type="button" class="hub-btn gold" id="impStartAllBtn" ${d.starting ? 'disabled' : ''}>
                  ${d.starting ? '⏳ Starting…' : '🌿 Import All New Recipes'}
                </button>
                <button type="button" class="hub-btn sm" id="impResetDownshiftBtn">Reset to Downshiftology</button>
              ` : `
                <button type="button" class="hub-btn danger" id="impStopBtn">⏹ Stop Import</button>
                <span style="font-size:12px;color:#fde68a;font-weight:700;">Running in background on Home Assistant…</span>
              `}
            </div>

            ${(isRunning || job.imported > 0 || job.failed > 0 || job.error) ? `
              <div class="imp-progress-card">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                  <span style="font-weight:800;font-size:12.5px;color:#fff;">
                    ${isRunning ? `⏳ Importing… ${pct}% (${doneCnt}/${queued})` : (job.stop_requested ? '⏹ Import Stopped' : '✅ Bulk Import Complete')}
                  </span>
                  <div class="hub-kpi-row">
                    <span class="hub-pill ok">+${Number(job.imported || 0)} Imported</span>
                    <span class="hub-pill muted">${Number(job.already_existing || 0)} Skipped (Existing)</span>
                    ${Number(job.failed || 0) > 0 ? `<span class="hub-pill err">${job.failed} Failed</span>` : ''}
                  </div>
                </div>
                <div class="imp-bar-track"><div class="imp-bar-fill" style="width:${isRunning ? pct : 100}%;"></div></div>
                ${job.current_url ? `<div style="font-size:11px;color:#94a3b8;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">Current: ${this._esc(job.current_url)}</div>` : ''}
                ${job.error ? `<div style="font-size:12px;color:#fecaca;font-weight:700;">⚠️ ${this._esc(job.error)}</div>` : ''}
                ${Array.isArray(job.recent_imported) && job.recent_imported.length ? `
                  <div style="font-size:11.5px;color:#cbd5e1;">
                    <strong>Latest imported:</strong>
                    ${job.recent_imported.slice(-4).reverse().map((x) => this._esc(x.name || x.slug)).join(' · ')}
                  </div>
                ` : ''}
              </div>
            ` : ''}
          </div>

          <!-- 3. Cookbook Tool, Meat & Walmart Indexer -->
          <div class="hub-ctrl-group">
            <div class="hub-ctrl-label">
              <span>🔍 Cookbook Index &amp; Walmart Alignment</span>
              <span class="hub-pill sky">${this._indexedDetailed} / ${this._libraryTotal} Analyzed</span>
            </div>
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
              <span style="font-size:12px;color:#cbd5e1;">Aligns every recipe's ingredients to your Shopping Hub Walmart catalog and indexes kitchen tools &amp; meats.</span>
              <div style="display:flex;gap:7px;flex-wrap:wrap;">
                <button type="button" class="hub-btn mwm-cta-btn sm" id="impAlignWmBtn" ${d.aligningWm ? 'disabled' : ''}>
                  ${d.aligningWm ? '⏳ Aligning…' : '🔵 Align All to Walmart'}
                </button>
                <button type="button" class="hub-btn sm" id="impReindexBtn" ${d.reindexing || this._indexing ? 'disabled' : ''}>
                  ${this._indexing ? `⏳ Indexing (${this._indexerProcessed}/${this._indexerTotal})…` : '🔄 Re-Index All'}
                </button>
              </div>
            </div>
          </div>
        </div>
      `;

      // Bindings
      body.querySelector('#impSingleUrlIn')?.addEventListener('input', (e) => { d.singleUrl = e.target.value; });
      body.querySelector('#impSingleBtn')?.addEventListener('click', async () => {
        const u = (d.singleUrl || '').trim();
        if (!u) {
          this._toast('Paste a recipe URL first', 'warn');
          return;
        }
        d.singleBusy = true;
        this._renderImportModal();
        try {
          const res = await this._apiCmd('import_url', { url: u });
          this._toast(`✅ Imported "${(res.recipe && res.recipe.name) || res.slug}"!`, 'success');
          window.HubModal.closePortal('meals-import', true);
          this._importDraft = null;
          void this._fetchRecipes(true, { force: true });
          if (res.slug) void this._openRecipeReader(res.slug);
        } catch (err) {
          this._toast(`⚠️ ${err.message || 'Import failed'}`, 'error');
          if (this._importDraft) {
            this._importDraft.singleBusy = false;
            this._renderImportModal();
          }
        }
      });

      body.querySelector('#impSitemapUrlIn')?.addEventListener('input', (e) => { d.sitemapUrl = e.target.value; });
      body.querySelector('#impResetDownshiftBtn')?.addEventListener('click', () => {
        d.sitemapUrl = DEFAULT_DOWNSHIFTOLOGY_SITEMAP || 'https://downshiftology.com/recipes-sitemap.xml';
        d.preview = null;
        this._renderImportModal();
      });
      body.querySelector('#impPreviewBtn')?.addEventListener('click', async () => {
        d.previewLoading = true;
        this._renderImportModal();
        try {
          const res = await this._apiCmd('sitemap_preview', { url: d.sitemapUrl });
          d.preview = res;
        } catch (err) {
          this._toast(`⚠️ ${err.message || 'Could not inspect sitemap'}`, 'error');
        } finally {
          if (this._importDraft) {
            this._importDraft.previewLoading = false;
            this._renderImportModal();
          }
        }
      });
      body.querySelector('#impStartAllBtn')?.addEventListener('click', async () => {
        d.starting = true;
        this._renderImportModal();
        try {
          const res = await this._apiCmd('sitemap_import_start', { url: d.sitemapUrl });
          if (res.import_job) this._importJob = res.import_job;
          this._toast('🌿 Bulk import started in the background!', 'success');
          this._scheduleImportPoll();
        } catch (err) {
          this._toast(`⚠️ ${err.message || 'Could not start import'}`, 'error');
        } finally {
          if (this._importDraft) {
            this._importDraft.starting = false;
            this._renderImportModal();
          }
        }
      });
      body.querySelector('#impStopBtn')?.addEventListener('click', async () => {
        try {
          const res = await this._apiCmd('sitemap_import_stop', {});
          if (res.import_job) this._importJob = res.import_job;
          this._toast('Stopping bulk import after current recipe…', 'info');
          this._renderImportModal();
        } catch (err) {
          this._toast(`⚠️ ${err.message}`, 'error');
        }
      });
      body.querySelector('#impAlignWmBtn')?.addEventListener('click', async () => {
        d.aligningWm = true;
        this._renderImportModal();
        try {
          const res = await this._apiCmd('walmart_align_all', {});
          this._toast(`🔵 Aligned ${res.recipes_with_matches}/${res.recipes_total} recipes (${res.ingredients_matched} ingredients matched to Walmart)!`, 'success', 4200);
          void this._fetchRecipes(true);
        } catch (err) {
          this._toast(`⚠️ ${err.message}`, 'error');
        } finally {
          if (this._importDraft) {
            this._importDraft.aligningWm = false;
            this._renderImportModal();
          }
        }
      });
      body.querySelector('#impReindexBtn')?.addEventListener('click', async () => {
        d.reindexing = true;
        this._renderImportModal();
        try {
          const res = await this._apiCmd('reindex', { full: '1' });
          this._toast(`🔄 Re-indexing ${res.queued_for_detail || res.total || 0} recipes…`, 'info');
          this._scheduleImportPoll();
        } catch (err) {
          this._toast(`⚠️ ${err.message}`, 'error');
        } finally {
          if (this._importDraft) {
            this._importDraft.reindexing = false;
            this._renderImportModal();
          }
        }
      });
    }
  }

  // === Mixin Descriptor Export ===

  const desc = Object.getOwnPropertyDescriptors(_MealsMixin_importAi.prototype);
  delete desc.constructor;
  window.HubMealsMixins.importAi = desc;
})();

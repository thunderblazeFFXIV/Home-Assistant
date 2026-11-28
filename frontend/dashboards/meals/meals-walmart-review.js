/**
 * Meals Hub Submodule — Missing Ingredient Walmart Match Review Modal (meals-walmart-review.js) v2
 *
 * Mixed into UnifiedMealsHub via window.HubMealsMixins.walmartReview.
 * Owns the Missing Ingredient Match Review modal (`meals-walmart-review`):
 *   - Aggregates unmatched cookbook ingredients ranked most-to-least recipes affected
 *   - Parses & live-validates pasted Walmart product URLs or Item IDs inline without losing focus
 *   - Bulk-submits pinned alignments (`meals_walmart_align_bulk`) and cascades refreshes to open views
 */
(() => {
  const VER = 2;
  window.HubMealsMixins = window.HubMealsMixins || {};
  if ((window.HubMealsMixins.__ver_walmartReview || 0) >= VER && window.HubMealsMixins.walmartReview) return;
  window.HubMealsMixins.__ver_walmartReview = VER;

  class _MealsMixin_walmartReview {
    // === Walmart URL / Item ID Parsing & Pending Queue Helpers ===

    /**
     * Extracts a 5–15 digit Walmart `us_item_id` (and optional URL slug label) from
     * `/ip/<slug>/<id>` links, `usItemId`/`itemId`/`id` query params, or plain numeric IDs.
     */
    _parseWalmartReviewInput(rawVal) {
      const s = String(rawVal || '').trim();
      if (!s) return { empty: true, id: '', slugLabel: '' };
      let id = '';
      let slugLabel = '';
      const mIp = s.match(/\/ip\/(?:([^/?#]+)\/)?(\d{5,15})(?:[/?#]|$)/i);
      if (mIp) {
        id = mIp[2] || '';
        const rawSlug = mIp[1] || '';
        if (rawSlug && !/^(seort|product|item)$/i.test(rawSlug)) {
          try { slugLabel = decodeURIComponent(rawSlug).replace(/[-_]+/g, ' ').trim(); } catch (_) { slugLabel = rawSlug.replace(/[-_]+/g, ' ').trim(); }
        }
      } else {
        const mQ = s.match(/[?&](?:usItemId|itemId|id)=(\d{5,15})\b/i);
        if (mQ) {
          id = mQ[1];
        } else {
          // Accept raw numeric IDs, but reject arbitrary digits inside unrecognized HTTP URLs
          const digits = s.replace(/\D+/g, '');
          if (digits.length >= 5 && digits.length <= 15 && !/^https?:\/\//i.test(s)) {
            id = digits;
          }
        }
      }
      return { empty: false, id, slugLabel };
    }

    /** Collects all non-empty pasted link inputs with their current client-side ID validation status. */
    _getPendingReviewEntries() {
      const d = this._wmReviewDraft;
      if (!d || !d.links) return [];
      const out = [];
      for (const [key, rawUrl] of Object.entries(d.links)) {
        const cleanUrl = String(rawUrl || '').trim();
        if (!cleanUrl) continue;
        const parsed = this._parseWalmartReviewInput(cleanUrl);
        out.push({
          ingredient: key,
          walmart_url: cleanUrl,
          valid: Boolean(parsed.id),
          us_item_id: parsed.id,
        });
      }
      return out;
    }

    // === Modal State Lifecycle & Bulk Alignment API Actions ===

    /** Initializes review draft state, opens the modal shell, and loads ranked unmatched ingredients. */
    async _openWalmartMissingReview() {
      if (!window.HubModal) return;
      this._wmReviewDraft = {
        loading: true,
        submitting: false,
        error: '',
        q: '',
        visibleCount: 50,
        items: [],
        summary: {},
        links: {},
        lastSaved: [],
        lastErrors: [],
      };
      this._renderWalmartMissingReviewModal();
      await this._loadWalmartMissingReviewData();
    }

    /** Fetches up to 500 unmatched cookbook ingredients sorted by recipe occurrence count. */
    async _loadWalmartMissingReviewData() {
      const d = this._wmReviewDraft;
      if (!d) return;
      d.loading = true;
      d.error = '';
      this._renderWalmartMissingReviewModal();
      try {
        const res = await this._apiCmd('walmart_missing_review', { limit: '500' });
        if (!this._wmReviewDraft) return;
        d.items = Array.isArray(res.items) ? res.items : [];
        d.summary = res.summary || {};
      } catch (err) {
        if (this._wmReviewDraft) d.error = err.message || 'Could not load missing ingredients';
      } finally {
        if (this._wmReviewDraft) {
          d.loading = false;
          this._renderWalmartMissingReviewModal();
        }
      }
    }

    /** Submits all pasted Walmart links in one batch (`meals_walmart_align_bulk`) and refreshes dependent views. */
    async _submitWalmartMissingReviewLinks() {
      const d = this._wmReviewDraft;
      if (!d || d.submitting) return;
      const allPending = this._getPendingReviewEntries();
      if (!allPending.length) {
        this._toast('Paste at least one Walmart link or Item ID first', 'warn');
        return;
      }
      const invalid = allPending.filter((e) => !e.valid);
      if (invalid.length && invalid.length === allPending.length) {
        this._toast('None of the pasted values contain a valid Walmart /ip/ link or 5–15 digit Item ID', 'warn');
        return;
      }

      d.submitting = true;
      d.lastSaved = [];
      d.lastErrors = [];
      this._renderWalmartMissingReviewModal();

      try {
        const res = await this._apiServiceOrPost(
          'meals_walmart_align_bulk',
          'meals_hub',
          'walmart_align_bulk',
          {
            entries: allPending.map((e) => ({
              ingredient: e.ingredient,
              walmart_url: e.walmart_url,
            })),
          }
        );
        if (!this._wmReviewDraft) return;
        const saved = Array.isArray(res.saved) ? res.saved : [];
        const errs = Array.isArray(res.errors) ? res.errors : [];
        d.lastSaved = saved;
        d.lastErrors = errs;
        for (const s of saved) {
          if (s && s.ingredient) delete d.links[s.ingredient];
        }
        const al = res.alignment || {};
        const pctTxt = al.overall_pct != null ? ` · Cookbook now ${al.overall_pct}% matched` : '';
        this._toast(
          `🔵 Extracted & updated ${saved.length} Walmart match${saved.length === 1 ? '' : 'es'}${pctTxt}!`,
          'success',
          4200
        );
        await this._loadWalmartMissingReviewData();
        // Refresh Recipe Book badges & any open reader/cart modals
        if (this._tab === 'book' && typeof this._fetchRecipes === 'function') {
          void this._fetchRecipes(true);
        }
        if (this._wmCartDraft && typeof this._reloadMealsWalmartCartData === 'function') {
          void this._reloadMealsWalmartCartData();
        }
        if (this._readerDraft && this._readerDraft.slug && typeof this._openRecipeReader === 'function') {
          void this._openRecipeReader(this._readerDraft.slug);
        }
      } catch (err) {
        this._toast(`⚠️ ${err.message || 'Could not extract and update Walmart matches'}`, 'error');
      } finally {
        if (this._wmReviewDraft) {
          this._wmReviewDraft.submitting = false;
          this._renderWalmartMissingReviewModal();
        }
      }
    }

    // === Sticky Submit Bar & Modal Shell Rendering ===

    /** Updates the sticky batch-submit button and valid/invalid counters in-place during typing. */
    _updateWalmartReviewSubmitBar(body) {
      const d = this._wmReviewDraft;
      if (!d || !body) return;
      const pending = this._getPendingReviewEntries();
      const validCnt = pending.filter((p) => p.valid).length;
      const invalidCnt = pending.length - validCnt;
      const btn = body.querySelector('#wmrSubmitBtn');
      if (btn) {
        btn.disabled = d.submitting || validCnt === 0;
        btn.textContent = d.submitting
          ? '⏳ Extracting & Updating…'
          : `💾 Auto-Extract & Update (${validCnt})`;
      }
      const stat = body.querySelector('#wmrPendingStat');
      if (stat) {
        if (validCnt > 0) {
          stat.innerHTML = `<span class="hub-pill ok" style="font-size:11px;">✓ ${validCnt} link${validCnt === 1 ? '' : 's'} ready</span>${invalidCnt ? ` <span class="hub-pill err" style="font-size:11px;">⚠️ ${invalidCnt} invalid</span>` : ''}`;
        } else if (invalidCnt > 0) {
          stat.innerHTML = `<span class="hub-pill err" style="font-size:11px;">⚠️ ${invalidCnt} link${invalidCnt === 1 ? '' : 's'} missing Walmart Item ID</span>`;
        } else {
          stat.innerHTML = `<span style="font-size:11.5px;color:#94a3b8;">Paste Walmart links below, then submit all at once</span>`;
        }
      }
      const clrBtn = body.querySelector('#wmrClearLinksBtn');
      if (clrBtn) clrBtn.style.display = pending.length ? '' : 'none';
    }

    /** Mounts the persistent review modal shell once, then refreshes coverage banner, feedback, and list slots. */
    _renderWalmartMissingReviewModal() {
      if (!window.HubModal) return;
      if (!this._wmReviewDraft) {
        window.HubModal.closePortal('meals-walmart-review', true);
        return;
      }
      const d = this._wmReviewDraft;
      const portal = window.HubModal.getPortal('meals-walmart-review', {
        title: '🔵 Missing Ingredient Match Review',
        maxWidth: '920px',
        flush: false,
        extraCss: this._getModalExtraCss(),
        onClose: () => { this._wmReviewDraft = null; },
      });
      portal.open();
      const body = portal.bodyEl;

      // Mount persistent shell once so typing in search or pasting Walmart links never loses focus
      if (!body.querySelector('[data-wmr-shell="1"]')) {
        body.innerHTML = `
          <div class="wmr-wrap" data-wmr-shell="1">
            <div id="wmrBannerMount"></div>
            <div id="wmrFeedbackMount"></div>
            <div class="wmr-sticky-bar">
              <div class="wmr-search-row">
                <input
                  type="search"
                  class="hub-input"
                  id="wmrSearchInput"
                  value="${this._esc(d.q || '')}"
                  placeholder="Filter missing ingredients or recipe names..."
                  style="flex:1 1 220px;padding:8px 11px;font-size:13px;"
                  autocomplete="off"
                >
                <button type="button" class="hub-btn xs ghost" id="wmrClearLinksBtn" style="display:none;">Clear Inputs</button>
                <button type="button" class="hub-btn mwm-cta-btn sm" id="wmrSubmitBtn" disabled>
                  💾 Auto-Extract &amp; Update (0)
                </button>
              </div>
              <div id="wmrPendingStat"></div>
            </div>
            <div id="wmrListMount"></div>
          </div>
        `;

        const sIn = body.querySelector('#wmrSearchInput');
        if (sIn) {
          sIn.addEventListener('input', () => {
            if (!this._wmReviewDraft) return;
            this._wmReviewDraft.q = sIn.value;
            this._wmReviewDraft.visibleCount = 50;
            this._renderWalmartMissingReviewList(body);
          });
        }
        body.querySelector('#wmrSubmitBtn')?.addEventListener('click', () => {
          void this._submitWalmartMissingReviewLinks();
        });
        body.querySelector('#wmrClearLinksBtn')?.addEventListener('click', () => {
          if (!this._wmReviewDraft) return;
          this._wmReviewDraft.links = {};
          this._renderWalmartMissingReviewList(body);
          this._updateWalmartReviewSubmitBar(body);
        });
      }

      // Banner
      const bannerMount = body.querySelector('#wmrBannerMount');
      if (bannerMount) {
        const s = d.summary || {};
        const isSyncing = Boolean(s.indexing || (s.recipes_total > 0 && Number(s.indexed_detailed || 0) < s.recipes_total));
        const syncNote = isSyncing
          ? ` · <span style="color:#fde68a;">⏳ Syncing ${s.indexed_detailed || 0}/${s.recipes_total}…</span>`
          : '';
        bannerMount.innerHTML = `
          <div class="mwm-banner">
            <div style="min-width:0;flex:1;">
              <div style="font-weight:900;font-size:14.5px;color:#fff;">📊 Unmatched Cookbook Ingredients (Most → Least Missing)</div>
              <div style="font-size:12px;color:#bae6fd;margin-top:3px;">
                ${s.recipes_total
                  ? `Cookbook coverage: <strong>${s.overall_pct ?? 0}%</strong> (${s.matched_occurrences || 0} matched · ${s.missing_occurrences || 0} missing across ${s.recipes_total} recipes) · <strong>${s.unique_missing || d.items.length}</strong> unique missing ingredients${s.overrides_count ? ` · 📌 ${s.overrides_count} pinned` : ''}${syncNote}`
                  : 'Scanning all recipes to find your highest-impact missing Walmart ingredients…'}
              </div>
            </div>
            <button type="button" class="hub-btn xs" id="wmrRefreshBtn" ${d.loading ? 'disabled' : ''}>${d.loading ? '⏳' : '↻ Refresh'}</button>
          </div>
        `;
        bannerMount.querySelector('#wmrRefreshBtn')?.addEventListener('click', () => {
          void this._loadWalmartMissingReviewData();
        });
      }

      // Confirmation / Error feedback from last bulk submit
      const fbMount = body.querySelector('#wmrFeedbackMount');
      if (fbMount) {
        if (d.lastSaved.length || d.lastErrors.length) {
          fbMount.innerHTML = `
            <div class="wmr-feedback">
              ${d.lastSaved.length ? `
                <div style="font-weight:800;font-size:12.5px;color:#a7f3d0;">
                  ✅ Auto-extracted &amp; pinned ${d.lastSaved.length} match${d.lastSaved.length === 1 ? '' : 'es'} across all recipes:
                </div>
                <div class="wmr-fb-chips">
                  ${d.lastSaved.map((sv) => `
                    <span class="hub-pill ok" style="font-size:11px;">
                      ${this._esc(sv.ingredient)} → ${this._esc(sv.name)}${sv.price ? ` ($${Number(sv.price).toFixed(2)})` : ''}
                    </span>
                  `).join('')}
                </div>
              ` : ''}
              ${d.lastErrors.length ? `
                <div style="font-weight:800;font-size:12px;color:#fecaca;margin-top:${d.lastSaved.length ? '6px' : '0'};">
                  ⚠️ Could not extract ${d.lastErrors.length} link${d.lastErrors.length === 1 ? '' : 's'}:
                  ${d.lastErrors.map((e) => `${this._esc(e.ingredient)} (${this._esc(e.error)})`).join('; ')}
                </div>
              ` : ''}
            </div>
          `;
        } else {
          fbMount.innerHTML = '';
        }
      }

      this._updateWalmartReviewSubmitBar(body);
      this._renderWalmartMissingReviewList(body);
    }

    // === Filterable Missing-Ingredient List Rendering & Inline Validation ===

    /** Renders the filtered, incrementally paginated (50/step) list of unmatched ingredients with inline URL validation. */
    _renderWalmartMissingReviewList(body) {
      const d = this._wmReviewDraft;
      const listMount = body && body.querySelector('#wmrListMount');
      if (!d || !listMount) return;

      if (d.loading) {
        listMount.innerHTML = `<div class="hub-empty"><span class="hub-spinner"></span><div style="margin-top:10px;">Aggregating missing ingredients across your cookbook…</div></div>`;
        return;
      }
      if (d.error) {
        listMount.innerHTML = `<div class="hub-empty" style="color:#fecaca;">⚠️ ${this._esc(d.error)}</div>`;
        return;
      }

      const qToks = String(d.q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
      const filtered = qToks.length
        ? d.items.filter((it) => {
            const recTxt = (it.sample_recipes || []).map((r) => r.name || '').join(' ');
            const hay = `${it.walmart_key || ''} ${it.sample_raw || ''} ${recTxt}`.toLowerCase();
            return qToks.every((t) => hay.includes(t));
          })
        : d.items;

      if (!filtered.length) {
        const s = d.summary || {};
        const isSyncing = Boolean(s.indexing || (s.recipes_total > 0 && Number(s.indexed_detailed || 0) < s.recipes_total));
        if (!qToks.length && isSyncing) {
          listMount.innerHTML = `
            <div class="hub-empty">
              <span class="hub-spinner"></span>
              <div style="margin-top:10px;font-weight:800;color:#fef3c7;">
                Syncing recipe details from Mealie (${s.indexed_detailed || 0}/${s.recipes_total})…
              </div>
              <div style="font-size:12px;color:#94a3b8;margin-top:4px;">Hit Refresh in a few seconds once indexing finishes.</div>
            </div>
          `;
          return;
        }
        listMount.innerHTML = `
          <div class="hub-empty">
            <div style="font-size:30px;margin-bottom:6px;">${qToks.length ? '🔍' : '🎉'}</div>
            <div style="font-weight:800;color:#fef3c7;">
              ${qToks.length ? 'No missing ingredients match that filter' : 'Every buyable ingredient in your cookbook is matched to Walmart!'}
            </div>
          </div>
        `;
        return;
      }

      const shown = filtered.slice(0, d.visibleCount || 50);
      const rem = filtered.length - shown.length;

      listMount.innerHTML = `
        <div class="wmr-list">
          ${shown.map((it) => {
            const key = it.walmart_key || '';
            const linkVal = (d.links && d.links[key]) || '';
            const parsed = this._parseWalmartReviewInput(linkVal);
            const recs = Array.isArray(it.sample_recipes) ? it.sample_recipes : [];
            const extraRecs = Math.max(0, Number(it.recipe_count || 0) - recs.length);
            const statusHtml = parsed.empty
              ? ''
              : (parsed.id
                ? `<span class="hub-pill ok wmr-id-pill">✓ ID ${this._esc(parsed.id)}</span>`
                : `<span class="hub-pill err wmr-id-pill">⚠️ Invalid link</span>`);
            return `
              <div class="wmr-row ${parsed.id ? 'has-link' : ''}" data-wmr-row="${this._esc(key)}">
                <div class="wmr-row-head">
                  <div class="wmr-row-info">
                    <span class="wmr-cnt-badge" title="Missing in ${it.recipe_count} recipe${it.recipe_count === 1 ? '' : 's'}">
                      ${it.recipe_count} recipe${it.recipe_count === 1 ? '' : 's'}
                    </span>
                    <span class="wmr-ing-name">${this._esc(key)}</span>
                  </div>
                  <a
                    class="hub-btn xs ghost"
                    href="${this._esc(it.walmart_search_url || this._mealsWalmartSearchUrl(key))}"
                    target="_blank"
                    rel="noopener noreferrer"
                    style="text-decoration:none;flex-shrink:0;"
                  >🔍 Walmart ↗</a>
                </div>
                ${recs.length ? `
                  <div class="wmr-recipes-line">
                    Missing in: ${recs.map((r) => this._esc(r.name)).join(', ')}${extraRecs > 0 ? ` + ${extraRecs} more` : ''}
                  </div>
                ` : ''}
                <div class="wmr-link-row">
                  <input
                    type="url"
                    class="hub-input wmr-link-in"
                    data-wmr-link="${this._esc(key)}"
                    value="${this._esc(linkVal)}"
                    placeholder="Paste Walmart product link (walmart.com/ip/...) or Item ID"
                    autocomplete="off"
                  >
                  <span class="wmr-row-status" data-wmr-status="${this._esc(key)}">${statusHtml}</span>
                </div>
              </div>
            `;
          }).join('')}
        </div>
        ${rem > 0 ? `
          <div style="display:flex;justify-content:center;gap:8px;flex-wrap:wrap;padding-top:10px;">
            <button type="button" class="hub-btn sm" id="wmrLoadMoreBtn">Load 50 More (${rem} remaining)</button>
            <button type="button" class="hub-btn sm ghost" id="wmrShowAllBtn">Show All (${filtered.length})</button>
          </div>
        ` : ''}
      `;

      // Bind inline Walmart link inputs (in-place badge & counter updates — zero focus loss!)
      listMount.querySelectorAll('[data-wmr-link]').forEach((inp) => {
        inp.addEventListener('input', () => {
          if (!this._wmReviewDraft) return;
          const key = inp.getAttribute('data-wmr-link') || '';
          const val = inp.value;
          if (val.trim()) this._wmReviewDraft.links[key] = val;
          else delete this._wmReviewDraft.links[key];

          const parsed = this._parseWalmartReviewInput(val);
          const row = inp.closest('.wmr-row');
          if (row) row.classList.toggle('has-link', Boolean(parsed.id));
          const stSlot = row && row.querySelector('.wmr-row-status');
          if (stSlot) {
            if (parsed.empty) stSlot.innerHTML = '';
            else if (parsed.id) stSlot.innerHTML = `<span class="hub-pill ok wmr-id-pill">✓ ID ${this._esc(parsed.id)}</span>`;
            else stSlot.innerHTML = `<span class="hub-pill err wmr-id-pill">⚠️ Invalid link</span>`;
          }
          this._updateWalmartReviewSubmitBar(body);
        });
      });

      listMount.querySelector('#wmrLoadMoreBtn')?.addEventListener('click', () => {
        if (!this._wmReviewDraft) return;
        this._wmReviewDraft.visibleCount = (this._wmReviewDraft.visibleCount || 50) + 50;
        this._renderWalmartMissingReviewList(body);
      });
      listMount.querySelector('#wmrShowAllBtn')?.addEventListener('click', () => {
        if (!this._wmReviewDraft) return;
        this._wmReviewDraft.visibleCount = filtered.length;
        this._renderWalmartMissingReviewList(body);
      });
    }
  }

  // === Mixin Descriptor Export ===

  const desc = Object.getOwnPropertyDescriptors(_MealsMixin_walmartReview.prototype);
  delete desc.constructor;
  window.HubMealsMixins.walmartReview = desc;
})();

/**
 * Shopping Hub Submodule — Active Item Editor & Enrichment Modal (shop-edit.js) v1
 *
 * Role in UnifiedShoppingHub:
 *   Provides the `shop-edit` `<hub-modal>` workflow mixed onto `UnifiedShoppingHub.prototype`
 *   via `window.HubShoppingMixins.edit`. Handles editing active list items (name, brand,
 *   whole-number quantity, aisle, note, default & per-store pricing, Weekly Staple flag),
 *   Open Food Facts metadata enrichment, AI/store price estimation lookup, soft removal from
 *   the active list, and 2-step permanent purge from list + history.
 */
(() => {
  // Idempotent load guard so hot-reloads only overwrite when VER increases.
  const VER = 1;
  window.HubShoppingMixins = window.HubShoppingMixins || {};
  if ((window.HubShoppingMixins.__ver_edit || 0) >= VER && window.HubShoppingMixins.edit) return;
  window.HubShoppingMixins.__ver_edit = VER;

  const { CANONICAL_NUTRIENT_CLAIMS, CLAIM_PRESET_CHIPS } = window.HubShoppingConst || {};

  class _ShopMixin_edit {
  // ===========================================================================
  // Modal 1: Active Item Editor (shop-edit) — Draft Lifecycle & DOM Sync
  // ===========================================================================

  /**
   * Opens the `shop-edit` modal for an active list item, seeding `_editDraft`.
   * Falls back to matching product history (by normalized name) for metadata fields
   * that may not yet be copied onto the active list row (department, UPC, Walmart ID,
   * claims, allergens, ingredients, staple status).
   */
  _openEditModal(itemId) {
    if (!window.HubModal) return;
    const item = (this._data && Array.isArray(this._data.items))
      ? this._data.items.find((i) => i.id === itemId)
      : null;
    if (!item) return;

    const history = (this._data && Array.isArray(this._data.history)) ? this._data.history : [];
    const histMatch = history.find((h) => String(h.name || '').trim().toLowerCase() === String(item.name || '').trim().toLowerCase());
    const spCopy = {};
    if (item.store_prices && typeof item.store_prices === 'object') {
      for (const [sid, v] of Object.entries(item.store_prices)) {
        const p = this._parseStorePriceEntry(v);
        if (p) spCopy[sid] = { price: p.price, source: p.source };
      }
    }

    const department = String(item.department || (histMatch && histMatch.department) || '').trim();
    const upc = String(item.upc || (histMatch && histMatch.upc) || '').trim();
    const us_item_id = String(item.us_item_id || item.usItemId || (histMatch && (histMatch.us_item_id || histMatch.usItemId)) || '').trim();
    const nutrient_claims = Array.isArray(item.nutrient_claims) && item.nutrient_claims.length
      ? item.nutrient_claims.slice()
      : (Array.isArray(histMatch && histMatch.nutrient_claims) ? histMatch.nutrient_claims.slice() : []);
    const allergens = Array.isArray(item.allergens) && item.allergens.length
      ? item.allergens.slice()
      : (Array.isArray(histMatch && histMatch.allergens) ? histMatch.allergens.slice() : []);
    const ingredients = String(item.ingredients || (histMatch && histMatch.ingredients) || '').trim();

    this._clearEdPurgeTimer();
    this._editDraft = {
      id: item.id,
      name: item.name || '',
      brand: item.brand || '',
      qty: String(this._displayQtyNum(item)),
      aisle: item.aisle || 'other',
      note: item.note || '',
      price: item.price != null && Number(item.price) > 0 ? String(Number(item.price).toFixed(2)) : '',
      price_source: item.price_source === 'exact' ? 'exact' : 'est',
      stores: Array.isArray(item.stores) ? item.stores.slice() : [],
      store_prices: spCopy,
      image_url: item.image_url || '',
      is_staple: Boolean(item.is_staple || (histMatch && histMatch.is_staple)),
      department,
      upc,
      us_item_id,
      nutrient_claims,
      allergens,
      ingredients,
      claimQuickAdd: '',
      nutritionOpen: Boolean(department || upc || us_item_id || nutrient_claims.length || allergens.length || ingredients),
      busy: false,
      purgeArmed: false,
      lookingUp: false,
      enriching: false,
    };
    this._renderEditModal();
  }

  /**
   * Appends comma-separated tokens into `existingList` with case-insensitive deduplication.
   * Used for quick-added claims, allergen CSV parsing, and Open Food Facts merges.
   */
  _mergeDraftCsvList(existingList, rawCsv) {
    const out = Array.isArray(existingList) ? existingList.slice() : [];
    const seen = new Set(out.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean));
    String(rawCsv || '').split(',').forEach((part) => {
      const val = part.trim();
      const key = val.toLowerCase();
      if (val && !seen.has(key)) {
        seen.add(key);
        out.push(val);
      }
    });
    return out;
  }

  /**
   * Snapshots live modal DOM inputs back into `_editDraft` before any toggle button
   * triggers a full re-render, preventing unsaved text/price edits from being lost.
   */
  _syncEditDraftFromDom(body) {
    if (!body || !this._editDraft) return;
    const g = (id) => body.querySelector(`#${id}`);
    if (g('edName')) this._editDraft.name = g('edName').value;
    if (g('edBrand')) this._editDraft.brand = g('edBrand').value;
    if (g('edQty')) this._editDraft.qty = g('edQty').value;
    if (g('edAisle')) this._editDraft.aisle = g('edAisle').value;
    if (g('edNote')) this._editDraft.note = g('edNote').value;
    if (g('edPrice')) this._editDraft.price = g('edPrice').value;
    if (g('edDepartment')) this._editDraft.department = g('edDepartment').value;
    if (g('edUpc')) this._editDraft.upc = g('edUpc').value;
    if (g('edUsItemId')) this._editDraft.us_item_id = g('edUsItemId').value;
    if (g('edIngredients')) this._editDraft.ingredients = g('edIngredients').value;
    if (g('edAllergensIn')) {
      this._editDraft.allergens = this._mergeDraftCsvList([], g('edAllergensIn').value);
    }
    if (g('edClaimAddIn')) {
      this._editDraft.claimQuickAdd = g('edClaimAddIn').value;
    }
    body.querySelectorAll('[data-ed-sp]').forEach((inp) => {
      const sid = inp.getAttribute('data-ed-sp');
      const v = inp.value.trim();
      const num = Number.parseFloat(v);
      if (v && Number.isFinite(num) && num > 0) {
        this._editDraft.store_prices[sid] = {
          price: num,
          // Keep 'est' provenance only if the user left the prefilled estimate untouched.
          source: inp.dataset.source === 'est' && inp.dataset.origVal === v ? 'est' : 'exact',
        };
      } else {
        delete this._editDraft.store_prices[sid];
      }
    });
  }

  // ===========================================================================
  // Modal Rendering & Interactive Event Wiring
  // ===========================================================================

  /**
   * Renders the `shop-edit` modal body from `_editDraft`, preserving scroll offset,
   * and wires quantity steppers, nutrition/claims toggles, Open Food Facts enrichment,
   * multi-store price lookup, soft remove, 2-step permanent purge, and save.
   */
  _renderEditModal() {
    if (!window.HubModal) return;
    if (!this._editDraft) {
      window.HubModal.closePortal('shop-edit', true);
      return;
    }
    const d = this._editDraft;
    const aisles = this._getAisles();
    const settings = this._getSettings();
    const storeMap = this._getStoreMap();

    const portal = window.HubModal.getPortal('shop-edit', {
      title: `✏️ Edit · ${d.name || 'Item'}`,
      maxWidth: '590px',
      flush: false,
      extraCss: this._getModalExtraCss(),
      onClose: () => {
        this._clearEdPurgeTimer();
        this._editDraft = null;
      },
    });
    portal.open();
    const body = portal.bodyEl;
    const prevScrollTop = body.scrollTop || 0;

    // Prepend any custom item claims not in the default preset chip list so they stay toggleable.
    const claimSetLower = new Set(d.nutrient_claims.map((c) => c.toLowerCase()));
    const chipClaims = CLAIM_PRESET_CHIPS.slice();
    for (const c of d.nutrient_claims) {
      if (!chipClaims.some((p) => p.toLowerCase() === c.toLowerCase())) {
        chipClaims.unshift(c);
      }
    }
    const nutBadges = [];
    if (d.department) nutBadges.push('Dept');
    if (d.us_item_id) nutBadges.push('Walmart ID');
    if (d.nutrient_claims.length) nutBadges.push(`${d.nutrient_claims.length} claim${d.nutrient_claims.length === 1 ? '' : 's'}`);
    if (d.allergens.length) nutBadges.push(`⚠️ ${d.allergens.length}`);
    if (d.ingredients) nutBadges.push('Ingr.');

    body.innerHTML = `
      <div class="sm-form">
        ${d.image_url ? `
          <div class="sm-scan-preview">
            <img class="sm-scan-img" src="${this._esc(d.image_url)}" alt="">
            <div style="font-size:12px;color:#cbd5e1;">Product photo attached</div>
          </div>
        ` : ''}

        <div class="sm-row">
          <div class="sm-field">
            <label class="sm-lbl" for="edName">Item Name</label>
            <input class="sm-input" id="edName" value="${this._esc(d.name)}">
          </div>
          <div class="sm-field">
            <label class="sm-lbl" for="edBrand">Brand</label>
            <input class="sm-input" id="edBrand" value="${this._esc(d.brand)}" placeholder="Optional">
          </div>
        </div>

        <div class="sm-row">
          <div class="sm-field">
            <label class="sm-lbl" for="edQty">Quantity</label>
            <div class="ed-qty-wrap">
              <button type="button" class="ed-qty-btn" id="edQtyDec" title="Decrease quantity" aria-label="Decrease quantity">−</button>
              <input class="sm-input ed-qty-input" id="edQty" inputmode="numeric" value="${this._esc(d.qty)}" placeholder="1">
              <button type="button" class="ed-qty-btn" id="edQtyInc" title="Increase quantity" aria-label="Increase quantity">+</button>
            </div>
          </div>
          <div class="sm-field">
            <label class="sm-lbl" for="edAisle">Aisle</label>
            <select class="sm-select" id="edAisle">
              ${aisles.map((a) => `<option value="${this._esc(a.id)}" ${d.aisle === a.id ? 'selected' : ''}>${a.emoji} ${this._esc(a.name)}</option>`).join('')}
            </select>
          </div>
        </div>

        <div class="sm-row">
          <div class="sm-field">
            <label class="sm-lbl" for="edNote">Note</label>
            <input class="sm-input" id="edNote" value="${this._esc(d.note)}" placeholder="Size, flavor, coupon...">
          </div>
          <div class="sm-field">
            <label class="sm-lbl" for="edPrice">Default Price ($)</label>
            <input class="sm-input" id="edPrice" type="number" step="0.01" min="0" value="${this._esc(d.price)}" placeholder="0.00">
          </div>
        </div>

        <div class="sm-toggle-row">
          <div>
            <div style="font-weight:800;color:#f8fafc;">⭐ Weekly Staple</div>
            <div style="font-size:11.5px;color:#94a3b8;">Pin to 1-tap Weekly Staples shelf</div>
          </div>
          <button type="button" class="sm-chip ${d.is_staple ? 'on' : ''}" id="edStapleBtn">
            ${d.is_staple ? '⭐ Staple ON' : '☆ Staple OFF'}
          </button>
        </div>

        <div class="sm-card">
          <div class="ed-collapse-head ${d.nutritionOpen ? '' : 'collapsed'}" id="edNutritionToggle">
            <span style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0;">
              <span class="sm-lbl" style="color:#e2e8f0;">🧬 Claims, Department &amp; Ingredients</span>
              ${nutBadges.length
                ? `<span class="panel-count-pill">${this._esc(nutBadges.join(' · '))}</span>`
                : `<span style="font-size:11px;color:#64748b;font-weight:700;">Tap to view / enrich</span>`}
            </span>
            <span class="ed-chev">▼</span>
          </div>

          ${d.nutritionOpen ? `
            <div style="display:flex;flex-direction:column;gap:10px;padding-top:4px;border-top:1px solid rgba(148,163,184,0.14);">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                <span style="font-size:11.5px;color:#94a3b8;">Fetch nutrition claims, allergens &amp; ingredients by UPC or name</span>
                <button type="button" class="sm-btn primary" id="edEnrichBtn" ${d.enriching || d.busy ? 'disabled' : ''} style="padding:6px 11px;font-size:12px;">
                  ${d.enriching ? '⏳ Looking up...' : '🔍 Lookup via Open Food Facts'}
                </button>
              </div>

              <div class="sm-field">
                <label class="sm-lbl" for="edDepartment">Department</label>
                <input class="sm-input" id="edDepartment" value="${this._esc(d.department)}" placeholder="e.g. Food > Pantry > Canned goods">
              </div>

              <div class="sm-row">
                <div class="sm-field">
                  <label class="sm-lbl" for="edUpc">UPC / Barcode</label>
                  <input class="sm-input" id="edUpc" value="${this._esc(d.upc)}" placeholder="e.g. 078742100456" inputmode="numeric">
                </div>
                <div class="sm-field">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                    <label class="sm-lbl" for="edUsItemId">Walmart Item ID</label>
                    <a class="ed-wm-link" id="edOpenWalmartLink" href="${this._esc(this._walmartProductUrl(d.us_item_id) || '#')}" target="_blank" rel="noopener noreferrer" style="${d.us_item_id.trim() ? '' : 'display:none;'}">🔗 Open on Walmart ↗</a>
                  </div>
                  <input class="sm-input" id="edUsItemId" value="${this._esc(d.us_item_id)}" placeholder="e.g. 10450114" inputmode="numeric">
                </div>
              </div>

              <div class="sm-field">
                <span class="sm-lbl">Nutrient / Dietary Claims</span>
                <div class="sm-chips">
                  ${chipClaims.map((claim) => {
                    const on = claimSetLower.has(claim.toLowerCase());
                    const st = this._claimBadgeStyle(claim);
                    return `
                      <button type="button" class="sm-chip ${on ? 'on' : ''}" data-ed-claim="${this._esc(claim)}" style="--chip-col:${st.color};padding:4px 9px;font-size:11.5px;">
                        <span>${st.emoji} ${this._esc(claim)}</span>
                      </button>
                    `;
                  }).join('')}
                </div>
                <div style="display:flex;gap:6px;margin-top:4px;">
                  <input class="sm-input" id="edClaimAddIn" list="edClaimDatalist" value="${this._esc(d.claimQuickAdd)}" placeholder="Quick-add claims (comma-separated, e.g. Fat-Free, Cage-Free)...">
                  <button type="button" class="sm-btn" id="edClaimAddBtn" style="padding:6px 11px;font-size:12px;flex-shrink:0;">+ Add</button>
                  <datalist id="edClaimDatalist">
                    ${CANONICAL_NUTRIENT_CLAIMS.map((c) => `<option value="${this._esc(c)}"></option>`).join('')}
                  </datalist>
                </div>
              </div>

              <div class="sm-field">
                <span class="sm-lbl">Allergens</span>
                ${d.allergens.length ? `
                  <div class="sm-chips" style="margin-bottom:3px;">
                    ${d.allergens.map((alg, idx) => `
                      <span class="allergen-pill">
                        <span>⚠️ ${this._esc(alg)}</span>
                        <button type="button" data-ed-rm-allergen="${idx}" title="Remove allergen">✕</button>
                      </span>
                    `).join('')}
                  </div>
                ` : ''}
                <input class="sm-input" id="edAllergensIn" value="${this._esc(d.allergens.join(', '))}" placeholder="Comma-separated allergens (e.g. Milk, Wheat, Soy)">
              </div>

              <div class="sm-field">
                <label class="sm-lbl" for="edIngredients">Ingredients</label>
                <textarea class="sm-textarea" id="edIngredients" style="min-height:74px;font-family:inherit;font-size:12.5px;" placeholder="Ingredients list...">${this._esc(d.ingredients)}</textarea>
              </div>
            </div>
          ` : ''}
        </div>

        <div class="sm-card">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <span class="sm-lbl">🏬 Stores (Multi-Select)</span>
            <button type="button" class="sm-btn" id="edLookupBtn" ${d.lookingUp ? 'disabled' : ''}>
              ${d.lookingUp ? '⏳ Looking up...' : '✨ Lookup Prices'}
            </button>
          </div>
          <div class="sm-chips">
            ${settings.stores.map((st) => {
              const on = d.stores.includes(st.id);
              return `
                <button type="button" class="sm-chip ${on ? 'on' : ''}" data-ed-store="${this._esc(st.id)}" style="--chip-col:${this._esc(st.color || '#38bdf8')};">
                  <span class="sm-dot" style="background:${this._esc(st.color || '#38bdf8')};"></span>
                  <span>${this._esc(st.short || st.name)}</span>
                </button>
              `;
            }).join('')}
          </div>
          ${d.stores.length ? `
            <div style="display:flex;flex-direction:column;gap:6px;margin-top:4px;">
              <div class="sm-lbl">Exact / Est. Per-Store Prices</div>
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
                    <input class="sm-input" type="number" step="0.01" min="0" placeholder="$0.00" data-ed-sp="${this._esc(sid)}" data-source="${this._esc(src)}" data-orig-val="${this._esc(valStr)}" value="${this._esc(valStr)}">
                    <span style="font-size:11px;font-weight:800;color:${src === 'exact' ? '#6ee7b7' : '#fde68a'};">${valStr ? (src === 'exact' ? 'EXACT' : 'EST') : '—'}</span>
                  </div>
                `;
              }).join('')}
            </div>
          ` : '<div style="font-size:12px;color:#94a3b8;">Tap any store above to assign stores &amp; compare prices.</div>'}
        </div>

        <div class="sm-actions">
          <div style="display:flex;gap:7px;flex-wrap:wrap;align-items:center;">
            <button type="button" class="sm-btn subtle" id="edDeleteBtn" title="Remove from active list only (keeps history)" ${d.busy ? 'disabled' : ''}>Remove</button>
            <button type="button" class="sm-btn danger${d.purgeArmed ? ' armed' : ''}" id="edPurgeBtn" title="Delete permanently from active list, history, and Weekly Staples" ${d.busy ? 'disabled' : ''}>${d.purgeArmed ? '⚠️ Tap again to purge' : '🗑️ Delete Forever'}</button>
          </div>
          <div style="display:flex;gap:8px;">
            <button type="button" class="sm-btn" id="edCancelBtn">Cancel</button>
            <button type="button" class="sm-btn primary" id="edSaveBtn" ${d.busy ? 'disabled' : ''}>💾 Save Changes</button>
          </div>
        </div>
      </div>
    `;

    if (prevScrollTop > 0) body.scrollTop = prevScrollTop;

    const edQtyIn = body.querySelector('#edQty');
    const edQtyDec = body.querySelector('#edQtyDec');
    const edQtyInc = body.querySelector('#edQtyInc');
    const syncEdQtyBtns = () => {
      if (!edQtyIn) return;
      const curNum = this._displayQtyNum({ qty: edQtyIn.value });
      if (edQtyDec) edQtyDec.disabled = curNum <= 1;
      if (edQtyInc) edQtyInc.disabled = curNum >= 99;
    };
    syncEdQtyBtns();
    if (edQtyIn) {
      edQtyIn.addEventListener('input', () => {
        d.qty = edQtyIn.value;
        syncEdQtyBtns();
      });
    }
    if (edQtyDec) {
      edQtyDec.addEventListener('click', () => {
        const cur = edQtyIn ? edQtyIn.value : d.qty;
        const next = this._stepQty(cur, null, -1);
        d.qty = next.qty;
        if (edQtyIn) edQtyIn.value = next.qty;
        syncEdQtyBtns();
      });
    }
    if (edQtyInc) {
      edQtyInc.addEventListener('click', () => {
        const cur = edQtyIn ? edQtyIn.value : d.qty;
        const next = this._stepQty(cur, null, 1);
        d.qty = next.qty;
        if (edQtyIn) edQtyIn.value = next.qty;
        syncEdQtyBtns();
      });
    }

    body.querySelector('#edStapleBtn')?.addEventListener('click', () => {
      this._syncEditDraftFromDom(body);
      d.is_staple = !d.is_staple;
      this._renderEditModal();
    });

    body.querySelector('#edNutritionToggle')?.addEventListener('click', () => {
      this._syncEditDraftFromDom(body);
      d.nutritionOpen = !d.nutritionOpen;
      this._renderEditModal();
    });

    body.querySelectorAll('[data-ed-claim]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this._syncEditDraftFromDom(body);
        const claim = btn.getAttribute('data-ed-claim');
        if (!claim) return;
        const idx = d.nutrient_claims.findIndex((c) => c.toLowerCase() === claim.toLowerCase());
        if (idx >= 0) d.nutrient_claims.splice(idx, 1);
        else d.nutrient_claims.push(claim);
        this._renderEditModal();
      });
    });

    const addQuickClaims = () => {
      this._syncEditDraftFromDom(body);
      if (!String(d.claimQuickAdd || '').trim()) return;
      d.nutrient_claims = this._mergeDraftCsvList(d.nutrient_claims, d.claimQuickAdd);
      d.claimQuickAdd = '';
      this._renderEditModal();
    };
    body.querySelector('#edClaimAddBtn')?.addEventListener('click', addQuickClaims);
    body.querySelector('#edClaimAddIn')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addQuickClaims();
      }
    });

    body.querySelectorAll('[data-ed-rm-allergen]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this._syncEditDraftFromDom(body);
        const idx = Number(btn.getAttribute('data-ed-rm-allergen'));
        if (idx >= 0 && idx < d.allergens.length) {
          d.allergens.splice(idx, 1);
          this._renderEditModal();
        }
      });
    });

    body.querySelector('#edUsItemId')?.addEventListener('input', (e) => {
      const val = e.target.value.trim();
      d.us_item_id = e.target.value;
      const link = body.querySelector('#edOpenWalmartLink');
      if (link) {
        const wmHref = this._walmartProductUrl(val);
        if (wmHref) {
          link.href = wmHref;
          link.style.display = '';
        } else {
          link.style.display = 'none';
        }
      }
    });

    // --- Open Food Facts metadata enrichment (non-destructive merge into draft) ---
    body.querySelector('#edEnrichBtn')?.addEventListener('click', async () => {
      this._syncEditDraftFromDom(body);
      d.enriching = true;
      d.nutritionOpen = true;
      this._renderEditModal();
      try {
        const res = await this._apiCmd('enrich_product', {
          id: d.id,
          upc: d.upc.trim(),
          name: d.name.trim(),
        });
        const itemsList = (res.status && res.status.items) || res.items || (this._data && this._data.items) || [];
        const updated = itemsList.find((i) => i.id === d.id) || {};
        const enr = res.enriched || res.action_result || {};
        const brandVal = enr.brand || updated.brand || '';
        const upcVal = enr.upc || updated.upc || '';
        const usItemVal = enr.us_item_id || updated.us_item_id || '';
        const deptVal = enr.department || updated.department || '';
        const ingVal = enr.ingredients || updated.ingredients || '';
        const algsVal = Array.isArray(enr.allergens) && enr.allergens.length
          ? enr.allergens
          : (Array.isArray(updated.allergens) ? updated.allergens : []);
        const claimsVal = Array.isArray(enr.nutrient_claims) && enr.nutrient_claims.length
          ? enr.nutrient_claims
          : (Array.isArray(updated.nutrient_claims) ? updated.nutrient_claims : []);
        const imgVal = enr.image_url || updated.image_url || '';

        if (brandVal && !d.brand.trim()) d.brand = brandVal;
        if (upcVal) d.upc = upcVal;
        if (usItemVal && !d.us_item_id.trim()) d.us_item_id = usItemVal;
        if (deptVal) d.department = deptVal;
        if (ingVal) d.ingredients = ingVal;
        if (algsVal.length) {
          d.allergens = this._mergeDraftCsvList(d.allergens, algsVal.join(', '));
        }
        if (claimsVal.length) {
          d.nutrient_claims = this._mergeDraftCsvList(d.nutrient_claims, claimsVal.join(', '));
        }
        if (imgVal && !d.image_url) d.image_url = imgVal;

        const gotAny = Boolean(deptVal || ingVal || algsVal.length || claimsVal.length || upcVal);
        if (gotAny) {
          this._toast('🧬 Enriched from Open Food Facts!', 'success');
        } else {
          this._toast(res.note || 'No matching Open Food Facts details found', 'warn');
        }
      } catch (err) {
        this._toast(`⚠️ ${err.message}`, 'error');
      } finally {
        if (this._editDraft) {
          this._editDraft.enriching = false;
          this._renderEditModal();
        }
      }
    });

    body.querySelectorAll('[data-ed-store]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this._syncEditDraftFromDom(body);
        const sid = btn.getAttribute('data-ed-store');
        const idx = d.stores.indexOf(sid);
        if (idx >= 0) d.stores.splice(idx, 1);
        else d.stores.push(sid);
        this._renderEditModal();
      });
    });

    // --- Multi-store price lookup (fills per-store estimates without clobbering exact default price) ---
    body.querySelector('#edLookupBtn')?.addEventListener('click', async () => {
      this._syncEditDraftFromDom(body);
      d.lookingUp = true;
      this._renderEditModal();
      try {
        const res = await this._apiCmd('price_lookup', {
          id: d.id,
          name: d.name,
          stores: d.stores.join(','),
        });
        const updated = (res.items || []).find((i) => i.id === d.id);
        const ar = res.action_result || {};
        const mergedSp = { ...(ar.store_prices || {}), ...((updated && updated.store_prices) || {}) };
        for (const [sid, v] of Object.entries(mergedSp)) {
          const p = this._parseStorePriceEntry(v);
          if (p) d.store_prices[sid] = p;
        }
        const newEst = (updated && updated.price > 0) ? updated.price : ar.est_price;
        if (newEst > 0 && (!d.price || d.price_source !== 'exact')) {
          d.price = Number(newEst).toFixed(2);
          d.price_source = (updated && updated.price_source) || 'est';
        }
        this._toast('✨ Updated estimated NY store prices!', 'success');
      } catch (err) {
        this._toast(`⚠️ ${err.message}`, 'error');
      } finally {
        if (this._editDraft) {
          this._editDraft.lookingUp = false;
          this._renderEditModal();
        }
      }
    });

    // --- Soft remove from active list (cancels any debounced qty write to avoid race conditions) ---
    body.querySelector('#edDeleteBtn')?.addEventListener('click', async () => {
      this._clearEdPurgeTimer();
      d.purgeArmed = false;
      if (this._qtySaveTimers && this._qtySaveTimers.has(d.id)) {
        const pending = this._qtySaveTimers.get(d.id);
        if (pending && pending.timer) clearTimeout(pending.timer);
        this._qtySaveTimers.delete(d.id);
      }
      d.busy = true;
      this._renderEditModal();
      try {
        await this._apiCmd('delete', { id: d.id });
        this._editDraft = null;
        window.HubModal.closePortal('shop-edit', true);
        this._toast('🗑️ Item removed');
      } catch (err) {
        d.busy = false;
        this._renderEditModal();
        this._toast(`⚠️ ${err.message}`, 'error');
      }
    });

    // --- 2-step permanent purge (4s arming window removes item from active list, history & staples) ---
    body.querySelector('#edPurgeBtn')?.addEventListener('click', async () => {
      if (!d || d.busy) return;
      if (!d.purgeArmed) {
        d.purgeArmed = true;
        this._clearEdPurgeTimer();
        const purgeBtn = body.querySelector('#edPurgeBtn');
        if (purgeBtn) {
          purgeBtn.classList.add('armed');
          purgeBtn.textContent = '⚠️ Tap again to purge';
        }
        this._edPurgeTimer = setTimeout(() => {
          this._edPurgeTimer = null;
          if (this._editDraft) {
            this._editDraft.purgeArmed = false;
          }
          // Guard against mutating detached DOM if the modal closed before timeout fired.
          if (body && body.isConnected) {
            const curBtn = body.querySelector('#edPurgeBtn');
            if (curBtn) {
              curBtn.classList.remove('armed');
              curBtn.textContent = '🗑️ Delete Forever';
            }
          }
        }, 4000);
        return;
      }
      this._clearEdPurgeTimer();
      d.purgeArmed = false;
      if (this._qtySaveTimers && this._qtySaveTimers.has(d.id)) {
        const pending = this._qtySaveTimers.get(d.id);
        if (pending && pending.timer) clearTimeout(pending.timer);
        this._qtySaveTimers.delete(d.id);
      }
      const itemName = String(d.name || 'Item').trim();
      d.busy = true;
      this._renderEditModal();
      try {
        await this._apiCmd('delete', { id: d.id, purge: '1' });
        this._editDraft = null;
        window.HubModal.closePortal('shop-edit', true);
        this._toast(`🗑️ Deleted "${itemName}" permanently from list & history`, 'success');
      } catch (err) {
        d.busy = false;
        this._renderEditModal();
        this._toast(`⚠️ ${err.message}`, 'error');
      }
    });

    body.querySelector('#edCancelBtn')?.addEventListener('click', () => {
      this._clearEdPurgeTimer();
      this._editDraft = null;
      window.HubModal.closePortal('shop-edit', true);
    });

    // --- Commit draft edits back to backend (auto-flushes pending quick-add claims) ---
    body.querySelector('#edSaveBtn')?.addEventListener('click', async () => {
      this._clearEdPurgeTimer();
      this._syncEditDraftFromDom(body);
      if (String(d.claimQuickAdd || '').trim()) {
        d.nutrient_claims = this._mergeDraftCsvList(d.nutrient_claims, d.claimQuickAdd);
        d.claimQuickAdd = '';
      }
      if (!d.name.trim()) {
        this._toast('Item name cannot be empty', 'warn');
        return;
      }
      d.busy = true;
      this._renderEditModal();
      try {
        const pNum = Number.parseFloat(d.price);
        const origItem = (this._data && Array.isArray(this._data.items))
          ? this._data.items.find((i) => i.id === d.id)
          : null;
        const origPrice = origItem && origItem.price != null ? Number(origItem.price).toFixed(2) : '';
        const priceChanged = d.price !== origPrice;
        const params = {
          id: d.id,
          name: d.name.trim(),
          brand: d.brand.trim(),
          qty: String(this._displayQtyNum({ qty: d.qty })),
          aisle: d.aisle,
          stores: d.stores.join(','),
          note: d.note.trim(),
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
          // Promote price_source to 'exact' only when the user modified the price value.
          params.price_source = priceChanged ? 'exact' : d.price_source;
        } else if (Object.keys(d.store_prices).length === 0) {
          // Explicitly clear default price only when no per-store prices remain to derive from.
          params.price = '0';
        }
        await this._apiCmd('update', params);
        this._editDraft = null;
        window.HubModal.closePortal('shop-edit', true);
        this._toast('💾 Saved changes', 'success');
      } catch (err) {
        d.busy = false;
        this._renderEditModal();
        this._toast(`⚠️ ${err.message}`, 'error');
      }
    });
  }
  }

  // ===========================================================================
  // Mixin Registration & Live Custom-Element Prototype Upgrade
  // ===========================================================================
  // Extract prototype method descriptors and hot-patch UnifiedShoppingHub if already registered.
  const proto = _ShopMixin_edit.prototype;
  const descriptors = {};
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name === 'constructor') continue;
    descriptors[name] = Object.getOwnPropertyDescriptor(proto, name);
  }
  window.HubShoppingMixins.edit = descriptors;
  const Ctor = customElements.get('unified-shopping-hub');
  if (Ctor && Ctor.prototype) {
    Object.defineProperties(Ctor.prototype, descriptors);
  }
})();

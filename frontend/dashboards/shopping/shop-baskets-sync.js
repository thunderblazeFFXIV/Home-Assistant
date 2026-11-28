/**
 * Shopping Hub Submodule — Settings, Multi-Store Sync, Walmart Cart, Starter Baskets & Trip History (shop-baskets-sync.js) v1
 *
 * Role in UnifiedShoppingHub:
 *   Mixed onto `UnifiedShoppingHub.prototype` via `window.HubShoppingMixins.basketsSync`.
 *   Implements three `<hub-modal>` workflows:
 *     - `shop-settings`: Store Mode / Auto-Price toggles, custom store management, and the
 *       Import History tab (1-click 7-store bookmarklet, file/paste upload, price-diff preview).
 *     - `shop-walmart-cart`: 1-tap Walmart Express Cart URL handoff with per-item selection & qty.
 *     - `shop-baskets`: Reusable Starter Baskets CRUD/loading and Completed Trip History receipts.
 */
(() => {
  // Idempotent load guard so hot-reloads only overwrite when VER increases.
  const VER = 1;
  window.HubShoppingMixins = window.HubShoppingMixins || {};
  if ((window.HubShoppingMixins.__ver_basketsSync || 0) >= VER && window.HubShoppingMixins.basketsSync) return;
  window.HubShoppingMixins.__ver_basketsSync = VER;

  const { BUILTIN_STORE_IDS, BASKET_EMOJIS } = window.HubShoppingConst || {};

  class _ShopMixin_basketsSync {
  // ===========================================================================
  // Modal 4: Settings & Multi-Store History Import (shop-settings)
  // ===========================================================================

  /**
   * Copies text to the clipboard with a modal-safe fallback for non-HTTPS origins.
   * Mounts the hidden `<textarea>` inside the open top-layer `<dialog>` when present,
   * because native `<dialog>` traps focus and breaks `execCommand('copy')` on `document.body`.
   */
  async _copyTextToClipboard(txt) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(txt);
        return true;
      } catch (_) {}
    }
    try {
      const portal = window.HubModal && typeof window.HubModal.getPortal === 'function'
        ? document.getElementById('hub-portal-shop-settings')
        : null;
      const openDialog = (portal && portal.shadowRoot && portal.shadowRoot.querySelector('dialog[open]'))
        || document.querySelector('dialog[open]');
      const hostEl = openDialog || document.body;
      const ta = document.createElement('textarea');
      ta.value = txt;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:0;left:0;width:2px;height:2px;opacity:0;pointer-events:none;';
      hostEl.appendChild(ta);
      ta.focus();
      ta.select();
      try { ta.setSelectionRange(0, txt.length); } catch (_) {}
      const ok = document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    } catch (_) {
      return false;
    }
  }

  /**
   * Opens the 2-tab `shop-settings` modal (`'stores'` or `'import'`) and clones current
   * store settings into `_settingsDraft` so edits remain cancelable until saved.
   */
  _openSettingsModal(initialTab = 'stores') {
    if (!window.HubModal) return;
    const s = this._getSettings();
    const hasWalmart = s.stores.some((st) => st.id === 'walmart');
    this._settingsDraft = {
      tab: initialTab === 'import' ? 'import' : 'stores',
      store_mode: s.store_mode,
      auto_price: s.auto_price,
      stores: s.stores.map((st) => ({ ...st })),
      newName: '',
      newShort: '',
      newColor: '#14b8a6',
      busy: false,
      // Import History tab
      impStoreId: hasWalmart ? 'walmart' : ((s.stores[0] && s.stores[0].id) || 'walmart'),
      impFileName: '',
      impPayload: '',
      impAutoStaples: true,
      impDownloadThumbs: true,
      impPreviewLoading: false,
      impCommitLoading: false,
      impSummary: null,
      impPreview: null,
      impCopied: false,
      impBmCopied: false,
    };
    this._renderSettingsModal();
  }

  /**
   * Sends the uploaded/synced/pasted store order payload to `shopping_import_history`.
   * Uses the WS-or-POST bridge (bypassing GET URL length limits). In dry-run mode, renders
   * parsed items and price-change diffs; on commit, seeds history and refreshes active prices.
   */
  async _runHistoryImport(dryRun) {
    if (!this._settingsDraft) return;
    const d = this._settingsDraft;
    const payload = String(d.impPayload || '').trim();
    if (!payload) {
      this._toast('Upload a file, sync from a store portal, or paste order data first', 'warn');
      return;
    }
    d.impPayload = payload;
    if (dryRun) d.impPreviewLoading = true;
    else d.impCommitLoading = true;
    this._renderSettingsModal();
    try {
      const res = await this._callShoppingWsOrPost('shopping_import_history', 'import_history', {
        payload,
        store_id: d.impStoreId || 'walmart',
        auto_staples: Boolean(d.impAutoStaples),
        staple_min_count: 2,
        download_thumbs: Boolean(d.impDownloadThumbs),
        dry_run: dryRun,
      });
      if (!this._settingsDraft) return;
      if (dryRun) {
        this._settingsDraft.impSummary = res.summary || null;
        this._settingsDraft.impPreview = Array.isArray(res.preview) ? res.preview : [];
        const sObj = this._settingsDraft.impSummary || {};
        const cnt = sObj.total_parsed != null ? Number(sObj.total_parsed) : this._settingsDraft.impPreview.length;
        const pc = Number(sObj.price_changes || 0);
        const pcNote = pc > 0 ? ` · ${pc} price change(s)!` : '';
        this._toast(`🔍 Preview ready: ${cnt} item${cnt === 1 ? '' : 's'} parsed${pcNote}`, 'success', 4000);
      } else {
        if (res.status && Array.isArray(res.status.items)) {
          this._data = res.status;
          this._renderContent();
        } else {
          await this._fetchStatus(true);
        }
        const sObj = res.summary || {};
        const activeUpdated = Number(sObj.active_items_updated || 0);
        const activeNote = activeUpdated > 0 ? ` (${activeUpdated} active list price(s) updated)` : '';
        this._toast(`✅ Seeded ${Number(sObj.total_parsed || 0)} items into history (${Number(sObj.auto_staples || 0)} staples)${activeNote}!`, 'success', 5000);
        this._settingsDraft.impPayload = '';
        this._settingsDraft.impFileName = '';
        this._settingsDraft.impSummary = null;
        this._settingsDraft.impPreview = null;
      }
    } catch (err) {
      this._toast(`⚠️ ${err.message || 'Import failed'}`, 'error', 4500);
    } finally {
      if (this._settingsDraft) {
        this._settingsDraft.impPreviewLoading = false;
        this._settingsDraft.impCommitLoading = false;
        this._renderSettingsModal();
      }
    }
  }

  /**
   * Renders the active tab (`stores` or `import`) of `shop-settings`, preserving scroll
   * position across re-renders and wiring store CRUD, bookmarklet copy, and import actions.
   */
  _renderSettingsModal() {
    if (!window.HubModal) return;
    if (!this._settingsDraft) {
      window.HubModal.closePortal('shop-settings', true);
      return;
    }
    const d = this._settingsDraft;
    const aisles = this._getAisles();
    const aisleMap = {};
    for (const a of aisles) aisleMap[a.id] = a;

    const portal = window.HubModal.getPortal('shop-settings', {
      title: '⚙️ Shopping Hub Settings',
      maxWidth: d.tab === 'import' ? '700px' : '560px',
      flush: false,
      extraCss: this._getModalExtraCss(),
      onClose: () => { this._settingsDraft = null; },
    });
    portal.open();
    const body = portal.bodyEl;
    const prevScrollTop = body.scrollTop || 0;

    let tabHtml = '';
    if (d.tab === 'stores') {
      tabHtml = `
        <div class="sm-toggle-row">
          <div>
            <div style="font-weight:800;color:#fff;">🏬 Store Mode</div>
            <div style="font-size:11.5px;color:#94a3b8;">Filter by store &amp; compare multi-store prices</div>
          </div>
          <button type="button" class="sm-chip ${d.store_mode ? 'on' : ''}" id="setStoreModeBtn">
            ${d.store_mode ? 'ON' : 'OFF'}
          </button>
        </div>

        <div class="sm-toggle-row">
          <div>
            <div style="font-weight:800;color:#fff;">💲 Auto-Price Estimates</div>
            <div style="font-size:11.5px;color:#94a3b8;">Estimate Upstate NY prices automatically on Add</div>
          </div>
          <button type="button" class="sm-chip ${d.auto_price ? 'on' : ''}" id="setAutoPriceBtn">
            ${d.auto_price ? 'ON' : 'OFF'}
          </button>
        </div>

        <div class="sm-card">
          <div class="sm-lbl">Configured Stores (${d.stores.length})</div>
          <div style="display:flex;flex-direction:column;gap:6px;max-height:220px;overflow-y:auto;-webkit-overflow-scrolling:touch;">
            ${d.stores.map((st, idx) => `
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 9px;border-radius:10px;background:rgba(255,255,255,0.04);">
                <span style="display:flex;align-items:center;gap:8px;min-width:0;">
                  <span class="sm-dot" style="background:${this._esc(st.color || '#38bdf8')};width:10px;height:10px;"></span>
                  <span style="font-weight:800;font-size:13px;">${this._esc(st.name)}</span>
                  <span style="font-size:11px;color:#94a3b8;">(${this._esc(st.short || st.name)})</span>
                </span>
                ${BUILTIN_STORE_IDS.has(st.id)
                  ? '<span style="font-size:10.5px;color:#64748b;font-weight:700;">Built-in</span>'
                  : `<button type="button" class="sm-btn danger" data-del-store="${idx}" style="padding:4px 8px;font-size:11px;">✕</button>`}
              </div>
            `).join('')}
          </div>

          <div class="sm-lbl" style="margin-top:4px;">Add Custom Store</div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
            <input class="sm-input" id="newStoreName" value="${this._esc(d.newName)}" placeholder="Store name (e.g. Trader Joe's)" style="flex:1 1 150px;">
            <input class="sm-input" id="newStoreShort" value="${this._esc(d.newShort)}" placeholder="Short" style="width:90px;flex:0 1 95px;">
            <input type="color" id="newStoreColor" value="${this._esc(d.newColor)}" style="width:38px;height:38px;border:none;background:transparent;cursor:pointer;">
            <button type="button" class="sm-btn" id="addStoreBtn">+ Add</button>
          </div>
        </div>

        <div class="sm-actions">
          <button type="button" class="sm-btn" id="setOpenImportBtn">📥 Import History →</button>
          <div style="display:flex;gap:8px;">
            <button type="button" class="sm-btn" id="setCancelBtn">Cancel</button>
            <button type="button" class="sm-btn primary" id="setSaveBtn" ${d.busy ? 'disabled' : ''}>💾 Save Settings</button>
          </div>
        </div>
      `;
    } else {
      const hasPayload = Boolean(String(d.impPayload || '').trim());
      const sum = d.impSummary;
      const preview = Array.isArray(d.impPreview) ? d.impPreview : null;
      const bmHref = this._buildWalmartBookmarkletHref();

      tabHtml = `
        <div class="sm-card">
          <span class="sm-lbl">⚡ 1-Click Multi-Store Sync (All 7 Stores)</span>
          <div class="imp-sync-actions">
            <a id="impBookmarkletLink" class="wm-bm-pill" href="${this._esc(bmHref)}" draggable="true">⚡ Sync Store → HA</a>
            <button type="button" class="sm-btn" id="impCopyBmUrlBtn">
              ${d.impBmCopied ? '✅ Copied Bookmarklet URL!' : '📋 Copy Bookmarklet URL'}
            </button>
          </div>
          <div class="imp-portals-wrap">
            <div class="imp-portals-lbl">Quick-Launch Store Portals</div>
            <div class="imp-portals-row">
              ${this._getSyncStorePortals().map((p) => `<a class="imp-portal-chip" href="${this._esc(p.url)}" target="_blank" rel="noopener noreferrer"><span class="imp-portal-dot" style="background:${this._esc(p.color)};"></span>${this._esc(p.label)}</a>`).join('')}
            </div>
          </div>
          <ol class="imp-steps-list">
            <li>Show your Bookmarks Bar (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>B</kbd> / <kbd>⌘</kbd>+<kbd>Shift</kbd>+<kbd>B</kbd>) and drag <strong><code>⚡ Sync Store → HA</code></strong> onto it <em>(one-time setup — works on all 7 stores!)</em>.</li>
            <li>Open any store link below while signed in (e.g., <strong>Walmart Orders</strong>, <strong>Market 32</strong>, <strong>Target</strong>, <strong>Costco</strong>, <strong>BJ's</strong>, <strong>Hannaford</strong>, or <strong>Aldi</strong>).</li>
            <li>Click <strong><code>⚡ Sync Store → HA</code></strong> on your bookmarks bar — it auto-detects the store and sends fresh items &amp; exact prices straight back here for preview!</li>
          </ol>
          <details class="imp-adv-details">
            <summary style="cursor:pointer;font-size:12px;font-weight:700;color:#94a3b8;">Advanced: Manual F12 Console Script (Walmart)</summary>
            <div style="margin-top:8px;display:flex;flex-direction:column;gap:8px;">
              <div style="font-size:11.5px;color:#cbd5e1;">
                Open <strong>walmart.com/orders</strong> in your desktop browser while signed in, press <strong>F12 → Console</strong>, paste the script below (type <code>allow pasting</code> if Chrome asks), and paste or upload <code>walmart_history.json</code> below.
              </div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <button type="button" class="sm-btn" id="impCopyScriptBtn">
                  ${d.impCopied ? '✅ Copied Console Script!' : '📋 Copy Console Script'}
                </button>
              </div>
              <pre class="imp-code-pre">${this._esc((window.HubShoppingExtractors && window.HubShoppingExtractors.WALMART_EXTRACTOR_SCRIPT || ""))}</pre>
            </div>
          </details>
        </div>

        <div class="sm-card">
          <span class="sm-lbl">Step 2 — Upload or Paste Data</span>
          <div class="sm-row">
            <div class="sm-field">
              <label class="sm-lbl" for="impStoreSel">Target Store</label>
              <select class="sm-select" id="impStoreSel">
                ${d.stores.map((st) => `<option value="${this._esc(st.id)}" ${d.impStoreId === st.id ? 'selected' : ''}>${this._esc(st.name)}</option>`).join('')}
              </select>
            </div>
            <div class="sm-field">
              <label class="sm-lbl" for="impFileIn">Upload JSON / CSV / TXT</label>
              <input type="file" id="impFileIn" accept=".json,.csv,.txt" style="font-size:12.5px;color:#cbd5e1;padding:6px 0;">
            </div>
          </div>
          ${d.impFileName ? `<div style="font-size:11.5px;color:#6ee7b7;font-weight:700;">📄 Loaded file: ${this._esc(d.impFileName)}</div>` : ''}
          <textarea class="sm-textarea" id="impPayloadArea" placeholder="Paste store JSON, CSV export, or raw copied order / receipt text from any supported store here...">${this._esc(d.impPayload)}</textarea>
          <div style="display:flex;flex-direction:column;gap:6px;">
            <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:700;color:#e2e8f0;cursor:pointer;">
              <input type="checkbox" class="sm-chk" id="impAutoStaplesChk" ${d.impAutoStaples ? 'checked' : ''}>
              <span>Auto-mark items bought 2+ times as Weekly Staples</span>
            </label>
            <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:700;color:#e2e8f0;cursor:pointer;">
              <input type="checkbox" class="sm-chk" id="impThumbsChk" ${d.impDownloadThumbs ? 'checked' : ''}>
              <span>Cache product thumbnails locally</span>
            </label>
          </div>
        </div>

        <div class="sm-card">
          <span class="sm-lbl">Step 3 — Preview &amp; Seed History</span>
          ${sum ? `
            <div class="imp-summary">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <span>${Number(sum.total_parsed || 0)} items parsed · ${Number(sum.with_prices || 0)} exact prices · ${Number(sum.auto_staples || 0)} auto-staples</span>
                ${Number(sum.price_changes || 0) > 0 ? `<span class="imp-price-chg-pill">💰 ${Number(sum.price_changes)} price change(s)</span>` : ''}
              </div>
              <span style="font-size:11px;opacity:.9;">${Number(sum.new_items || 0)} new · ${Number(sum.updated_items || 0)} updated</span>
              <div class="imp-summary-sub">
                <span>🏷️ ${Number(sum.with_departments || 0)} departments</span>
                <span>·</span>
                <span>🧾 ${Number(sum.with_ingredients || 0)} ingredients</span>
                <span>·</span>
                <span>🧬 ${Number(sum.with_claims || 0)} w/ claims</span>
              </div>
            </div>
          ` : ''}
          ${preview && preview.length ? `
            <div class="imp-table-wrap">
              <table class="imp-table">
                <thead>
                  <tr>
                    <th>Item</th>
                    <th>Aisle</th>
                    <th>Claims / Dept</th>
                    <th>Price</th>
                    <th>Buys</th>
                    <th>Staple</th>
                  </tr>
                </thead>
                <tbody>
                  ${preview.map((row) => {
                    const am = aisleMap[row.aisle] || { emoji: '🛒', name: row.aisle || 'Other' };
                    const rowClaims = Array.isArray(row.nutrient_claims) ? row.nutrient_claims : [];
                    const rowAllergens = Array.isArray(row.allergens) ? row.allergens : [];
                    const deptTxt = String(row.department || '').trim();
                    const deptShort = deptTxt ? deptTxt.split('>').map((s) => s.trim()).slice(-2).join(' > ') : '';
                    const curPrice = Number(row.price || 0);
                    const prevPrice = Number(row.prev_price || 0);
                    const hasDiff = Boolean(row.price_changed) && prevPrice > 0 && curPrice > 0;
                    const diffVal = hasDiff ? Math.round((row.price_diff != null ? Number(row.price_diff) : (curPrice - prevPrice)) * 100) / 100 : 0;
                    const deltaSign = diffVal < 0 ? '-' : '+';
                    const deltaCls = diffVal < 0 ? 'drop' : 'rise';
                    const deltaTxt = `${deltaSign}$${Math.abs(diffVal).toFixed(2)}`;
                    const buysCnt = Number(row.count != null ? row.count : 1);
                    return `
                      <tr class="${hasDiff ? 'imp-row-changed' : ''}">
                        <td>
                          <div style="font-weight:800;color:#fff;">${this._esc(row.name)}</div>
                          <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;font-size:10.5px;color:#94a3b8;">
                            ${row.brand ? `<span>${this._esc(row.brand)}</span>` : ''}
                            ${row.upc ? `<span style="color:#64748b;">· ${this._esc(row.upc)}</span>` : ''}
                          </div>
                        </td>
                        <td>${am.emoji} ${this._esc(am.name)}</td>
                        <td>
                          <div style="display:flex;flex-direction:column;gap:3px;min-width:110px;">
                            ${deptShort ? `<span class="sm-dept-tag" title="${this._esc(deptTxt)}">🏷️ ${this._esc(deptShort)}</span>` : ''}
                            ${rowClaims.length || row.ingredients || rowAllergens.length ? `
                              <div style="display:flex;align-items:center;gap:3px;flex-wrap:wrap;">
                                ${rowClaims.slice(0, 2).map((c) => this._renderClaimPill(c, true, true)).join('')}
                                ${rowClaims.length > 2 ? `<span style="font-size:10px;color:#94a3b8;font-weight:700;">+${rowClaims.length - 2}</span>` : ''}
                                ${row.ingredients ? `<span style="font-size:10px;color:#6ee7b7;font-weight:800;" title="Ingredients captured">🧾 Ingr.</span>` : ''}
                                ${rowAllergens.length ? `<span style="font-size:10px;color:#fde68a;font-weight:800;" title="${this._esc(rowAllergens.join(', '))}">⚠️ ${rowAllergens.length}</span>` : ''}
                              </div>
                            ` : (!deptShort ? `<span style="color:#64748b;">—</span>` : '')}
                          </div>
                        </td>
                        <td style="font-variant-numeric:tabular-nums;font-weight:800;">
                          ${hasDiff ? `
                            <div class="imp-price-diff-cell">
                              <span class="imp-price-arrow"><span class="imp-price-prev">$${prevPrice.toFixed(2)}</span> → <span class="imp-price-cur">$${curPrice.toFixed(2)}</span></span>
                              <span class="imp-delta-pill ${deltaCls}">${this._esc(deltaTxt)}</span>
                            </div>
                          ` : (curPrice > 0 ? `<span style="color:#6ee7b7;">$${curPrice.toFixed(2)}</span>` : `<span style="color:#64748b;">—</span>`)}
                        </td>
                        <td style="font-variant-numeric:tabular-nums;font-weight:800;">${buysCnt > 0 ? `×${buysCnt}` : '🔄'}</td>
                        <td>${row.will_be_staple ? '⭐' : '—'}</td>
                      </tr>
                    `;
                  }).join('')}
                </tbody>
              </table>
            </div>
          ` : (preview ? `<div style="font-size:12px;color:#fde68a;">No grocery items recognized in this payload.</div>` : '')}

          <div class="sm-actions">
            <button type="button" class="sm-btn" id="impPreviewBtn" ${!hasPayload || d.impPreviewLoading || d.impCommitLoading ? 'disabled' : ''}>
              ${d.impPreviewLoading ? '⏳ Parsing...' : '🔍 Preview Import'}
            </button>
            <button type="button" class="sm-btn success" id="impCommitBtn" ${!hasPayload || d.impCommitLoading || d.impPreviewLoading ? 'disabled' : ''}>
              ${d.impCommitLoading ? '⏳ Seeding...' : "✅ Seed History (Won't Clutter Active List)"}
            </button>
          </div>
        </div>
      `;
    }

    body.innerHTML = `
      <div class="sm-form">
        <div class="sm-tabs">
          <button type="button" class="sm-tab ${d.tab === 'stores' ? 'active' : ''}" data-set-tab="stores">🏪 Stores &amp; Options</button>
          <button type="button" class="sm-tab ${d.tab === 'import' ? 'active' : ''}" data-set-tab="import">📥 Import History</button>
        </div>
        ${tabHtml}
      </div>
    `;

    if (prevScrollTop > 0) body.scrollTop = prevScrollTop;

    body.querySelectorAll('[data-set-tab]').forEach((tb) => {
      tb.addEventListener('click', () => {
        const nextTab = tb.getAttribute('data-set-tab');
        if (!nextTab || d.tab === nextTab) return;
        d.tab = nextTab;
        this._renderSettingsModal();
      });
    });

    if (d.tab === 'stores') {
      body.querySelector('#setOpenImportBtn')?.addEventListener('click', () => {
        d.tab = 'import';
        this._renderSettingsModal();
      });
      body.querySelector('#setStoreModeBtn')?.addEventListener('click', () => {
        d.store_mode = !d.store_mode;
        this._renderSettingsModal();
      });
      body.querySelector('#setAutoPriceBtn')?.addEventListener('click', () => {
        d.auto_price = !d.auto_price;
        this._renderSettingsModal();
      });
      body.querySelectorAll('[data-del-store]').forEach((b) => {
        b.addEventListener('click', () => {
          const idx = Number(b.getAttribute('data-del-store'));
          d.stores.splice(idx, 1);
          this._renderSettingsModal();
        });
      });
      body.querySelector('#addStoreBtn')?.addEventListener('click', () => {
        const nm = body.querySelector('#newStoreName')?.value.trim() || '';
        const sh = body.querySelector('#newStoreShort')?.value.trim() || nm;
        const col = body.querySelector('#newStoreColor')?.value || '#14b8a6';
        if (!nm) {
          this._toast('Enter a store name first', 'warn');
          return;
        }
        // Normalize custom store name to a clean snake_case ID without leading/trailing underscores.
        let slug = nm.toLowerCase().replace(/[^a-z0-9]+/g, '_');
        while (slug.startsWith('_')) slug = slug.slice(1);
        while (slug.endsWith('_')) slug = slug.slice(0, -1);
        slug = slug || `store_${Date.now()}`;
        if (d.stores.some((s) => s.id === slug)) {
          this._toast('That store already exists', 'warn');
          return;
        }
        d.stores.push({ id: slug, name: nm, short: sh, color: col });
        d.newName = '';
        d.newShort = '';
        this._renderSettingsModal();
      });
      body.querySelector('#setCancelBtn')?.addEventListener('click', () => {
        this._settingsDraft = null;
        window.HubModal.closePortal('shop-settings', true);
      });
      body.querySelector('#setSaveBtn')?.addEventListener('click', async () => {
        d.busy = true;
        this._renderSettingsModal();
        try {
          await this._apiCmd('update_settings', {
            store_mode: d.store_mode ? '1' : '0',
            auto_price: d.auto_price ? '1' : '0',
            stores_json: JSON.stringify(d.stores),
          });
          this._settingsDraft = null;
          window.HubModal.closePortal('shop-settings', true);
          this._toast('⚙️ Shopping settings saved', 'success');
        } catch (err) {
          d.busy = false;
          this._renderSettingsModal();
          this._toast(`⚠️ ${err.message}`, 'error');
        }
      });
    } else {
      // Prevent accidental execution in the HA tab; bookmarklet is meant to be dragged to bookmarks bar.
      const bmHref = this._buildWalmartBookmarkletHref();
      body.querySelector('#impBookmarkletLink')?.addEventListener('click', (e) => {
        e.preventDefault();
        this._toast('Drag ⚡ Sync Store → HA up to your Bookmarks Bar (or use Copy Bookmarklet URL)!', 'info', 4500);
      });

      body.querySelector('#impCopyBmUrlBtn')?.addEventListener('click', async () => {
        const ok = await this._copyTextToClipboard(bmHref);
        if (ok) {
          d.impBmCopied = true;
          this._toast('📋 Bookmarklet URL copied! Add a new bookmark and paste it as the URL.', 'success', 4500);
          this._renderSettingsModal();
        } else {
          this._toast('Clipboard blocked — drag the blue pill directly to your Bookmarks Bar!', 'warn', 4500);
        }
      });

      body.querySelector('#impCopyScriptBtn')?.addEventListener('click', async () => {
        const ok = await this._copyTextToClipboard((window.HubShoppingExtractors && window.HubShoppingExtractors.WALMART_EXTRACTOR_SCRIPT || ""));
        if (ok) {
          d.impCopied = true;
          this._toast('📋 Walmart Extractor copied! Paste into F12 Console on walmart.com/orders', 'success', 4500);
          this._renderSettingsModal();
        } else {
          this._toast('Clipboard blocked — copy the script manually from the box below', 'warn', 4500);
        }
      });

      const storeSel = body.querySelector('#impStoreSel');
      const fileIn = body.querySelector('#impFileIn');
      const payloadArea = body.querySelector('#impPayloadArea');
      const autoStaplesChk = body.querySelector('#impAutoStaplesChk');
      const thumbsChk = body.querySelector('#impThumbsChk');

      const updateImpButtons = () => {
        const hasTxt = Boolean(String(d.impPayload || '').trim());
        const pb = body.querySelector('#impPreviewBtn');
        const cb = body.querySelector('#impCommitBtn');
        if (pb) pb.disabled = !hasTxt || d.impPreviewLoading || d.impCommitLoading;
        if (cb) cb.disabled = !hasTxt || d.impPreviewLoading || d.impCommitLoading;
      };

      storeSel?.addEventListener('change', () => {
        d.impStoreId = storeSel.value;
        d.impSummary = null;
        d.impPreview = null;
      });
      autoStaplesChk?.addEventListener('change', () => { d.impAutoStaples = autoStaplesChk.checked; });
      thumbsChk?.addEventListener('change', () => { d.impDownloadThumbs = thumbsChk.checked; });
      payloadArea?.addEventListener('input', () => {
        d.impPayload = payloadArea.value;
        d.impSummary = null;
        d.impPreview = null;
        updateImpButtons();
      });
      fileIn?.addEventListener('change', async () => {
        const file = fileIn.files && fileIn.files[0];
        if (!file) return;
        try {
          const text = await file.text();
          d.impFileName = file.name;
          d.impPayload = text;
          d.impSummary = null;
          d.impPreview = null;
          this._renderSettingsModal();
          this._toast(`📄 Loaded ${file.name}`, 'success');
        } catch (err) {
          this._toast(`⚠️ ${err.message || 'Could not read file'}`, 'error');
        }
      });

      body.querySelector('#impPreviewBtn')?.addEventListener('click', () => {
        if (payloadArea) d.impPayload = payloadArea.value;
        void this._runHistoryImport(true);
      });
      body.querySelector('#impCommitBtn')?.addEventListener('click', () => {
        if (payloadArea) d.impPayload = payloadArea.value;
        void this._runHistoryImport(false);
      });
    }
  }

  // ===========================================================================
  // Modal 5: 1-Tap Send to Walmart Cart (shop-walmart-cart)
  // ===========================================================================

  /**
   * Resolves a numeric 5–15 digit Walmart `us_item_id` from the item directly,
   * falling back to a case-insensitive name lookup in cached product history.
   */
  _resolveUsItemId(item) {
    if (!item) return '';
    const direct = String(item.us_item_id || item.usItemId || '').replace(/\D/g, '');
    if (direct && /^\d{5,15}$/.test(direct)) return direct;
    const history = (this._data && Array.isArray(this._data.history)) ? this._data.history : [];
    const nm = String(item.name || '').trim().toLowerCase();
    if (!nm) return '';
    const hit = history.find((h) => String(h.name || '').trim().toLowerCase() === nm);
    const fromHist = hit ? String(hit.us_item_id || hit.usItemId || '').replace(/\D/g, '') : '';
    return (fromHist && /^\d{5,15}$/.test(fromHist)) ? fromHist : '';
  }

  _parseWalmartCartQty(item) {
    return this._displayQtyNum(item);
  }

  /**
   * Builds a Walmart multi-item `addToCart` deep-link URL (`items=<id>|<qty>,...`),
   * delegating to `HubApi.walmartCartUrl` when available and clamping quantities to 1–99.
   */
  _buildWalmartCartUrl(entries) {
    const selected = (entries || []).filter((e) => e && e.selected && e.us_item_id);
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

  /**
   * Opens the Walmart Cart handoff modal, partitioning unchecked Walmart-tagged items
   * into `ready` (have a valid `us_item_id`) and `missing` (prompted to edit ID or search).
   */
  _openWalmartCartModal() {
    if (!window.HubModal) return;
    const items = (this._data && Array.isArray(this._data.items)) ? this._data.items : [];
    const walmartItems = items.filter((it) => !it.checked && Array.isArray(it.stores) && it.stores.includes('walmart'));
    const ready = [];
    const missing = [];
    for (const it of walmartItems) {
      const uid = this._resolveUsItemId(it);
      if (uid) {
        ready.push({
          id: it.id,
          name: it.name || '',
          brand: it.brand || '',
          us_item_id: uid,
          qty: this._parseWalmartCartQty(it),
          selected: true,
          image_url: it.image_url || '',
          price: this._resolveItemPrice(it, 'walmart', false)?.price || 0,
        });
      } else {
        missing.push({
          id: it.id,
          name: it.name || '',
          brand: it.brand || '',
          qty: String(this._displayQtyNum(it)),
        });
      }
    }
    this._walmartCartDraft = { ready, missing };
    this._renderWalmartCartModal();
  }

  _renderWalmartCartModal() {
    if (!window.HubModal) return;
    if (!this._walmartCartDraft) {
      window.HubModal.closePortal('shop-walmart-cart', true);
      return;
    }
    const d = this._walmartCartDraft;
    const selItems = d.ready.filter((e) => e.selected);
    const selCount = selItems.length;
    const cartUrl = this._buildWalmartCartUrl(d.ready);
    const estSum = selItems.reduce((acc, e) => acc + ((Number(e.price) || 0) * (Number(e.qty) || 1)), 0);

    const portal = window.HubModal.getPortal('shop-walmart-cart', {
      title: '🛒 Send to Walmart Cart',
      maxWidth: '580px',
      flush: false,
      extraCss: this._getModalExtraCss(),
      onClose: () => { this._walmartCartDraft = null; },
    });
    portal.open();
    const body = portal.bodyEl;
    const prevScrollTop = body.scrollTop || 0;

    // Patch only the CTA anchor href/label on checkbox & qty tweaks to avoid full modal re-renders.
    const refreshCartButton = () => {
      const sCount = d.ready.filter((e) => e.selected).length;
      const url = this._buildWalmartCartUrl(d.ready);
      const link = body.querySelector('#wmOpenCartLink');
      if (link) {
        link.href = sCount ? url : '#';
        link.textContent = `🛒 Open Walmart Cart (${sCount} item${sCount === 1 ? '' : 's'}) ↗`;
        link.classList.toggle('disabled', sCount === 0);
      }
    };

    body.innerHTML = `
      <div class="sm-form">
        <div class="wm-cart-banner">
          <div>
            <div style="font-weight:900;font-size:14px;">Walmart Express Cart Handoff</div>
            <div style="font-size:12px;color:#bae6fd;">
              ${d.ready.length} ready with Walmart Item ID${d.missing.length ? ` · ${d.missing.length} need ID` : ''}${estSum > 0 ? ` · Est. ${this._fmtMoney(estSum)}` : ''}
            </div>
          </div>
          ${d.ready.length ? `
            <div style="display:flex;gap:6px;">
              <button type="button" class="sm-btn" id="wmAllBtn" style="padding:5px 10px;font-size:11.5px;">All</button>
              <button type="button" class="sm-btn" id="wmNoneBtn" style="padding:5px 10px;font-size:11.5px;">None</button>
            </div>
          ` : ''}
        </div>

        ${!d.ready.length && !d.missing.length ? `
          <div class="shop-empty" style="padding:22px 12px;">
            No unchecked Walmart items right now. Tag items with Walmart or add new ones while Walmart is selected!
          </div>
        ` : ''}

        ${d.ready.length ? `
          <div style="display:flex;flex-direction:column;gap:7px;">
            ${d.ready.map((it, idx) => `
              <div class="sm-checklist-item" style="padding:8px 10px;">
                <div class="sm-checklist-top" style="justify-content:space-between;">
                  <label style="display:flex;align-items:center;gap:8px;min-width:0;flex:1;cursor:pointer;">
                    <input type="checkbox" class="sm-chk" data-wm-chk="${idx}" ${it.selected ? 'checked' : ''}>
                    ${it.image_url ? `<img class="wm-thumb" src="${this._esc(it.image_url)}" alt="" onerror="this.style.display='none';">` : ''}
                    <span style="min-width:0;flex:1;">
                      <div style="font-weight:800;color:#fff;font-size:13.5px;overflow-wrap:anywhere;">${this._esc(it.name)}</div>
                      <div style="font-size:11px;color:#94a3b8;display:flex;gap:6px;flex-wrap:wrap;">
                        ${it.brand ? `<span>${this._esc(it.brand)}</span>` : ''}
                        <span>ID: ${this._esc(it.us_item_id)}</span>
                        ${it.price > 0 ? `<span style="color:#6ee7b7;font-weight:700;">$${Number(it.price).toFixed(2)}</span>` : ''}
                      </div>
                    </span>
                  </label>
                  <div class="wm-stepper">
                    <button type="button" class="wm-step-btn" data-wm-qty-dec="${idx}" title="Decrease qty">−</button>
                    <span class="wm-step-val" data-wm-qty-val="${idx}">${it.qty}</span>
                    <button type="button" class="wm-step-btn" data-wm-qty-inc="${idx}" title="Increase qty">+</button>
                  </div>
                </div>
              </div>
            `).join('')}
          </div>

          <div class="sm-actions" style="justify-content:flex-end;">
            <a id="wmOpenCartLink" class="sm-btn walmart sm-link-btn ${selCount === 0 ? 'disabled' : ''}" href="${selCount ? this._esc(cartUrl) : '#'}" target="_blank" rel="noopener noreferrer">
              🛒 Open Walmart Cart (${selCount} item${selCount === 1 ? '' : 's'}) ↗
            </a>
          </div>
        ` : ''}

        ${d.missing.length ? `
          <div class="sm-card" style="gap:7px;">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
              <span class="sm-lbl">🔍 Items Missing Walmart Item ID (${d.missing.length})</span>
              <span style="font-size:11px;color:#94a3b8;">Search or edit ID to include next time</span>
            </div>
            ${d.missing.map((it) => `
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:6px 8px;border-radius:10px;background:rgba(2,6,23,0.45);border:1px solid rgba(148,163,184,0.14);">
                <div style="min-width:0;flex:1 1 180px;">
                  <div style="font-weight:800;font-size:13px;color:#f8fafc;overflow-wrap:anywhere;">${this._esc(it.name)}</div>
                  <div style="font-size:11px;color:#94a3b8;">
                    ${it.qty && it.qty !== '1' ? `Qty: ${this._esc(it.qty)}` : ''}${it.brand ? `${it.qty && it.qty !== '1' ? ' · ' : ''}${this._esc(it.brand)}` : ''}
                  </div>
                </div>
                <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
                  <button type="button" class="sm-btn" data-wm-edit-id="${this._esc(it.id)}" style="padding:5px 9px;font-size:11.5px;">✏️ ID</button>
                  <a class="sm-btn sm-link-btn" href="${this._esc(this._walmartSearchUrl(it.name))}" target="_blank" rel="noopener noreferrer" style="padding:5px 9px;font-size:11.5px;">
                    🔍 Find on Walmart ↗
                  </a>
                </div>
              </div>
            `).join('')}
          </div>
        ` : ''}
      </div>
    `;

    if (prevScrollTop > 0) body.scrollTop = prevScrollTop;

    body.querySelectorAll('[data-wm-chk]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const idx = Number(chk.getAttribute('data-wm-chk'));
        if (d.ready[idx]) d.ready[idx].selected = chk.checked;
        refreshCartButton();
      });
    });

    body.querySelectorAll('[data-wm-qty-dec]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-wm-qty-dec'));
        if (d.ready[idx] && d.ready[idx].qty > 1) {
          d.ready[idx].qty -= 1;
          const vEl = body.querySelector(`[data-wm-qty-val="${idx}"]`);
          if (vEl) vEl.textContent = String(d.ready[idx].qty);
          refreshCartButton();
        }
      });
    });

    body.querySelectorAll('[data-wm-qty-inc]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-wm-qty-inc'));
        if (d.ready[idx] && d.ready[idx].qty < 99) {
          d.ready[idx].qty += 1;
          const vEl = body.querySelector(`[data-wm-qty-val="${idx}"]`);
          if (vEl) vEl.textContent = String(d.ready[idx].qty);
          refreshCartButton();
        }
      });
    });

    body.querySelector('#wmAllBtn')?.addEventListener('click', () => {
      d.ready.forEach((e) => { e.selected = true; });
      this._renderWalmartCartModal();
    });

    body.querySelector('#wmNoneBtn')?.addEventListener('click', () => {
      d.ready.forEach((e) => { e.selected = false; });
      this._renderWalmartCartModal();
    });

    body.querySelector('#wmOpenCartLink')?.addEventListener('click', (e) => {
      if (!d.ready.some((x) => x.selected)) {
        e.preventDefault();
        this._toast('Select at least 1 item to send to Walmart Cart', 'warn');
      }
    });

    body.querySelectorAll('[data-wm-edit-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const itemId = btn.getAttribute('data-wm-edit-id');
        this._walmartCartDraft = null;
        window.HubModal.closePortal('shop-walmart-cart', true);
        this._openEditModal(itemId);
      });
    });
  }

  // ===========================================================================
  // Modal 6: Starter Baskets & Completed Trip History (shop-baskets)
  // ===========================================================================

  /** Formats an epoch timestamp (seconds or milliseconds) as a concise relative age label. */
  _fmtRelativeTime(tsVal) {
    const n = Number(tsVal);
    if (!Number.isFinite(n) || n <= 0) return '';
    const sec = n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
    const diff = Math.max(0, Math.floor(Date.now() / 1000) - sec);
    if (diff < 60) return 'Just now';
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    if (diff < 7 * 86400) return `${Math.floor(diff / 86400)}d ago`;
    return new Date(sec * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }

  /** Formats an epoch timestamp (seconds or milliseconds) as `"Mon D · H:MM AM/PM"` for trip cards. */
  _fmtTripDateTime(tsVal) {
    const n = Number(tsVal);
    if (!Number.isFinite(n) || n <= 0) return 'Recent Trip';
    const sec = n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
    const dt = new Date(sec * 1000);
    const datePart = dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const timePart = dt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    return `${datePart} · ${timePart}`;
  }

  /**
   * Opens the 2-tab `shop-baskets` modal (`'baskets'` or `'history'`).
   * Auto-selects the first non-empty capture source (`view` -> `active` -> `checked`)
   * and expands the Save Basket form automatically when no baskets exist yet.
   */
  _openBasketsModal(initialTab = 'baskets', opts = {}) {
    if (!window.HubModal) return;
    const { metrics, active: visibleActive } = this._getVisibleActiveItems();
    const allItems = (this._data && Array.isArray(this._data.items)) ? this._data.items : [];
    const allActive = allItems.filter((i) => !i.checked);
    const allChecked = allItems.filter((i) => Boolean(i.checked));
    const selStore = (metrics.filter && metrics.filter !== 'all' && metrics.filter !== 'any') ? metrics.filter : '';
    const selStoreLabel = this._getActiveFilterLabel(metrics.filter);
    const baskets = (this._data && Array.isArray(this._data.baskets)) ? this._data.baskets : [];

    let defaultSource = opts.source || '';
    if (!defaultSource) {
      if (visibleActive.length > 0) defaultSource = 'view';
      else if (allActive.length > 0) defaultSource = 'active';
      else if (metrics.checked.length > 0 || allChecked.length > 0) defaultSource = 'checked';
      else defaultSource = 'view';
    }

    const tab = initialTab === 'history' ? 'history' : 'baskets';
    const defaultName = opts.defaultName != null
      ? opts.defaultName
      : (opts.saveOpen && selStoreLabel && selStoreLabel !== 'Any Store' ? `${selStoreLabel} Starter Basket` : '');

    this._basketsDraft = {
      tab,
      saveOpen: Boolean(opts.saveOpen) || (tab === 'baskets' && baskets.length === 0),
      saveName: defaultName,
      saveEmoji: opts.emoji || '🧺',
      saveSource: defaultSource,
      saveStore: opts.store !== undefined ? opts.store : selStore,
      applyStoreOverride: Boolean(selStore),
      expandedBasketIds: new Set(),
      expandedTripIds: new Set(),
      busyKey: '',
    };
    this._renderBasketsModal();
  }

  _renderBasketsModal() {
    if (!window.HubModal) return;
    if (!this._basketsDraft) {
      window.HubModal.closePortal('shop-baskets', true);
      return;
    }
    const d = this._basketsDraft;
    const settings = this._getSettings();
    const storeMap = this._getStoreMap();
    const { metrics, active: visibleActive } = this._getVisibleActiveItems();
    const allItems = (this._data && Array.isArray(this._data.items)) ? this._data.items : [];
    const allActive = allItems.filter((i) => !i.checked);
    const allChecked = allItems.filter((i) => Boolean(i.checked));
    const checkedPool = metrics.checked.length ? metrics.checked : allChecked;

    const selStore = (settings.store_mode && metrics.filter && metrics.filter !== 'all' && metrics.filter !== 'any' && storeMap[metrics.filter])
      ? metrics.filter
      : '';
    const selStoreLabel = selStore ? (storeMap[selStore].short || storeMap[selStore].name) : '';

    const baskets = (this._data && Array.isArray(this._data.baskets)) ? this._data.baskets : [];
    const tripsRaw = (this._data && Array.isArray(this._data.trip_history)) ? this._data.trip_history : [];
    const trips = tripsRaw.slice().sort((a, b) => (Number(b.completed_at) || 0) - (Number(a.completed_at) || 0));

    // Re-home saveSource if the previously selected item pool became empty after a live list update.
    if (d.saveSource === 'view' && !visibleActive.length && allActive.length) d.saveSource = 'active';
    else if (d.saveSource === 'active' && !allActive.length && checkedPool.length) d.saveSource = 'checked';
    else if (d.saveSource === 'checked' && !checkedPool.length && visibleActive.length) d.saveSource = 'view';

    const portal = window.HubModal.getPortal('shop-baskets', {
      title: '🧺 Starter Baskets & Trip History',
      maxWidth: '680px',
      flush: false,
      extraCss: this._getModalExtraCss(),
      onClose: () => { this._basketsDraft = null; },
    });
    portal.open();
    const body = portal.bodyEl;
    const prevScrollTop = body.scrollTop || 0;

    // Preserve in-progress save-form text/select values across tab switches and card toggles.
    const syncSaveInputsFromDom = () => {
      const nm = body.querySelector('#bskSaveName');
      const st = body.querySelector('#bskSaveStore');
      if (nm) d.saveName = nm.value;
      if (st) d.saveStore = st.value;
    };

    let tabHtml = '';

    if (d.tab === 'baskets') {
      const sourceCount = d.saveSource === 'checked'
        ? checkedPool.length
        : (d.saveSource === 'active' ? allActive.length : visibleActive.length);

      tabHtml = `
        <div class="sm-card">
          <div class="ed-collapse-head ${d.saveOpen ? '' : 'collapsed'}" id="bskToggleSaveCard">
            <span style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <span style="font-weight:900;color:#ffffff;font-size:13.5px;">💾 Save Current List as Starter Basket</span>
              ${!d.saveOpen ? `<span class="panel-count-pill">+ New Basket</span>` : ''}
            </span>
            <span class="ed-chev">▼</span>
          </div>

          ${d.saveOpen ? `
            <div style="display:flex;flex-direction:column;gap:10px;padding-top:6px;border-top:1px solid rgba(148,163,184,0.14);">
              <div class="sm-row">
                <div class="sm-field">
                  <label class="sm-lbl" for="bskSaveName">Basket Name</label>
                  <input class="sm-input" id="bskSaveName" value="${this._esc(d.saveName)}" placeholder="e.g. Weekly Walmart Run, Taco Night, School Lunches">
                </div>
                <div class="sm-field">
                  <label class="sm-lbl" for="bskSaveStore">Store Tag (Optional)</label>
                  <select class="sm-select" id="bskSaveStore">
                    <option value="" ${!d.saveStore ? 'selected' : ''}>Multi-Store / Keep Item Stores</option>
                    ${settings.stores.map((st) => `
                      <option value="${this._esc(st.id)}" ${d.saveStore === st.id ? 'selected' : ''}>${this._esc(st.short || st.name)}</option>
                    `).join('')}
                  </select>
                </div>
              </div>

              <div class="sm-field">
                <span class="sm-lbl">Icon</span>
                <div class="bsk-emoji-strip">
                  ${BASKET_EMOJIS.map((em) => `
                    <button type="button" class="bsk-emoji-btn ${d.saveEmoji === em ? 'active' : ''}" data-bsk-emoji="${this._esc(em)}">${em}</button>
                  `).join('')}
                </div>
              </div>

              <div class="sm-field">
                <span class="sm-lbl">Items to Capture</span>
                <div class="bsk-source-strip">
                  <button type="button" class="bsk-source-btn ${d.saveSource === 'view' ? 'active' : ''}" data-bsk-source="view" ${visibleActive.length === 0 ? 'disabled' : ''}>
                    Current View (${visibleActive.length})
                  </button>
                  <button type="button" class="bsk-source-btn ${d.saveSource === 'active' ? 'active' : ''}" data-bsk-source="active" ${allActive.length === 0 ? 'disabled' : ''}>
                    All Active Items (${allActive.length})
                  </button>
                  <button type="button" class="bsk-source-btn ${d.saveSource === 'checked' ? 'active' : ''}" data-bsk-source="checked" ${checkedPool.length === 0 ? 'disabled' : ''}>
                    In Cart Items (${checkedPool.length})
                  </button>
                </div>
              </div>

              <div class="sm-actions" style="justify-content:flex-end;">
                <button type="button" class="sm-btn success" id="bskSaveSubmitBtn" ${d.busyKey === 'save' || sourceCount === 0 ? 'disabled' : ''}>
                  ${d.busyKey === 'save' ? '⏳ Saving...' : `💾 Save Starter Basket (${sourceCount})`}
                </button>
              </div>
            </div>
          ` : ''}
        </div>

        ${selStore && baskets.length ? `
          <label class="bsk-store-override">
            <input type="checkbox" class="sm-chk" id="bskStoreOverrideChk" ${d.applyStoreOverride ? 'checked' : ''}>
            <span>When adding to list, also tag items → <strong>${this._esc(selStoreLabel)}</strong></span>
          </label>
        ` : ''}

        ${!baskets.length ? `
          <div class="sm-card" style="align-items:center;text-align:center;padding:24px 16px;">
            <div style="font-size:30px;">🧺</div>
            <div style="font-weight:900;font-size:15px;color:#ffffff;">No Starter Baskets Yet</div>
            <div style="font-size:12.5px;color:#cbd5e1;max-width:430px;">
              Save your current list or cart as a reusable Starter Basket for 1-tap weekly restocks!
            </div>
          </div>
        ` : `
          <div style="display:flex;flex-direction:column;gap:9px;">
            ${baskets.map((bsk) => {
              const bItems = Array.isArray(bsk.items) ? bsk.items : [];
              const bStore = bsk.store && storeMap[bsk.store] ? storeMap[bsk.store] : null;
              let estTotal = 0;
              for (const it of bItems) {
                const p = this._resolveItemPrice(it, bsk.store || 'all', true);
                if (p) estTotal += p.price;
              }
              estTotal = Math.round(estTotal * 100) / 100;
              const lastUsed = bsk.last_used ? this._fmtRelativeTime(bsk.last_used) : '';
              const isExp = d.expandedBasketIds.has(bsk.id);
              const isBusy = d.busyKey === bsk.id;

              return `
                <div class="bsk-card">
                  <div class="bsk-head" data-bsk-toggle="${this._esc(bsk.id)}">
                    <div class="bsk-head-left">
                      <div class="bsk-emoji-badge">${this._esc(bsk.emoji || '🧺')}</div>
                      <div class="bsk-title-col">
                        <div class="bsk-title-row">
                          <span class="bsk-name">${this._esc(bsk.name)}</span>
                          <span class="panel-count-pill">${bItems.length} item${bItems.length === 1 ? '' : 's'}</span>
                          ${estTotal > 0 ? `<span class="panel-subtotal">${this._fmtMoney(estTotal)}</span>` : ''}
                        </div>
                        <div class="bsk-meta-row">
                          ${bStore ? `
                            <span class="store-chip" style="border-color:${this._esc(bStore.color)}66;">
                              <span class="store-dot" style="background:${this._esc(bStore.color)};width:6px;height:6px;"></span>
                              ${this._esc(bStore.short || bStore.name)}
                            </span>
                          ` : ''}
                          ${lastUsed ? `<span>Last used ${this._esc(lastUsed)}</span>` : '<span>Never used yet</span>'}
                          <span>·</span>
                          <span style="color:#7dd3fc;">${isExp ? 'Hide items ▲' : 'View / trim items ▼'}</span>
                        </div>
                      </div>
                    </div>
                  </div>

                  ${isExp ? `
                    <div class="bsk-items-list">
                      ${!bItems.length ? `<div style="font-size:12px;color:#94a3b8;padding:4px 2px;">No items in this basket.</div>` : bItems.map((it, idx) => {
                        const p = this._resolveItemPrice(it, bsk.store || 'all', true);
                        return `
                          <div class="bsk-item-row">
                            <div style="min-width:0;flex:1;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                              <span style="font-weight:800;color:#f8fafc;overflow-wrap:anywhere;">${this._esc(it.name)}</span>
                              ${this._displayQtyNum(it) > 1 ? `<span class="shop-qty-pill">${this._displayQtyNum(it)}</span>` : ''}
                              ${it.brand ? `<span style="font-size:11px;color:#94a3b8;">${this._esc(it.brand)}</span>` : ''}
                            </div>
                            <div style="display:flex;align-items:center;gap:7px;flex-shrink:0;">
                              ${p ? `<span style="font-size:12px;font-weight:800;color:#fde68a;font-variant-numeric:tabular-nums;">$${p.price.toFixed(2)}</span>` : ''}
                              <button type="button" class="bsk-item-rm" data-bsk-rm-id="${this._esc(bsk.id)}" data-bsk-rm-idx="${idx}" title="Remove item from basket" ${isBusy ? 'disabled' : ''}>✕</button>
                            </div>
                          </div>
                        `;
                      }).join('')}
                    </div>
                  ` : ''}

                  <div class="bsk-card-actions">
                    <button type="button" class="sm-btn primary" data-bsk-load="${this._esc(bsk.id)}" ${isBusy || !bItems.length ? 'disabled' : ''}>
                      ${isBusy ? '⏳ Adding...' : (selStore && d.applyStoreOverride ? `➕ Add to List → ${this._esc(selStoreLabel)}` : '➕ Add to List')}
                    </button>
                    <button type="button" class="sm-btn danger" data-bsk-del="${this._esc(bsk.id)}" title="Delete basket" ${isBusy ? 'disabled' : ''}>🗑️</button>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        `}
      `;
    } else {
      const nowSec = Math.floor(Date.now() / 1000);
      const cutoff30d = nowSec - (30 * 86400);
      let spend30d = 0;
      let totalItemsBought = 0;
      for (const tr of trips) {
        const ts = Number(tr.completed_at) || 0;
        const sec = ts > 1e12 ? Math.floor(ts / 1000) : ts;
        if (sec >= cutoff30d) spend30d += Number(tr.total) || 0;
        totalItemsBought += Number(tr.item_count) || (Array.isArray(tr.items) ? tr.items.length : 0);
      }

      tabHtml = `
        <div class="trip-summary-strip">
          <div class="trip-kpi">
            <span class="trip-kpi-lbl">Total Trips</span>
            <span class="trip-kpi-val">${trips.length}</span>
          </div>
          <div class="trip-kpi">
            <span class="trip-kpi-lbl">Last 30 Days Spend</span>
            <span class="trip-kpi-val" style="color:#6ee7b7;">${this._fmtMoney(spend30d)}</span>
          </div>
          <div class="trip-kpi">
            <span class="trip-kpi-lbl">Items Bought</span>
            <span class="trip-kpi-val">${totalItemsBought}</span>
          </div>
        </div>

        ${selStore && trips.length ? `
          <label class="bsk-store-override">
            <input type="checkbox" class="sm-chk" id="tripStoreOverrideChk" ${d.applyStoreOverride ? 'checked' : ''}>
            <span>When re-adding items, tag → <strong>${this._esc(selStoreLabel)}</strong></span>
          </label>
        ` : ''}

        ${!trips.length ? `
          <div class="sm-card" style="align-items:center;text-align:center;padding:24px 16px;">
            <div style="font-size:30px;">🧾</div>
            <div style="font-weight:900;font-size:15px;color:#ffffff;">No Completed Trips Yet</div>
            <div style="font-size:12.5px;color:#cbd5e1;max-width:430px;">
              Check items into Cart and tap ✅ Complete Trip to build your shopping trip history.
            </div>
          </div>
        ` : `
          <div style="display:flex;flex-direction:column;gap:9px;">
            ${trips.map((tr) => {
              const tItems = Array.isArray(tr.items) ? tr.items : [];
              const tCount = Number(tr.item_count) || tItems.length;
              const tTotal = Number(tr.total) || 0;
              const storeIds = Array.isArray(tr.store_ids) ? tr.store_ids : [];
              const isExp = d.expandedTripIds.has(tr.id);
              const isBusy = d.busyKey === tr.id;
              const singleStore = storeIds.length === 1 ? storeIds[0] : 'all';

              return `
                <div class="trip-card">
                  <div class="trip-head" data-trip-toggle="${this._esc(tr.id)}">
                    <div class="trip-head-left">
                      <div class="trip-title-col">
                        <div class="trip-title-row">
                          <span class="trip-name">${this._esc(tr.title || 'Shopping Trip')}</span>
                          <span style="font-size:11.5px;color:#7dd3fc;font-weight:800;">${this._esc(this._fmtTripDateTime(tr.completed_at))}</span>
                        </div>
                        <div class="trip-meta-row">
                          ${storeIds.map((sid) => {
                            const sm = storeMap[sid];
                            const col = sm ? sm.color : '#38bdf8';
                            const lbl = sm ? (sm.short || sm.name) : sid;
                            return `
                              <span class="store-chip" style="border-color:${this._esc(col)}66;">
                                <span class="store-dot" style="background:${this._esc(col)};width:6px;height:6px;"></span>
                                ${this._esc(lbl)}
                              </span>
                            `;
                          }).join('')}
                          <span>${tCount} item${tCount === 1 ? '' : 's'}</span>
                          ${tr.completed_by ? `<span>· by ${this._esc(tr.completed_by)}</span>` : ''}
                          <span style="color:#94a3b8;">· ${isExp ? 'Hide receipt ▲' : 'View receipt ▼'}</span>
                        </div>
                      </div>
                    </div>
                    <span class="trip-total-pill">${this._fmtMoney(tTotal)}</span>
                  </div>

                  ${isExp ? `
                    <div class="trip-receipt">
                      ${!tItems.length ? `<div style="font-size:12px;color:#94a3b8;">No item breakdown saved.</div>` : tItems.map((it) => {
                        const pExt = this._resolveItemPrice(it, singleStore, true);
                        const pUnit = this._resolveItemPrice(it, singleStore, false);
                        return `
                          <div class="trip-receipt-row">
                            <div style="min-width:0;flex:1;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                              <span style="font-weight:800;color:#f8fafc;overflow-wrap:anywhere;">${this._esc(it.name)}</span>
                              ${this._displayQtyNum(it) > 1 ? `<span class="shop-qty-pill">${this._displayQtyNum(it)}</span>` : ''}
                              ${it.brand ? `<span style="font-size:11px;color:#94a3b8;">${this._esc(it.brand)}</span>` : ''}
                            </div>
                            <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;font-variant-numeric:tabular-nums;">
                              ${pExt && pUnit && pExt.qtyNum > 1 ? `<span style="font-size:10.5px;color:#94a3b8;">${pExt.qtyNum}×$${pUnit.unitPrice.toFixed(2)}</span>` : ''}
                              <span style="font-weight:800;color:${pExt ? '#6ee7b7' : '#64748b'};">${pExt ? `$${pExt.price.toFixed(2)}` : '—'}</span>
                            </div>
                          </div>
                        `;
                      }).join('')}
                      <div class="trip-receipt-row" style="padding-top:6px;border-top:1px dashed rgba(148,163,184,0.28);border-bottom:none;">
                        <span style="font-weight:900;color:#e2e8f0;">Trip Total</span>
                        <span style="font-weight:900;color:#a7f3d0;font-variant-numeric:tabular-nums;">${this._fmtMoney(tTotal)}</span>
                      </div>
                    </div>
                  ` : ''}

                  <div class="trip-card-actions">
                    <div style="display:flex;gap:6px;flex-wrap:wrap;">
                      <button type="button" class="sm-btn primary" data-trip-readd="${this._esc(tr.id)}" ${isBusy || !tItems.length ? 'disabled' : ''}>
                        ${isBusy ? '⏳ Adding...' : (selStore && d.applyStoreOverride ? `🔁 Re-Add All → ${this._esc(selStoreLabel)}` : '🔁 Re-Add All')}
                      </button>
                      <button type="button" class="sm-btn" data-trip-save-bsk="${this._esc(tr.id)}" ${isBusy || !tItems.length ? 'disabled' : ''}>
                        🧺 Save as Basket
                      </button>
                    </div>
                    <button type="button" class="sm-btn danger" data-trip-del="${this._esc(tr.id)}" title="Delete trip" ${isBusy ? 'disabled' : ''}>🗑️</button>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        `}
      `;
    }

    body.innerHTML = `
      <div class="sm-form">
        <div class="sm-tabs">
          <button type="button" class="sm-tab ${d.tab === 'baskets' ? 'active' : ''}" data-bsk-tab="baskets">
            🧺 Starter Baskets${baskets.length ? ` (${baskets.length})` : ''}
          </button>
          <button type="button" class="sm-tab ${d.tab === 'history' ? 'active' : ''}" data-bsk-tab="history">
            🧾 Trip History${trips.length ? ` (${trips.length})` : ''}
          </button>
        </div>
        ${tabHtml}
      </div>
    `;

    if (prevScrollTop > 0) body.scrollTop = prevScrollTop;

    body.querySelectorAll('[data-bsk-tab]').forEach((tb) => {
      tb.addEventListener('click', () => {
        const nextTab = tb.getAttribute('data-bsk-tab');
        if (!nextTab || d.tab === nextTab) return;
        syncSaveInputsFromDom();
        d.tab = nextTab;
        this._renderBasketsModal();
      });
    });

    if (d.tab === 'baskets') {
      body.querySelector('#bskToggleSaveCard')?.addEventListener('click', () => {
        syncSaveInputsFromDom();
        d.saveOpen = !d.saveOpen;
        this._renderBasketsModal();
      });

      const nameIn = body.querySelector('#bskSaveName');
      const storeSel = body.querySelector('#bskSaveStore');
      if (nameIn) nameIn.addEventListener('input', () => { d.saveName = nameIn.value; });
      if (storeSel) storeSel.addEventListener('change', () => { d.saveStore = storeSel.value; });

      body.querySelectorAll('[data-bsk-emoji]').forEach((btn) => {
        btn.addEventListener('click', () => {
          syncSaveInputsFromDom();
          d.saveEmoji = btn.getAttribute('data-bsk-emoji') || '🧺';
          this._renderBasketsModal();
        });
      });

      body.querySelectorAll('[data-bsk-source]').forEach((btn) => {
        btn.addEventListener('click', () => {
          syncSaveInputsFromDom();
          d.saveSource = btn.getAttribute('data-bsk-source') || 'view';
          this._renderBasketsModal();
        });
      });

      body.querySelector('#bskStoreOverrideChk')?.addEventListener('change', (e) => {
        syncSaveInputsFromDom();
        d.applyStoreOverride = Boolean(e.target.checked);
        this._renderBasketsModal();
      });

      const submitSaveBasket = async () => {
        syncSaveInputsFromDom();
        const name = String(d.saveName || '').trim();
        if (!name) {
          this._toast('Enter a name for this Starter Basket', 'warn');
          body.querySelector('#bskSaveName')?.focus();
          return;
        }
        const sourceItems = d.saveSource === 'checked'
          ? checkedPool
          : (d.saveSource === 'active' ? allActive : visibleActive);
        if (!sourceItems.length) {
          this._toast('No items in the selected source to save', 'warn');
          return;
        }
        const params = {
          name,
          emoji: d.saveEmoji || '🧺',
          store: d.saveStore || '',
          source: d.saveSource === 'checked' ? 'checked' : 'active',
        };
        // Pass explicit item IDs when capturing a store-filtered subset rather than the full active/checked pool.
        if (d.saveSource === 'view' || (d.saveSource === 'checked' && checkedPool.length !== allChecked.length)) {
          params.ids = sourceItems.map((i) => i.id).filter(Boolean).join(',');
        }
        d.busyKey = 'save';
        this._renderBasketsModal();
        try {
          await this._apiCmd('save_basket', params);
          if (!this._basketsDraft) return;
          this._basketsDraft.saveName = '';
          this._basketsDraft.saveOpen = false;
          this._basketsDraft.busyKey = '';
          this._renderBasketsModal();
          this._toast(`${d.saveEmoji || '🧺'} Saved "${name}"!`, 'success');
        } catch (err) {
          if (this._basketsDraft) {
            this._basketsDraft.busyKey = '';
            this._renderBasketsModal();
          }
          this._toast(`⚠️ ${err.message}`, 'error');
        }
      };

      body.querySelector('#bskSaveSubmitBtn')?.addEventListener('click', submitSaveBasket);
      if (nameIn) {
        nameIn.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            void submitSaveBasket();
          }
        });
      }

      body.querySelectorAll('[data-bsk-toggle]').forEach((hdr) => {
        hdr.addEventListener('click', () => {
          syncSaveInputsFromDom();
          const bid = hdr.getAttribute('data-bsk-toggle');
          if (!bid) return;
          if (d.expandedBasketIds.has(bid)) d.expandedBasketIds.delete(bid);
          else d.expandedBasketIds.add(bid);
          this._renderBasketsModal();
        });
      });

      body.querySelectorAll('[data-bsk-rm-id]').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          syncSaveInputsFromDom();
          const bid = btn.getAttribute('data-bsk-rm-id');
          const itemIdx = Number(btn.getAttribute('data-bsk-rm-idx'));
          if (!bid || !Number.isFinite(itemIdx)) return;
          d.busyKey = bid;
          this._renderBasketsModal();
          try {
            await this._apiCmd('basket_remove_item', { id: bid, item_index: itemIdx });
            this._toast('Removed item from basket');
          } catch (err) {
            this._toast(`⚠️ ${err.message}`, 'error');
          } finally {
            if (this._basketsDraft) {
              this._basketsDraft.busyKey = '';
              this._renderBasketsModal();
            }
          }
        });
      });

      body.querySelectorAll('[data-bsk-load]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          syncSaveInputsFromDom();
          const bid = btn.getAttribute('data-bsk-load');
          const bsk = baskets.find((x) => x.id === bid);
          if (!bid) return;
          const params = {
            id: bid,
            added_by: this._currentUserName(),
          };
          if (selStore && d.applyStoreOverride) params.store = selStore;
          d.busyKey = bid;
          this._renderBasketsModal();
          try {
            const res = await this._apiCmd('load_basket', params);
            const ar = (res && res.action_result) || {};
            const added = ar.added_count != null ? Number(ar.added_count) : (bsk && Array.isArray(bsk.items) ? bsk.items.length : 0);
            const skipped = Number(ar.skipped_count || 0);
            const bName = (bsk && bsk.name) || ar.basket_name || 'Basket';
            this._toast(`➕ Added ${added} item${added === 1 ? '' : 's'} from "${bName}"${skipped ? ` (${skipped} already on list)` : ''}`, 'success');
          } catch (err) {
            this._toast(`⚠️ ${err.message}`, 'error');
          } finally {
            if (this._basketsDraft) {
              this._basketsDraft.busyKey = '';
              this._renderBasketsModal();
            }
          }
        });
      });

      body.querySelectorAll('[data-bsk-del]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          syncSaveInputsFromDom();
          const bid = btn.getAttribute('data-bsk-del');
          const bsk = baskets.find((x) => x.id === bid);
          if (!bid) return;
          d.busyKey = bid;
          this._renderBasketsModal();
          try {
            await this._apiCmd('delete_basket', { id: bid });
            d.expandedBasketIds.delete(bid);
            this._toast(`🗑️ Deleted "${(bsk && bsk.name) || 'basket'}"`);
          } catch (err) {
            this._toast(`⚠️ ${err.message}`, 'error');
          } finally {
            if (this._basketsDraft) {
              this._basketsDraft.busyKey = '';
              this._renderBasketsModal();
            }
          }
        });
      });
    } else {
      body.querySelector('#tripStoreOverrideChk')?.addEventListener('change', (e) => {
        d.applyStoreOverride = Boolean(e.target.checked);
        this._renderBasketsModal();
      });

      body.querySelectorAll('[data-trip-toggle]').forEach((hdr) => {
        hdr.addEventListener('click', () => {
          const tid = hdr.getAttribute('data-trip-toggle');
          if (!tid) return;
          if (d.expandedTripIds.has(tid)) d.expandedTripIds.delete(tid);
          else d.expandedTripIds.add(tid);
          this._renderBasketsModal();
        });
      });

      body.querySelectorAll('[data-trip-readd]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const tid = btn.getAttribute('data-trip-readd');
          const tr = trips.find((x) => x.id === tid);
          if (!tid) return;
          const params = {
            id: tid,
            added_by: this._currentUserName(),
          };
          if (selStore && d.applyStoreOverride) params.store = selStore;
          d.busyKey = tid;
          this._renderBasketsModal();
          try {
            const res = await this._apiCmd('readd_trip', params);
            const ar = (res && res.action_result) || {};
            const added = ar.added_count != null ? Number(ar.added_count) : (tr && Array.isArray(tr.items) ? tr.items.length : 0);
            const skipped = Number(ar.skipped_count || 0);
            const tTitle = (tr && tr.title) || ar.trip_title || 'Trip';
            this._toast(`🔁 Added ${added} item${added === 1 ? '' : 's'} from "${tTitle}"${skipped ? ` (${skipped} already on list)` : ''}`, 'success');
          } catch (err) {
            this._toast(`⚠️ ${err.message}`, 'error');
          } finally {
            if (this._basketsDraft) {
              this._basketsDraft.busyKey = '';
              this._renderBasketsModal();
            }
          }
        });
      });

      body.querySelectorAll('[data-trip-save-bsk]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const tid = btn.getAttribute('data-trip-save-bsk');
          const tr = trips.find((x) => x.id === tid);
          if (!tid || !tr) return;
          const storeIds = Array.isArray(tr.store_ids) ? tr.store_ids : [];
          d.busyKey = tid;
          this._renderBasketsModal();
          try {
            await this._apiCmd('save_basket', {
              source: 'trip',
              trip_id: tid,
              name: tr.title || 'Saved Trip Basket',
              emoji: '🛒',
              store: storeIds.length === 1 ? storeIds[0] : '',
            });
            this._toast(`🧺 Saved "${tr.title || 'Trip'}" as Starter Basket!`, 'success');
          } catch (err) {
            this._toast(`⚠️ ${err.message}`, 'error');
          } finally {
            if (this._basketsDraft) {
              this._basketsDraft.busyKey = '';
              this._renderBasketsModal();
            }
          }
        });
      });

      body.querySelectorAll('[data-trip-del]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const tid = btn.getAttribute('data-trip-del');
          if (!tid) return;
          d.busyKey = tid;
          this._renderBasketsModal();
          try {
            await this._apiCmd('delete_trip', { id: tid });
            d.expandedTripIds.delete(tid);
            this._toast('🗑️ Deleted trip from history');
          } catch (err) {
            this._toast(`⚠️ ${err.message}`, 'error');
          } finally {
            if (this._basketsDraft) {
              this._basketsDraft.busyKey = '';
              this._renderBasketsModal();
            }
          }
        });
      });
    }
  }
  }

  // ===========================================================================
  // Mixin Registration & Live Custom-Element Prototype Upgrade
  // ===========================================================================
  // Extract prototype method descriptors and hot-patch UnifiedShoppingHub if already registered.
  const proto = _ShopMixin_basketsSync.prototype;
  const descriptors = {};
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name === 'constructor') continue;
    descriptors[name] = Object.getOwnPropertyDescriptor(proto, name);
  }
  window.HubShoppingMixins.basketsSync = descriptors;
  const Ctor = customElements.get('unified-shopping-hub');
  if (Ctor && Ctor.prototype) {
    Object.defineProperties(Ctor.prototype, descriptors);
  }
})();

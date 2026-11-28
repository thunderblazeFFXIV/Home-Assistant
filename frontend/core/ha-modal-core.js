/**
 * Home Hub — Centralized Modal & Popup Core (ha-modal-core.js) v8
 *
 * Load-order role: Loaded first in Lovelace `extra_modules` (before `hub-core.js`,
 * `hub-ui.js`, and all dashboard cards) so every global overlay and dashboard popup
 * registers against a single top-layer modal stack (`window.HubModal`).
 *
 * Single source of truth for ALL popups/modals across every Home Assistant dashboard
 * and global overlay:
 *  1. <hub-modal> reusable Web Component portaled to document.body using native
 *     <dialog>.showModal() (CSS Top Layer — cleanly above HA headers, floating pills,
 *     seasonal leaves/snow, and all card Shadow DOM stacking contexts).
 *  2. Unified theme-aware (--ht-*) glassmorphic chrome, sticky header, Close button,
 *     safe-area insets, shared HubUI modal primitives, and smooth fade/scale animation.
 *  3. Bulletproof iOS WKWebView + Desktop Background Scroll Lock (locks documentElement,
 *     body, AND deep Home Assistant Shadow DOM scroll containers: #view, hui-panel-view,
 *     hass-subpage, plus capture-phase touchmove & wheel containment with strict edge clamping).
 *  4. Automatic Scroll-Boomerang Protection for all <hub-modal> portals + shared
 *     `window.HubModal.preserveScroll(container, fn)` helper so live re-renders never snap
 *     an open modal back to the top.
 *  5. Reference-counted modal stack with automatic Escape-key dismissal of topmost modal.
 *  6. Lightweight `window.HubModal.setModalOpen(id, isOpen, allowEl, onClose)` bridge
 *     so existing modals across all dashboards share the exact same scroll lock and
 *     keyboard/dismissal standards without duplicating logic.
 */

(() => {
  const MODAL_CORE_VER = 8;
  // Version guard allows live hot-upgrades when a newer revision loads in an open tab.
  if (window.__hubModalCoreVer && window.__hubModalCoreVer >= MODAL_CORE_VER) {
    return;
  }
  window.__hubModalCoreVer = MODAL_CORE_VER;

  // ===========================================================================
  // 1. Centralized Scroll-Lock & Modal Stack Manager
  // ===========================================================================
  const activeStack = []; // [{ id, allowEl, onClose }]
  let lockSnapshots = [];
  let savedWindowScrollY = 0;
  let scrollLocked = false;
  let lastTouchY = 0;
  let lastTouchX = 0;

  /** Inject the root-level scroll-lock stylesheet once into document head. */
  function ensureGlobalLockStyle() {
    if (document.getElementById('hub-modal-scroll-lock-css')) return;
    const st = document.createElement('style');
    st.id = 'hub-modal-scroll-lock-css';
    st.textContent = `
      html[data-hub-modal-open="1"],
      html[data-hub-modal-open="1"] body {
        overflow: hidden !important;
        overflow-y: hidden !important;
        overscroll-behavior: none !important;
      }
    `;
    (document.head || document.documentElement).appendChild(st);
  }

  /**
   * Returns true for modal subtrees that must remain scrollable while the
   * background page is locked (native dialogs, <hub-modal>, and active overlays).
   */
  function isExcludedModalSubtree(el) {
    if (!el) return false;
    if (el.tagName === 'HUB-MODAL' || el.tagName === 'DIALOG' || el.id === 'ha-seasonal-root-v26') return true;
    for (let i = 0; i < activeStack.length; i++) {
      const a = activeStack[i].allowEl;
      if (a && (a === el || (el.contains && el.contains(a) && el.classList && el.classList.contains('modal-backdrop')))) {
        return true;
      }
    }
    return false;
  }

  /**
   * Walks document and open Shadow DOM roots to collect HA's internal scroll
   * containers. Locking only html/body is insufficient in HA because #view and
   * hui-panel-view manage independent scrollbars inside nested shadow roots.
   */
  function findHaScrollContainers() {
    const out = [];
    const seen = new Set();
    const add = (el) => {
      if (el && el.style && !seen.has(el)) {
        seen.add(el);
        out.push(el);
      }
    };
    add(document.documentElement);
    add(document.body);
    const knownTags = new Set([
      'HUI-VIEW',
      'HUI-PANEL-VIEW',
      'HASS-SUBPAGE',
      'HA-DRAWER',
      'HA-PANEL-LOVELACE',
      'HOME-ASSISTANT-MAIN',
      'APP-HEADER-LAYOUT',
    ]);
    const walk = (root) => {
      if (!root || !root.querySelectorAll) return;
      for (const el of root.querySelectorAll('*')) {
        if (isExcludedModalSubtree(el)) continue;
        if (el.id === 'view' || el.id === 'layout' || knownTags.has(el.tagName)) {
          add(el);
        } else if (el.scrollHeight > el.clientHeight + 2 && el.clientHeight > 120) {
          try {
            const oy = window.getComputedStyle(el).overflowY;
            if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
              add(el);
            }
          } catch (_) {}
        }
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    try { walk(document); } catch (_) {}
    return out;
  }

  /** Snapshot current inline overflow styles and freeze every background scroll container. */
  function applyBackgroundScrollLock() {
    ensureGlobalLockStyle();
    if (scrollLocked) return;
    scrollLocked = true;
    savedWindowScrollY = window.scrollY || document.documentElement.scrollTop || 0;
    lockSnapshots = [];
    for (const el of findHaScrollContainers()) {
      lockSnapshots.push({
        el,
        overflow: el.style.getPropertyValue('overflow'),
        overflowPrio: el.style.getPropertyPriority('overflow'),
        overflowY: el.style.getPropertyValue('overflow-y'),
        overflowYPrio: el.style.getPropertyPriority('overflow-y'),
        overscrollBehavior: el.style.getPropertyValue('overscroll-behavior'),
        overscrollPrio: el.style.getPropertyPriority('overscroll-behavior'),
        scrollTop: el.scrollTop || 0,
      });
      el.style.setProperty('overflow', 'hidden', 'important');
      el.style.setProperty('overflow-y', 'hidden', 'important');
      el.style.setProperty('overscroll-behavior', 'none', 'important');
    }
    document.documentElement.setAttribute('data-hub-modal-open', '1');
  }

  /** Restore exact prior overflow styles and scroll offsets once the last modal closes. */
  function releaseBackgroundScrollLock() {
    if (!scrollLocked) return;
    scrollLocked = false;
    for (const snap of lockSnapshots) {
      try {
        if (snap.overflow) {
          snap.el.style.setProperty('overflow', snap.overflow, snap.overflowPrio || '');
        } else {
          snap.el.style.removeProperty('overflow');
        }
        if (snap.overflowY) {
          snap.el.style.setProperty('overflow-y', snap.overflowY, snap.overflowYPrio || '');
        } else {
          snap.el.style.removeProperty('overflow-y');
        }
        if (snap.overscrollBehavior) {
          snap.el.style.setProperty('overscroll-behavior', snap.overscrollBehavior, snap.overscrollPrio || '');
        } else {
          snap.el.style.removeProperty('overscroll-behavior');
        }
        if (snap.scrollTop && snap.el !== document.documentElement && snap.el !== document.body) {
          snap.el.scrollTop = snap.scrollTop;
        }
      } catch (_) {}
    }
    lockSnapshots = [];
    document.documentElement.removeAttribute('data-hub-modal-open');
    try {
      if (savedWindowScrollY > 0 && Math.abs((window.scrollY || 0) - savedWindowScrollY) > 2) {
        window.scrollTo(0, savedWindowScrollY);
      }
    } catch (_) {}
  }

  function getTopModal() {
    return activeStack.length ? activeStack[activeStack.length - 1] : null;
  }

  function pathContainsEl(path, targetEl) {
    if (!targetEl) return false;
    for (let i = 0; i < path.length; i++) {
      if (path[i] === targetEl) return true;
    }
    return false;
  }

  /** Determine the active modal container that bounds allowed touch/wheel scrolling. */
  function resolveBoundaryEl(top, path) {
    if (top && top.allowEl && pathContainsEl(path, top.allowEl)) {
      return top.allowEl;
    }
    // Fallback: if an event originates inside any native open <dialog>, treat that <dialog> as the scroll boundary
    for (let i = 0; i < path.length; i++) {
      const n = path[i];
      if (n && n.tagName === 'DIALOG' && n.open) {
        return n;
      }
    }
    return null;
  }

  /** Find the nearest element along the composed event path that can actually scroll on `axis` within `boundaryEl`. */
  function findScrollableInPath(path, boundaryEl, axis) {
    for (let i = 0; i < path.length; i++) {
      const node = path[i];
      if (!node || node.nodeType !== 1) continue;
      let cs;
      try { cs = window.getComputedStyle(node); } catch (_) { continue; }
      if (cs) {
        if (axis === 'x') {
          const ox = cs.overflowX;
          if ((ox === 'auto' || ox === 'scroll' || ox === 'overlay') && node.scrollWidth > node.clientWidth + 1) {
            return node;
          }
        } else {
          const oy = cs.overflowY;
          if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && node.scrollHeight > node.clientHeight + 1) {
            return node;
          }
        }
      }
      if (node === boundaryEl) break;
    }
    return null;
  }

  function onTouchStart(e) {
    if (!scrollLocked || !e.touches || !e.touches.length) return;
    lastTouchY = e.touches[0].clientY;
    lastTouchX = e.touches[0].clientX;
  }

  /**
   * Capture-phase touchmove containment: prevents iOS rubber-band bleed-through
   * onto the background page while permitting inner modal scrolling and range sliders.
   */
  function onTouchMove(e) {
    if (!scrollLocked) return;
    if (e.touches && e.touches.length > 1) return;
    const top = getTopModal();
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
    const boundary = resolveBoundaryEl(top, path);
    if (!boundary) {
      if (e.cancelable) e.preventDefault();
      return;
    }
    // Never intercept native range sliders (e.g. dimmer/volume sliders inside modals).
    const first = path[0];
    if (first && first.tagName === 'INPUT' && first.type === 'range') {
      return;
    }
    const touch = e.touches && e.touches[0];
    if (!touch) return;
    const dy = touch.clientY - lastTouchY;
    const dx = touch.clientX - lastTouchX;
    lastTouchY = touch.clientY;
    lastTouchX = touch.clientX;

    if (Math.abs(dx) > Math.abs(dy)) {
      const scX = findScrollableInPath(path, boundary, 'x');
      if (scX) return;
    }

    const scY = findScrollableInPath(path, boundary, 'y');
    if (!scY) {
      if (e.cancelable) e.preventDefault();
      return;
    }
    // Strict > 0 / < 0 edge clamping avoids blocking zero-delta events on iOS WKWebView.
    const atTop = scY.scrollTop <= 0;
    const atBottom = scY.scrollTop + scY.clientHeight >= scY.scrollHeight - 1;
    if ((atTop && dy > 0) || (atBottom && dy < 0)) {
      if (e.cancelable) e.preventDefault();
    }
  }

  /** Capture-phase wheel containment mirroring touchmove boundary clamping for desktop browsers. */
  function onWheel(e) {
    if (!scrollLocked) return;
    const top = getTopModal();
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
    const boundary = resolveBoundaryEl(top, path);
    if (!boundary) {
      if (e.cancelable) e.preventDefault();
      return;
    }
    const scY = findScrollableInPath(path, boundary, 'y');
    const scX = findScrollableInPath(path, boundary, 'x');
    if (!scY && !scX) {
      if (e.cancelable) e.preventDefault();
      return;
    }
    if (scY && Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
      const atTop = scY.scrollTop <= 0;
      const atBottom = scY.scrollTop + scY.clientHeight >= scY.scrollHeight - 1;
      if ((atTop && e.deltaY < 0) || (atBottom && e.deltaY > 0)) {
        if (e.cancelable) e.preventDefault();
      }
    }
  }

  /** Dismiss only the topmost modal on Escape so nested dialogs unwind in LIFO order. */
  function onKeyDown(e) {
    if (e.key !== 'Escape' || !activeStack.length) return;
    const top = getTopModal();
    if (top && typeof top.onClose === 'function') {
      e.preventDefault();
      e.stopPropagation();
      top.onClose();
    }
  }

  // ===========================================================================
  // 1b. Centralized Mobile Keyboard & VisualViewport Pinning (iOS WKWebView safe)
  // ===========================================================================
  const viewportManagedEls = new Map(); // el -> saved inline style snapshot
  let vvSyncTimers = [];

  function isMobileViewport() {
    return window.innerWidth <= 820 || /iPhone|iPad|iPod|Android/i.test(navigator.userAgent || '');
  }

  /**
   * Probes `env(safe-area-inset-top)` via a temporary offscreen node.
   * Falls back to 54px on notched iPhones when WKWebView reports 0 before layout settles.
   */
  function measureSafeAreaTop() {
    let sat = 0;
    try {
      const probe = document.createElement('div');
      probe.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;padding-top:env(safe-area-inset-top,0px);visibility:hidden;pointer-events:none;';
      document.body.appendChild(probe);
      sat = Number.parseFloat(window.getComputedStyle(probe).paddingTop) || 0;
      probe.remove();
    } catch (_) {}
    if (sat < 8 && /iPhone|iPod/i.test(navigator.userAgent || '')) {
      sat = 54;
    }
    return Math.round(sat);
  }

  function restoreViewportManagedEl(el) {
    const snap = viewportManagedEls.get(el);
    if (!snap) return;
    try {
      el.style.position = snap.position;
      el.style.top = snap.top;
      el.style.bottom = snap.bottom;
      el.style.left = snap.left;
      el.style.right = snap.right;
      el.style.transform = snap.transform;
      el.style.margin = snap.margin;
      el.style.height = snap.height;
      el.style.maxHeight = snap.maxHeight;
    } catch (_) {}
    viewportManagedEls.delete(el);
  }

  function restoreAllViewportManaged() {
    for (const el of Array.from(viewportManagedEls.keys())) {
      restoreViewportManagedEl(el);
    }
    document.documentElement.style.removeProperty('--hub-vv-top');
    document.documentElement.style.removeProperty('--hub-vv-height');
    document.documentElement.removeAttribute('data-hub-kb-open');
  }

  function snapshotElViewportStyles(el) {
    if (viewportManagedEls.has(el)) return;
    viewportManagedEls.set(el, {
      position: el.style.position,
      top: el.style.top,
      bottom: el.style.bottom,
      left: el.style.left,
      right: el.style.right,
      transform: el.style.transform,
      margin: el.style.margin,
      height: el.style.height,
      maxHeight: el.style.maxHeight,
    });
  }

  function setStyleIfChanged(el, prop, val) {
    if (el && el.style && el.style[prop] !== val) {
      el.style[prop] = val;
    }
  }

  /**
   * Synchronizes `--hub-vv-top` / `--hub-vv-height` and pins open modals inside
   * the visible viewport when the mobile software keyboard shifts `visualViewport`.
   */
  function syncVisualViewport() {
    if (!scrollLocked || !activeStack.length) {
      restoreAllViewportManaged();
      return;
    }
    const vv = window.visualViewport;
    const vvTop = vv ? Math.max(0, Math.round(vv.offsetTop || 0)) : 0;
    const vvH = vv ? Math.round(vv.height || window.innerHeight) : window.innerHeight;
    const isMob = isMobileViewport();
    const kbOpen = isMob && ((window.innerHeight - vvH) > 100 || vvTop > 8);

    const vvTopCss = `${vvTop}px`;
    const vvHCss = `${vvH}px`;
    if (document.documentElement.style.getPropertyValue('--hub-vv-top') !== vvTopCss) {
      document.documentElement.style.setProperty('--hub-vv-top', vvTopCss);
    }
    if (document.documentElement.style.getPropertyValue('--hub-vv-height') !== vvHCss) {
      document.documentElement.style.setProperty('--hub-vv-height', vvHCss);
    }
    if (kbOpen) {
      if (document.documentElement.getAttribute('data-hub-kb-open') !== '1') {
        document.documentElement.setAttribute('data-hub-kb-open', '1');
      }
    } else if (document.documentElement.hasAttribute('data-hub-kb-open')) {
      document.documentElement.removeAttribute('data-hub-kb-open');
    }

    const safeTop = isMob ? (measureSafeAreaTop() + 6) : 14;
    const activeEls = new Set();

    for (const item of activeStack) {
      const el = item.allowEl;
      if (!el || !el.isConnected) continue;

      // Case A: Native box-sized <dialog> (e.g. Gemini Chat, Theme Settings)
      if (el.tagName === 'DIALOG' && !el.classList.contains('cm-dialog')) {
        activeEls.add(el);
        if (!isMob) {
          restoreViewportManagedEl(el);
          continue;
        }
        snapshotElViewportStyles(el);
        const topPx = vvTop + safeTop;
        const availH = Math.max(220, vvH - safeTop - (kbOpen ? 10 : 18));
        setStyleIfChanged(el, 'position', 'fixed');
        setStyleIfChanged(el, 'top', `${topPx}px`);
        setStyleIfChanged(el, 'bottom', 'auto');
        setStyleIfChanged(el, 'left', '50%');
        setStyleIfChanged(el, 'right', 'auto');
        setStyleIfChanged(el, 'transform', 'translateX(-50%)');
        setStyleIfChanged(el, 'margin', '0');
        setStyleIfChanged(el, 'maxHeight', `${availH}px`);
        continue;
      }

      // Case B: Shadow DOM modal box inside a fixed full-screen backdrop
      const parent = el.parentElement;
      if (parent && parent.tagName !== 'DIALOG') {
        let pcs = null;
        try { pcs = window.getComputedStyle(parent); } catch (_) {}
        if (pcs && pcs.position === 'fixed') {
          activeEls.add(parent);
          if (kbOpen || vvTop > 0) {
            snapshotElViewportStyles(parent);
            setStyleIfChanged(parent, 'top', `${vvTop}px`);
            setStyleIfChanged(parent, 'bottom', 'auto');
            setStyleIfChanged(parent, 'height', `${vvH}px`);
          } else {
            restoreViewportManagedEl(parent);
          }
        }
      }
    }

    for (const el of Array.from(viewportManagedEls.keys())) {
      if (!activeEls.has(el)) {
        restoreViewportManagedEl(el);
      }
    }
  }

  /** Run immediate plus staggered syncs to track iOS keyboard slide-in animation frames. */
  function scheduleViewportSync() {
    syncVisualViewport();
    vvSyncTimers.forEach((t) => clearTimeout(t));
    vvSyncTimers = [
      setTimeout(syncVisualViewport, 60),
      setTimeout(syncVisualViewport, 200),
      setTimeout(syncVisualViewport, 380),
    ];
  }

  function onFocusChange() {
    if (!scrollLocked) return;
    scheduleViewportSync();
  }

  // ===========================================================================
  // 1c. SPA Route-Change Scroll Reset (prevents iOS WKWebView stale tall scroll)
  // ===========================================================================
  let lastKnownRoute = `${window.location.pathname}${window.location.search}`;
  let routeResetTimers = [];

  /**
   * Resets document and HA `#view` scroll positions on route change and forces a
   * layout reflow so iOS WKWebView drops stale `contentSize` from taller views.
   */
  function resetPageScrollBounds() {
    if (scrollLocked) return;
    try { window.scrollTo(0, 0); } catch (_) {}
    try {
      if (document.documentElement) document.documentElement.scrollTop = 0;
      if (document.body) document.body.scrollTop = 0;
      const ha = document.querySelector('home-assistant');
      const main = ha && ha.shadowRoot && ha.shadowRoot.querySelector('home-assistant-main');
      const pl = main && main.shadowRoot && main.shadowRoot.querySelector('ha-panel-lovelace');
      const hr = pl && pl.shadowRoot && pl.shadowRoot.querySelector('hui-root');
      const view = hr && hr.shadowRoot && hr.shadowRoot.getElementById('view');
      if (view) {
        view.scrollTop = 0;
        // Force WebKit UIScrollView to recompute contentSize for the newly mounted dashboard
        const prevDisp = view.style.overflowY;
        view.style.overflowY = 'hidden';
        void view.offsetHeight;
        view.style.overflowY = prevDisp;
      }
      const hv = view && view.querySelector('hui-view');
      const hpv = (hv && hv.shadowRoot && hv.shadowRoot.querySelector('hui-panel-view'))
        || (view && view.querySelector('hui-panel-view'));
      if (hpv) {
        hpv.scrollTop = 0;
        void hpv.offsetHeight;
      }
    } catch (_) {}
  }

  function onRouteCheck() {
    const cur = `${window.location.pathname}${window.location.search}`;
    if (cur === lastKnownRoute) return;
    lastKnownRoute = cur;
    if (activeStack.length > 0) {
      closeAll();
    }
    routeResetTimers.forEach((t) => clearTimeout(t));
    resetPageScrollBounds();
    routeResetTimers = [
      setTimeout(resetPageScrollBounds, 80),
      setTimeout(resetPageScrollBounds, 260),
    ];
  }

  if (typeof window.__hubModalCleanup === 'function') {
    try { window.__hubModalCleanup(); } catch (_) {}
  }

  window.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
  window.addEventListener('touchmove', onTouchMove, { capture: true, passive: false });
  window.addEventListener('wheel', onWheel, { capture: true, passive: false });
  window.addEventListener('keydown', onKeyDown, { capture: true });
  window.addEventListener('focusin', onFocusChange, { capture: true });
  window.addEventListener('focusout', onFocusChange, { capture: true });
  window.addEventListener('location-changed', onRouteCheck);
  window.addEventListener('popstate', onRouteCheck);
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncVisualViewport);
    window.visualViewport.addEventListener('scroll', syncVisualViewport);
  }

  window.__hubModalCleanup = () => {
    window.removeEventListener('touchstart', onTouchStart, { capture: true });
    window.removeEventListener('touchmove', onTouchMove, { capture: true });
    window.removeEventListener('wheel', onWheel, { capture: true });
    window.removeEventListener('keydown', onKeyDown, { capture: true });
    window.removeEventListener('focusin', onFocusChange, { capture: true });
    window.removeEventListener('focusout', onFocusChange, { capture: true });
    window.removeEventListener('location-changed', onRouteCheck);
    window.removeEventListener('popstate', onRouteCheck);
    if (window.visualViewport) {
      window.visualViewport.removeEventListener('resize', syncVisualViewport);
      window.visualViewport.removeEventListener('scroll', syncVisualViewport);
    }
    vvSyncTimers.forEach((t) => clearTimeout(t));
    vvSyncTimers = [];
    routeResetTimers.forEach((t) => clearTimeout(t));
    routeResetTimers = [];
    restoreAllViewportManaged();
    releaseBackgroundScrollLock();
  };

  /**
   * Reference-counted modal stack entry point shared by `<hub-modal>` and custom
   * dashboard modals. Locks background scrolling while at least one modal is open
   * and restores scroll/viewport state when the stack empties.
   */
  function setModalOpen(id, isOpen, allowEl = null, onClose = null) {
    const key = String(id || 'modal');
    const idx = activeStack.findIndex((item) => item.id === key);
    if (isOpen) {
      const nextAllow = allowEl || (idx >= 0 ? activeStack[idx].allowEl : null);
      const alreadyTopSame = scrollLocked
        && idx >= 0
        && idx === activeStack.length - 1
        && activeStack[idx].allowEl === nextAllow;
      if (idx >= 0) {
        activeStack[idx].allowEl = nextAllow;
        activeStack[idx].onClose = onClose || activeStack[idx].onClose;
      } else {
        activeStack.push({ id: key, allowEl: nextAllow, onClose });
      }
      applyBackgroundScrollLock();
      if (!alreadyTopSame) {
        scheduleViewportSync();
      }
    } else {
      if (idx >= 0) {
        const removed = activeStack.splice(idx, 1)[0];
        if (removed && removed.allowEl) {
          restoreViewportManagedEl(removed.allowEl);
          if (removed.allowEl.parentElement) restoreViewportManagedEl(removed.allowEl.parentElement);
        }
      }
      if (activeStack.length === 0) {
        releaseBackgroundScrollLock();
        restoreAllViewportManaged();
      } else {
        syncVisualViewport();
      }
    }
  }

  /**
   * Preserves scroll position on a modal scroll container (and any scrollable
   * descendants with an `id`) across a DOM/innerHTML re-render.
   */
  function preserveScroll(container, renderFn, { reset = false } = {}) {
    if (typeof renderFn !== 'function') return;
    if (!container || reset) {
      renderFn();
      if (container && reset) {
        try {
          container.scrollTop = 0;
          container.scrollLeft = 0;
        } catch (_) {}
      }
      return;
    }
    const prevTop = container.scrollTop || 0;
    const prevLeft = container.scrollLeft || 0;
    const nested = [];
    try {
      if (typeof container.querySelectorAll === 'function') {
        for (const el of container.querySelectorAll('[id]')) {
          if (el.scrollTop > 0 || el.scrollLeft > 0) {
            nested.push([el.id, el.scrollTop, el.scrollLeft]);
          }
        }
      }
    } catch (_) {}

    renderFn();

    try {
      if (prevTop > 0) container.scrollTop = prevTop;
      if (prevLeft > 0) container.scrollLeft = prevLeft;
      for (const [eid, st, sl] of nested) {
        const nextEl = container.querySelector ? container.querySelector(`#${CSS.escape(eid)}`) : null;
        if (nextEl) {
          if (st > 0) nextEl.scrollTop = st;
          if (sl > 0) nextEl.scrollLeft = sl;
        }
      }
    } catch (_) {}
  }

  /**
   * Attaches scroll-boomerang protection to a `<hub-modal>` body container.
   * When dashboards replace `bodyEl.innerHTML` during live background polls,
   * browsers reset `scrollTop` to 0; this MutationObserver immediately restores
   * the user's prior offset (plus a single rAF confirmation cancelled on user input).
   */
  function installBodyScrollGuard(modalEl) {
    if (!modalEl || modalEl._hubScrollGuardVer >= MODAL_CORE_VER) return;
    const body = modalEl._bodyEl || (modalEl.shadowRoot && modalEl.shadowRoot.getElementById('cmBody'));
    const dlg = modalEl._dlgEl || (modalEl.shadowRoot && modalEl.shadowRoot.getElementById('cmDialog'));
    if (!body || !dlg) return;

    if (typeof modalEl._hubScrollGuardCleanup === 'function') {
      try { modalEl._hubScrollGuardCleanup(); } catch (_) {}
    }
    modalEl._hubScrollGuardVer = MODAL_CORE_VER;
    modalEl._lastScrollTop = body.scrollTop || 0;
    modalEl._lastScrollLeft = body.scrollLeft || 0;
    modalEl._restoringScroll = false;
    modalEl._scrollRaf = 0;

    const cancelRaf = () => {
      if (modalEl._scrollRaf) {
        cancelAnimationFrame(modalEl._scrollRaf);
        modalEl._scrollRaf = 0;
      }
    };

    const onBodyScroll = () => {
      if (!dlg.open || modalEl._restoringScroll) return;
      modalEl._lastScrollTop = body.scrollTop || 0;
      modalEl._lastScrollLeft = body.scrollLeft || 0;
    };

    const onUserScrollIntent = () => {
      cancelRaf();
    };

    const observer = new MutationObserver((mutations) => {
      if (!dlg.open) return;
      const hadRemoval = mutations.some((m) => m.removedNodes && m.removedNodes.length > 0);
      if (!hadRemoval) return;
      const savedTop = modalEl._lastScrollTop || 0;
      const savedLeft = modalEl._lastScrollLeft || 0;
      if (savedTop <= 0 && savedLeft <= 0) return;

      // Only restore if the DOM replacement snapped scroll back to 0 (or well above saved position)
      const needsTop = savedTop > 0 && body.scrollTop === 0 && body.scrollHeight > body.clientHeight + 2;
      const needsLeft = savedLeft > 0 && body.scrollLeft === 0 && body.scrollWidth > body.clientWidth + 2;
      if (!needsTop && !needsLeft) return;

      const applyRestore = () => {
        if (!dlg.open) return;
        modalEl._restoringScroll = true;
        try {
          if (needsTop && body.scrollHeight > body.clientHeight + 2) {
            body.scrollTop = Math.min(savedTop, Math.max(0, body.scrollHeight - body.clientHeight));
          }
          if (needsLeft && body.scrollWidth > body.clientWidth + 2) {
            body.scrollLeft = Math.min(savedLeft, Math.max(0, body.scrollWidth - body.clientWidth));
          }
        } catch (_) {}
        modalEl._restoringScroll = false;
      };

      applyRestore();
      cancelRaf();
      modalEl._scrollRaf = requestAnimationFrame(() => {
        modalEl._scrollRaf = 0;
        if (dlg.open && savedTop > 0 && body.scrollTop < savedTop && body.scrollHeight > body.clientHeight + 2) {
          applyRestore();
        }
      });
    });

    body.addEventListener('scroll', onBodyScroll, { passive: true });
    body.addEventListener('touchstart', onUserScrollIntent, { passive: true });
    body.addEventListener('wheel', onUserScrollIntent, { passive: true });
    observer.observe(body, { childList: true });

    modalEl.resetScroll = () => {
      cancelRaf();
      modalEl._lastScrollTop = 0;
      modalEl._lastScrollLeft = 0;
      modalEl._restoringScroll = true;
      try {
        body.scrollTop = 0;
        body.scrollLeft = 0;
      } catch (_) {}
      modalEl._restoringScroll = false;
      return modalEl;
    };

    modalEl._hubScrollGuardCleanup = () => {
      cancelRaf();
      observer.disconnect();
      body.removeEventListener('scroll', onBodyScroll);
      body.removeEventListener('touchstart', onUserScrollIntent);
      body.removeEventListener('wheel', onUserScrollIntent);
    };
  }

  // ===========================================================================
  // 2. Reusable Top-Layer <hub-modal> Base Web Component (<dialog>.showModal)
  // ===========================================================================
  const MODAL_CSS = `
    :host {
      display: contents;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", Roboto, sans-serif;
      color: #f8fafc;
      -webkit-font-smoothing: antialiased;
    }
    * { box-sizing: border-box; }
    button {
      font-family: inherit;
      touch-action: manipulation;
      -webkit-tap-highlight-color: transparent;
    }
    dialog.cm-dialog {
      position: fixed;
      top: var(--hub-vv-top, 0px);
      left: 0;
      right: 0;
      bottom: auto;
      width: 100%;
      height: var(--hub-vv-height, 100dvh);
      max-width: 100vw;
      max-height: var(--hub-vv-height, 100dvh);
      margin: 0;
      padding: max(14px, env(safe-area-inset-top, 14px)) 14px max(14px, env(safe-area-inset-bottom, 14px));
      border: none;
      background: transparent;
      color: #f8fafc;
      display: none;
      align-items: center;
      justify-content: center;
      overflow: hidden;
      overscroll-behavior: none;
    }
    dialog.cm-dialog[open] {
      display: flex;
    }
    dialog.cm-dialog::backdrop {
      background: rgba(2, 6, 23, 0.82);
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);
      animation: cmFadeIn 0.16s ease-out;
    }
    @keyframes cmFadeIn {
      from { opacity: 0; }
      to { opacity: 1; }
    }
    @keyframes cmPopIn {
      from { opacity: 0; transform: scale(0.96) translateY(8px); }
      to { opacity: 1; transform: scale(1) translateY(0); }
    }
    .cm-box {
      width: min(var(--cm-max-width, 540px), 100%);
      max-height: calc(var(--hub-vv-height, 100dvh) - max(28px, env(safe-area-inset-top, 14px) + 14px));
      background: var(--ht-surface, linear-gradient(155deg, rgba(18, 26, 44, 0.98), rgba(10, 15, 28, 0.99)));
      border: 1px solid var(--ht-border, rgba(148, 163, 184, 0.28));
      border-radius: 22px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.72), 0 0 0 1px rgba(255, 255, 255, 0.05) inset;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      touch-action: pan-x pan-y;
      animation: cmPopIn 0.18s cubic-bezier(0.2, 0.8, 0.2, 1);
    }
    .cm-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 13px 16px;
      border-bottom: 1px solid rgba(148, 163, 184, 0.16);
      background: rgba(15, 23, 42, 0.68);
      flex-shrink: 0;
    }
    .cm-title {
      font-size: 15px;
      font-weight: 800;
      color: #f8fafc;
      letter-spacing: -0.01em;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .cm-close-btn {
      appearance: none;
      flex-shrink: 0;
      border: 1px solid rgba(148, 163, 184, 0.28);
      background: rgba(255, 255, 255, 0.07);
      color: #e2e8f0;
      border-radius: 10px;
      padding: 6px 11px;
      font-size: 12px;
      font-weight: 700;
      cursor: pointer;
      transition: background 0.14s ease, transform 0.1s ease;
    }
    .cm-close-btn:hover { background: rgba(255, 255, 255, 0.14); color: #fff; }
    .cm-close-btn:active { transform: scale(0.95); }
    .cm-body {
      padding: 14px 16px 18px;
      overflow-y: auto;
      overflow-x: hidden;
      -webkit-overflow-scrolling: touch;
      overscroll-behavior: contain;
      touch-action: pan-x pan-y;
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      flex-direction: column;
      gap: 10px;
      color: #e2e8f0;
      font-size: 13.5px;
      line-height: 1.45;
    }
    .cm-body.flush {
      padding: 0;
      gap: 0;
    }
  `;

  /**
   * Portal-friendly `<hub-modal>` Web Component wrapping a native top-layer `<dialog>`.
   * Automatically injects `HubUI.MODAL_CSS`, manages background scroll-lock registration,
   * and preserves scroll position across live DOM updates.
   */
  class HubModalElement extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: 'open' });
      this._modalId = `cm_${Math.random().toString(36).slice(2, 9)}`;
      this._dismissible = true;
      this._onCloseCb = null;
      this._uiStyleEl = null;
      this._injectedStyleEl = null;
      this.shadowRoot.innerHTML = `
        <style>${MODAL_CSS}</style>
        <dialog class="cm-dialog" id="cmDialog">
          <div class="cm-box" id="cmBox" part="box">
            <div class="cm-head" part="head">
              <span class="cm-title" id="cmTitle"></span>
              <button type="button" class="cm-close-btn" id="cmCloseBtn">✕ Close</button>
            </div>
            <div class="cm-body" id="cmBody" part="body"></div>
          </div>
        </dialog>
      `;
      this._dlgEl = this.shadowRoot.getElementById('cmDialog');
      this._boxEl = this.shadowRoot.getElementById('cmBox');
      this._titleEl = this.shadowRoot.getElementById('cmTitle');
      this._bodyEl = this.shadowRoot.getElementById('cmBody');
      this._closeBtn = this.shadowRoot.getElementById('cmCloseBtn');

      this._closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.close();
      });
      this._dlgEl.addEventListener('click', (e) => {
        if (this._dismissible && e.target === this._dlgEl) {
          this.close();
        }
      });
      this._dlgEl.addEventListener('cancel', (e) => {
        e.preventDefault();
        if (this._dismissible) this.close();
      });
      installBodyScrollGuard(this);
    }

    get bodyEl() {
      return this._bodyEl;
    }

    get isOpen() {
      return Boolean(this._dlgEl && this._dlgEl.open);
    }

    /**
     * Lazily syncs `HubUI.MODAL_CSS` into this modal's Shadow DOM, inserted before
     * any modal-specific `_injectedStyleEl` so caller styles override shared tokens.
     */
    _syncSharedUiCss() {
      const sharedCss = window.HubUI && window.HubUI.MODAL_CSS ? window.HubUI.MODAL_CSS : '';
      if (!sharedCss) return;
      if (!this._uiStyleEl) {
        this._uiStyleEl = document.createElement('style');
        this._uiStyleEl.setAttribute('data-hub-ui-modal', '1');
        if (this._injectedStyleEl && this._injectedStyleEl.parentNode === this.shadowRoot) {
          this.shadowRoot.insertBefore(this._uiStyleEl, this._injectedStyleEl);
        } else {
          this.shadowRoot.appendChild(this._uiStyleEl);
        }
      }
      if (this._uiStyleEl.textContent !== sharedCss) {
        this._uiStyleEl.textContent = sharedCss;
      }
    }

    setExtraCss(cssText) {
      this._syncSharedUiCss();
      if (!cssText) return;
      if (!this._injectedStyleEl) {
        this._injectedStyleEl = document.createElement('style');
        this.shadowRoot.appendChild(this._injectedStyleEl);
      }
      if (this._injectedStyleEl.textContent !== cssText) {
        this._injectedStyleEl.textContent = cssText;
      }
    }

    /** Update modal metadata, sizing, extra stylesheet, and close callback. */
    configure({ id, title, maxWidth, flush, dismissible, extraCss, onClose, resetScroll } = {}) {
      this._syncSharedUiCss();
      if (id) this._modalId = String(id);
      if (title != null) this._titleEl.textContent = String(title);
      if (maxWidth) this._boxEl.style.setProperty('--cm-max-width', maxWidth);
      if (typeof flush === 'boolean') this._bodyEl.classList.toggle('flush', flush);
      if (typeof dismissible === 'boolean') this._dismissible = dismissible;
      if (extraCss) this.setExtraCss(extraCss);
      if (typeof onClose === 'function') this._onCloseCb = onClose;
      if (resetScroll && typeof this.resetScroll === 'function') this.resetScroll();
    }

    /** Portal the modal to `document.body`, promote via `showModal()`, and lock background scroll. */
    open(opts) {
      this._syncSharedUiCss();
      installBodyScrollGuard(this);
      if (opts) this.configure(opts);
      if (this.parentNode !== document.body) {
        document.body.appendChild(this);
      }
      const wasOpen = Boolean(this._dlgEl && this._dlgEl.open);
      if (!wasOpen) {
        if (typeof this.resetScroll === 'function') this.resetScroll();
        try {
          this._dlgEl.showModal();
        } catch (_) {
          // Fallback for environments where showModal() throws (e.g. detached/unsupported dialog).
          this._dlgEl.setAttribute('open', '');
        }
      }
      setModalOpen(this._modalId, true, this._boxEl, () => this.close());
      return this;
    }

    /** Close the dialog, release stack lock, and optionally notify listeners unless `silent` is true. */
    close(silent = false) {
      const wasOpen = this._dlgEl && this._dlgEl.open;
      if (typeof this.resetScroll === 'function') this.resetScroll();
      if (this._dlgEl && this._dlgEl.open) {
        try {
          this._dlgEl.close();
        } catch (_) {
          this._dlgEl.removeAttribute('open');
        }
      }
      setModalOpen(this._modalId, false);
      if (wasOpen && !silent) {
        if (typeof this._onCloseCb === 'function') {
          try { this._onCloseCb(); } catch (_) {}
        }
        this.dispatchEvent(new CustomEvent('hub-modal-close', { bubbles: true, composed: true }));
      }
      return this;
    }

    disconnectedCallback() {
      if (typeof this._hubScrollGuardCleanup === 'function') {
        try { this._hubScrollGuardCleanup(); } catch (_) {}
      }
      setModalOpen(this._modalId, false);
    }
  }

  if (!customElements.get('hub-modal')) {
    customElements.define('hub-modal', HubModalElement);
  }

  // Upgrade any already-mounted <hub-modal> elements when hot-reloading in an open tab
  try {
    document.querySelectorAll('hub-modal').forEach((el) => installBodyScrollGuard(el));
  } catch (_) {}

  // ===========================================================================
  // 3. Named Portal Registry & Public API Export (window.HubModal)
  // ===========================================================================
  const portalMap = new Map();

  /** Retrieve or create a named `<hub-modal>` singleton mounted on `document.body`. */
  function getPortal(id, opts = {}) {
    const key = String(id || 'default');
    let el = portalMap.get(key);
    if (!el || !el.isConnected) {
      el = document.createElement('hub-modal');
      document.body.appendChild(el);
      portalMap.set(key, el);
    }
    installBodyScrollGuard(el);
    el.configure({ id: key, ...opts });
    return el;
  }

  /** Close a named portal if mounted (defaults to silent to avoid recursive close loops). */
  function closePortal(id, silent = true) {
    const el = portalMap.get(String(id || 'default'));
    if (el) el.close(silent);
  }

  /** Close every active modal from top to bottom (used on SPA route transitions). */
  function closeAll() {
    const copy = activeStack.slice().reverse();
    for (const item of copy) {
      if (typeof item.onClose === 'function') {
        try { item.onClose(); } catch (_) {}
      } else {
        setModalOpen(item.id, false);
      }
    }
  }

  window.HubModal = {
    version: MODAL_CORE_VER,
    getPortal,
    closePortal,
    closeAll,
    setModalOpen,
    preserveScroll,
    syncViewport: syncVisualViewport,
    onRouteCheck,
    isLocked: () => scrollLocked,
    activeCount: () => activeStack.length,
  };
})();

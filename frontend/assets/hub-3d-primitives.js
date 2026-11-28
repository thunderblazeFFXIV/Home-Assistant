/**
 * Home Hub — Smooth 3D Architectural Primitives, PBR Textures & Sculpted Assets (hub-3d-primitives.js) v1
 *
 * Load order: Loaded on-demand by `unified-house-3d-map.js` immediately after `three.min.js` (r128)
 * so `window.THREE` is guaranteed present. Exposes `window.Hub3DPrimitives`.
 *
 * Provides:
 *  - Procedural PMREM studio reflection environment map (silky clearcoat & metal highlights)
 *  - High-resolution 512px anti-aliased procedural textures + subtle bump maps + soft contact shadow texture
 *  - Cached rounded/beveled box & plush domed cushion/pillow geometries (zero razor-sharp box edges)
 *  - Sculpted smooth 3D hero assets:
 *      * Aerodynamic Tesla Model Y (2025 classic & 2026 Juniper lightbar) with clearcoat paint & panoramic glass
 *      * Plush rounded sofas, reclining L-sectional & upholstered beds with domed pillows
 *      * Smooth continuous sloped oak staircase handrail, turned lathe newel posts & cylindrical spindles
 *      * Curved TubeGeometry chrome gooseneck kitchen & RO faucets
 *      * Sculpted teardrop-blade ceiling fans, lathe-turned terracotta plants, freestanding soaking tub
 *      * Smooth draped dining table, tapered slatted chairs, pedestal coffee table, Roborock & human avatars
 */
(() => {
  const HUB_3D_PRIMITIVES_VER = 5;
  if (window.Hub3DPrimitives && window.Hub3DPrimitives.VERSION >= HUB_3D_PRIMITIVES_VER) {
    return;
  }

  // === Geometry, Texture & Environment Caches ===

  const _geoCache = new Map();
  let _texCache = null;
  let _envCache = null;

  /** Build a millimeter-quantized cache key so identical dimensions share a single GPU BufferGeometry. */
  function _cacheKey(parts) {
    return parts.map((v) => (typeof v === 'number' ? Math.round(v * 1000) : String(v))).join('_');
  }

  // === 1. Procedural Studio Environment Map (PMREMGenerator) ===

  /**
   * Generate and cache a prefiltered studio reflection map from an offscreen scene of emissive
   * softbox panels so metallic and clearcoat surfaces show soft highlights without runtime probes.
   */
  function getStudioEnvMap(renderer) {
    const THREE = window.THREE;
    if (!THREE || !renderer || !THREE.PMREMGenerator) return null;
    if (_envCache) return _envCache;
    try {
      const pmrem = new THREE.PMREMGenerator(renderer);
      pmrem.compileEquirectangularShader();

      const envScene = new THREE.Scene();
      envScene.background = new THREE.Color(0x1b2840);

      // Soft studio dome gradient via large hemisphere panels (zero lights needed, pure emissive softboxes)
      const skyGeo = new THREE.SphereGeometry(20, 24, 16);
      const skyMat = new THREE.MeshBasicMaterial({ color: 0x243452, side: THREE.BackSide });
      envScene.add(new THREE.Mesh(skyGeo, skyMat));

      // Warm overhead architectural key softbox
      const keyBox = new THREE.Mesh(
        new THREE.PlaneGeometry(18, 18),
        new THREE.MeshBasicMaterial({ color: 0xfff6e8, side: THREE.DoubleSide })
      );
      keyBox.position.set(4, 12, 5);
      keyBox.lookAt(0, 0, 0);
      envScene.add(keyBox);

      // Cool sky fill softbox on opposite side
      const fillBox = new THREE.Mesh(
        new THREE.PlaneGeometry(14, 10),
        new THREE.MeshBasicMaterial({ color: 0x93c5fd, side: THREE.DoubleSide })
      );
      fillBox.position.set(-12, 7, -8);
      fillBox.lookAt(0, 0, 0);
      envScene.add(fillBox);

      // Subtle warm horizon bounce
      const rimBox = new THREE.Mesh(
        new THREE.PlaneGeometry(16, 6),
        new THREE.MeshBasicMaterial({ color: 0xfde68a, side: THREE.DoubleSide })
      );
      rimBox.position.set(11, 3, -9);
      rimBox.lookAt(0, 0, 0);
      envScene.add(rimBox);

      const rt = pmrem.fromScene(envScene, 0.045);
      pmrem.dispose();
      _envCache = rt.texture;
      return _envCache;
    } catch (_) {
      return null;
    }
  }

  // === 2. Procedural Canvas PBR Textures & Bump Maps ===

  /** Synthesize and cache all procedural floor, wall, rug, countertop, and AO shadow textures via 2D Canvas. */
  function getTextures(forceRebuild = false) {
    if (_texCache && !forceRebuild) return _texCache;
    const THREE = window.THREE;
    if (!THREE) return {};

    const makeTex = (w, h, drawFn, repeatX = 1, repeatY = 1, clamp = false) => {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d');
      drawFn(ctx, w, h);
      const tex = new THREE.CanvasTexture(c);
      tex.wrapS = clamp ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
      tex.wrapT = clamp ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
      if (!clamp) tex.repeat.set(repeatX, repeatY);
      tex.anisotropy = 8;
      return tex;
    };

    // Soft radial contact shadow (ambient occlusion grounding under furniture & Teslas)
    const contactShadow = makeTex(128, 128, (ctx, w, h) => {
      ctx.clearRect(0, 0, w, h);
      const g = ctx.createRadialGradient(w / 2, h / 2, w * 0.08, w / 2, h / 2, w * 0.49);
      g.addColorStop(0.0, 'rgba(6, 10, 20, 0.72)');
      g.addColorStop(0.55, 'rgba(6, 10, 20, 0.34)');
      g.addColorStop(0.85, 'rgba(6, 10, 20, 0.08)');
      g.addColorStop(1.0, 'rgba(6, 10, 20, 0.0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
    }, 1, 1, true);

    // 1. Deep Espresso / Dark Cocoa Walnut Hardwood Planks + Paired Bump Map (512x512)
    const wood = makeTex(512, 512, (ctx, w, h) => {
      ctx.fillStyle = '#311e14';
      ctx.fillRect(0, 0, w, h);
      const planks = 8;
      const ph = h / planks;
      const tones = ['#342116', '#3e271a', '#2b1a11', '#422a1c', '#301e14', '#392418', '#2e1c12', '#3f281b'];
      for (let i = 0; i < planks; i++) {
        const y = i * ph;
        // Subtle gradient across each plank for smooth satin sheen
        const pg = ctx.createLinearGradient(0, y, 0, y + ph);
        pg.addColorStop(0, tones[i % tones.length]);
        pg.addColorStop(0.5, tones[(i + 1) % tones.length]);
        pg.addColorStop(1, tones[i % tones.length]);
        ctx.fillStyle = pg;
        ctx.fillRect(0, y, w, ph);

        // Smooth flowing dark wood grain curves
        for (let g = 0; g < 11; g++) {
          ctx.strokeStyle = g % 3 === 0 ? 'rgba(180, 130, 95, 0.06)' : 'rgba(14, 7, 3, 0.24)';
          ctx.lineWidth = g % 4 === 0 ? 2.2 : 1.1;
          ctx.beginPath();
          const gy = y + ((g + 0.5) / 11) * ph;
          const amp = ((i * 3 + g) % 2 === 0 ? 1 : -1) * (2.5 + (g % 3));
          ctx.moveTo(0, gy);
          ctx.bezierCurveTo(w * 0.3, gy + amp, w * 0.7, gy - amp, w, gy);
          ctx.stroke();
        }
        // Soft micro-bevel plank seam
        ctx.fillStyle = 'rgba(10, 5, 2, 0.55)';
        ctx.fillRect(0, y, w, 2);
        ctx.fillStyle = 'rgba(185, 140, 105, 0.06)';
        ctx.fillRect(0, y + 2, w, 1.5);
        // Staggered vertical plank joint
        const jx = ((i * 193 + 87) % (w - 60)) + 30;
        ctx.fillStyle = 'rgba(10, 5, 2, 0.48)';
        ctx.fillRect(jx, y, 2, ph);
      }
    }, 0.36, 0.36);

    const woodBump = makeTex(512, 512, (ctx, w, h) => {
      ctx.fillStyle = '#c8c8c8';
      ctx.fillRect(0, 0, w, h);
      const planks = 8;
      const ph = h / planks;
      for (let i = 0; i < planks; i++) {
        const y = i * ph;
        for (let g = 0; g < 9; g++) {
          ctx.strokeStyle = 'rgba(90,90,90,0.22)';
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          const gy = y + ((g + 0.5) / 9) * ph;
          ctx.moveTo(0, gy);
          ctx.bezierCurveTo(w * 0.35, gy + 2, w * 0.65, gy - 2, w, gy);
          ctx.stroke();
        }
        ctx.fillStyle = '#383838';
        ctx.fillRect(0, y, w, 2.5);
        const jx = ((i * 193 + 87) % (w - 60)) + 30;
        ctx.fillRect(jx, y, 2.5, ph);
      }
    }, 0.36, 0.36);

    // 2. Smooth Ceramic Floor Tile + Grout Bump (256x256)
    const tile = makeTex(256, 256, (ctx, w, h) => {
      ctx.fillStyle = '#b6c2cf';
      ctx.fillRect(0, 0, w, h);
      const step = 128;
      for (let ty = 0; ty < h; ty += step) {
        for (let tx = 0; tx < w; tx += step) {
          const tg = ctx.createLinearGradient(tx, ty, tx + step, ty + step);
          if ((tx + ty) % 256 === 0) {
            tg.addColorStop(0, '#e6ebf0');
            tg.addColorStop(1, '#d8dfe7');
          } else {
            tg.addColorStop(0, '#dfe5ec');
            tg.addColorStop(1, '#d2dae3');
          }
          ctx.fillStyle = tg;
          ctx.fillRect(tx + 3, ty + 3, step - 6, step - 6);
          // Soft ceramic veining
          ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(tx + 12, ty + 28);
          ctx.quadraticCurveTo(tx + step * 0.5, ty + step * 0.65, tx + step - 14, ty + step - 20);
          ctx.stroke();
        }
      }
    }, 0.85, 0.85);

    const tileBump = makeTex(256, 256, (ctx, w, h) => {
      ctx.fillStyle = '#dcdcdc';
      ctx.fillRect(0, 0, w, h);
      ctx.strokeStyle = '#555555';
      ctx.lineWidth = 5;
      ctx.strokeRect(2, 2, w - 4, h - 4);
      ctx.beginPath();
      ctx.moveTo(128, 0); ctx.lineTo(128, h);
      ctx.moveTo(0, 128); ctx.lineTo(w, 128);
      ctx.stroke();
    }, 0.85, 0.85);

    // 3. Soft Plush Warm Beige Carpet (256x256 — smooth woven heather instead of harsh pixels)
    const carpet = makeTex(256, 256, (ctx, w, h) => {
      const bg = ctx.createLinearGradient(0, 0, w, h);
      bg.addColorStop(0, '#cbbba4');
      bg.addColorStop(0.5, '#c6b59d');
      bg.addColorStop(1, '#cbbba4');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);
      // Soft woven fiber streaks
      for (let y = 0; y < h; y += 4) {
        ctx.fillStyle = y % 8 === 0 ? 'rgba(255, 248, 236, 0.09)' : 'rgba(92, 72, 50, 0.07)';
        ctx.fillRect(0, y, w, 2);
      }
      for (let i = 0; i < 1600; i++) {
        const x = (i * 79 + (i % 13) * 11) % w;
        const y = (i * 137 + (i % 7) * 19) % h;
        ctx.fillStyle = i % 2 === 0 ? 'rgba(255, 250, 240, 0.14)' : 'rgba(100, 78, 56, 0.11)';
        ctx.beginPath();
        ctx.arc(x, y, 1.3, 0, Math.PI * 2);
        ctx.fill();
      }
    }, 0.65, 0.65);

    // 4. Smooth Troweled Garage Concrete (512x512)
    const concrete = makeTex(512, 512, (ctx, w, h) => {
      const cg = ctx.createLinearGradient(0, 0, w, h);
      cg.addColorStop(0, '#a3acb8');
      cg.addColorStop(0.5, '#99a2ae');
      cg.addColorStop(1, '#a0a9b5');
      ctx.fillStyle = cg;
      ctx.fillRect(0, 0, w, h);
      // Soft concrete trowel clouds
      for (let i = 0; i < 65; i++) {
        const rx = (i * 97 + 41) % w;
        const ry = (i * 151 + 23) % h;
        const rad = 28 + (i % 36);
        const rg = ctx.createRadialGradient(rx, ry, 2, rx, ry, rad);
        rg.addColorStop(0, i % 2 === 0 ? 'rgba(255,255,255,0.06)' : 'rgba(30,41,59,0.06)');
        rg.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = rg;
        ctx.beginPath();
        ctx.arc(rx, ry, rad, 0, Math.PI * 2);
        ctx.fill();
      }
      // Clean concrete expansion joint lines
      ctx.strokeStyle = 'rgba(51, 65, 85, 0.24)';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(0, 256); ctx.lineTo(w, 256);
      ctx.moveTo(256, 0); ctx.lineTo(256, h);
      ctx.stroke();
    }, 0.25, 0.25);

    // 5. Lush Natural Backyard Grass (256x256)
    const grass = makeTex(256, 256, (ctx, w, h) => {
      ctx.fillStyle = '#3d703d';
      ctx.fillRect(0, 0, w, h);
      for (let i = 0; i < 45; i++) {
        const rx = (i * 67) % w;
        const ry = (i * 113) % h;
        const rg = ctx.createRadialGradient(rx, ry, 3, rx, ry, 32);
        rg.addColorStop(0, i % 2 === 0 ? 'rgba(74,222,128,0.12)' : 'rgba(22,60,26,0.14)');
        rg.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = rg;
        ctx.beginPath();
        ctx.arc(rx, ry, 32, 0, Math.PI * 2);
        ctx.fill();
      }
      for (let i = 0; i < 900; i++) {
        const x = (i * 43) % w;
        const y = (i * 89) % h;
        ctx.fillStyle = i % 2 === 0 ? 'rgba(110, 231, 140, 0.14)' : 'rgba(20, 56, 24, 0.15)';
        ctx.fillRect(x, y, 1.5, 3.5);
      }
    }, 0.55, 0.55);

    // 6. Smooth Speckled Quartz / Granite Countertop (256x256)
    const granite = makeTex(256, 256, (ctx, w, h) => {
      const gg = ctx.createLinearGradient(0, 0, w, h);
      gg.addColorStop(0, '#eee7dc');
      gg.addColorStop(0.5, '#e7dfd3');
      gg.addColorStop(1, '#ede6db');
      ctx.fillStyle = gg;
      ctx.fillRect(0, 0, w, h);
      for (let i = 0; i < 1200; i++) {
        const x = (i * 61 + (i % 9) * 13) % w;
        const y = (i * 107 + (i % 11) * 7) % h;
        const r = 0.8 + (i % 3) * 0.55;
        ctx.fillStyle =
          i % 3 === 0 ? 'rgba(130,112,92,0.22)' :
          i % 3 === 1 ? 'rgba(255,255,255,0.45)' : 'rgba(65,55,46,0.18)';
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }
    }, 2, 1);

    // 7. Glass-Mosaic Kitchen Tile Backsplash (256x128)
    const backsplash = makeTex(256, 128, (ctx, w, h) => {
      ctx.fillStyle = '#475569';
      ctx.fillRect(0, 0, w, h);
      const colors = ['#3b495e', '#64748b', '#7c746e', '#94a3b8', '#4f4a45', '#5e5a54'];
      const rows = 8;
      const rh = h / rows;
      for (let r = 0; r < rows; r++) {
        let x = (r % 2) * -18;
        let idx = r * 3;
        while (x < w) {
          const bw = 26 + ((idx * 13) % 24);
          ctx.fillStyle = colors[idx % colors.length];
          ctx.fillRect(x + 1.5, r * rh + 1.5, bw - 3, rh - 3);
          ctx.fillStyle = 'rgba(255,255,255,0.12)';
          ctx.fillRect(x + 1.5, r * rh + 1.5, bw - 3, 2);
          x += bw;
          idx++;
        }
      }
    }, 3, 1);

    // 8. Garage Taped Drywall Texture (512x256)
    const garageWall = makeTex(512, 256, (ctx, w, h) => {
      ctx.fillStyle = '#d1bc9e';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = 'rgba(248, 245, 240, 0.52)';
      ctx.fillRect(0, 118, w, 14);
      ctx.fillRect(248, 0, 12, h);
      for (let i = 0; i < 24; i++) {
        const nx = (i * 83 + 24) % w;
        const ny = (i * 53 + 26) % h;
        const mg = ctx.createRadialGradient(nx, ny, 1, nx, ny, 7);
        mg.addColorStop(0, 'rgba(248,245,240,0.6)');
        mg.addColorStop(1, 'rgba(248,245,240,0)');
        ctx.fillStyle = mg;
        ctx.beginPath();
        ctx.arc(nx, ny, 7, 0, Math.PI * 2);
        ctx.fill();
      }
    }, 2, 1);

    // 9. Living Room Red & Cream Oriental Rug (512x384 anti-aliased woven look)
    const rugOriental = makeTex(512, 384, (ctx, w, h) => {
      ctx.fillStyle = '#f5e6c8';
      ctx.fillRect(0, 0, w, h);
      ctx.strokeStyle = '#991b1b';
      ctx.lineWidth = 18;
      ctx.strokeRect(20, 20, w - 40, h - 40);
      ctx.fillStyle = '#881337';
      ctx.fillRect(52, 52, w - 104, h - 104);
      ctx.strokeStyle = '#eab308';
      ctx.lineWidth = 5;
      ctx.strokeRect(64, 64, w - 128, h - 128);
      // Soft ornate concentric center medallion
      ctx.fillStyle = '#fef3c7';
      ctx.beginPath();
      ctx.ellipse(w / 2, h / 2, 86, 56, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#d97706';
      ctx.lineWidth = 4;
      ctx.stroke();
      ctx.fillStyle = '#7f1d1d';
      ctx.beginPath();
      ctx.ellipse(w / 2, h / 2, 48, 30, 0, 0, Math.PI * 2);
      ctx.fill();
      // Subtle woven horizontal yarn lines
      ctx.fillStyle = 'rgba(0, 0, 0, 0.06)';
      for (let y = 0; y < h; y += 4) ctx.fillRect(0, y, w, 1);
    }, 1, 1, true);

    // 10. Family Room Grey/Charcoal Medallion Rug (384x512)
    const rugFamily = makeTex(384, 512, (ctx, w, h) => {
      ctx.fillStyle = '#27272a';
      ctx.fillRect(0, 0, w, h);
      ctx.strokeStyle = '#a1a1aa';
      ctx.lineWidth = 14;
      ctx.strokeRect(22, 22, w - 44, h - 44);
      ctx.fillStyle = '#71717a';
      ctx.fillRect(46, 46, w - 92, h - 92);
      ctx.strokeStyle = '#27272a';
      ctx.lineWidth = 7;
      ctx.strokeRect(64, 64, w - 128, h - 128);
      ctx.fillStyle = '#3f3f46';
      ctx.beginPath();
      ctx.ellipse(w / 2, h / 2, 72, 108, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#d4d4d8';
      ctx.beginPath();
      ctx.ellipse(w / 2, h / 2, 36, 56, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,0.05)';
      for (let y = 0; y < h; y += 4) ctx.fillRect(0, y, w, 1);
    }, 1, 1, true);

    // 11. Stacked Grey Brick / Stone Fireplace + Bump Map (256x256)
    const stone = makeTex(256, 256, (ctx, w, h) => {
      ctx.fillStyle = '#3f4b5c';
      ctx.fillRect(0, 0, w, h);
      const shades = ['#64748b', '#78716c', '#57534e', '#4b5563', '#8c96a4'];
      const rows = 10;
      const rh = h / rows;
      for (let r = 0; r < rows; r++) {
        let x = (r % 2) * -28;
        let i = r * 5;
        while (x < w) {
          const bw = 42 + ((i * 19) % 34);
          ctx.fillStyle = shades[i % shades.length];
          ctx.fillRect(x + 2, r * rh + 2, bw - 4, rh - 4);
          ctx.fillStyle = 'rgba(255,255,255,0.1)';
          ctx.fillRect(x + 2, r * rh + 2, bw - 4, 2.5);
          x += bw;
          i++;
        }
      }
    }, 2, 2);

    const stoneBump = makeTex(256, 256, (ctx, w, h) => {
      ctx.fillStyle = '#303030';
      ctx.fillRect(0, 0, w, h);
      const rows = 10;
      const rh = h / rows;
      for (let r = 0; r < rows; r++) {
        let x = (r % 2) * -28;
        let i = r * 5;
        while (x < w) {
          const bw = 42 + ((i * 19) % 34);
          const lum = 150 + ((i * 23) % 75);
          ctx.fillStyle = `rgb(${lum},${lum},${lum})`;
          ctx.fillRect(x + 3, r * rh + 3, bw - 6, rh - 6);
          x += bw;
          i++;
        }
      }
    }, 2, 2);

    // 12. Warm Honey-Taupe Travertine Natural Stone Tile (Master Bathroom floor & tiled wainscoting/shower — Photos 4, 5 & 6!)
    const drawTravertine = (ctx, w, h, cols, rows) => {
      ctx.fillStyle = '#5e4e3c'; // Warm brown-taupe grout
      ctx.fillRect(0, 0, w, h);
      const cw = w / cols;
      const ch = h / rows;
      const tones = ['#aa9070', '#9c8160', '#b79e7e', '#947a5b', '#a58b6b', '#b29878'];
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const x = c * cw + 3;
          const y = r * ch + 3;
          const tw = cw - 6;
          const th = ch - 6;
          const tg = ctx.createLinearGradient(x, y, x + tw, y + th);
          tg.addColorStop(0, tones[(r * 3 + c * 5) % tones.length]);
          tg.addColorStop(0.55, tones[(r * 2 + c * 3 + 1) % tones.length]);
          tg.addColorStop(1, tones[(r * 5 + c * 2 + 2) % tones.length]);
          ctx.fillStyle = tg;
          ctx.fillRect(x, y, tw, th);
          // Organic wavy travertine sedimentary limestone bands (light cream & warm umber veins)
          for (let v = 0; v < 5; v++) {
            ctx.strokeStyle = v % 2 === 0 ? 'rgba(235, 218, 190, 0.34)' : 'rgba(88, 66, 44, 0.24)';
            ctx.lineWidth = v % 2 === 0 ? 7 : 4.5;
            ctx.beginPath();
            const vy = y + ((v + 0.6) / 5.4) * th;
            const amp = ((r + c + v) % 2 === 0 ? 1 : -1) * 10;
            ctx.moveTo(x + 4, vy);
            ctx.bezierCurveTo(x + tw * 0.33, vy + amp, x + tw * 0.66, vy - amp, x + tw - 4, vy);
            ctx.stroke();
          }
          // Subtle beveled stone highlight edge
          ctx.strokeStyle = 'rgba(255, 246, 230, 0.16)';
          ctx.lineWidth = 2;
          ctx.strokeRect(x + 1, y + 1, tw - 2, th - 2);
        }
      }
    };
    const travertineTile = makeTex(512, 512, (ctx, w, h) => drawTravertine(ctx, w, h, 2, 2), 0.85, 0.85);
    const travertineWall = makeTex(512, 256, (ctx, w, h) => drawTravertine(ctx, w, h, 4, 2), 3, 1.4);

    _texCache = {
      wood,
      woodBump,
      tile,
      tileBump,
      travertineTile,
      travertineWall,
      carpet,
      concrete,
      grass,
      granite,
      backsplash,
      garageWall,
      rugOriental,
      rugFamily,
      stone,
      stoneBump,
      contactShadow,
    };
    return _texCache;
  }

  // === 3. Cached Smooth Rounded Geometries & Contact Shadow Helper ===

  /** Build a centered 2D rounded-rectangle `THREE.Shape` in the XY plane for extrusion. */
  function roundedRectShape(w, d, radius) {
    const THREE = window.THREE;
    const hw = w / 2;
    const hd = d / 2;
    const r = Math.max(0.001, Math.min(radius, hw * 0.92, hd * 0.92));
    const s = new THREE.Shape();
    s.moveTo(-hw + r, -hd);
    s.lineTo(hw - r, -hd);
    s.quadraticCurveTo(hw, -hd, hw, -hd + r);
    s.lineTo(hw, hd - r);
    s.quadraticCurveTo(hw, hd, hw - r, hd);
    s.lineTo(-hw + r, hd);
    s.quadraticCurveTo(-hw, hd, -hw, hd - r);
    s.lineTo(-hw, -hd + r);
    s.quadraticCurveTo(-hw, -hd, -hw + r, -hd);
    return s;
  }

  /**
   * True 3D smoothly beveled/rounded box centered at (0, 0, 0).
   * Dimensions are exact (w, h, d). Automatically falls back to BoxGeometry
   * for razor-thin trim or tiny hardware so geometry never degenerates.
   */
  function createRoundedBoxGeo(w, h, d, radius = 0.04, bevel = 0.025, segments = 3) {
    const THREE = window.THREE;
    const minDim = Math.min(w, h, d);
    if (minDim < 0.045 || radius <= 0.001) {
      const k = _cacheKey(['box', w, h, d]);
      if (!_geoCache.has(k)) _geoCache.set(k, new THREE.BoxGeometry(w, h, d));
      return _geoCache.get(k);
    }

    const b = Math.min(bevel, minDim * 0.34, radius * 0.85);
    const innerW = Math.max(0.004, w - 2 * b);
    const innerD = Math.max(0.004, d - 2 * b);
    const innerH = Math.max(0.004, h - 2 * b);
    const r = Math.min(Math.max(0.002, radius - b * 0.5), innerW * 0.45, innerD * 0.45);

    const k = _cacheKey(['rbox', w, h, d, r, b, segments]);
    if (_geoCache.has(k)) return _geoCache.get(k);

    const shape = roundedRectShape(innerW, innerD, r);
    const geo = new THREE.ExtrudeGeometry(shape, {
      depth: innerH,
      bevelEnabled: true,
      bevelThickness: b,
      bevelSize: b,
      bevelSegments: segments,
      curveSegments: Math.max(4, segments * 2),
    });
    // Center extrusion along local Z, then rotate -90° around X so depth maps to Three.js +Y up
    geo.translate(0, 0, -innerH / 2);
    geo.rotateX(-Math.PI / 2);
    geo.computeVertexNormals();
    _geoCache.set(k, geo);
    return geo;
  }

  /**
   * Softly domed pillow/cushion geometry (plump center, rounded corners & edges)
   */
  function createPillowGeo(w, h, d, radius = 0.09) {
    const THREE = window.THREE;
    const k = _cacheKey(['pillow', w, h, d, radius]);
    if (_geoCache.has(k)) return _geoCache.get(k);

    const b = Math.min(h * 0.44, w * 0.28, d * 0.28, radius);
    const innerW = Math.max(0.01, w - 2 * b);
    const innerD = Math.max(0.01, d - 2 * b);
    const innerH = Math.max(0.008, h - 2 * b);
    const r = Math.min(radius, innerW * 0.46, innerD * 0.46);
    const shape = roundedRectShape(innerW, innerD, r);
    const geo = new THREE.ExtrudeGeometry(shape, {
      depth: innerH,
      bevelEnabled: true,
      bevelThickness: b,
      bevelSize: b,
      bevelSegments: 4,
      curveSegments: 8,
    });
    geo.translate(0, 0, -innerH / 2);
    geo.rotateX(-Math.PI / 2);

    // Subtle organic plump puff in the center of the cushion
    const pos = geo.attributes.position;
    const hw = Math.max(0.01, w / 2);
    const hd = Math.max(0.01, d / 2);
    for (let i = 0; i < pos.count; i++) {
      const vx = pos.getX(i);
      const vy = pos.getY(i);
      const vz = pos.getZ(i);
      const nx = Math.min(1, Math.abs(vx) / hw);
      const nz = Math.min(1, Math.abs(vz) / hd);
      const puff = (1 - nx * nx) * (1 - nz * nz) * h * 0.14;
      if (vy > 0) pos.setY(i, vy + puff);
    }
    pos.needsUpdate = true;
    geo.computeVertexNormals();
    _geoCache.set(k, geo);
    return geo;
  }

  /**
   * Drop-in smooth rounded box helper (y is BOTTOM of box, matching _addBox)
   */
  function addRoundedBox(group, x, y, z, w, h, d, colorHex, opts = {}) {
    const THREE = window.THREE;
    const {
      roughness = 0.6,
      metalness = 0.08,
      map = null,
      bumpMap = null,
      bumpScale = 0.015,
      radius = 0.032,
      bevel = 0.018,
      segments = 3,
      pillow = false,
      castShadow = true,
      receiveShadow = true,
      clearcoat = 0,
      clearcoatRoughness = 0.15,
      opacity = 1,
      transparent = false,
      emissive = null,
      emissiveIntensity = 0,
      rotY = 0,
    } = opts;

    const useBox = Boolean(map) && Math.min(w, h, d) < 0.08;
    const geo = useBox
      ? createRoundedBoxGeo(w, h, d, 0, 0, 1)
      : pillow
        ? createPillowGeo(w, h, d, radius)
        : createRoundedBoxGeo(w, h, d, radius, bevel, segments);

    const matProps = {
      color: colorHex,
      roughness,
      metalness,
      map: map || null,
    };
    if (bumpMap) {
      matProps.bumpMap = bumpMap;
      matProps.bumpScale = bumpScale;
    }
    if (transparent || opacity < 1) {
      matProps.transparent = true;
      matProps.opacity = opacity;
    }
    if (emissive !== null) {
      matProps.emissive = emissive;
      matProps.emissiveIntensity = emissiveIntensity;
    }

    let mat;
    if (clearcoat > 0 && THREE.MeshPhysicalMaterial) {
      matProps.clearcoat = clearcoat;
      matProps.clearcoatRoughness = clearcoatRoughness;
      mat = new THREE.MeshPhysicalMaterial(matProps);
    } else {
      mat = new THREE.MeshStandardMaterial(matProps);
    }

    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(x, y + h / 2, z);
    if (rotY) mesh.rotation.y = rotY;
    mesh.castShadow = castShadow && h >= 0.08 && !transparent;
    mesh.receiveShadow = receiveShadow;
    group.add(mesh);
    return mesh;
  }

  /**
   * Soft ambient-occlusion floor contact shadow beneath furniture & vehicles
   */
  function addContactShadow(group, x, y, z, w, d, opacity = 0.34, rotY = 0) {
    const THREE = window.THREE;
    const tex = getTextures();
    if (!tex.contactShadow) return null;
    const geo = new THREE.PlaneGeometry(w, d);
    const mat = new THREE.MeshBasicMaterial({
      map: tex.contactShadow,
      transparent: true,
      opacity,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.rotation.x = -Math.PI / 2;
    if (rotY) mesh.rotation.z = -rotY;
    mesh.position.set(x, y + 0.004, z);
    group.add(mesh);
    return mesh;
  }

  // === 4. Parametric Compound-Curved Tesla Model Y (2026 Juniper & 2025 Pre-Juniper) ===

  /** Interpolate longitudinal vehicle cross-section station tuples at `z` using C1 smoothstep easing. */
  function _interpStations(stations, z) {
    if (z <= stations[0][0]) return stations[0];
    const last = stations[stations.length - 1];
    if (z >= last[0]) return last;
    for (let i = 0; i < stations.length - 1; i++) {
      const a = stations[i];
      const b = stations[i + 1];
      if (z >= a[0] && z <= b[0]) {
        const tRaw = (z - a[0]) / Math.max(1e-5, b[0] - a[0]);
        const t = tRaw * tRaw * (3 - 2 * tRaw); // C1 smoothstep interpolation
        const out = [z];
        for (let k = 1; k < a.length; k++) {
          out.push(a[k] + (b[k] - a[k]) * t);
        }
        return out;
      }
    }
    return last;
  }

  /**
   * Builds a watertight, compound-curved lofted BufferGeometry from cross-section rings
   * arranged from front (-Z) to rear (+Z) with verified outward-facing smooth normals.
   */
  function _buildLoftedMeshGeo(rings, frontCapPt, rearCapPt) {
    const THREE = window.THREE;
    const ringCount = rings.length;
    const segs = rings[0].length;
    const positions = [];
    const indices = [];

    for (let i = 0; i < ringCount; i++) {
      const ring = rings[i];
      for (let j = 0; j < segs; j++) {
        positions.push(ring[j][0], ring[j][1], ring[j][2]);
      }
    }

    const frontIdx = positions.length / 3;
    positions.push(frontCapPt[0], frontCapPt[1], frontCapPt[2]);
    const rearIdx = positions.length / 3;
    positions.push(rearCapPt[0], rearCapPt[1], rearCapPt[2]);

    // Side loft quads (verified outward normals)
    for (let i = 0; i < ringCount - 1; i++) {
      const r0 = i * segs;
      const r1 = (i + 1) * segs;
      for (let j = 0; j < segs; j++) {
        const jn = (j + 1) % segs;
        const p00 = r0 + j;
        const p01 = r0 + jn;
        const p10 = r1 + j;
        const p11 = r1 + jn;
        indices.push(p00, p11, p10);
        indices.push(p00, p01, p11);
      }
    }

    // Front cap (-Z outward) & Rear cap (+Z outward)
    const lastOffset = (ringCount - 1) * segs;
    for (let j = 0; j < segs; j++) {
      const jn = (j + 1) % segs;
      indices.push(frontIdx, jn, j);
      indices.push(rearIdx, lastOffset + j, lastOffset + jn);
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    return geo;
  }

  function _getModelYBodyStations(isJuniper) {
    // [z, halfWidth, yBot, yTop, topPinch, crown]
    return isJuniper
      ? [
          [-2.18, 0.56, 0.25, 0.53, 0.86, 0.025],
          [-2.06, 0.82, 0.21, 0.62, 0.88, 0.035],
          [-1.80, 0.91, 0.19, 0.72, 0.90, 0.042],
          [-1.32, 0.955, 0.19, 0.81, 0.91, 0.045],
          [-0.90, 0.945, 0.18, 0.86, 0.92, 0.038],
          [-0.20, 0.925, 0.18, 0.89, 0.92, 0.028],
          [0.58, 0.935, 0.18, 0.93, 0.91, 0.030],
          [1.28, 0.965, 0.19, 0.97, 0.89, 0.036],
          [1.82, 0.90, 0.22, 0.99, 0.86, 0.034],
          [2.05, 0.81, 0.25, 0.93, 0.84, 0.026],
          [2.16, 0.60, 0.29, 0.76, 0.82, 0.018],
        ]
      : [
          [-2.16, 0.48, 0.24, 0.49, 0.84, 0.038],
          [-2.02, 0.78, 0.21, 0.60, 0.86, 0.048],
          [-1.74, 0.90, 0.19, 0.72, 0.89, 0.052],
          [-1.30, 0.95, 0.19, 0.81, 0.90, 0.048],
          [-0.88, 0.94, 0.18, 0.86, 0.91, 0.038],
          [-0.20, 0.925, 0.18, 0.89, 0.92, 0.028],
          [0.58, 0.935, 0.18, 0.93, 0.91, 0.030],
          [1.28, 0.96, 0.19, 0.97, 0.89, 0.038],
          [1.82, 0.885, 0.22, 0.985, 0.85, 0.038],
          [2.04, 0.76, 0.25, 0.91, 0.82, 0.030],
          [2.14, 0.52, 0.29, 0.74, 0.80, 0.020],
        ];
  }

  /**
   * Evaluate a point on the superellipse lower body shell at longitudinal `z` and polar angle `a`.
   * Reused for both hull lofting and surface-anchored trim/lights (`radialOffset`) so accessories sit flush.
   */
  function _evalBodySurface(stations, z, a, isJuniper, radialOffset = 0) {
    const [, hw, yBot, yTop, topPinch, crown] = _interpStations(stations, z);
    const cy = (yBot + yTop) * 0.5;
    const hh = (yTop - yBot) * 0.5;
    const fenderBump = Math.exp(-Math.pow((z + 1.44) / 0.42, 2)) * (isJuniper ? 0.024 : 0.036);
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const sx = Math.sign(ca) * Math.pow(Math.abs(ca), 0.68);
    const sy = Math.sign(sa) * Math.pow(Math.abs(sa), 0.64);
    const widthScale = sa > 0 ? 1 - (1 - topPinch) * sa * sa : 1 - 0.08 * sa * sa;
    let x = sx * hw * widthScale;
    let y = cy + sy * hh;
    if (sa > 0) {
      y += crown * Math.pow(sa, 1.5) * (1 - sx * sx * 0.55);
      y += fenderBump * Math.pow(sa, 1.6) * Math.exp(-Math.pow((Math.abs(sx) - 0.72) / 0.24, 2));
    }
    if (radialOffset !== 0) {
      const rx = x;
      const ry = y - cy;
      const rLen = Math.hypot(rx, ry) || 1;
      x += (rx / rLen) * radialOffset;
      y += (ry / rLen) * radialOffset;
    }
    return [x, y, z];
  }

  function _getModelYGlassStations() {
    // [z, wBot, wTop, yBot, yTop] — True Model Y tumblehome + sweeping panoramic egg-dome fastback!
    return [
      [-1.12, 0.72, 0.62, 0.80, 0.86],
      [-0.86, 0.78, 0.64, 0.82, 1.08],
      [-0.50, 0.81, 0.64, 0.84, 1.32],
      [-0.12, 0.82, 0.63, 0.86, 1.46],
      [0.24, 0.82, 0.62, 0.88, 1.49],
      [0.64, 0.81, 0.60, 0.90, 1.43],
      [1.06, 0.78, 0.56, 0.92, 1.29],
      [1.48, 0.73, 0.52, 0.94, 1.11],
      [1.82, 0.64, 0.46, 0.95, 0.98],
    ];
  }

  /** Evaluate a point on the tapered panoramic glass canopy shell at `(z, a)` with optional normal offset. */
  function _evalGlassSurface(stations, z, a, radialOffset = 0) {
    const [, wBot, wTop, yBot, yTop] = _interpStations(stations, z);
    const cy = (yBot + yTop) * 0.5;
    const hh = Math.max(0.02, (yTop - yBot) * 0.5);
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const tH = Math.max(0, Math.min(1, (sa + 1) * 0.5));
    const hw = wBot + (wTop - wBot) * Math.pow(tH, 0.85);
    const sx = Math.sign(ca) * Math.pow(Math.abs(ca), 0.74);
    const sy = Math.sign(sa) * Math.pow(Math.abs(sa), 0.72);
    const roofCrown = sa > 0 ? 0.045 * Math.pow(sa, 1.4) * (1 - sx * sx * 0.65) : 0;
    let x = sx * hw;
    let y = cy + sy * hh + roofCrown;
    if (radialOffset !== 0) {
      const rx = x;
      const ry = y - cy;
      const rLen = Math.hypot(rx, ry) || 1;
      x += (rx / rLen) * radialOffset;
      y += (ry / rLen) * radialOffset;
    }
    return [x, y, z];
  }

  function _getModelYBodyGeo(isJuniper) {
    const k = isJuniper ? 'modely_body_juniper_v3' : 'modely_body_prejuniper_v3';
    if (_geoCache.has(k)) return _geoCache.get(k);

    const stations = _getModelYBodyStations(isJuniper);
    const numZ = 34;
    const zMin = stations[0][0];
    const zMax = stations[stations.length - 1][0];
    const ringSegs = 28;
    const rings = [];
    for (let i = 0; i <= numZ; i++) {
      const z = zMin + ((zMax - zMin) * i) / numZ;
      const ring = [];
      for (let j = 0; j < ringSegs; j++) {
        const a = (j / ringSegs) * Math.PI * 2;
        ring.push(_evalBodySurface(stations, z, a, isJuniper, 0));
      }
      rings.push(ring);
    }

    const frontCap = [0, isJuniper ? 0.41 : 0.39, zMin - 0.045];
    const rearCap = [0, 0.56, zMax + 0.04];
    const geo = _buildLoftedMeshGeo(rings, frontCap, rearCap);
    _geoCache.set(k, geo);
    return geo;
  }

  function _getModelYGreenhouseGeo() {
    const k = 'modely_greenhouse_v3';
    if (_geoCache.has(k)) return _geoCache.get(k);

    const stations = _getModelYGlassStations();
    const numZ = 24;
    const zMin = stations[0][0];
    const zMax = stations[stations.length - 1][0];
    const ringSegs = 24;
    const rings = [];

    for (let i = 0; i <= numZ; i++) {
      const z = zMin + ((zMax - zMin) * i) / numZ;
      const ring = [];
      for (let j = 0; j < ringSegs; j++) {
        const a = (j / ringSegs) * Math.PI * 2;
        ring.push(_evalGlassSurface(stations, z, a, 0));
      }
      rings.push(ring);
    }

    const frontCap = [0, 0.83, zMin - 0.02];
    const rearCap = [0, 0.96, zMax + 0.02];
    const geo = _buildLoftedMeshGeo(rings, frontCap, rearCap);
    _geoCache.set(k, geo);
    return geo;
  }

  /**
   * Assemble a complete sculpted Tesla Model Y (pre-Juniper or 2026 Juniper lightbar refresh)
   * with clearcoat paint, cabin seating (5- or 7-seat), panoramic canopy, aero wheels, and flush lighting.
   */
  function addTeslaModelY(group, x, z, bodyHex, whiteInterior = true, scale = 1.0, isJuniper = false, sevenSeater = false) {
    const THREE = window.THREE;
    const car = new THREE.Group();
    car.position.set(x, 0.08, z);
    car.scale.set(scale, scale, scale);
    group.add(car);

    const bodyStations = _getModelYBodyStations(isJuniper);
    const glassStations = _getModelYGlassStations();
    const v3Body = (zz, aa, off = 0) => {
      const p = _evalBodySurface(bodyStations, zz, aa, isJuniper, off);
      return new THREE.Vector3(p[0], p[1], p[2]);
    };
    const v3Glass = (zz, aa, off = 0) => {
      const p = _evalGlassSurface(glassStations, zz, aa, off);
      return new THREE.Vector3(p[0], p[1], p[2]);
    };

    // Soft grounded shadow directly beneath the chassis
    addContactShadow(car, 0, 0.005, 0, 2.38, 4.86, 0.56);

    const paintMat = THREE.MeshPhysicalMaterial
      ? new THREE.MeshPhysicalMaterial({
          color: bodyHex,
          roughness: isJuniper ? 0.17 : 0.16,
          metalness: isJuniper ? 0.72 : 0.72,
          clearcoat: 1.0,
          clearcoatRoughness: 0.06,
          envMapIntensity: isJuniper ? 1.2 : 1.02,
        })
      : new THREE.MeshStandardMaterial({ color: bodyHex, roughness: 0.18, metalness: 0.7 });

    const glassMat = THREE.MeshPhysicalMaterial
      ? new THREE.MeshPhysicalMaterial({
          color: 0x0b1628,
          transparent: true,
          opacity: 0.58,
          roughness: 0.05,
          metalness: 0.18,
          clearcoat: 1.0,
          clearcoatRoughness: 0.04,
          depthWrite: false,
        })
      : new THREE.MeshStandardMaterial({ color: 0x0b1628, transparent: true, opacity: 0.6, roughness: 0.08, metalness: 0.35, depthWrite: false });

    const matteBlack = new THREE.MeshStandardMaterial({ color: 0x131720, roughness: 0.62, metalness: 0.18 });
    const tireMat = new THREE.MeshStandardMaterial({ color: 0x151821, roughness: 0.84, metalness: 0.05 });
    const wheelSpokeMat = new THREE.MeshStandardMaterial({
      color: isJuniper ? 0x2c3440 : 0x1f2530,
      roughness: 0.32,
      metalness: 0.78,
    });
    const wheelAccentMat = new THREE.MeshStandardMaterial({
      color: isJuniper ? 0x4b5563 : 0x374151,
      roughness: 0.28,
      metalness: 0.82,
    });

    // 1. Compound-Curved Sculpted Lower Body Shell
    const bodyMesh = new THREE.Mesh(_getModelYBodyGeo(isJuniper), paintMat);
    bodyMesh.castShadow = true;
    bodyMesh.receiveShadow = true;
    car.add(bodyMesh);

    // Sculpted matte-black lower rocker skirts + tucked front chin intake + rear diffuser
    addRoundedBox(car, 0, 0.13, 0.0, 1.72, 0.08, 3.74, 0x131720, {
      roughness: 0.68,
      metalness: 0.15,
      radius: 0.12,
      bevel: 0.025,
      castShadow: false,
    });
    addRoundedBox(car, 0, 0.23, -2.02, 0.86, 0.09, 0.14, 0x090d14, {
      roughness: 0.72,
      radius: 0.04,
      bevel: 0.018,
      castShadow: false,
    });
    addRoundedBox(car, 0, 0.25, 1.98, 1.06, 0.12, 0.16, 0x12161f, {
      roughness: 0.68,
      radius: 0.05,
      bevel: 0.02,
      castShadow: false,
    });

    // 2. Crisp Interior Cabin (Premium White Seats + Sculpted Headrests + Dash + 15" Touchscreen, sized cleanly inside cabin!)
    const seatHex = whiteInterior ? 0xf8fafc : 0x263042;
    const seatMat = new THREE.MeshStandardMaterial({ color: seatHex, roughness: 0.56, metalness: 0.04 });
    const dashMat = new THREE.MeshStandardMaterial({ color: 0x1b2230, roughness: 0.68, metalness: 0.1 });

    addRoundedBox(car, 0, 0.76, -0.58, 1.28, 0.10, 0.28, 0x1b2230, { radius: 0.04, bevel: 0.02, castShadow: false });
    const screen = new THREE.Mesh(
      new THREE.BoxGeometry(0.30, 0.18, 0.024),
      new THREE.MeshBasicMaterial({ color: 0x38bdf8 })
    );
    screen.position.set(0, 0.93, -0.45);
    screen.rotation.x = -0.14;
    car.add(screen);

    const steer = new THREE.Mesh(new THREE.TorusGeometry(0.12, 0.017, 8, 18), dashMat);
    steer.position.set(-0.35, 0.92, -0.43);
    steer.rotation.x = 0.35;
    car.add(steer);

    const addBucketSeat = (sx, sz, sScale = 1.0) => {
      addRoundedBox(car, sx, 0.64, sz, 0.40 * sScale, 0.12, 0.38 * sScale, seatHex, {
        roughness: 0.55,
        radius: 0.08,
        pillow: true,
        castShadow: false,
      });
      addRoundedBox(car, sx, 0.74, sz + 0.13 * sScale, 0.38 * sScale, 0.32 * sScale, 0.13, seatHex, {
        roughness: 0.55,
        radius: 0.08,
        pillow: true,
        castShadow: false,
      });
      const hr = new THREE.Mesh(new THREE.SphereGeometry(0.095 * sScale, 14, 12), seatMat);
      hr.scale.set(1.05, 1.2, 0.72);
      hr.position.set(sx, 1.11 * (0.94 + 0.06 * sScale), sz + 0.15 * sScale);
      car.add(hr);
    };

    // Row 1 (Driver + Passenger white bucket seats)
    addBucketSeat(-0.35, -0.12, 1.0);
    addBucketSeat(0.35, -0.12, 1.0);
    // Row 2 (3-across white bench with headrests)
    addRoundedBox(car, 0, 0.64, 0.62, 1.18, 0.13, 0.38, seatHex, { roughness: 0.56, radius: 0.08, pillow: true, castShadow: false });
    addRoundedBox(car, 0, 0.75, 0.77, 1.16, 0.30, 0.14, seatHex, { roughness: 0.56, radius: 0.08, pillow: true, castShadow: false });
    [-0.36, 0, 0.36].forEach((hx) => {
      const hr = new THREE.Mesh(new THREE.SphereGeometry(0.09, 12, 10), seatMat);
      hr.scale.set(1.05, 1.12, 0.7);
      hr.position.set(hx, 1.09, 0.79);
      car.add(hr);
    });
    // Row 3 (7-Seater / 3-Row configuration)
    if (sevenSeater) {
      addBucketSeat(-0.26, 1.18, 0.72);
      addBucketSeat(0.26, 1.18, 0.72);
    }

    // 3. Compound-Curved Panoramic Glass Greenhouse Canopy
    const cabinMesh = new THREE.Mesh(_getModelYGreenhouseGeo(), glassMat);
    cabinMesh.renderOrder = 2;
    car.add(cabinMesh);

    // 4. Flush Surface-Locked Body-Colored Roof Arch Side Rails, Window Trim & B-Pillars (ZERO floating gap!)
    const railZs = [-1.04, -0.78, -0.44, -0.06, 0.32, 0.74, 1.16, 1.54, 1.76];
    const trimZs = [-0.82, -0.40, 0.05, 0.55, 1.02, 1.44];
    [-1, 1].forEach((side) => {
      const aRail = side > 0 ? Math.PI * 0.30 : Math.PI * 0.70;
      const railPts = railZs.map((zz) => v3Glass(zz, aRail, -0.008));
      const railMesh = new THREE.Mesh(
        new THREE.TubeGeometry(new THREE.CatmullRomCurve3(railPts), 28, 0.036, 10, false),
        paintMat
      );
      railMesh.castShadow = true;
      car.add(railMesh);

      // Flush matte-black window beltline trim strip
      const aBelt = side > 0 ? Math.PI * 0.03 : Math.PI * 0.97;
      const trimPts = trimZs.map((zz) => v3Glass(zz, aBelt, -0.004));
      car.add(new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(trimPts), 18, 0.015, 6, false), matteBlack));

      // Flush matte-black B-pillar hugging exact glass tumblehome curve
      const bPts = [];
      for (let bi = 0; bi <= 6; bi++) {
        const frac = bi / 6;
        const ab = side > 0 ? Math.PI * (0.03 + frac * 0.27) : Math.PI * (0.97 - frac * 0.27);
        bPts.push(v3Glass(0.14 + frac * 0.04, ab, -0.004));
      }
      car.add(new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(bPts), 10, 0.022, 6, false), matteBlack));
    });

    // 5. Surface-Anchored Side Mirrors, Fender Repeater Cameras & Flush Black Door Handles
    [-1, 1].forEach((side) => {
      const aDoor = side > 0 ? Math.PI * 0.12 : Math.PI * 0.88;
      const mAnchor = v3Body(-0.56, aDoor, -0.01);
      const stalk = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.025, 0.11, 10), matteBlack);
      stalk.position.set(mAnchor.x + side * 0.04, mAnchor.y + 0.05, mAnchor.z);
      stalk.rotation.z = side * -0.78;
      car.add(stalk);

      const mirrorCap = new THREE.Mesh(new THREE.SphereGeometry(0.088, 16, 12), paintMat);
      mirrorCap.scale.set(1.2, 0.68, 0.9);
      mirrorCap.position.set(mAnchor.x + side * 0.10, mAnchor.y + 0.08, mAnchor.z);
      mirrorCap.castShadow = true;
      car.add(mirrorCap);

      // Flush front fender side-repeater camera badge
      const camPt = v3Body(-0.88, side > 0 ? Math.PI * 0.08 : Math.PI * 0.92, -0.006);
      const cam = new THREE.Mesh(new THREE.BoxGeometry(0.022, 0.036, 0.10), matteBlack);
      cam.position.copy(camPt);
      car.add(cam);

      // Flush matte-black door handles
      [-0.22, 0.56].forEach((hz) => {
        const hPt = v3Body(hz, side > 0 ? Math.PI * 0.09 : Math.PI * 0.91, -0.006);
        const hMesh = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.028, 0.14), matteBlack);
        hMesh.position.copy(hPt);
        car.add(hMesh);
      });
    });

    // 6. 4 Sculpted Dark Aero/Induction Wheels + Flush Matte-Black Fender Arch Flares
    const tireR = 0.34;
    const treadGeo = new THREE.CylinderGeometry(tireR, tireR, 0.23, 28);
    const sideWallGeo = new THREE.TorusGeometry(tireR - 0.082, 0.082, 12, 28);
    const rimRingGeo = new THREE.TorusGeometry(0.215, 0.016, 8, 24);
    const barrelGeo = new THREE.CylinderGeometry(0.22, 0.22, 0.20, 22);
    const hubGeo = new THREE.CylinderGeometry(0.048, 0.048, 0.25, 16);
    const archGeo = new THREE.TorusGeometry(0.395, 0.028, 8, 22, Math.PI * 0.92);
    archGeo.rotateZ((Math.PI - Math.PI * 0.92) / 2);
    const spokeCount = isJuniper ? 7 : 10;
    const spokeGeo = new THREE.BoxGeometry(0.028, 0.195, isJuniper ? 0.052 : 0.032);

    [
      [-0.85, -1.30],
      [0.85, -1.30],
      [-0.85, 1.28],
      [0.85, 1.28],
    ].forEach(([wx, wz]) => {
      const side = wx > 0 ? 1 : -1;
      const wg = new THREE.Group();
      wg.position.set(wx, 0.34, wz);
      car.add(wg);

      // Flush matte-black wheel arch flare hugging body flank
      const arch = new THREE.Mesh(archGeo, matteBlack);
      arch.rotation.y = Math.PI / 2;
      arch.position.set(wx + side * 0.068, 0.35, wz);
      car.add(arch);

      const tread = new THREE.Mesh(treadGeo, tireMat);
      tread.rotation.z = Math.PI / 2;
      wg.add(tread);

      const outerWall = new THREE.Mesh(sideWallGeo, tireMat);
      outerWall.rotation.y = Math.PI / 2;
      outerWall.position.x = side * 0.07;
      wg.add(outerWall);

      const barrel = new THREE.Mesh(barrelGeo, matteBlack);
      barrel.rotation.z = Math.PI / 2;
      wg.add(barrel);

      const rimRing = new THREE.Mesh(rimRingGeo, wheelAccentMat);
      rimRing.rotation.y = Math.PI / 2;
      rimRing.position.x = side * 0.112;
      wg.add(rimRing);

      for (let si = 0; si < spokeCount; si++) {
        const ang = (si / spokeCount) * Math.PI * 2;
        const sp = new THREE.Mesh(spokeGeo, si % 2 === 0 ? wheelSpokeMat : wheelAccentMat);
        sp.position.set(side * 0.11, Math.cos(ang) * 0.11, Math.sin(ang) * 0.11);
        sp.rotation.x = -ang + 0.24;
        wg.add(sp);
      }

      const hub = new THREE.Mesh(hubGeo, wheelAccentMat);
      hub.rotation.z = Math.PI / 2;
      wg.add(hub);
    });

    // 7. Surface-Locked Iconic Lighting & Fascia Details (ZERO floating lights!)
    const drlMat = new THREE.MeshBasicMaterial({ color: 0xf4fbff });
    const tailMat = new THREE.MeshBasicMaterial({ color: 0xef4444 });
    const badgeMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.18, metalness: 0.95 });

    // Surface-locked hood Tesla emblem
    const embPt = v3Body(-1.90, Math.PI * 0.5, 0.002);
    const emblem = new THREE.Mesh(new THREE.CylinderGeometry(0.034, 0.034, 0.01, 12), badgeMat);
    emblem.position.copy(embPt);
    emblem.rotation.x = -0.32;
    car.add(emblem);

    if (isJuniper) {
      // --- 2026 MODEL Y JUNIPER FRONT ---
      // Continuous cyber-lightbar hugging the exact curved front nose contour!
      const fBarPts = [];
      for (let i = -4; i <= 4; i++) {
        const u = i / 4; // -1..+1
        const zz = -2.17 + 0.22 * u * u;
        const st = _interpStations(bodyStations, zz);
        const xx = u * st[1] * 0.84;
        const yy = st[2] + (st[3] - st[2]) * 0.86;
        fBarPts.push(new THREE.Vector3(xx, yy, zz));
      }
      car.add(new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(fBarPts), 28, 0.018, 8, false), drlMat));

      // Recessed lower corner headlight pods locked into the curved front bumper
      [-1, 1].forEach((side) => {
        const pPod = v3Body(-2.03, side > 0 ? Math.PI * 0.05 : Math.PI * 0.95, -0.016);
        const podHousing = new THREE.Mesh(new THREE.SphereGeometry(0.068, 12, 8), matteBlack);
        podHousing.scale.set(1.3, 0.55, 0.7);
        podHousing.position.set(pPod.x * 0.80, pPod.y, pPod.z);
        car.add(podHousing);

        const podLed = new THREE.Mesh(new THREE.SphereGeometry(0.032, 10, 8), drlMat);
        podLed.scale.set(1.4, 0.55, 0.6);
        podLed.position.set(pPod.x * 0.80, pPod.y, pPod.z - 0.035);
        car.add(podLed);
      });

      // --- 2026 MODEL Y JUNIPER REAR ---
      // Flush matte dark fascia bar + full-width red rear lightbar strictly inside the curved tail contour!
      const rTrimPts = [];
      const rBarPts = [];
      for (let i = -4; i <= 4; i++) {
        const u = i / 4;
        const zz = 2.135 - 0.14 * u * u;
        const st = _interpStations(bodyStations, zz);
        const xx = u * st[1] * 0.80;
        const yy = st[2] + (st[3] - st[2]) * 0.82;
        rTrimPts.push(new THREE.Vector3(xx, yy, zz - 0.01));
        rBarPts.push(new THREE.Vector3(xx, yy + 0.005, zz + 0.008));
      }
      car.add(new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(rTrimPts), 24, 0.036, 8, false), matteBlack));
      car.add(new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(rBarPts), 28, 0.019, 8, false), tailMat));
    } else {
      // --- 2025 PRE-JUNIPER MODEL Y FRONT ---
      // Swept-back teardrop/almond upper fender headlights evaluated DIRECTLY on bodySurface (100% flush!)
      [-1, 1].forEach((side) => {
        const a1 = side > 0 ? Math.PI * 0.22 : Math.PI * 0.78;
        const a2 = side > 0 ? Math.PI * 0.25 : Math.PI * 0.75;
        const a3 = side > 0 ? Math.PI * 0.28 : Math.PI * 0.72;
        const housingPts = [
          v3Body(-2.01, a1, -0.018),
          v3Body(-1.87, a2, -0.018),
          v3Body(-1.70, a3, -0.020),
        ];
        car.add(new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(housingPts), 14, 0.044, 10, false), matteBlack));

        const browPts = [
          v3Body(-2.02, a1 + side * 0.03, 0.004),
          v3Body(-1.88, a2 + side * 0.03, 0.004),
          v3Body(-1.71, a3 + side * 0.02, 0.002),
        ];
        car.add(new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(browPts), 16, 0.017, 8, false), drlMat));
      });

      // --- 2025 PRE-JUNIPER MODEL Y REAR ---
      // Classic twin wraparound C-shaped red LED taillights evaluated DIRECTLY on bodySurface (100% flush!)
      [-1, 1].forEach((side) => {
        const aIn = side > 0 ? Math.PI * 0.30 : Math.PI * 0.70;
        const aMid = side > 0 ? Math.PI * 0.22 : Math.PI * 0.78;
        const aOut = side > 0 ? Math.PI * 0.16 : Math.PI * 0.84;
        const tlPts = [
          v3Body(2.09, aIn, -0.006),
          v3Body(2.02, aMid, -0.006),
          v3Body(1.88, aOut, -0.010),
        ];
        car.add(new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(tlPts), 14, 0.032, 8, false), tailMat));
      });
      const rBadge = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.01, 12), badgeMat);
      rBadge.rotation.x = Math.PI / 2;
      rBadge.position.set(0, 0.72, 2.135);
      car.add(rBadge);
    }

    return car;
  }

  // === 5. Plush Rounded Sofas, Reclining Sectionals & Upholstered Beds ===

  function addPlushSofa(group, sofaX, sofaZ, faceSouth = true, width = 2.75, seats = 3) {
    const dir = faceSouth ? 1 : -1;
    const backZ = sofaZ - dir * 0.33;

    // Grounded contact shadow
    addContactShadow(group, sofaX, 0.082, sofaZ, width + 0.35, 1.18, 0.36);

    // Upholstered rounded sofa base deck
    addRoundedBox(group, sofaX, 0.09, sofaZ, width, 0.24, 0.88, 0x263040, {
      roughness: 0.86,
      radius: 0.09,
      bevel: 0.04,
    });

    // Plump individual seat & back cushions
    const innerSpan = width - 0.44;
    const seatW = innerSpan / seats - 0.03;
    for (let i = 0; i < seats; i++) {
      const dx = -innerSpan / 2 + (i + 0.5) * (innerSpan / seats);
      addRoundedBox(group, sofaX + dx, 0.31, sofaZ + dir * 0.07, seatW, 0.19, 0.72, 0x3b485b, {
        roughness: 0.84,
        radius: 0.09,
        pillow: true,
      });
      addRoundedBox(group, sofaX + dx, 0.47, backZ, seatW, 0.46, 0.28, 0x323f52, {
        roughness: 0.86,
        radius: 0.1,
        pillow: true,
      });
    }

    // Smooth rolled armrests
    const armOffset = width / 2 - 0.11;
    [-armOffset, armOffset].forEach((ax) => {
      addRoundedBox(group, sofaX + ax, 0.24, sofaZ, 0.24, 0.42, 0.88, 0x293446, {
        roughness: 0.85,
        radius: 0.1,
        bevel: 0.05,
      });
    });
  }

  function addPlushSectional(group, mx, mz) {
    // Grounded soft contact shadows under West & South sectional wings
    addContactShadow(group, mx(14.5), 0.082, mz(68), 1.55, 5.9, 0.36);
    addContactShadow(group, mx(19.6), 0.082, mz(85.4), 3.0, 1.45, 0.36);

    // West wing base
    addRoundedBox(group, mx(14.5), 0.09, mz(68), 1.12, 0.27, 5.52, 0x333e4f, {
      roughness: 0.86,
      radius: 0.1,
      bevel: 0.045,
    });
    for (let i = 0; i < 5; i++) {
      const czSeat = mz(54.5 + i * 6.8);
      addRoundedBox(group, mx(14.9), 0.34, czSeat, 0.94, 0.20, 1.10, 0x4b5768, {
        roughness: 0.84,
        radius: 0.1,
        pillow: true,
      });
      addRoundedBox(group, mx(11.6), 0.47, czSeat, 0.36, 0.52, 1.10, 0x3d4859, {
        roughness: 0.86,
        radius: 0.11,
        pillow: true,
      });
    }
    // Rounded North end armrest
    addRoundedBox(group, mx(14.5), 0.26, mz(51.1), 1.12, 0.38, 0.24, 0x333e4f, {
      roughness: 0.86,
      radius: 0.09,
      bevel: 0.05,
    });

    // South wing base
    addRoundedBox(group, mx(19.6), 0.09, mz(85.4), 2.66, 0.27, 1.10, 0x333e4f, {
      roughness: 0.86,
      radius: 0.1,
      bevel: 0.045,
    });
    addRoundedBox(group, mx(16.2), 0.34, mz(85.0), 0.94, 0.20, 0.92, 0x4b5768, {
      roughness: 0.84,
      radius: 0.1,
      pillow: true,
    });
    // Rounded center cup-holder console
    addRoundedBox(group, mx(20.1), 0.34, mz(85.1), 0.38, 0.27, 0.92, 0x263040, {
      roughness: 0.78,
      radius: 0.06,
      bevel: 0.03,
    });
    addRoundedBox(group, mx(24.0), 0.34, mz(85.0), 0.94, 0.20, 0.92, 0x4b5768, {
      roughness: 0.84,
      radius: 0.1,
      pillow: true,
    });
    // Plump backrests along South wing
    addRoundedBox(group, mx(16.2), 0.47, mz(88.2), 1.12, 0.52, 0.35, 0x3d4859, {
      roughness: 0.86,
      radius: 0.11,
      pillow: true,
    });
    addRoundedBox(group, mx(23.5), 0.47, mz(88.2), 1.18, 0.52, 0.35, 0x3d4859, {
      roughness: 0.86,
      radius: 0.11,
      pillow: true,
    });
    // Rounded East end armrest
    addRoundedBox(group, mx(26.6), 0.26, mz(85.4), 0.24, 0.38, 1.10, 0x333e4f, {
      roughness: 0.86,
      radius: 0.09,
      bevel: 0.05,
    });

    // Soft plush orange accent throw pillow nestled in the corner!
    addRoundedBox(group, mx(15.2), 0.52, mz(83.2), 0.34, 0.32, 0.16, 0xf97316, {
      roughness: 0.85,
      radius: 0.08,
      pillow: true,
      rotY: 0.48,
    });
  }

  function addSmoothBed(group, x, z, w, d, blanketHex = 0x3b82f6, rotate90 = false) {
    const bw = rotate90 ? d : w;
    const bd = rotate90 ? w : d;

    addContactShadow(group, x, 0.082, z, bw + 0.36, bd + 0.36, 0.36);

    // Smooth beveled wood bed frame
    addRoundedBox(group, x, 0.08, z, bw, 0.25, bd, 0x4a3728, {
      roughness: 0.58,
      radius: 0.06,
      bevel: 0.025,
    });
    // Plush rounded mattress
    addRoundedBox(group, x, 0.32, z, bw * 0.94, 0.25, bd * 0.94, 0xf8fafc, {
      roughness: 0.84,
      radius: 0.09,
      bevel: 0.05,
    });
    // Softly draped rounded comforter/duvet
    const blZ = rotate90 ? z : z + bd * 0.14;
    const blX = rotate90 ? x + bw * 0.14 : x;
    addRoundedBox(
      group,
      blX,
      0.35,
      blZ,
      rotate90 ? bw * 0.68 : bw * 0.97,
      0.27,
      rotate90 ? bd * 0.97 : bd * 0.68,
      blanketHex,
      { roughness: 0.82, radius: 0.11, pillow: true }
    );
    // Folded textured throw blanket at foot of bed
    const thX = rotate90 ? x + bw * 0.36 : x;
    const thZ = rotate90 ? z : z + bd * 0.36;
    addRoundedBox(
      group,
      thX,
      0.43,
      thZ,
      rotate90 ? bw * 0.22 : bw * 0.98,
      0.21,
      rotate90 ? bd * 0.98 : bd * 0.22,
      0xe2e8f0,
      { roughness: 0.86, radius: 0.07, bevel: 0.04 }
    );
    // Smooth rounded upholstered/wood headboard
    const hbX = rotate90 ? x - bw / 2 + 0.08 : x;
    const hbZ = rotate90 ? z : z - bd / 2 + 0.08;
    addRoundedBox(
      group,
      hbX,
      0.08,
      hbZ,
      rotate90 ? 0.15 : bw + 0.06,
      1.08,
      rotate90 ? bd + 0.06 : 0.15,
      0x3f2e21,
      { roughness: 0.52, radius: 0.07, bevel: 0.03 }
    );
    // Plump domed pillows
    if (!rotate90) {
      addRoundedBox(group, x - bw * 0.22, 0.56, z - bd * 0.31, bw * 0.36, 0.14, 0.40, 0xffffff, {
        roughness: 0.85,
        radius: 0.08,
        pillow: true,
      });
      if (w > 1.4) {
        addRoundedBox(group, x + bw * 0.22, 0.56, z - bd * 0.31, bw * 0.36, 0.14, 0.40, 0xffffff, {
          roughness: 0.85,
          radius: 0.08,
          pillow: true,
        });
      }
    } else {
      addRoundedBox(group, x - bw * 0.31, 0.56, z - bd * 0.22, 0.40, 0.14, bd * 0.36, 0xffffff, {
        roughness: 0.85,
        radius: 0.08,
        pillow: true,
      });
      addRoundedBox(group, x - bw * 0.31, 0.56, z + bd * 0.22, 0.40, 0.14, bd * 0.36, 0xffffff, {
        roughness: 0.85,
        radius: 0.08,
        pillow: true,
      });
    }
  }

  // === 6. Curved Chrome Faucets, Staircase, Ceiling Fans, Plants, Tub & Avatars ===

  function addCurvedFaucet(group, x, y, z, scale = 1.0, isRO = false) {
    const THREE = window.THREE;
    const chromeMat = new THREE.MeshStandardMaterial({
      color: 0xe8edf5,
      roughness: 0.14,
      metalness: 0.92,
    });
    const r = (isRO ? 0.012 : 0.02) * scale;
    const h = (isRO ? 0.27 : 0.42) * scale;
    const reach = (isRO ? 0.15 : 0.24) * scale;

    const base = new THREE.Mesh(new THREE.CylinderGeometry(r * 1.9, r * 2.2, 0.03 * scale, 14), chromeMat);
    base.position.set(x, y + 0.015 * scale, z);
    group.add(base);

    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(x, y + 0.02 * scale, z),
      new THREE.Vector3(x, y + h * 0.72, z),
      new THREE.Vector3(x, y + h, z + reach * 0.46),
      new THREE.Vector3(x, y + h * 0.92, z + reach * 0.88),
      new THREE.Vector3(x, y + h * 0.68, z + reach),
    ]);
    const tube = new THREE.Mesh(new THREE.TubeGeometry(curve, 18, r, 10, false), chromeMat);
    tube.castShadow = true;
    group.add(tube);
  }

  /** Build the main carpeted oak staircase with continuous `TubeGeometry` handrails, shared spindles, and lathe newel posts. */
  function addSmoothStaircaseUp(floorGroup, mapX, mapZ, addWhitePanelDoorFn) {
    const THREE = window.THREE;
    const xMin = mapX(30.5);
    const xMax = mapX(39.5);
    const zBot = mapZ(84);
    const zTop = mapZ(63);
    const cx = (xMin + xMax) / 2;
    const stairW = xMax - xMin;
    const totalRun = zBot - zTop;
    const steps = 11;
    const stepD = totalRun / steps;
    const maxH = 2.15;

    // North wall enclosing high end + Basement Door underneath
    addRoundedBox(floorGroup, cx, 0.04, zTop - 0.04, stairW + 0.14, 1.85, 0.12, 0xd9c2a3, {
      roughness: 0.72,
      radius: 0.02,
      bevel: 0.012,
    });
    if (typeof addWhitePanelDoorFn === 'function') {
      addWhitePanelDoorFn(floorGroup, cx, zTop - 0.12, 0.88, 1.55, 0);
    }

    // Upper West partition wall (lower 6 steps open to Family Room)
    addRoundedBox(floorGroup, xMin - 0.06, 0.04, zTop + totalRun * 0.21, 0.12, 1.65, totalRun * 0.42, 0xd9c2a3, {
      roughness: 0.72,
      radius: 0.02,
      bevel: 0.012,
    });
    addRoundedBox(floorGroup, xMin - 0.06, 0.08, zTop + totalRun * 0.21, 0.145, 0.11, totalRun * 0.42, 0xf8fafc, {
      roughness: 0.45,
      radius: 0.015,
      bevel: 0.008,
    });

    const oakMat = new THREE.MeshStandardMaterial({ color: 0xb45309, roughness: 0.38, metalness: 0.06 });
    const railMat = new THREE.MeshStandardMaterial({ color: 0x854d0e, roughness: 0.28, metalness: 0.08 });

    // Double-bullnose starter step with smooth rounded ends
    addRoundedBox(floorGroup, cx, 0.02, zBot - stepD * 0.45, stairW + 0.16, 0.19, stepD * 1.05, 0xa16207, {
      roughness: 0.42,
      radius: 0.05,
      bevel: 0.02,
    });
    [xMin - 0.06, xMax + 0.06].forEach((bx) => {
      const bullnose = new THREE.Mesh(new THREE.CylinderGeometry(stepD * 0.54, stepD * 0.54, 0.2, 24), oakMat);
      bullnose.position.set(bx, 0.12, zBot - stepD * 0.45);
      bullnose.castShadow = true;
      bullnose.receiveShadow = true;
      floorGroup.add(bullnose);
    });

    // Smooth cylindrical spindle geometry reused across all steps
    const spindleGeo = new THREE.CylinderGeometry(0.016, 0.021, 0.74, 12);

    for (let i = 0; i < steps; i++) {
      const h = ((i + 1) / steps) * maxH;
      const sz = zBot - i * stepD - stepD / 2;
      // Solid oak stair carriage/riser
      addRoundedBox(floorGroup, cx, 0.02, sz, stairW, h - 0.04, stepD * 0.96, 0x9a5b25, {
        roughness: 0.52,
        radius: 0.02,
        bevel: 0.012,
      });
      // Softly rounded beige carpeted tread with smooth bullnose overhang
      addRoundedBox(floorGroup, cx, h - 0.02, sz, stairW * 0.91, 0.065, stepD * 1.04, 0xd8cab6, {
        roughness: 0.88,
        radius: 0.03,
        bevel: 0.02,
      });

      // Turned cylindrical oak spindles along East (Living Room) edge
      const spE = new THREE.Mesh(spindleGeo, oakMat);
      spE.position.set(xMax - 0.04, h + 0.39, sz);
      spE.castShadow = true;
      floorGroup.add(spE);

      // Turned cylindrical oak spindles along West (Family Room) lower 6 steps
      if (i < 6) {
        const spW = new THREE.Mesh(spindleGeo, oakMat);
        spW.position.set(xMin + 0.04, h + 0.39, sz);
        spW.castShadow = true;
        floorGroup.add(spW);
      }
    }

    // Continuous smooth sloped East handrail (NO jagged stair-stepped blocks!)
    const eastRailCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(xMax + 0.02, 1.08, zBot - stepD * 0.45),
      new THREE.Vector3(xMax - 0.04, 1.08 + maxH * 0.46, (zBot + zTop) / 2),
      new THREE.Vector3(xMax - 0.04, maxH + 0.76, zTop + stepD * 0.3),
    ]);
    const eastRail = new THREE.Mesh(new THREE.TubeGeometry(eastRailCurve, 24, 0.042, 12, false), railMat);
    eastRail.castShadow = true;
    floorGroup.add(eastRail);

    // Continuous smooth sloped West handrail (lower 6 steps meeting the upper partition wall cleanly!)
    const westTopH = (6 / steps) * maxH + 0.76;
    const westTopZ = zBot - 5.5 * stepD;
    const westRailCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(xMin - 0.02, 1.08, zBot - stepD * 0.45),
      new THREE.Vector3(xMin + 0.04, (1.08 + westTopH) / 2, (zBot + westTopZ) / 2),
      new THREE.Vector3(xMin + 0.04, westTopH, westTopZ),
    ]);
    const westRail = new THREE.Mesh(new THREE.TubeGeometry(westRailCurve, 18, 0.042, 12, false), railMat);
    westRail.castShadow = true;
    floorGroup.add(westRail);

    // Sculpted Lathe-Turned Oak Newel Posts with smooth spiral volute caps at bottom bullnose
    const newelProfile = [
      new THREE.Vector2(0.0, 0.0),
      new THREE.Vector2(0.068, 0.0),
      new THREE.Vector2(0.064, 0.24),
      new THREE.Vector2(0.046, 0.34),
      new THREE.Vector2(0.056, 0.56),
      new THREE.Vector2(0.042, 0.80),
      new THREE.Vector2(0.058, 0.94),
      new THREE.Vector2(0.0, 0.96),
    ];
    const newelGeo = new THREE.LatheGeometry(newelProfile, 20);
    [xMin - 0.04, xMax + 0.04].forEach((nx) => {
      const post = new THREE.Mesh(newelGeo, oakMat);
      post.position.set(nx, 0.14, zBot - stepD * 0.45);
      post.castShadow = true;
      floorGroup.add(post);

      const volute = new THREE.Mesh(new THREE.TorusGeometry(0.075, 0.036, 12, 22), railMat);
      volute.rotation.x = Math.PI / 2;
      volute.position.set(nx, 1.09, zBot - stepD * 0.45);
      floorGroup.add(volute);
    });
  }

  function addSmoothCeilingFan(group, x, y, z) {
    const THREE = window.THREE;
    const metalMat = new THREE.MeshStandardMaterial({ color: 0x64748b, metalness: 0.72, roughness: 0.24 });
    const bladeMat = new THREE.MeshStandardMaterial({ color: 0x854d27, roughness: 0.42, metalness: 0.06 });

    // Sculpted lathe motor housing + downrod
    const hubPts = [
      new THREE.Vector2(0.0, 0.26),
      new THREE.Vector2(0.025, 0.26),
      new THREE.Vector2(0.025, 0.08),
      new THREE.Vector2(0.17, 0.06),
      new THREE.Vector2(0.19, 0.0),
      new THREE.Vector2(0.15, -0.07),
      new THREE.Vector2(0.0, -0.08),
    ];
    const hub = new THREE.Mesh(new THREE.LatheGeometry(hubPts, 20), metalMat);
    hub.position.set(x, y, z);
    group.add(hub);

    // 4 Smooth Teardrop/Paddle Blades with rounded tips
    const bladeShape = new THREE.Shape();
    bladeShape.moveTo(0.12, -0.042);
    bladeShape.quadraticCurveTo(0.42, -0.082, 0.78, -0.078);
    bladeShape.quadraticCurveTo(0.88, 0.0, 0.78, 0.078);
    bladeShape.quadraticCurveTo(0.42, 0.082, 0.12, 0.042);
    bladeShape.closePath();

    const bladeGeo = new THREE.ExtrudeGeometry(bladeShape, {
      depth: 0.014,
      bevelEnabled: true,
      bevelThickness: 0.006,
      bevelSize: 0.008,
      bevelSegments: 2,
      curveSegments: 12,
    });
    bladeGeo.rotateX(-Math.PI / 2);

    for (let i = 0; i < 4; i++) {
      const blade = new THREE.Mesh(bladeGeo, bladeMat);
      blade.position.set(x, y - 0.005, z);
      blade.rotation.y = (i * Math.PI) / 2;
      group.add(blade);
    }

    // 4 Smooth Frosted Glass Light Globes
    const globeGeo = new THREE.SphereGeometry(0.076, 16, 12);
    const globeMat = new THREE.MeshStandardMaterial({
      color: 0xfef3c7,
      emissive: 0xfde68a,
      emissiveIntensity: 0.65,
      roughness: 0.35,
    });
    [
      [0.14, 0.14],
      [-0.14, 0.14],
      [0.14, -0.14],
      [-0.14, -0.14],
    ].forEach(([dx, dz]) => {
      const bulb = new THREE.Mesh(globeGeo, globeMat);
      bulb.position.set(x + dx, y - 0.1, z + dz);
      group.add(bulb);
    });
  }

  function addSmoothPottedPlant(group, x, z, scale = 1.0) {
    const THREE = window.THREE;
    const g = new THREE.Group();
    g.position.set(x, 0.08, z);
    g.scale.set(scale, scale, scale);
    group.add(g);

    addContactShadow(g, 0, 0.005, 0, 0.62, 0.62, 0.3);

    // Sculpted terracotta planter with rolled rim (LatheGeometry)
    const potPts = [
      new THREE.Vector2(0.0, 0.0),
      new THREE.Vector2(0.15, 0.0),
      new THREE.Vector2(0.20, 0.32),
      new THREE.Vector2(0.23, 0.34),
      new THREE.Vector2(0.23, 0.38),
      new THREE.Vector2(0.19, 0.38),
      new THREE.Vector2(0.18, 0.33),
      new THREE.Vector2(0.0, 0.33),
    ];
    const pot = new THREE.Mesh(
      new THREE.LatheGeometry(potPts, 20),
      new THREE.MeshStandardMaterial({ color: 0xa45f35, roughness: 0.72, metalness: 0.04 })
    );
    pot.castShadow = true;
    g.add(pot);

    // Organic tapered wood trunk
    const trk = new THREE.Mesh(
      new THREE.CylinderGeometry(0.036, 0.056, 0.64, 14),
      new THREE.MeshStandardMaterial({ color: 0x5c3a21, roughness: 0.88 })
    );
    trk.position.y = 0.56;
    trk.castShadow = true;
    g.add(trk);

    // Layered multi-tone organic botanical foliage clusters
    const tones = [0x2e7d32, 0x388e3c, 0x256b29, 0x43a047];
    const mats = tones.map((c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.62 }));
    [
      [0, 0.96, 0, 0.33, 1.08, 0.92, 0],
      [0.17, 0.84, 0.12, 0.24, 1.15, 0.85, 1],
      [-0.17, 0.86, -0.10, 0.25, 1.1, 0.88, 2],
      [0.08, 1.16, -0.07, 0.25, 0.95, 1.05, 3],
      [-0.10, 1.06, 0.14, 0.21, 1.08, 0.9, 1],
    ].forEach(([dx, dy, dz, r, sx, sy, mi]) => {
      const sp = new THREE.Mesh(new THREE.SphereGeometry(r, 16, 14), mats[mi]);
      sp.scale.set(sx, sy, sx);
      sp.position.set(dx, dy, dz);
      sp.castShadow = true;
      g.add(sp);
    });
  }

  function addSmoothCoffeeTable(group, x, z) {
    const THREE = window.THREE;
    addContactShadow(group, x, 0.082, z, 1.38, 1.38, 0.32);

    const woodMat = new THREE.MeshStandardMaterial({ color: 0x2f2019, roughness: 0.36, metalness: 0.08 });
    // Sculpted turned pedestal + beveled round tabletop via LatheGeometry
    const tblPts = [
      new THREE.Vector2(0.0, 0.0),
      new THREE.Vector2(0.32, 0.0),
      new THREE.Vector2(0.30, 0.04),
      new THREE.Vector2(0.11, 0.09),
      new THREE.Vector2(0.09, 0.27),
      new THREE.Vector2(0.49, 0.31),
      new THREE.Vector2(0.55, 0.335),
      new THREE.Vector2(0.55, 0.375),
      new THREE.Vector2(0.52, 0.39),
      new THREE.Vector2(0.0, 0.39),
    ];
    const tbl = new THREE.Mesh(new THREE.LatheGeometry(tblPts, 32), woodMat);
    tbl.position.set(x, 0.086, z);
    tbl.castShadow = true;
    tbl.receiveShadow = true;
    group.add(tbl);
  }

  function addSmoothDiningChair(group, cx, cz, rotY, woodCol) {
    const THREE = window.THREE;
    const cg = new THREE.Group();
    cg.position.set(cx, 0.06, cz);
    cg.rotation.y = rotY;
    group.add(cg);

    const woodMat = new THREE.MeshStandardMaterial({ color: woodCol, roughness: 0.52, metalness: 0.04 });
    const legGeo = new THREE.CylinderGeometry(0.022, 0.017, 0.38, 10);
    [[-0.17, -0.17], [0.17, -0.17], [-0.17, 0.17], [0.17, 0.17]].forEach(([lx, lz]) => {
      const leg = new THREE.Mesh(legGeo, woodMat);
      leg.position.set(lx, 0.19, lz);
      leg.castShadow = true;
      cg.add(leg);
    });
    // Smooth rounded seat
    addRoundedBox(cg, 0, 0.36, 0, 0.43, 0.055, 0.43, woodCol, { roughness: 0.54, radius: 0.06, bevel: 0.018 });
    // Tapered backrest stiles + curved top crest rail + 4 rounded slats
    const stileGeo = new THREE.CylinderGeometry(0.02, 0.022, 0.52, 10);
    [-0.185, 0.185].forEach((sx) => {
      const st = new THREE.Mesh(stileGeo, woodMat);
      st.position.set(sx, 0.66, -0.185);
      cg.add(st);
    });
    addRoundedBox(cg, 0, 0.88, -0.185, 0.43, 0.062, 0.044, woodCol, { roughness: 0.52, radius: 0.02, bevel: 0.014 });
    [-0.105, -0.035, 0.035, 0.105].forEach((sx) => {
      const slat = new THREE.Mesh(new THREE.CylinderGeometry(0.013, 0.013, 0.44, 8), woodMat);
      slat.position.set(sx, 0.65, -0.185);
      cg.add(slat);
    });
  }

  function addSmoothBathtub(group, x, z, w = 1.38, d = 0.80) {
    const THREE = window.THREE;
    addContactShadow(group, x, 0.082, z, w + 0.18, d + 0.18, 0.28);

    const acrylicMat = THREE.MeshPhysicalMaterial
      ? new THREE.MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.14, metalness: 0.04, clearcoat: 0.9, clearcoatRoughness: 0.1 })
      : new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.18 });
    const basinMat = new THREE.MeshStandardMaterial({ color: 0xdbeafe, roughness: 0.18, metalness: 0.08 });

    // Smooth freestanding stadium/oval soaking tub body
    const outerShape = roundedRectShape(w, d, d * 0.46);
    const tubGeo = new THREE.ExtrudeGeometry(outerShape, {
      depth: 0.46,
      bevelEnabled: true,
      bevelThickness: 0.06,
      bevelSize: 0.05,
      bevelSegments: 5,
      curveSegments: 16,
    });
    tubGeo.rotateX(-Math.PI / 2);
    tubGeo.computeVertexNormals();
    const tub = new THREE.Mesh(tubGeo, acrylicMat);
    tub.position.set(x, 0.14, z);
    tub.castShadow = true;
    tub.receiveShadow = true;
    group.add(tub);

    // Subtle recessed inner water/basin surface
    const innerShape = roundedRectShape(w - 0.18, d - 0.18, (d - 0.18) * 0.44);
    const basin = new THREE.Mesh(new THREE.ShapeGeometry(innerShape, 16), basinMat);
    basin.rotation.x = -Math.PI / 2;
    basin.position.set(x, 0.665, z);
    group.add(basin);

    // Chrome curved tub filler spout
    addCurvedFaucet(group, x - w * 0.36, 0.64, z - 0.08, 0.68, true);
  }

  function addSmoothRoborock(group, x, z) {
    const THREE = window.THREE;
    addContactShadow(group, x, 0.082, z, 0.56, 0.56, 0.32);

    const whiteMat = new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.25, metalness: 0.12 });
    const darkMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.35, metalness: 0.3 });

    // Smooth chamfered circular disc body
    const pts = [
      new THREE.Vector2(0.0, 0.0),
      new THREE.Vector2(0.21, 0.0),
      new THREE.Vector2(0.225, 0.02),
      new THREE.Vector2(0.225, 0.08),
      new THREE.Vector2(0.20, 0.095),
      new THREE.Vector2(0.0, 0.095),
    ];
    const body = new THREE.Mesh(new THREE.LatheGeometry(pts, 28), whiteMat);
    body.position.set(x, 0.085, z);
    body.castShadow = true;
    group.add(body);

    // Raised LiDAR sensor turret
    const turret = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.06, 0.032, 18), darkMat);
    turret.position.set(x, 0.195, z - 0.04);
    group.add(turret);
  }

  function addSmoothPersonFigure(group, colorHex) {
    const THREE = window.THREE;
    // Glowing floor ring
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.23, 0.33, 28),
      new THREE.MeshBasicMaterial({ color: colorHex || 0x38bdf8, side: THREE.DoubleSide })
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.03;
    group.add(ring);

    // Smooth sculpted lower body (LatheGeometry)
    const legPts = [
      new THREE.Vector2(0.0, 0.0),
      new THREE.Vector2(0.15, 0.0),
      new THREE.Vector2(0.16, 0.12),
      new THREE.Vector2(0.145, 0.64),
      new THREE.Vector2(0.0, 0.64),
    ];
    const legs = new THREE.Mesh(
      new THREE.LatheGeometry(legPts, 20),
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.68 })
    );
    legs.castShadow = true;
    group.add(legs);

    // Smooth rounded shoulder/torso silhouette
    const torsoPts = [
      new THREE.Vector2(0.0, 0.62),
      new THREE.Vector2(0.155, 0.62),
      new THREE.Vector2(0.21, 0.92),
      new THREE.Vector2(0.22, 1.18),
      new THREE.Vector2(0.16, 1.29),
      new THREE.Vector2(0.075, 1.32),
      new THREE.Vector2(0.0, 1.32),
    ];
    const torso = new THREE.Mesh(
      new THREE.LatheGeometry(torsoPts, 22),
      new THREE.MeshStandardMaterial({ color: colorHex || 0x38bdf8, roughness: 0.42 })
    );
    torso.castShadow = true;
    group.add(torso);

    // Smooth head sphere (24x18 segments)
    const head = new THREE.Mesh(
      new THREE.SphereGeometry(0.185, 24, 18),
      new THREE.MeshStandardMaterial({ color: 0xfde68a, roughness: 0.48 })
    );
    head.position.y = 1.50;
    head.castShadow = true;
    group.add(head);
  }

  // === Global API Export ===

  window.Hub3DPrimitives = {
    VERSION: HUB_3D_PRIMITIVES_VER,
    getStudioEnvMap,
    getTextures,
    roundedRectShape,
    createRoundedBoxGeo,
    createPillowGeo,
    addRoundedBox,
    addContactShadow,
    addTeslaModelY,
    addPlushSofa,
    addPlushSectional,
    addSmoothBed,
    addCurvedFaucet,
    addSmoothStaircaseUp,
    addSmoothCeilingFan,
    addSmoothPottedPlant,
    addSmoothCoffeeTable,
    addSmoothDiningChair,
    addSmoothBathtub,
    addSmoothRoborock,
    addSmoothPersonFigure,
  };
})();

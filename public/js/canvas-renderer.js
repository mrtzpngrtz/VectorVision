// canvas-renderer.js - High-performance 2D/3D canvas renderer featuring:
// 1. Baked 2D World Overview Layer (1 drawImage call for 5,000-50,000+ images when zoomed out)
// 2. 64x64 Micro-Thumbnail Sprite Atlas (GPU-friendly batching for 3D & medium zoom)
// 3. O(1) 2D Spatial Hash Grid for instant hover hit-testing, viewport queries & marquee selection
// 4. Proper 3D perspective depth sorting & crisp hover/selection/favorite/link overlays

class MicroAtlas {
    constructor(tileSize = 64, pageSize = 2048) {
        this.tileSize = tileSize;
        this.softTileSize = 16;  // 4x downsampled tier for smooth medium DOF blur
        this.bokehTileSize = 8;  // 8x downsampled tier for creamy shallow-DOF bokeh
        this.pageSize = pageSize;
        this.cols = Math.floor(pageSize / tileSize); // 32
        this.softPageSize = this.cols * this.softTileSize;   // 512
        this.bokehPageSize = this.cols * this.bokehTileSize; // 256
        this.slotsPerPage = this.cols * this.cols;   // 1024 tiles per page
        this.pages = [];
        this.slots = new Map();
        this.nextSlot = 0;
    }

    has(key) {
        return this.slots.has(key);
    }

    get(key) {
        return this.slots.get(key);
    }

    add(key, img) {
        if (this.slots.has(key)) return this.slots.get(key);

        const pageIdx = Math.floor(this.nextSlot / this.slotsPerPage);
        const localIdx = this.nextSlot % this.slotsPerPage;
        this.nextSlot++;

        while (this.pages.length <= pageIdx) {
            const c = document.createElement('canvas');
            c.width = this.pageSize;
            c.height = this.pageSize;
            const ctx = c.getContext('2d', { alpha: false });
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'medium';

            const sc = document.createElement('canvas');
            sc.width = this.softPageSize;
            sc.height = this.softPageSize;
            const sctx = sc.getContext('2d', { alpha: false });
            sctx.imageSmoothingEnabled = true;
            sctx.imageSmoothingQuality = 'high';

            const bc = document.createElement('canvas');
            bc.width = this.bokehPageSize;
            bc.height = this.bokehPageSize;
            const bctx = bc.getContext('2d', { alpha: false });
            bctx.imageSmoothingEnabled = true;
            bctx.imageSmoothingQuality = 'high';

            this.pages.push({ canvas: c, ctx, softCanvas: sc, sctx, bokehCanvas: bc, bctx });
        }

        const page = this.pages[pageIdx];
        const col = localIdx % this.cols;
        const row = Math.floor(localIdx / this.cols);
        const sx = col * this.tileSize;
        const sy = row * this.tileSize;
        const ssx = col * this.softTileSize;
        const ssy = row * this.softTileSize;
        const bsx = col * this.bokehTileSize;
        const bsy = row * this.bokehTileSize;
        const iw = img.naturalWidth || img.width || 1;
        const ih = img.naturalHeight || img.height || 1;

        page.ctx.drawImage(img, sx, sy, this.tileSize, this.tileSize);
        // Cascade downsamples (64 -> 16 -> 8) for ultra-smooth optical blur with zero per-frame filter cost
        page.sctx.drawImage(page.canvas, sx, sy, this.tileSize, this.tileSize, ssx, ssy, this.softTileSize, this.softTileSize);
        page.bctx.drawImage(page.softCanvas, ssx, ssy, this.softTileSize, this.softTileSize, bsx, bsy, this.bokehTileSize, this.bokehTileSize);

        const slot = {
            page: page.canvas, sx, sy,
            softPage: page.softCanvas, ssx, ssy,
            bokehPage: page.bokehCanvas, bsx, bsy,
            iw, ih
        };
        this.slots.set(key, slot);
        return slot;
    }

    clear() {
        this.pages = [];
        this.slots.clear();
        this.nextSlot = 0;
    }
}

class CanvasRenderer {
    constructor(canvas, options = {}) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d', {
            alpha: false,
            desynchronized: true
        });

        // Configuration
        this.worldSize = options.worldSize || 4000;
        this.gridDotSize = options.gridDotSize || 40;
        this.imageSize2D = options.imageSize2D || 84;
        this.imageSize3D = options.imageSize3D || 84;
        this.cropMode = options.cropMode || 'contain'; // 'contain' | 'cover'
        this.zScale = 1.0;
        this.fogIntensity = 0.45; // 0 = no 3D fog, 1 = deep atmospheric dark fog
        this.dofIntensity = 0.45; // 0 = off, 1 = creamy shallow Depth of Field
        this.focalDepth = 900;    // Active 3D focal plane distance
        this.discoveryDim = 0.82; // How much Discovery Mode dims non-focused images (0..0.95)

        // Smooth organic animation states
        this._animLastNow = performance.now();
        this._dimBlend = 0;       // Smoothly lerps 0..1 when Discovery Mode activates/deactivates
        this._heroScale = 1.0;    // Smoothly blooms 1.0..1.75 when Discovery lands on a new image
        this._hoverScale = 1.0;   // Smoothly blooms 1.0..1.75 on hover
        this._lastHoverIdx = null;
        this.heroCache = new Map(); // Tiny LRU cache (6 items) of full-res textures for big focused heroes

        // Camera/viewport state
        this.camera = {
            x: 0,
            y: 0,
            z: 2600,
            scale: 1,
            rotX: -12,
            rotY: 20
        };

        // Rendering state
        this.is3D = false;
        this.items = [];
        this._itemIndexByKey = new Map();
        this._visibleEntries = [];

        // 2D Spatial Hash Grid for O(1) hit-testing & fast viewport culling
        this._spatialCellSize = 260;
        this._spatialGrid = new Map();

        // 64px Micro-Thumbnail Atlas (kept across layouts for same library!)
        this.microAtlas = new MicroAtlas(64, 2048);

        // Baked 2D World Overview Layer (1 drawImage call when zoomed out!)
        this.worldCache = document.createElement('canvas');
        this.worldCacheCtx = this.worldCache.getContext('2d', { alpha: false });
        this.worldCacheBounds = null;
        this.worldCacheReady = false;
        this._bakeCursor = 0;
        this._bakeScheduled = false;

        // Hi-res 256px texture cache (LRU via Map insertion order)
        this.textureCache = new Map();
        this.maxCacheSize = 2500;
        this.pendingTextures = new Set();
        this.failedTextures = new Set();
        this.loadQueue = [];
        this.activeLoads = 0;
        this.maxConcurrentLoads = 16;

        // Visual state overlays
        this.hoveredItem = null;
        this.selectedPath = null;
        this.selectedPaths = new Set();
        this.favoritePaths = new Set();
        this.marqueeRect = null;
        this.referencePath = null;
        this.vibeStartPath = null;
        this.vibeEndPath = null;
        this.highlightOriginIndex = null;
        this.highlightNeighborIndices = null;
        this.discoveryTrailPaths = []; // Ordered array of recent paths for context flight trail
        this.discoveryFocusPath = null; // Currently focused hero tile in Discovery Mode

        // Interaction callbacks
        this.onHover = null;
        this.onClick = null;
        this.onDoubleClick = null;
        this.onRightClick = null;
        this.onFrameRender = null;

        // Performance
        this.cullingMargin = 160;
        this.lastFrameTime = 0;
        this.isDragging = false;
        this.renderScheduled = false;
        this._bgRenderTimer = null;
        this._hoverScheduled = false;
        this._pendingHover = null;

        this.setupHighDPI();

        this.resizeTimeout = null;
        if (typeof ResizeObserver !== 'undefined') {
            this.resizeObserver = new ResizeObserver(() => {
                if (this.resizeTimeout) clearTimeout(this.resizeTimeout);
                this.resizeTimeout = setTimeout(() => this.handleResize(), 60);
            });
            this.resizeObserver.observe(this.canvas);
        } else {
            window.addEventListener('resize', () => {
                if (this.resizeTimeout) clearTimeout(this.resizeTimeout);
                this.resizeTimeout = setTimeout(() => this.handleResize(), 100);
            });
        }
    }

    setupHighDPI() {
        // Cap DPR at 1.5 to cut fill-rate by ~44% on 4K/HiDPI screens while staying crisp
        const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
        const rect = this.canvas.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;

        const targetW = Math.round(rect.width * dpr);
        const targetH = Math.round(rect.height * dpr);
        if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
            this.canvas.width = targetW;
            this.canvas.height = targetH;
        }

        this.ctx.setTransform(1, 0, 0, 1, 0, 0);
        this.ctx.scale(dpr, dpr);
        this.displayWidth = rect.width;
        this.displayHeight = rect.height;
    }

    handleResize() {
        this.setupHighDPI();
        this.requestRender();
    }

    getTextureKey(item, index) {
        return item.path || item.thumbUrl || `item-${index}`;
    }

    setItems(items) {
        this.items = items || [];
        this.hoveredItem = null;
        this.highlightOriginIndex = null;
        this.highlightNeighborIndices = null;
        this._visibleEntries = [];
        this.maxCacheSize = Math.min(Math.max(1200, this.items.length + 200), 5000);

        this._itemIndexByKey.clear();
        for (let i = 0; i < this.items.length; i++) {
            this._itemIndexByKey.set(this.getTextureKey(this.items[i], i), i);
        }

        this._rebuildSpatialGrid();
        this._initWorldCache();
        this.requestRender();
    }

    _rebuildSpatialGrid() {
        this._spatialGrid.clear();
        if (this.is3D || this.items.length === 0) return;

        const cell = this._spatialCellSize;
        for (let i = 0; i < this.items.length; i++) {
            const item = this.items[i];
            const cx = Math.floor((item.x || 0) / cell);
            const cy = Math.floor((item.y || 0) / cell);
            const key = `${cx},${cy}`;
            let bucket = this._spatialGrid.get(key);
            if (!bucket) {
                bucket = [];
                this._spatialGrid.set(key, bucket);
            }
            bucket.push(i);
        }
    }

    // ============================================
    // BAKED 2D WORLD OVERVIEW CACHE (165 FPS ZOOMED OUT)
    // ============================================

    _initWorldCache() {
        this.worldCacheReady = false;
        this.worldCacheBounds = null;
        this._bakeCursor = 0;

        if (this.is3D || this.items.length < 120) return;

        let minX = Infinity, maxX = -Infinity;
        let minY = Infinity, maxY = -Infinity;
        for (let i = 0; i < this.items.length; i++) {
            const x = this.items[i].x || 0;
            const y = this.items[i].y || 0;
            if (x < minX) minX = x; if (x > maxX) maxX = x;
            if (y < minY) minY = y; if (y > maxY) maxY = y;
        }

        const pad = this.imageSize2D * 1.2;
        minX -= pad; maxX += pad;
        minY -= pad; maxY += pad;
        const worldW = Math.max(1, maxX - minX);
        const worldH = Math.max(1, maxY - minY);

        // Max 2560px offscreen overview bitmap (~25 MB max VRAM, crisp up to ~35-45% zoom)
        const MAX_DIM = 2560;
        const wcScale = Math.min(MAX_DIM / worldW, MAX_DIM / worldH, 0.55);
        const canvasW = Math.max(64, Math.ceil(worldW * wcScale));
        const canvasH = Math.max(64, Math.ceil(worldH * wcScale));

        this.worldCache.width = canvasW;
        this.worldCache.height = canvasH;
        const wctx = this.worldCacheCtx;
        wctx.fillStyle = '#050505';
        wctx.fillRect(0, 0, canvasW, canvasH);
        wctx.imageSmoothingEnabled = true;
        wctx.imageSmoothingQuality = 'medium';

        this.worldCacheBounds = {
            minX, minY, width: worldW, height: worldH,
            scale: wcScale, canvasW, canvasH
        };
        this.worldCacheReady = true;
        this._scheduleBakeChunk();
    }

    _scheduleBakeChunk() {
        if (this._bakeScheduled || !this.worldCacheReady) return;
        this._bakeScheduled = true;

        requestAnimationFrame(() => {
            this._bakeScheduled = false;
            if (!this.worldCacheReady || this.is3D) return;

            const CHUNK = 500;
            const end = Math.min(this.items.length, this._bakeCursor + CHUNK);
            for (let i = this._bakeCursor; i < end; i++) {
                this._stampItemToWorldCache(this.items[i], i, true);
            }
            this._bakeCursor = end;
            this.requestRender();

            if (this._bakeCursor < this.items.length) {
                this._scheduleBakeChunk();
            }
        });
    }

    _stampItemToWorldCache(item, index, allowQueueLoad = false) {
        if (!this.worldCacheReady || !this.worldCacheBounds) return;
        const b = this.worldCacheBounds;
        const wctx = this.worldCacheCtx;

        const cx = ((item.x || 0) - b.minX) * b.scale;
        const cy = ((item.y || 0) - b.minY) * b.scale;
        const size = this.imageSize2D * b.scale;
        if (size < 1) return;

        const key = this.getTextureKey(item, index);
        const slot = this.microAtlas.get(key);

        if (slot) {
            this._drawAtlasSlot(wctx, slot, cx, cy, size);
        } else {
            // Paint dominant color placeholder immediately so overview is instantly rich
            const half = size / 2;
            if (item.color && Array.isArray(item.color)) {
                wctx.fillStyle = `rgb(${Math.round(item.color[0] * 0.4)},${Math.round(item.color[1] * 0.4)},${Math.round(item.color[2] * 0.4)})`;
            } else {
                wctx.fillStyle = '#141414';
            }
            wctx.fillRect(cx - half, cy - half, size, size);

            if (allowQueueLoad && !this.pendingTextures.has(key) && !this.failedTextures.has(key)) {
                const url = this.getThumbnailUrl(item);
                if (url) this.queueTextureLoad(url, key);
            }
        }
    }

    _drawAtlasSlot(ctx, slot, cx, cy, size) {
        const ts = this.microAtlas.tileSize;
        const { page, sx, sy, iw, ih } = slot;

        if (this.cropMode === 'cover') {
            let csx = sx, csy = sy, csw = ts, csh = ts;
            if (iw > ih) {
                csw = ts * (ih / iw);
                csx = sx + (ts - csw) / 2;
            } else if (ih > iw) {
                csh = ts * (iw / ih);
                csy = sy + (ts - csh) / 2;
            }
            ctx.drawImage(page, csx, csy, csw, csh, cx - size / 2, cy - size / 2, size, size);
        } else {
            let dw = size, dh = size;
            if (iw > ih) dh = size * (ih / iw);
            else if (ih > iw) dw = size * (iw / ih);
            // Clear cell background before stamping contain shape if re-stamping over placeholder
            ctx.fillStyle = '#050505';
            ctx.fillRect(cx - size / 2 - 0.5, cy - size / 2 - 0.5, size + 1, size + 1);
            ctx.drawImage(page, sx, sy, ts, ts, cx - dw / 2, cy - dh / 2, dw, dh);
        }
    }

    // ============================================
    // PUBLIC SETTERS
    // ============================================

    setCamera(camera) {
        Object.assign(this.camera, camera);
        this.requestRender();
    }

    set3DMode(is3D) {
        this.is3D = is3D;
        this.hoveredItem = null;
        if (!is3D) {
            this._rebuildSpatialGrid();
            this._initWorldCache();
        } else {
            this.worldCacheReady = false;
        }
        this.requestRender();
    }

    setImageSize(size) {
        this.imageSize2D = size;
        this.imageSize3D = size;
        this._initWorldCache();
        this.requestRender();
    }

    setCropMode(mode) {
        if (this.cropMode === mode) return;
        this.cropMode = mode;
        this._initWorldCache();
        this.requestRender();
    }

    setZScale(zScale) {
        this.zScale = zScale;
        this.requestRender();
    }

    setFogIntensity(val) {
        this.fogIntensity = Math.max(0, Math.min(1, val));
        this.requestRender();
    }

    setDofIntensity(val) {
        this.dofIntensity = Math.max(0, Math.min(1, val));
        this.requestRender();
    }

    setFocalDepth(depth) {
        if (Number.isFinite(depth)) {
            this.focalDepth = Math.max(200, Math.min(8000, depth));
        }
    }

    setDiscoveryDim(val) {
        this.discoveryDim = Math.max(0, Math.min(0.95, val));
        this.requestRender();
    }

    setMarkers({ selectedPath, selectedPaths, favoritePaths, referencePath, vibeStartPath, vibeEndPath }) {
        if (selectedPath !== undefined) this.selectedPath = selectedPath;
        if (selectedPaths !== undefined) this.selectedPaths = selectedPaths instanceof Set ? selectedPaths : new Set(selectedPaths || []);
        if (favoritePaths !== undefined) this.favoritePaths = favoritePaths instanceof Set ? favoritePaths : new Set(favoritePaths || []);
        if (referencePath !== undefined) this.referencePath = referencePath;
        if (vibeStartPath !== undefined) this.vibeStartPath = vibeStartPath;
        if (vibeEndPath !== undefined) this.vibeEndPath = vibeEndPath;
        this.requestRender();
    }

    setMarqueeRect(rect) {
        this.marqueeRect = rect;
        this.requestRender();
    }

    setHighlightLinks(originIndex, neighbors) {
        this.highlightOriginIndex = originIndex;
        this.highlightNeighborIndices = neighbors;
        this.requestRender();
    }

    clearHighlightLinks() {
        this.highlightOriginIndex = null;
        this.highlightNeighborIndices = null;
    }

    setDiscoveryTrail(paths) {
        this.discoveryTrailPaths = Array.isArray(paths) ? paths : [];
        this.requestRender();
    }

    setDiscoveryFocus(filePath) {
        const next = filePath || null;
        if (next !== this.discoveryFocusPath) {
            this.discoveryFocusPath = next;
            if (next) {
                this._heroScale = 1.05; // Organic bloom into focus
                this._preloadFullResHero(next);
            }
        }
        this.requestRender();
    }

    _preloadFullResHero(filePath) {
        if (!filePath || !window.electronAPI || /\.(mp4|webm)$/i.test(filePath)) return;
        if (this.heroCache.has(filePath)) return;

        const img = new Image();
        img.decoding = 'async';
        img.onload = () => {
            if (this.heroCache.size >= 6) {
                const oldest = this.heroCache.keys().next().value;
                this.heroCache.delete(oldest);
            }
            this.heroCache.set(filePath, img);
            this.requestRender();
        };
        img.src = `vv-file://media?p=${encodeURIComponent(filePath)}`;
    }

    // ============================================
    // TEXTURE STREAMING & ATLAS INGESTION
    // ============================================

    getThumbnailUrl(item) {
        if (item.thumbnailData) return item.thumbnailData;
        if (item.path && window.electronAPI) {
            return `vv-thumb://image?p=${encodeURIComponent(item.path)}`;
        }
        return item.thumbUrl || item.url || null;
    }

    queueTextureLoad(url, key) {
        if (this.textureCache.has(key) || this.pendingTextures.has(key) || this.failedTextures.has(key)) {
            return;
        }
        this.pendingTextures.add(key);
        this.loadQueue.push({ url, key });
        this._drainLoadQueue();
    }

    _requestBackgroundRender() {
        // Throttle passive streaming redraws to ~25Hz so panning/hover stays silky 120+ FPS
        if (this._bgRenderTimer || this.renderScheduled) return;
        this._bgRenderTimer = setTimeout(() => {
            this._bgRenderTimer = null;
            this.requestRender();
        }, 40);
    }

    _drainLoadQueue() {
        while (this.activeLoads < this.maxConcurrentLoads && this.loadQueue.length > 0) {
            const { url, key } = this.loadQueue.pop();
            this.activeLoads++;

            const img = new Image();
            img.decoding = 'async';

            img.onload = () => {
                // Ingest into 64px MicroAtlas for ultra-fast zoomed-out & 3D rendering
                this.microAtlas.add(key, img);

                // Keep crisp 256px texture in bounded LRU cache for zoomed-in detail
                if (this.textureCache.size >= this.maxCacheSize) {
                    const oldestKey = this.textureCache.keys().next().value;
                    this.textureCache.delete(oldestKey);
                }
                this.textureCache.set(key, img);
                this.pendingTextures.delete(key);
                this.activeLoads--;

                // Stamp single tile directly into baked 2D world cache (0.03ms, zero rebuild!)
                const idx = this._itemIndexByKey.get(key);
                if (idx !== undefined && this.worldCacheReady && !this.is3D) {
                    this._stampItemToWorldCache(this.items[idx], idx, false);
                }

                this._requestBackgroundRender();
                this._drainLoadQueue();
            };

            img.onerror = () => {
                this.pendingTextures.delete(key);
                this.failedTextures.add(key);
                this.activeLoads--;
                this._requestBackgroundRender();
                this._drainLoadQueue();
            };

            img.src = url;
        }
    }

    // ============================================
    // 3D PROJECTION & RENDER LOOP
    // ============================================

    project3D(x, y, z) {
        const zs = z * this.zScale;
        const radX = (this.camera.rotX * Math.PI) / 180;
        const radY = (this.camera.rotY * Math.PI) / 180;
        const cosX = Math.cos(radX);
        const sinX = Math.sin(radX);
        const cosY = Math.cos(radY);
        const sinY = Math.sin(radY);

        const x1 = x * cosY - zs * sinY;
        const z1 = x * sinY + zs * cosY;
        const y1 = y * cosX - z1 * sinX;
        const z2 = y * sinX + z1 * cosX;

        const depth = z2 + this.camera.z;
        if (depth < 160 || depth > 12000) return null;

        const fov = 1100;
        const pScale = fov / depth;
        const screenX = x1 * pScale + this.displayWidth / 2 + this.camera.x;
        const screenY = y1 * pScale + this.displayHeight / 2 + this.camera.y;

        return { x: screenX, y: screenY, depth, scale: pScale };
    }

    requestRender() {
        if (this.renderScheduled) return;
        this.renderScheduled = true;

        requestAnimationFrame(() => {
            this.renderScheduled = false;
            this.render();
        });
    }

    render() {
        if (!this.displayWidth || !this.displayHeight) return;

        // Advance organic animation curves (frame-rate independent exponential damping)
        const now = performance.now();
        const dt = Math.min(0.05, Math.max(0.001, (now - this._animLastNow) / 1000));
        this._animLastNow = now;
        let keepAnimating = false;

        const dimTarget = this.discoveryFocusPath ? 1 : 0;
        const dimDiff = dimTarget - this._dimBlend;
        if (Math.abs(dimDiff) > 0.004) {
            this._dimBlend += dimDiff * (1 - Math.exp(-dt * 5.5));
            keepAnimating = true;
        } else {
            this._dimBlend = dimTarget;
        }

        const heroTarget = this.discoveryFocusPath ? 1.72 : 1.0;
        const heroDiff = heroTarget - this._heroScale;
        if (Math.abs(heroDiff) > 0.004) {
            this._heroScale += heroDiff * (1 - Math.exp(-dt * 6.0));
            keepAnimating = true;
        } else {
            this._heroScale = heroTarget;
        }

        if (this.hoveredItem !== this._lastHoverIdx) {
            this._lastHoverIdx = this.hoveredItem;
            this._hoverScale = 1.06;
        }
        const hoverTarget = this.hoveredItem !== null ? (this.is3D ? 1.68 : 1.75) : 1.0;
        const hoverDiff = hoverTarget - this._hoverScale;
        if (this.hoveredItem !== null && Math.abs(hoverDiff) > 0.004) {
            this._hoverScale += hoverDiff * (1 - Math.exp(-dt * 11.0));
            keepAnimating = true;
        } else {
            this._hoverScale = hoverTarget;
        }

        const ctx = this.ctx;
        ctx.fillStyle = '#050505';
        ctx.fillRect(0, 0, this.displayWidth, this.displayHeight);

        this.drawGrid();

        if (!this.is3D) {
            this._render2D(ctx);
        } else {
            this._render3D(ctx);
        }

        // Marquee selection box overlay
        if (this.marqueeRect) {
            const { x1, y1, x2, y2 } = this.marqueeRect;
            const rx = Math.min(x1, x2);
            const ry = Math.min(y1, y2);
            const rw = Math.abs(x2 - x1);
            const rh = Math.abs(y2 - y1);
            ctx.save();
            ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
            ctx.fillRect(rx, ry, rw, rh);
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.88)';
            ctx.lineWidth = 1;
            ctx.setLineDash([4, 3]);
            ctx.strokeRect(rx + 0.5, ry + 0.5, rw, rh);
            ctx.restore();
        }

        if (this.onFrameRender) {
            this.onFrameRender(this._visibleEntries.length || this.items.length, now - this.lastFrameTime);
        }
        this.lastFrameTime = now;

        if (keepAnimating) {
            this.requestRender();
        }
    }

    _render2D(ctx) {
        const cam = this.camera;
        const tileScreenPx = this.imageSize2D * cam.scale;
        const hasHighlight = this.highlightOriginIndex !== null &&
                             this.highlightNeighborIndices &&
                             this.highlightNeighborIndices.length > 0;

        // FAST PATH: Blit baked 2D World Overview in ONE single drawImage call!
        if (
            this.worldCacheReady &&
            this.worldCacheBounds &&
            tileScreenPx <= Math.max(this.imageSize2D * this.worldCacheBounds.scale * 1.6, 44)
        ) {
            const b = this.worldCacheBounds;
            const dx = b.minX * cam.scale + cam.x;
            const dy = b.minY * cam.scale + cam.y;
            const dw = b.width * cam.scale;
            const dh = b.height * cam.scale;

            ctx.imageSmoothingEnabled = tileScreenPx >= 10;
            const effectiveDim = this._dimBlend * this.discoveryDim;
            const discoveryBgAlpha = (!hasHighlight && effectiveDim > 0.005)
                ? Math.max(0.05, 1 - effectiveDim)
                : 1;
            const dofPx = (this.dofIntensity > 0 && this._dimBlend > 0.02 && !hasHighlight)
                ? (this.dofIntensity * this._dimBlend * 6.5)
                : 0;

            ctx.save();
            ctx.globalAlpha = hasHighlight ? 0.14 : discoveryBgAlpha;
            if (dofPx >= 0.4) ctx.filter = `blur(${dofPx.toFixed(1)}px)`;
            ctx.drawImage(this.worldCache, 0, 0, b.canvasW, b.canvasH, dx, dy, dw, dh);
            ctx.restore();

            // Draw only active overlays (highlights, selections, favorites, markers, hover)
            if (hasHighlight) {
                this._draw2DHighlightOverlay(ctx, cam, tileScreenPx);
            }
            if (this.discoveryTrailPaths.length > 1) {
                this._drawDiscoveryTrail2D(ctx, cam);
            }
            this._draw2DOverlayMarkers(ctx, cam, tileScreenPx);

            if (this.discoveryFocusPath) {
                const fIdx = this._itemIndexByKey.get(this.discoveryFocusPath);
                if (fIdx !== undefined && fIdx !== this.hoveredItem) {
                    const item = this.items[fIdx];
                    this.drawEntry({
                        item,
                        index: fIdx,
                        screenX: (item.x || 0) * cam.scale + cam.x,
                        screenY: (item.y || 0) * cam.scale + cam.y,
                        size: tileScreenPx,
                        depth: 0
                    }, false, true);
                }
            }

            if (this.hoveredItem !== null && this.items[this.hoveredItem]) {
                const item = this.items[this.hoveredItem];
                this.drawEntry({
                    item,
                    index: this.hoveredItem,
                    screenX: (item.x || 0) * cam.scale + cam.x,
                    screenY: (item.y || 0) * cam.scale + cam.y,
                    size: tileScreenPx,
                    depth: 0
                }, true);
            }
            return;
        }

        // DIRECT CRISP PATH (zoomed in — spatial hash queries ONLY visible cells!)
        const visible = this._queryVisible2D(cam, tileScreenPx);
        this._visibleEntries = visible;

        ctx.imageSmoothingEnabled = tileScreenPx >= 18;

        let hoveredEntry = null;
        let discoveryHeroEntry = null;
        for (let i = 0; i < visible.length; i++) {
            const entry = visible[i];
            if (entry.index === this.hoveredItem) {
                hoveredEntry = entry;
                continue;
            }
            if (this.discoveryFocusPath && entry.item.path === this.discoveryFocusPath) {
                discoveryHeroEntry = entry;
                continue;
            }
            this.drawEntry(entry, false);
        }

        if (hasHighlight) {
            this._drawHighlightLinks2D(ctx, cam);
        }

        if (this.discoveryTrailPaths.length > 1) {
            this._drawDiscoveryTrail2D(ctx, cam);
        }

        if (discoveryHeroEntry) {
            this.drawEntry(discoveryHeroEntry, false, true);
        }

        if (hoveredEntry) {
            this.drawEntry(hoveredEntry, true);
        }
    }

    _queryVisible2D(cam, size) {
        const margin = this.cullingMargin;
        const half = size / 2;
        const worldMinX = (-margin - half - cam.x) / cam.scale;
        const worldMaxX = (this.displayWidth + margin + half - cam.x) / cam.scale;
        const worldMinY = (-margin - half - cam.y) / cam.scale;
        const worldMaxY = (this.displayHeight + margin + half - cam.y) / cam.scale;

        const cell = this._spatialCellSize;
        const minCX = Math.floor(worldMinX / cell);
        const maxCX = Math.floor(worldMaxX / cell);
        const minCY = Math.floor(worldMinY / cell);
        const maxCY = Math.floor(worldMaxY / cell);

        const visible = [];
        for (let cy = minCY; cy <= maxCY; cy++) {
            for (let cx = minCX; cx <= maxCX; cx++) {
                const bucket = this._spatialGrid.get(`${cx},${cy}`);
                if (!bucket) continue;
                for (let k = 0; k < bucket.length; k++) {
                    const idx = bucket[k];
                    const item = this.items[idx];
                    const x = item.x || 0;
                    const y = item.y || 0;
                    if (x < worldMinX || x > worldMaxX || y < worldMinY || y > worldMaxY) continue;
                    visible.push({
                        item,
                        index: idx,
                        screenX: x * cam.scale + cam.x,
                        screenY: y * cam.scale + cam.y,
                        size,
                        depth: 0
                    });
                }
            }
        }
        return visible;
    }

    _drawHighlightLinks2D(ctx, cam) {
        const originItem = this.items[this.highlightOriginIndex];
        if (!originItem) return;
        const ox = (originItem.x || 0) * cam.scale + cam.x;
        const oy = (originItem.y || 0) * cam.scale + cam.y;

        ctx.save();
        ctx.lineWidth = 1;
        for (const neighbor of this.highlightNeighborIndices) {
            if (neighbor.idx === this.highlightOriginIndex) continue;
            const target = this.items[neighbor.idx];
            if (!target) continue;
            const tx = (target.x || 0) * cam.scale + cam.x;
            const ty = (target.y || 0) * cam.scale + cam.y;
            const alpha = Math.max(0.12, Math.min(0.45, neighbor.sim * 0.55));
            ctx.strokeStyle = `rgba(255, 255, 255, ${alpha.toFixed(2)})`;
            ctx.beginPath();
            ctx.moveTo(ox, oy);
            ctx.lineTo(tx, ty);
            ctx.stroke();
        }
        ctx.restore();
    }

    _draw2DHighlightOverlay(ctx, cam, size) {
        this._drawHighlightLinks2D(ctx, cam);
        for (const neighbor of this.highlightNeighborIndices) {
            if (neighbor.idx === this.hoveredItem) continue;
            const item = this.items[neighbor.idx];
            if (!item) continue;
            this.drawEntry({
                item,
                index: neighbor.idx,
                screenX: (item.x || 0) * cam.scale + cam.x,
                screenY: (item.y || 0) * cam.scale + cam.y,
                size,
                depth: 0
            }, false);
        }
    }

    _draw2DOverlayMarkers(ctx, cam, size) {
        const drawPathFrame = (filePath, tagLabel) => {
            if (!filePath) return;
            const idx = this._itemIndexByKey.get(filePath);
            if (idx === undefined) return;
            const item = this.items[idx];
            const sx = (item.x || 0) * cam.scale + cam.x;
            const sy = (item.y || 0) * cam.scale + cam.y;
            const half = Math.max(size / 2, 4);
            if (tagLabel) {
                this.drawCornerTag(sx - half, sy - half, half * 2, half * 2, tagLabel, '#ffffff', '#000000');
            } else {
                ctx.strokeStyle = '#ffffff';
                ctx.lineWidth = 2;
                ctx.strokeRect(sx - half - 1, sy - half - 1, half * 2 + 2, half * 2 + 2);
            }
        };

        if (this.selectedPath) drawPathFrame(this.selectedPath, null);
        if (this.selectedPaths && this.selectedPaths.size > 0) {
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = 1.5;
            this.selectedPaths.forEach(p => {
                const idx = this._itemIndexByKey.get(p);
                if (idx === undefined) return;
                const item = this.items[idx];
                const sx = (item.x || 0) * cam.scale + cam.x;
                const sy = (item.y || 0) * cam.scale + cam.y;
                const half = Math.max(size / 2, 3);
                ctx.strokeRect(sx - half - 1, sy - half - 1, half * 2 + 2, half * 2 + 2);
            });
        }
        if (this.referencePath) drawPathFrame(this.referencePath, 'REF');
        if (this.vibeStartPath) drawPathFrame(this.vibeStartPath, 'A');
        if (this.vibeEndPath) drawPathFrame(this.vibeEndPath, 'B');
    }

    _render3D(ctx) {
        const visible = [];
        const margin = this.cullingMargin;
        const dw = this.displayWidth;
        const dh = this.displayHeight;
        const minSize = this.items.length > 2000 ? 4.5 : 2.5;

        for (let i = 0; i < this.items.length; i++) {
            const item = this.items[i];
            const proj = this.project3D(item.x3 || 0, item.y3 || 0, item.z3 || 0);
            if (!proj) continue;

            const size = this.imageSize3D * proj.scale;
            if (size < minSize) continue;
            if (
                proj.x + size < -margin ||
                proj.x - size > dw + margin ||
                proj.y + size < -margin ||
                proj.y - size > dh + margin
            ) {
                continue;
            }

            visible.push({
                item,
                index: i,
                screenX: proj.x,
                screenY: proj.y,
                size,
                depth: proj.depth
            });
        }

        visible.sort((a, b) => b.depth - a.depth);
        this._visibleEntries = visible;

        let entryByIndex = null;
        if (this.highlightOriginIndex !== null && this.highlightNeighborIndices && this.highlightNeighborIndices.length > 0) {
            entryByIndex = new Map();
            for (let i = 0; i < visible.length; i++) {
                entryByIndex.set(visible[i].index, visible[i]);
            }
        }

        // Track 3D focal plane depth dynamically on focused Discovery hero (or smooth camera default)
        if (this.discoveryFocusPath) {
            const fIdx = this._itemIndexByKey.get(this.discoveryFocusPath);
            if (fIdx !== undefined) {
                const fItem = this.items[fIdx];
                const fProj = this.project3D(fItem.x3 || 0, fItem.y3 || 0, fItem.z3 || 0);
                if (fProj) this.focalDepth = fProj.depth;
            }
        } else {
            this.focalDepth = Math.max(400, this.camera.z * 0.85);
        }

        ctx.imageSmoothingEnabled = this.dofIntensity > 0 || !this.isDragging;

        let hoveredEntry = null;
        let discoveryHeroEntry = null;
        for (let i = 0; i < visible.length; i++) {
            const entry = visible[i];
            if (entry.index === this.hoveredItem) {
                hoveredEntry = entry;
                continue;
            }
            if (this.discoveryFocusPath && entry.item.path === this.discoveryFocusPath) {
                discoveryHeroEntry = entry;
                continue;
            }
            this.drawEntry(entry, false);
        }

        if (entryByIndex) {
            const origin = entryByIndex.get(this.highlightOriginIndex);
            if (origin) {
                ctx.save();
                ctx.lineWidth = 1;
                for (const neighbor of this.highlightNeighborIndices) {
                    if (neighbor.idx === this.highlightOriginIndex) continue;
                    const target = entryByIndex.get(neighbor.idx);
                    if (!target) continue;
                    const alpha = Math.max(0.1, Math.min(0.45, neighbor.sim * 0.55));
                    ctx.strokeStyle = `rgba(255, 255, 255, ${alpha.toFixed(2)})`;
                    ctx.beginPath();
                    ctx.moveTo(origin.screenX, origin.screenY);
                    ctx.lineTo(target.screenX, target.screenY);
                    ctx.stroke();
                }
                ctx.restore();
            }
        }

        if (this.discoveryTrailPaths.length > 1) {
            this._drawDiscoveryTrail3D(ctx);
        }

        if (discoveryHeroEntry) {
            ctx.imageSmoothingEnabled = true;
            this.drawEntry(discoveryHeroEntry, false, true);
        }

        if (hoveredEntry) {
            ctx.imageSmoothingEnabled = true;
            this.drawEntry(hoveredEntry, true);
        }
    }

    _drawDiscoveryTrail2D(ctx, cam) {
        const pts = [];
        for (let i = 0; i < this.discoveryTrailPaths.length; i++) {
            const idx = this._itemIndexByKey.get(this.discoveryTrailPaths[i]);
            if (idx === undefined) continue;
            const item = this.items[idx];
            pts.push({
                x: (item.x || 0) * cam.scale + cam.x,
                y: (item.y || 0) * cam.scale + cam.y
            });
        }
        this._strokeTrailPoints(ctx, pts);
    }

    _drawDiscoveryTrail3D(ctx) {
        const pts = [];
        for (let i = 0; i < this.discoveryTrailPaths.length; i++) {
            const idx = this._itemIndexByKey.get(this.discoveryTrailPaths[i]);
            if (idx === undefined) continue;
            const item = this.items[idx];
            const proj = this.project3D(item.x3 || 0, item.y3 || 0, item.z3 || 0);
            if (!proj) continue;
            pts.push({ x: proj.x, y: proj.y });
        }
        this._strokeTrailPoints(ctx, pts);
    }

    _strokeTrailPoints(ctx, pts) {
        if (pts.length < 2) return;
        ctx.save();
        ctx.lineWidth = 1.25;
        for (let i = 1; i < pts.length; i++) {
            const t = i / (pts.length - 1);
            ctx.strokeStyle = `rgba(255, 255, 255, ${(0.08 + t * 0.42).toFixed(2)})`;
            ctx.beginPath();
            ctx.moveTo(pts[i - 1].x, pts[i - 1].y);
            ctx.lineTo(pts[i].x, pts[i].y);
            ctx.stroke();
        }
        for (let i = 0; i < pts.length; i++) {
            const t = i / (pts.length - 1);
            ctx.fillStyle = `rgba(255, 255, 255, ${(0.18 + t * 0.72).toFixed(2)})`;
            ctx.beginPath();
            ctx.arc(pts[i].x, pts[i].y, i === pts.length - 1 ? 3 : 2, 0, Math.PI * 2);
            ctx.fill();
        }
        ctx.restore();
    }

    drawGrid() {
        if (this.is3D) return;
        const gridSize = this.gridDotSize * this.camera.scale;
        if (gridSize < 14) return;

        const tileSize = Math.max(4, Math.round(gridSize));
        if (!this._gridPattern || this._gridTileSize !== tileSize) {
            const tile = document.createElement('canvas');
            tile.width = tileSize;
            tile.height = tileSize;
            const tctx = tile.getContext('2d');
            tctx.fillStyle = '#202020';
            tctx.fillRect(0, 0, 1, 1);
            this._gridTileSize = tileSize;
            this._gridPattern = this.ctx.createPattern(tile, 'repeat');
        }

        if (!this._gridPattern) return;
        const offX = ((this.camera.x % tileSize) + tileSize) % tileSize;
        const offY = ((this.camera.y % tileSize) + tileSize) % tileSize;
        this.ctx.save();
        this.ctx.translate(offX, offY);
        this.ctx.fillStyle = this._gridPattern;
        this.ctx.fillRect(-offX, -offY, this.displayWidth + tileSize, this.displayHeight + tileSize);
        this.ctx.restore();
    }

    drawEntry(entry, isHovered, isDiscoveryHero = false) {
        const ctx = this.ctx;
        const { item, index, screenX, screenY, depth } = entry;
        let size = entry.size;

        let opacity = 1;
        if (item._renderOpacity !== undefined) opacity = item._renderOpacity;

        // Smoothly dim non-focused images during Discovery Mode so the active hero pops cleanly
        const effectiveDim = this._dimBlend * this.discoveryDim;
        if (effectiveDim > 0.005 && !isDiscoveryHero && !isHovered) {
            const baseBgAlpha = Math.max(0.05, 1 - effectiveDim);
            const inTrail = this.discoveryTrailPaths.length > 0 && this.discoveryTrailPaths.includes(item.path);
            const dimAlpha = inTrail ? Math.min(0.65, baseBgAlpha * 1.85 + 0.08) : baseBgAlpha;
            opacity = Math.min(opacity, dimAlpha);
        }

        // Adjustable 3D atmospheric depth fog
        if (this.is3D && !isHovered && !isDiscoveryHero) {
            if (this.fogIntensity > 0) {
                const fogStart = 1800 - this.fogIntensity * 1250;
                if (depth > fogStart) {
                    const fogRange = 6200 - this.fogIntensity * 4300;
                    const minAlpha = Math.max(0.02, 0.32 - this.fogIntensity * 0.3);
                    const factor = Math.exp(-((depth - fogStart) / Math.max(400, fogRange)) * (1.1 + this.fogIntensity * 2.4));
                    opacity *= Math.max(minAlpha, factor);
                }
            }
            if (depth < 380) opacity *= Math.max(0.15, (depth - 160) / 220);
        }

        if (isHovered) {
            size = Math.max(size * this._hoverScale, 56);
            opacity = 1;
        } else if (isDiscoveryHero) {
            size = Math.max(size * this._heroScale, 140);
            opacity = 1;
        }

        // Compute zero-cost pre-blurred Depth of Field tier (0 = sharp, 1 = soft blur, 2 = deep bokeh)
        let dofTier = 0;
        if (this.dofIntensity > 0 && !isHovered && !isDiscoveryHero) {
            if (this.is3D) {
                const distFromFocus = Math.abs(depth - this.focalDepth);
                const coc = (distFromFocus / Math.max(220, 1450 - this.dofIntensity * 950)) * this.dofIntensity;
                if (coc >= 0.58) dofTier = 2;
                else if (coc >= 0.22) dofTier = 1;
            } else if (this._dimBlend > 0.05) {
                const effDof = this.dofIntensity * this._dimBlend;
                if (effDof >= 0.5) dofTier = 2;
                else if (effDof >= 0.16) dofTier = 1;
            }
        }

        const textureKey = this.getTextureKey(item, index);
        const ext = item.path ? item.path.toLowerCase() : '';
        const isVideoFile = ext.endsWith('.mp4') || ext.endsWith('.webm');
        const isGifFile = ext.endsWith('.gif');

        let drawW = size;
        let drawH = size;

        // Use full-res hero cache for large Discovery focus; pre-blurred atlas for DOF; 64px atlas for small tiles
        const fullResHero = isDiscoveryHero && item.path ? this.heroCache.get(item.path) : null;
        const useAtlas = !fullResHero && this.microAtlas.has(textureKey) && (dofTier > 0 || (!isHovered && !isDiscoveryHero && size <= 76));
        const texture = fullResHero || (useAtlas ? null : this.textureCache.get(textureKey));
        const slot = useAtlas ? this.microAtlas.get(textureKey) : null;

        if (slot) {
            const { iw, ih } = slot;
            if (this.cropMode === 'contain') {
                if (iw > ih) drawH = size * (ih / iw);
                else if (ih > iw) drawW = size * (iw / ih);
            }
            if (opacity !== 1) ctx.globalAlpha = opacity;

            // Pick crisp, soft-blur, or creamy bokeh atlas tier
            let srcCanvas = slot.page;
            let srcX = slot.sx, srcY = slot.sy, ts = this.microAtlas.tileSize;
            if (dofTier === 2) {
                srcCanvas = slot.bokehPage; srcX = slot.bsx; srcY = slot.bsy; ts = this.microAtlas.bokehTileSize;
            } else if (dofTier === 1) {
                srcCanvas = slot.softPage; srcX = slot.ssx; srcY = slot.ssy; ts = this.microAtlas.softTileSize;
            }

            if (dofTier > 0) ctx.imageSmoothingEnabled = true;

            const left = screenX - drawW / 2;
            const top = screenY - drawH / 2;
            if (this.cropMode === 'cover') {
                let csx = srcX, csy = srcY, csw = ts, csh = ts;
                if (iw > ih) { csw = ts * (ih / iw); csx = srcX + (ts - csw) / 2; }
                else if (ih > iw) { csh = ts * (iw / ih); csy = srcY + (ts - csh) / 2; }
                ctx.drawImage(srcCanvas, csx, csy, csw, csh, left, top, drawW, drawH);
            } else {
                ctx.drawImage(srcCanvas, srcX, srcY, ts, ts, left, top, drawW, drawH);
            }

            if ((isVideoFile || isGifFile) && size >= 28 && dofTier === 0) {
                this.drawMediaBadge(left, top, drawW, drawH, isVideoFile ? 'VID' : 'GIF', opacity);
            }
        } else if (texture) {
            // Only touch LRU when cache is near full to avoid thousands of Map mutations per frame
            if (this.textureCache.size >= this.maxCacheSize * 0.9) {
                this.textureCache.delete(textureKey);
                this.textureCache.set(textureKey, texture);
            }

            const iw = texture.naturalWidth || texture.width || 1;
            const ih = texture.naturalHeight || texture.height || 1;

            if (this.cropMode === 'contain') {
                if (iw > ih) drawH = size * (ih / iw);
                else if (ih > iw) drawW = size * (iw / ih);
            }

            if (opacity !== 1) ctx.globalAlpha = opacity;

            if (isHovered || isDiscoveryHero) {
                ctx.save();
                ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
                ctx.shadowBlur = isDiscoveryHero ? 28 : 20;
                ctx.shadowOffsetY = isDiscoveryHero ? 10 : 6;
            }

            const left = screenX - drawW / 2;
            const top = screenY - drawH / 2;

            if (this.cropMode === 'cover' && iw !== ih) {
                const minSide = Math.min(iw, ih);
                const sx = (iw - minSide) / 2;
                const sy = (ih - minSide) / 2;
                ctx.drawImage(texture, sx, sy, minSide, minSide, left, top, drawW, drawH);
            } else {
                ctx.drawImage(texture, left, top, drawW, drawH);
            }

            if (isHovered || isDiscoveryHero) ctx.restore();

            if ((isVideoFile || isGifFile) && size >= 28) {
                this.drawMediaBadge(left, top, drawW, drawH, isVideoFile ? 'VID' : 'GIF', opacity);
            }
        } else {
            const left = screenX - size / 2;
            const top = screenY - size / 2;
            if (opacity !== 1) ctx.globalAlpha = opacity;

            if (item.color && Array.isArray(item.color)) {
                ctx.fillStyle = `rgb(${Math.round(item.color[0] * 0.35)},${Math.round(item.color[1] * 0.35)},${Math.round(item.color[2] * 0.35)})`;
            } else {
                ctx.fillStyle = '#141414';
            }
            ctx.fillRect(left, top, size, size);

            if (isVideoFile && this.failedTextures.has(textureKey)) {
                ctx.strokeStyle = '#333333';
                ctx.lineWidth = 1;
                ctx.strokeRect(left + 0.5, top + 0.5, size - 1, size - 1);
                ctx.fillStyle = 'rgba(255, 255, 255, 0.75)';
                const p = size * 0.18;
                ctx.beginPath();
                ctx.moveTo(screenX - p * 0.4, screenY - p);
                ctx.lineTo(screenX - p * 0.4, screenY + p);
                ctx.lineTo(screenX + p * 0.9, screenY);
                ctx.closePath();
                ctx.fill();
            } else {
                const url = this.getThumbnailUrl(item);
                if (url) this.queueTextureLoad(url, textureKey);
            }
        }

        // State frames & badges
        const left = screenX - drawW / 2;
        const top = screenY - drawH / 2;
        ctx.globalAlpha = 1;

        const isSelected = (this.selectedPath && item.path === this.selectedPath) ||
                           (this.selectedPaths && this.selectedPaths.has(item.path));
        const isFavorite = this.favoritePaths && this.favoritePaths.has(item.path);
        const isRef = this.referencePath && item.path === this.referencePath;
        const isVibeA = this.vibeStartPath && item.path === this.vibeStartPath;
        const isVibeB = this.vibeEndPath && item.path === this.vibeEndPath;

        if (isHovered || isSelected) {
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = isSelected ? 2 : 1;
            ctx.strokeRect(left - 1, top - 1, drawW + 2, drawH + 2);
        }

        if (isFavorite && size >= 24) {
            this.drawFavoriteStar(left + drawW - 14, top + 3);
        }

        if (item._queryScore !== undefined && size >= 34) {
            this.drawMediaBadge(left, top + drawH - 15 - (isVideoFile || isGifFile ? 14 : 0), drawW, 15, `${Math.round(item._queryScore * 100)}%`, 0.9);
        }

        if (isRef && size >= 18) {
            this.drawCornerTag(left, top, drawW, drawH, 'REF', '#ffffff', '#000000');
        } else if (isVibeA && size >= 18) {
            this.drawCornerTag(left, top, drawW, drawH, 'A', '#ffffff', '#000000');
        } else if (isVibeB && size >= 18) {
            this.drawCornerTag(left, top, drawW, drawH, 'B', '#ffffff', '#000000');
        }
    }

    drawFavoriteStar(x, y) {
        const ctx = this.ctx;
        ctx.save();
        ctx.fillStyle = 'rgba(0, 0, 0, 0.72)';
        ctx.fillRect(x - 1, y - 1, 13, 13);
        ctx.fillStyle = '#ffffff';
        ctx.font = '700 10px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('★', x + 5.5, y + 6);
        ctx.restore();
    }

    drawMediaBadge(left, top, w, h, label, opacity) {
        const ctx = this.ctx;
        ctx.save();
        ctx.globalAlpha = opacity * 0.85;
        const badgeH = 12;
        const badgeW = 24;
        const bx = left + w - badgeW - 3;
        const by = top + h - badgeH - 3;

        ctx.fillStyle = 'rgba(0, 0, 0, 0.78)';
        ctx.fillRect(bx, by, badgeW, badgeH);
        ctx.fillStyle = '#ffffff';
        ctx.font = '700 8px "Roboto Mono", monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, bx + badgeW / 2, by + badgeH / 2 + 0.5);
        ctx.restore();
    }

    drawCornerTag(left, top, w, h, label, bg, fg) {
        const ctx = this.ctx;
        ctx.save();
        ctx.strokeStyle = bg;
        ctx.lineWidth = 2;
        ctx.strokeRect(left - 2, top - 2, w + 4, h + 4);

        const tagW = Math.max(18, label.length * 7 + 8);
        const tagH = 14;
        ctx.fillStyle = bg;
        ctx.fillRect(left - 2, top - tagH - 2, tagW, tagH);
        ctx.fillStyle = fg;
        ctx.font = '700 9px "Roboto Mono", monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, left - 2 + tagW / 2, top - tagH / 2 - 1.5);
        ctx.restore();
    }

    // ============================================
    // O(1) SPATIAL HIT-TESTING & MARQUEE QUERIES
    // ============================================

    getItemAtPosition(screenX, screenY) {
        if (!this.is3D && this._spatialGrid.size > 0) {
            const cam = this.camera;
            const worldX = (screenX - cam.x) / cam.scale;
            const worldY = (screenY - cam.y) / cam.scale;
            const halfWorld = Math.max(this.imageSize2D / 2, 6 / cam.scale);
            const cell = this._spatialCellSize;
            const minCX = Math.floor((worldX - halfWorld) / cell);
            const maxCX = Math.floor((worldX + halfWorld) / cell);
            const minCY = Math.floor((worldY - halfWorld) / cell);
            const maxCY = Math.floor((worldY + halfWorld) / cell);

            let best = null;
            let bestDistSq = Infinity;
            for (let cy = minCY; cy <= maxCY; cy++) {
                for (let cx = minCX; cx <= maxCX; cx++) {
                    const bucket = this._spatialGrid.get(`${cx},${cy}`);
                    if (!bucket) continue;
                    for (let k = bucket.length - 1; k >= 0; k--) {
                        const idx = bucket[k];
                        const item = this.items[idx];
                        const dx = worldX - (item.x || 0);
                        const dy = worldY - (item.y || 0);
                        if (Math.abs(dx) <= halfWorld && Math.abs(dy) <= halfWorld) {
                            const dSq = dx * dx + dy * dy;
                            if (dSq < bestDistSq) {
                                bestDistSq = dSq;
                                best = { item, index: idx };
                            }
                        }
                    }
                }
            }
            return best;
        }

        // 3D fallback: front-to-back over projected visible entries
        const list = this._visibleEntries;
        for (let i = list.length - 1; i >= 0; i--) {
            const entry = list[i];
            const halfSize = entry.size / 2;
            if (
                screenX >= entry.screenX - halfSize &&
                screenX <= entry.screenX + halfSize &&
                screenY >= entry.screenY - halfSize &&
                screenY <= entry.screenY + halfSize
            ) {
                return { item: entry.item, index: entry.index };
            }
        }
        return null;
    }

    getItemsInRect(x1, y1, x2, y2) {
        const minX = Math.min(x1, x2);
        const maxX = Math.max(x1, x2);
        const minY = Math.min(y1, y2);
        const maxY = Math.max(y1, y2);
        const hits = [];

        if (!this.is3D && this._spatialGrid.size > 0) {
            const cam = this.camera;
            const halfWorld = this.imageSize2D / 2;
            const wMinX = (minX - cam.x) / cam.scale - halfWorld;
            const wMaxX = (maxX - cam.x) / cam.scale + halfWorld;
            const wMinY = (minY - cam.y) / cam.scale - halfWorld;
            const wMaxY = (maxY - cam.y) / cam.scale + halfWorld;

            const cell = this._spatialCellSize;
            const minCX = Math.floor(wMinX / cell);
            const maxCX = Math.floor(wMaxX / cell);
            const minCY = Math.floor(wMinY / cell);
            const maxCY = Math.floor(wMaxY / cell);

            for (let cy = minCY; cy <= maxCY; cy++) {
                for (let cx = minCX; cx <= maxCX; cx++) {
                    const bucket = this._spatialGrid.get(`${cx},${cy}`);
                    if (!bucket) continue;
                    for (let k = 0; k < bucket.length; k++) {
                        const item = this.items[bucket[k]];
                        const ix = item.x || 0;
                        const iy = item.y || 0;
                        if (ix >= wMinX && ix <= wMaxX && iy >= wMinY && iy <= wMaxY) {
                            hits.push(item);
                        }
                    }
                }
            }
            return hits;
        }

        for (let i = 0; i < this._visibleEntries.length; i++) {
            const entry = this._visibleEntries[i];
            const half = entry.size / 2;
            if (
                entry.screenX + half >= minX &&
                entry.screenX - half <= maxX &&
                entry.screenY + half >= minY &&
                entry.screenY - half <= maxY
            ) {
                hits.push(entry.item);
            }
        }
        return hits;
    }

    handleMouseMove(event) {
        if (this.isDragging) return;
        const rect = this.canvas.getBoundingClientRect();
        this._pendingHover = { x: event.clientX - rect.left, y: event.clientY - rect.top };
        if (this._hoverScheduled) return;
        this._hoverScheduled = true;
        requestAnimationFrame(() => {
            this._hoverScheduled = false;
            if (this.isDragging || !this._pendingHover) return;
            const { x, y } = this._pendingHover;
            const result = this.getItemAtPosition(x, y);
            const newHoveredIndex = result ? result.index : null;

            if (newHoveredIndex !== this.hoveredItem) {
                this.hoveredItem = newHoveredIndex;
                this.canvas.style.cursor = newHoveredIndex !== null ? 'pointer' : 'grab';
                if (this.onHover) {
                    this.onHover(result ? result.item : null, result ? result.index : null);
                }
                this.requestRender();
            }
        });
    }

    handleClick(event) {
        const rect = this.canvas.getBoundingClientRect();
        const x = event.clientX - rect.left;
        const y = event.clientY - rect.top;
        const result = this.getItemAtPosition(x, y);

        if (this.onClick) {
            this.onClick(result ? result.item : null, result ? result.index : null, event);
        }
    }

    handleDoubleClick(event) {
        const rect = this.canvas.getBoundingClientRect();
        const x = event.clientX - rect.left;
        const y = event.clientY - rect.top;
        const result = this.getItemAtPosition(x, y);

        if (this.onDoubleClick && result) {
            event.stopPropagation();
            this.onDoubleClick(result.item, result.index, event);
        }
    }

    handleRightClick(event) {
        event.preventDefault();
        const rect = this.canvas.getBoundingClientRect();
        const x = event.clientX - rect.left;
        const y = event.clientY - rect.top;
        const result = this.getItemAtPosition(x, y);

        if (this.onRightClick && result) {
            event.stopPropagation();
            this.onRightClick(result.item, result.index, event);
        }
    }

    clearHover() {
        if (this.hoveredItem !== null) {
            this.hoveredItem = null;
            this.canvas.style.cursor = 'grab';
            this.requestRender();
        }
    }

    destroy() {
        if (this.resizeObserver) this.resizeObserver.disconnect();
        if (this._bgRenderTimer) clearTimeout(this._bgRenderTimer);
        this.microAtlas.clear();
        this.textureCache.clear();
        this.pendingTextures.clear();
        this.failedTextures.clear();
        this._spatialGrid.clear();
        this.loadQueue = [];
        this.items = [];
        this._visibleEntries = [];
    }
}

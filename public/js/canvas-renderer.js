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
        this._dimBlend = 0;            // Smoothly lerps 0..1 when Discovery Mode activates/deactivates
        this._scanDimBlend = 0;        // Steady smooth background dim envelope during Shift+Hover / Scan
        this._highlightBlend = 0;      // Smoothly lerps 0..1 on active scan links
        this._prevHighlightBlend = 0;  // Smoothly decays 1..0 on departing scan links (silky crossfade!)
        this._heroWeight = 0;          // Smooth 0..1 bloom of active Discovery hero
        this._prevHeroWeight = 0;      // Smooth 1..0 soft exit of departing Discovery hero
        this._discoveryFlightProgress = 1; // 0..1 progress along active Discovery flight
        this._hoverScale = 1.0;        // Smoothly blooms 1.0..1.75 on hover
        this._lastHoverIdx = null;
        this.telemetryOverlay = false; // Minimal Sci-Fi / Cartographic canvas telemetry HUD
        this.heroCache = new Map();    // Tiny LRU cache (8 items) of full-res textures for big focused heroes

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
        // Pre-blurred 1/5-scale overview copy for zero-cost 60 FPS 2D Depth of Field (no ctx.filter!)
        this.worldCacheBlur = document.createElement('canvas');
        this.worldCacheBlurCtx = this.worldCacheBlur.getContext('2d', { alpha: false });
        this._worldBlurDirty = true;
        this._lastWorldBlurSync = 0;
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
        this._highlightSet = new Set();
        this._prevHighlightOrigin = null;
        this._prevHighlightLinks = null;
        this._prevHighlightSet = new Set();
        this.discoveryTrailPaths = []; // Ordered array of recent paths for context flight trail
        this.discoveryFocusPath = null; // Currently focused hero tile in Discovery Mode
        this.prevDiscoveryFocusPath = null; // Departing hero tile for silky crossfade exit
        this.boardFrame = null; // Optional Moodboard artboard frame { x, y, width, height, label }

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
        this._highlightSet.clear();
        this._prevHighlightOrigin = null;
        this._prevHighlightLinks = null;
        this._prevHighlightSet.clear();
        this._highlightBlend = 0;
        this._prevHighlightBlend = 0;
        this._scanDimBlend = 0;
        this._visibleEntries = [];
        this.maxCacheSize = Math.min(Math.max(1200, this.items.length + 200), 5000);

        this._itemIndexByKey.clear();
        this._hasCustomBoardSizes = false;
        this._maxBoardHalf = 0;
        for (let i = 0; i < this.items.length; i++) {
            const it = this.items[i];
            this._itemIndexByKey.set(this.getTextureKey(it, i), i);
            if (it && it._boardW > 0 && it._boardH > 0) {
                this._hasCustomBoardSizes = true;
                const h = Math.max(it._boardW, it._boardH) * 0.5;
                if (h > this._maxBoardHalf) this._maxBoardHalf = h;
            }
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

        if (this.is3D || this.items.length < 120 || this._hasCustomBoardSizes) return;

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

        // Lightweight 1/5 scale copy for creamy, zero-cost DOF bokeh without per-frame ctx.filter
        const blurW = Math.max(32, Math.ceil(canvasW / 5));
        const blurH = Math.max(32, Math.ceil(canvasH / 5));
        this.worldCacheBlur.width = blurW;
        this.worldCacheBlur.height = blurH;
        this.worldCacheBlurCtx.fillStyle = '#050505';
        this.worldCacheBlurCtx.fillRect(0, 0, blurW, blurH);
        this.worldCacheBlurCtx.imageSmoothingEnabled = true;
        this.worldCacheBlurCtx.imageSmoothingQuality = 'low';
        this._worldBlurDirty = true;

        this.worldCacheBounds = {
            minX, minY, width: worldW, height: worldH,
            scale: wcScale, canvasW, canvasH, blurW, blurH
        };
        this.worldCacheReady = true;
        this._scheduleBakeChunk();
    }

    _syncWorldCacheBlur(force = false) {
        if (!this.worldCacheReady || !this.worldCacheBounds) return;
        const now = performance.now();
        if (!force && (!this._worldBlurDirty || now - this._lastWorldBlurSync < 180)) return;
        const b = this.worldCacheBounds;
        const bctx = this.worldCacheBlurCtx;
        bctx.imageSmoothingEnabled = true;
        bctx.drawImage(this.worldCache, 0, 0, b.canvasW, b.canvasH, 0, 0, b.blurW, b.blurH);
        this._worldBlurDirty = false;
        this._lastWorldBlurSync = now;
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
            this._worldBlurDirty = true;
            this.requestRender();

            if (this._bakeCursor < this.items.length) {
                this._scheduleBakeChunk();
            } else {
                this._syncWorldCacheBlur(true);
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
        if (originIndex === this.highlightOriginIndex && this.highlightNeighborIndices) {
            this.highlightNeighborIndices = neighbors;
            this.requestRender();
            return;
        }
        // Promote departing scan web to previous layer so links & nodes crossfade smoothly
        if (this.highlightOriginIndex !== null && this.highlightNeighborIndices && this._highlightBlend > 0.02) {
            this._prevHighlightOrigin = this.highlightOriginIndex;
            this._prevHighlightLinks = this.highlightNeighborIndices;
            this._prevHighlightSet = new Set(this._highlightSet);
            this._prevHighlightBlend = this._highlightBlend;
        }
        this.highlightOriginIndex = originIndex;
        this.highlightNeighborIndices = neighbors;
        this._highlightSet = new Set();
        if (originIndex !== null && originIndex !== undefined) this._highlightSet.add(originIndex);
        if (Array.isArray(neighbors)) {
            for (let i = 0; i < neighbors.length; i++) this._highlightSet.add(neighbors[i].idx);
        }
        this._highlightBlend = 0.04;
        this.requestRender();
    }

    clearHighlightLinks() {
        if (this.highlightOriginIndex !== null && this.highlightNeighborIndices && this._highlightBlend > 0.02) {
            this._prevHighlightOrigin = this.highlightOriginIndex;
            this._prevHighlightLinks = this.highlightNeighborIndices;
            this._prevHighlightSet = new Set(this._highlightSet);
            this._prevHighlightBlend = this._highlightBlend;
        }
        this.highlightOriginIndex = null;
        this.highlightNeighborIndices = null;
        this._highlightSet.clear();
        this._highlightBlend = 0;
        this.requestRender();
    }

    setTelemetryOverlay(enabled) {
        this.telemetryOverlay = Boolean(enabled);
        this.requestRender();
    }

    setBoardFrame(frame) {
        this.boardFrame = frame || null;
        this.requestRender();
    }

    setDiscoveryTrail(paths) {
        this.discoveryTrailPaths = Array.isArray(paths) ? paths : [];
        this.requestRender();
    }

    setDiscoveryFocus(filePath, inFlight = false) {
        const next = filePath || null;
        if (next !== this.discoveryFocusPath) {
            if (this.discoveryFocusPath && this._heroWeight > 0.02) {
                this.prevDiscoveryFocusPath = this.discoveryFocusPath;
                this._prevHeroWeight = this._heroWeight;
            }
            this.discoveryFocusPath = next;
            this._discoveryFlightProgress = inFlight ? 0 : 1;
            if (next) {
                this._heroWeight = inFlight ? 0.02 : 0.12;
                this._preloadFullResHero(next);
            } else {
                this._heroWeight = 0;
            }
        }
        this.requestRender();
    }

    setDiscoveryFlightProgress(progress) {
        this._discoveryFlightProgress = Math.max(0, Math.min(1, progress));
    }

    preloadHero(filePath) {
        this._preloadFullResHero(filePath);
    }

    _preloadFullResHero(filePath) {
        if (!filePath || !window.electronAPI || /\.(mp4|webm)$/i.test(filePath)) return;
        if (this.heroCache.has(filePath)) return;

        const img = new Image();
        img.decoding = 'async';
        img.onload = () => {
            if (this.heroCache.size >= 28) {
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
                    this._worldBlurDirty = true;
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

        // Advance organic animation curves (frame-rate independent exponential damping — never harsh!)
        const now = performance.now();
        const dt = Math.min(0.035, Math.max(0.001, (now - this._animLastNow) / 1000));
        this._animLastNow = now;
        let keepAnimating = false;

        // Soft iris-like dim blend for Discovery Mode
        const dimTarget = this.discoveryFocusPath ? 1 : 0;
        const dimDiff = dimTarget - this._dimBlend;
        if (Math.abs(dimDiff) > 0.003) {
            this._dimBlend += dimDiff * (1 - Math.exp(-dt * 2.2));
            keepAnimating = true;
        } else {
            this._dimBlend = dimTarget;
        }

        // Smooth Shift+Hover / Discovery Link Scan dual-layer crossfade (zero harsh flashing!)
        const hasHighlightLinks = this.highlightOriginIndex !== null &&
                                  this.highlightNeighborIndices &&
                                  this.highlightNeighborIndices.length > 0;
        const scanDimTarget = hasHighlightLinks ? 1 : 0;
        const scanDimDiff = scanDimTarget - this._scanDimBlend;
        if (Math.abs(scanDimDiff) > 0.003) {
            this._scanDimBlend += scanDimDiff * (1 - Math.exp(-dt * 2.6));
            keepAnimating = true;
        } else {
            this._scanDimBlend = scanDimTarget;
        }

        const hlTarget = hasHighlightLinks ? 1 : 0;
        const hlDiff = hlTarget - this._highlightBlend;
        if (Math.abs(hlDiff) > 0.003) {
            this._highlightBlend += hlDiff * (1 - Math.exp(-dt * 2.9));
            keepAnimating = true;
        } else {
            this._highlightBlend = hlTarget;
        }

        if (this._prevHighlightOrigin !== null && this._prevHighlightBlend > 0.004) {
            this._prevHighlightBlend *= Math.exp(-dt * 2.3);
            if (this._prevHighlightBlend <= 0.005) {
                this._prevHighlightBlend = 0;
                this._prevHighlightOrigin = null;
                this._prevHighlightLinks = null;
                this._prevHighlightSet.clear();
            } else {
                keepAnimating = true;
            }
        } else {
            this._prevHighlightBlend = 0;
            this._prevHighlightOrigin = null;
            this._prevHighlightLinks = null;
        }

        // Smooth arriving Discovery hero bloom tied gently to flight progress
        let heroTarget = 0;
        if (this.discoveryFocusPath) {
            const fp = this._discoveryFlightProgress;
            const arrivePhase = Math.max(0, Math.min(1, (fp - 0.18) / 0.82));
            const smoothArrive = arrivePhase * arrivePhase * (3 - 2 * arrivePhase);
            heroTarget = 0.12 + 0.88 * smoothArrive;
        }
        const heroDiff = heroTarget - this._heroWeight;
        if (Math.abs(heroDiff) > 0.003) {
            this._heroWeight += heroDiff * (1 - Math.exp(-dt * 3.0));
            keepAnimating = true;
        } else {
            this._heroWeight = heroTarget;
        }

        // Smooth departing Discovery hero recession (silky crossfade back into archive)
        if (this.prevDiscoveryFocusPath && this._prevHeroWeight > 0.004) {
            this._prevHeroWeight *= Math.exp(-dt * 2.4);
            if (this._prevHeroWeight <= 0.005) {
                this._prevHeroWeight = 0;
                this.prevDiscoveryFocusPath = null;
            } else {
                keepAnimating = true;
            }
        } else {
            this._prevHeroWeight = 0;
            this.prevDiscoveryFocusPath = null;
        }

        if (this.hoveredItem !== this._lastHoverIdx) {
            this._lastHoverIdx = this.hoveredItem;
            this._hoverScale = 1.05;
        }
        const hoverTarget = this.hoveredItem !== null ? (this.is3D ? 1.72 : 1.82) : 1.0;
        const hoverDiff = hoverTarget - this._hoverScale;
        if (this.hoveredItem !== null && Math.abs(hoverDiff) > 0.004) {
            this._hoverScale += hoverDiff * (1 - Math.exp(-dt * 9.0));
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

        // Minimal Cartographic / Sci-Fi Telemetry Frame (1:24.000 inspired) when Overlay is ON
        if (this.telemetryOverlay) {
            this._drawCartographicHud(ctx);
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
        const hasActiveHighlight = this.highlightOriginIndex !== null &&
                                   this.highlightNeighborIndices &&
                                   this.highlightNeighborIndices.length > 0;
        const hasPrevHighlight = this._prevHighlightOrigin !== null &&
                                 this._prevHighlightLinks &&
                                 this._prevHighlightBlend > 0.005;
        const hasAnyScan = hasActiveHighlight || hasPrevHighlight || this._scanDimBlend > 0.004;

        // FAST PATH: Blit baked 2D World Overview in ONE single drawImage call (zero per-frame ctx.filter!)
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

            const effectiveDim = this._dimBlend * this.discoveryDim;
            const discoveryBgAlpha = effectiveDim > 0.004 ? Math.max(0.05, 1 - effectiveDim) : 1;
            const scanBgAlpha = (this._scanDimBlend > 0.004 && this.discoveryDim > 0.004)
                ? Math.max(0.05, 1 - this._scanDimBlend * this.discoveryDim)
                : 1;
            const bgAlpha = Math.min(discoveryBgAlpha, scanBgAlpha);
            const dofBlend = (!hasActiveHighlight && this.dofIntensity > 0 && this._dimBlend > 0.02)
                ? Math.min(1, this.dofIntensity * this._dimBlend)
                : 0;

            ctx.save();
            if (dofBlend > 0.04) {
                this._syncWorldCacheBlur(false);
                // Smoothly crossfade sharp overview into pre-blurred 1/5 overview (0.2ms, locked 60 FPS!)
                const sharpAlpha = bgAlpha * (1 - dofBlend * 0.88);
                if (sharpAlpha > 0.01) {
                    ctx.imageSmoothingEnabled = tileScreenPx >= 10;
                    ctx.globalAlpha = sharpAlpha;
                    ctx.drawImage(this.worldCache, 0, 0, b.canvasW, b.canvasH, dx, dy, dw, dh);
                }
                ctx.imageSmoothingEnabled = true;
                ctx.globalAlpha = bgAlpha * Math.min(1, dofBlend * 1.05);
                ctx.drawImage(this.worldCacheBlur, 0, 0, b.blurW, b.blurH, dx, dy, dw, dh);
            } else {
                ctx.imageSmoothingEnabled = tileScreenPx >= 10;
                ctx.globalAlpha = bgAlpha;
                ctx.drawImage(this.worldCache, 0, 0, b.canvasW, b.canvasH, dx, dy, dw, dh);
            }
            ctx.restore();

            // Draw only active overlays (highlights, selections, favorites, markers, heroes, hover)
            if (hasAnyScan) {
                this._draw2DHighlightOverlay(ctx, cam, tileScreenPx);
            }
            if (this.discoveryTrailPaths.length > 1) {
                this._drawDiscoveryTrail2D(ctx, cam);
            }
            this._draw2DOverlayMarkers(ctx, cam, tileScreenPx);

            if (this.prevDiscoveryFocusPath && this._prevHeroWeight > 0.005) {
                const pIdx = this._itemIndexByKey.get(this.prevDiscoveryFocusPath);
                if (pIdx !== undefined && pIdx !== this.hoveredItem) {
                    const item = this.items[pIdx];
                    this.drawEntry({
                        item,
                        index: pIdx,
                        screenX: (item.x || 0) * cam.scale + cam.x,
                        screenY: (item.y || 0) * cam.scale + cam.y,
                        size: tileScreenPx,
                        depth: 0
                    }, false, this._prevHeroWeight);
                }
            }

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
                    }, false, this._heroWeight);
                }
            }

            if (this.highlightOriginIndex !== null && this._highlightBlend > 0.02 && this.highlightOriginIndex !== this.hoveredItem) {
                const oItem = this.items[this.highlightOriginIndex];
                if (oItem && (!this.discoveryFocusPath || oItem.path !== this.discoveryFocusPath)) {
                    this.drawEntry({
                        item: oItem,
                        index: this.highlightOriginIndex,
                        screenX: (oItem.x || 0) * cam.scale + cam.x,
                        screenY: (oItem.y || 0) * cam.scale + cam.y,
                        size: tileScreenPx,
                        depth: 0
                    }, false, 0);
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
                }, true, 0);
            }
            return;
        }

        // DIRECT CRISP PATH (zoomed in — spatial hash queries ONLY visible cells!)
        if (this.boardFrame) {
            this._drawBoardFrame2D(ctx, cam);
        }

        const visible = this._queryVisible2D(cam, tileScreenPx);
        this._visibleEntries = visible;

        ctx.imageSmoothingEnabled = tileScreenPx >= 18;

        let hoveredEntry = null;
        let discoveryHeroEntry = null;
        let prevHeroEntry = null;
        let scanOriginEntry = null;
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
            if (this.prevDiscoveryFocusPath && this._prevHeroWeight > 0.005 && entry.item.path === this.prevDiscoveryFocusPath) {
                prevHeroEntry = entry;
                continue;
            }
            if (this.highlightOriginIndex === entry.index && this._highlightBlend > 0.02) {
                scanOriginEntry = entry;
                continue;
            }
            this.drawEntry(entry, false, 0);
        }

        if (hasAnyScan) {
            this._drawHighlightLinks2D(ctx, cam);
        }

        if (this.discoveryTrailPaths.length > 1) {
            this._drawDiscoveryTrail2D(ctx, cam);
        }

        if (prevHeroEntry) {
            this.drawEntry(prevHeroEntry, false, this._prevHeroWeight);
        }

        if (discoveryHeroEntry) {
            this.drawEntry(discoveryHeroEntry, false, this._heroWeight);
        }

        if (scanOriginEntry) {
            this.drawEntry(scanOriginEntry, false, 0);
        }

        if (hoveredEntry) {
            this.drawEntry(hoveredEntry, true, 0);
        }
    }

    _drawBoardFrame2D(ctx, cam) {
        const f = this.boardFrame;
        if (!f || !f.width || !f.height) return;
        const sx = f.x * cam.scale + cam.x;
        const sy = f.y * cam.scale + cam.y;
        const sw = f.width * cam.scale;
        const sh = f.height * cam.scale;

        ctx.save();
        // Elevated matte dark artboard sheet
        ctx.fillStyle = '#0a0a0a';
        ctx.fillRect(sx, sy, sw, sh);

        // Crisp 1px Swiss artboard border
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.2)';
        ctx.lineWidth = 1;
        ctx.strokeRect(sx + 0.5, sy + 0.5, sw - 1, sh - 1);

        // Corner registration ticks outside the artboard corners
        const tick = 10;
        const gap = 5;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.52)';
        ctx.beginPath();
        // Top-left
        ctx.moveTo(sx - gap - tick, sy); ctx.lineTo(sx - gap, sy);
        ctx.moveTo(sx, sy - gap - tick); ctx.lineTo(sx, sy - gap);
        // Top-right
        ctx.moveTo(sx + sw + gap, sy); ctx.lineTo(sx + sw + gap + tick, sy);
        ctx.moveTo(sx + sw, sy - gap - tick); ctx.lineTo(sx + sw, sy - gap);
        // Bottom-left
        ctx.moveTo(sx - gap - tick, sy + sh); ctx.lineTo(sx - gap, sy + sh);
        ctx.moveTo(sx, sy + sh + gap); ctx.lineTo(sx, sy + sh + gap + tick);
        // Bottom-right
        ctx.moveTo(sx + sw + gap, sy + sh); ctx.lineTo(sx + sw + gap + tick, sy + sh);
        ctx.moveTo(sx + sw, sy + sh + gap); ctx.lineTo(sx + sw, sy + sh + gap + tick);
        ctx.stroke();

        // Format label right above top-left edge
        if (f.label && sw >= 140) {
            ctx.font = '600 9px "Roboto Mono", monospace';
            ctx.fillStyle = 'rgba(255, 255, 255, 0.58)';
            ctx.textAlign = 'left';
            ctx.textBaseline = 'bottom';
            ctx.fillText(f.label, sx, sy - 8);
        }
        ctx.restore();
    }

    _queryVisible2D(cam, size) {
        const margin = this.cullingMargin;
        const half = Math.max(size / 2, (this._maxBoardHalf || 0) * cam.scale);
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

    _getSharedTagBetween(itemA, itemB) {
        if (!itemA || !itemB || !itemA.keywords || !itemB.keywords) return '';
        const skip = new Set(['static', 'video']);
        const setA = new Set(
            itemA.keywords.map(k => (typeof k === 'string' ? k : (k && k.className) || '').toLowerCase()).filter(t => t && !skip.has(t))
        );
        for (const k of itemB.keywords) {
            const t = (typeof k === 'string' ? k : (k && k.className) || '').toLowerCase();
            if (t && setA.has(t)) return t.toUpperCase();
        }
        return '';
    }

    // Draw crisp high-contrast chamfered sci-fi circuit routing link (Detroit Underground DUCD4 style)
    _drawTechLink(ctx, x1, y1, x2, y2, alpha, rankIdx = -1, sim = 0, sharedTag = '') {
        const dx = x2 - x1;
        const dy = y2 - y1;
        const absDx = Math.abs(dx);
        const absDy = Math.abs(dy);

        const tracePath = () => {
            ctx.beginPath();
            ctx.moveTo(x1, y1);
            // 45-degree chamfer elbow routing
            if (absDx > absDy) {
                const midX = x1 + Math.sign(dx) * (absDx - absDy);
                ctx.lineTo(midX, y1);
                ctx.lineTo(x2, y2);
            } else {
                const midY = y1 + Math.sign(dy) * (absDy - absDx);
                ctx.lineTo(x1, midY);
                ctx.lineTo(x2, y2);
            }
        };

        // Subtle dark under-stroke keeps white circuit wires razor-clear across bright thumbnails
        ctx.strokeStyle = `rgba(0, 0, 0, ${(Math.min(0.65, alpha * 0.85)).toFixed(3)})`;
        ctx.lineWidth = rankIdx >= 0 && rankIdx < 4 ? 3.2 : 2.4;
        tracePath();
        ctx.stroke();

        // Crisp luminous white circuit wire
        ctx.strokeStyle = `rgba(255, 255, 255, ${alpha.toFixed(3)})`;
        ctx.lineWidth = rankIdx >= 0 && rankIdx < 4 ? 1.45 : (rankIdx < 9 ? 1.15 : 0.9);
        tracePath();
        ctx.stroke();

        // Crisp 4x4 square terminal dot at target node
        ctx.fillStyle = `rgba(255, 255, 255, ${Math.min(0.98, alpha * 1.35).toFixed(3)})`;
        ctx.fillRect(x2 - 2, y2 - 2, 4, 4);

        // Inverted micro slot tag on top 10 matches (with shared AI concept on top 4!)
        if (rankIdx >= 0 && rankIdx < 10 && Math.hypot(dx, dy) > 42) {
            const pctStr = `${Math.round(Math.max(0, sim) * 100)}%`;
            const shortTag = (rankIdx < 4 && sharedTag)
                ? (sharedTag.length > 11 ? sharedTag.slice(0, 10) + '…' : sharedTag)
                : '';
            const label = shortTag
                ? `${String(rankIdx + 1).padStart(2, '0')} · ${pctStr} · ${shortTag}`
                : `${String(rankIdx + 1).padStart(2, '0')} · ${pctStr}`;

            ctx.font = '700 8.5px "Roboto Mono", monospace';
            const tw = ctx.measureText(label).width;
            const px = x2 + (dx >= 0 ? 8 : -(tw + 16));
            const py = y2 - 7;
            const tagAlpha = Math.min(0.96, alpha * 1.45);

            ctx.fillStyle = `rgba(255, 255, 255, ${tagAlpha.toFixed(3)})`;
            ctx.fillRect(px, py, tw + 8, 13);
            ctx.fillStyle = '#050505';
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillText(label, px + 4, py + 7);
        }
    }

    _drawHighlightSet2D(ctx, cam, originIdx, links, blend) {
        if (originIdx === null || !links || blend <= 0.005) return;
        const originItem = this.items[originIdx];
        if (!originItem) return;
        const ox = (originItem.x || 0) * cam.scale + cam.x;
        const oy = (originItem.y || 0) * cam.scale + cam.y;

        ctx.save();
        let rank = 0;
        for (const neighbor of links) {
            if (neighbor.idx === originIdx) continue;
            const target = this.items[neighbor.idx];
            if (!target) continue;
            const tx = (target.x || 0) * cam.scale + cam.x;
            const ty = (target.y || 0) * cam.scale + cam.y;
            const rankBoost = rank < 4 ? 0.24 : (rank < 9 ? 0.12 : 0);
            const alpha = Math.max(0.24, Math.min(0.86, neighbor.sim * 0.72 + rankBoost)) * blend;
            const sharedTag = rank < 4 ? this._getSharedTagBetween(originItem, target) : '';
            this._drawTechLink(ctx, ox, oy, tx, ty, alpha, rank, neighbor.sim, sharedTag);
            rank++;
        }
        ctx.restore();
    }

    _drawHighlightLinks2D(ctx, cam) {
        if (this._prevHighlightOrigin !== null && this._prevHighlightBlend > 0.005) {
            this._drawHighlightSet2D(ctx, cam, this._prevHighlightOrigin, this._prevHighlightLinks, this._prevHighlightBlend);
        }
        if (this.highlightOriginIndex !== null && this._highlightBlend > 0.005) {
            this._drawHighlightSet2D(ctx, cam, this.highlightOriginIndex, this.highlightNeighborIndices, this._highlightBlend);
        }
    }

    _draw2DHighlightOverlay(ctx, cam, size) {
        this._drawHighlightLinks2D(ctx, cam);
        const drawn = new Set();
        const drawList = (links) => {
            if (!links) return;
            for (const neighbor of links) {
                if (neighbor.idx === this.hoveredItem || drawn.has(neighbor.idx)) continue;
                drawn.add(neighbor.idx);
                const item = this.items[neighbor.idx];
                if (!item) continue;
                if (this.discoveryFocusPath && item.path === this.discoveryFocusPath) continue;
                this.drawEntry({
                    item,
                    index: neighbor.idx,
                    screenX: (item.x || 0) * cam.scale + cam.x,
                    screenY: (item.y || 0) * cam.scale + cam.y,
                    size,
                    depth: 0
                }, false, 0);
            }
        };
        if (this._prevHighlightBlend > 0.005) drawList(this._prevHighlightLinks);
        if (this._highlightBlend > 0.005) drawList(this.highlightNeighborIndices);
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

        const hasAny3DScan = (this.highlightOriginIndex !== null && this.highlightNeighborIndices && this.highlightNeighborIndices.length > 0) ||
                             (this._prevHighlightOrigin !== null && this._prevHighlightLinks && this._prevHighlightBlend > 0.005);
        let entryByIndex = null;
        if (hasAny3DScan) {
            entryByIndex = new Map();
            for (let i = 0; i < visible.length; i++) {
                entryByIndex.set(visible[i].index, visible[i]);
            }
        }

        // Smoothly track 3D focal plane depth on focused Discovery hero (no sudden DOF snap!)
        let desiredFocalDepth = Math.max(400, this.camera.z * 0.85);
        if (this.discoveryFocusPath) {
            const fIdx = this._itemIndexByKey.get(this.discoveryFocusPath);
            if (fIdx !== undefined) {
                const fItem = this.items[fIdx];
                const fProj = this.project3D(fItem.x3 || 0, fItem.y3 || 0, fItem.z3 || 0);
                if (fProj) desiredFocalDepth = fProj.depth;
            }
        }
        this.focalDepth += (desiredFocalDepth - this.focalDepth) * 0.14;

        ctx.imageSmoothingEnabled = this.dofIntensity > 0 || !this.isDragging;

        let hoveredEntry = null;
        let discoveryHeroEntry = null;
        let prevHeroEntry = null;
        let scanOriginEntry = null;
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
            if (this.prevDiscoveryFocusPath && this._prevHeroWeight > 0.005 && entry.item.path === this.prevDiscoveryFocusPath) {
                prevHeroEntry = entry;
                continue;
            }
            if (this.highlightOriginIndex === entry.index && this._highlightBlend > 0.02) {
                scanOriginEntry = entry;
                continue;
            }
            this.drawEntry(entry, false, 0);
        }

        if (entryByIndex) {
            const draw3DScanLayer = (originIdx, links, blend) => {
                if (originIdx === null || !links || blend <= 0.005) return;
                const origin = entryByIndex.get(originIdx);
                if (!origin) return;
                ctx.save();
                let rank = 0;
                for (const neighbor of links) {
                    if (neighbor.idx === originIdx) continue;
                    const target = entryByIndex.get(neighbor.idx);
                    if (!target) continue;
                    const rankBoost = rank < 4 ? 0.24 : (rank < 9 ? 0.12 : 0);
                    const alpha = Math.max(0.24, Math.min(0.86, neighbor.sim * 0.72 + rankBoost)) * blend;
                    const sharedTag = rank < 4 ? this._getSharedTagBetween(origin.item, target.item) : '';
                    this._drawTechLink(ctx, origin.screenX, origin.screenY, target.screenX, target.screenY, alpha, rank, neighbor.sim, sharedTag);
                    rank++;
                }
                ctx.restore();
            };
            draw3DScanLayer(this._prevHighlightOrigin, this._prevHighlightLinks, this._prevHighlightBlend);
            draw3DScanLayer(this.highlightOriginIndex, this.highlightNeighborIndices, this._highlightBlend);
        }

        if (this.discoveryTrailPaths.length > 1) {
            this._drawDiscoveryTrail3D(ctx);
        }

        if (prevHeroEntry) {
            ctx.imageSmoothingEnabled = true;
            this.drawEntry(prevHeroEntry, false, this._prevHeroWeight);
        }

        if (discoveryHeroEntry) {
            ctx.imageSmoothingEnabled = true;
            this.drawEntry(discoveryHeroEntry, false, this._heroWeight);
        }

        if (scanOriginEntry) {
            ctx.imageSmoothingEnabled = true;
            this.drawEntry(scanOriginEntry, false, 0);
        }

        if (hoveredEntry) {
            ctx.imageSmoothingEnabled = true;
            this.drawEntry(hoveredEntry, true, 0);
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
        const dim = Math.max(0.15, this._dimBlend);
        ctx.save();
        ctx.lineWidth = 1;
        ctx.font = '600 8px "Roboto Mono", monospace';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';

        for (let i = 1; i < pts.length; i++) {
            const t = i / (pts.length - 1);
            const alpha = (0.08 + t * 0.42) * dim;
            const p0 = pts[i - 1];
            const p1 = pts[i];
            const dx = p1.x - p0.x;
            const dy = p1.y - p0.y;
            const absDx = Math.abs(dx);
            const absDy = Math.abs(dy);

            ctx.strokeStyle = `rgba(255, 255, 255, ${alpha.toFixed(3)})`;
            ctx.beginPath();
            ctx.moveTo(p0.x, p0.y);
            // Subtle chamfered telemetry routing along discovery path
            if (absDx > absDy) {
                ctx.lineTo(p0.x + Math.sign(dx) * (absDx - absDy), p0.y);
            } else {
                ctx.lineTo(p0.x, p0.y + Math.sign(dy) * (absDy - absDx));
            }
            ctx.lineTo(p1.x, p1.y);
            ctx.stroke();
        }

        for (let i = 0; i < pts.length; i++) {
            const t = i / (pts.length - 1);
            const alpha = (0.18 + t * 0.72) * dim;
            const isLast = i === pts.length - 1;
            const sz = isLast ? 5 : 3;
            ctx.fillStyle = `rgba(255, 255, 255, ${alpha.toFixed(3)})`;
            ctx.fillRect(pts[i].x - sz / 2, pts[i].y - sz / 2, sz, sz);

            if (this.telemetryOverlay && !isLast) {
                ctx.fillStyle = `rgba(255, 255, 255, ${(alpha * 0.75).toFixed(3)})`;
                ctx.fillText(`0${i + 1}`, pts[i].x + 6, pts[i].y);
            }
        }
        ctx.restore();
    }

    // On-subject minimal sci-fi infographic callout: semantic identity, tags, palette, specs & cluster telemetry
    _drawSubjectTelemetry(ctx, entry, drawW, drawH, alpha) {
        if (alpha <= 0.04) return;
        const { item, index, screenX, screenY } = entry;
        const left = screenX - drawW / 2;
        const top = screenY - drawH / 2;
        const pad = 8;
        const bLen = Math.min(18, Math.max(8, Math.min(drawW, drawH) * 0.14));

        ctx.save();
        // 1. Hairline corner registration brackets (┌ ┐ └ ┘)
        ctx.strokeStyle = `rgba(255, 255, 255, ${(0.85 * alpha).toFixed(3)})`;
        ctx.lineWidth = 1;
        const xL = left - pad, xR = left + drawW + pad;
        const yT = top - pad, yB = top + drawH + pad;

        ctx.beginPath();
        ctx.moveTo(xL, yT + bLen); ctx.lineTo(xL, yT); ctx.lineTo(xL + bLen, yT);
        ctx.moveTo(xR - bLen, yT); ctx.lineTo(xR, yT); ctx.lineTo(xR, yT + bLen);
        ctx.moveTo(xL, yB - bLen); ctx.lineTo(xL, yB); ctx.lineTo(xL + bLen, yB);
        ctx.moveTo(xR - bLen, yB); ctx.lineTo(xR, yB); ctx.lineTo(xR, yB - bLen);
        ctx.stroke();

        // Micro edge center ticks (1:24.000 cartographic registration)
        ctx.strokeStyle = `rgba(255, 255, 255, ${(0.35 * alpha).toFixed(3)})`;
        ctx.beginPath();
        ctx.moveTo(screenX - 4, yT); ctx.lineTo(screenX + 4, yT);
        ctx.moveTo(screenX - 4, yB); ctx.lineTo(screenX + 4, yB);
        ctx.moveTo(xL, screenY - 4); ctx.lineTo(xL, screenY + 4);
        ctx.moveTo(xR, screenY - 4); ctx.lineTo(xR, screenY + 4);
        ctx.stroke();

        // Only draw full infographic callout if subject is reasonably sized on screen
        if (Math.max(drawW, drawH) >= 54) {
            const skipTags = new Set(['static', 'video']);
            const tags = (item.keywords || [])
                .map(k => (typeof k === 'string' ? k : (k && k.className) || '').trim())
                .filter(t => t && !skipTags.has(t.toLowerCase()));

            const primaryConcept = (tags[0] || (item.name || '').replace(/\.[^/.]+$/, '') || `NODE ${index + 1}`).toUpperCase();
            const subTags = tags.slice(1, 5).map(t => t.toUpperCase());

            // Compute live semantic context / cluster metrics
            let contextLabel = '';
            let contextRatio = null;
            if (this.highlightOriginIndex === index && Array.isArray(this.highlightNeighborIndices) && this.highlightNeighborIndices.length > 1) {
                const peers = this.highlightNeighborIndices.filter(n => n.idx !== index);
                if (peers.length > 0) {
                    const topSim = Math.max(0, peers[0].sim || 0);
                    const avgSim = peers.reduce((acc, n) => acc + Math.max(0, n.sim || 0), 0) / peers.length;
                    contextLabel = `CLUSTER ${peers.length} · TOP ${Math.round(topSim * 100)}% · AVG ${Math.round(avgSim * 100)}%`;
                    contextRatio = Math.max(0, Math.min(1, topSim));
                }
            } else if (item.similarity !== undefined && item.similarity !== null) {
                const pct = Math.round(Math.max(0, item.similarity) * 100);
                contextLabel = `SIMILARITY · ${pct}%`;
                contextRatio = Math.max(0, Math.min(1, item.similarity));
            } else if (item._queryScore !== undefined && item._queryScore !== null) {
                const pct = Math.round(Math.max(0, item._queryScore) * 100);
                contextLabel = `AI MATCH · ${pct}%`;
                contextRatio = Math.max(0, Math.min(1, item._queryScore));
            }

            const hasPalette = (Array.isArray(item.palette) && item.palette.length > 0) || (Array.isArray(item.color) && item.color.length >= 3);
            const hasSubTags = subTags.length > 0;
            const hasContext = Boolean(contextLabel);

            const cardW = 236;
            const cardH = 24 + (hasSubTags ? 18 : 0) + ((hasPalette || item.width) ? 18 : 0) + (hasContext ? 19 : 0) + 18;

            const onRight = xR + 24 + cardW < this.displayWidth - 10;
            const dir = onRight ? 1 : -1;
            const ax = onRight ? xR : xL;
            const ay = yT + 14;
            const elbowX = ax + dir * 20;
            let cardX = onRight ? elbowX : (elbowX - cardW);
            let cardY = ay - 16;
            cardY = Math.max(12, Math.min(this.displayHeight - cardH - 12, cardY));
            cardX = Math.max(10, Math.min(this.displayWidth - cardW - 10, cardX));

            // Elbow leader wire + anchor square connecting subject bracket to card header
            const wireTargetX = onRight ? cardX : (cardX + cardW);
            const wireTargetY = cardY + 9;
            ctx.strokeStyle = `rgba(255, 255, 255, ${(0.68 * alpha).toFixed(3)})`;
            ctx.beginPath();
            ctx.moveTo(ax, ay);
            ctx.lineTo(elbowX, wireTargetY);
            ctx.lineTo(wireTargetX, wireTargetY);
            ctx.stroke();
            ctx.fillStyle = `rgba(255, 255, 255, ${(0.95 * alpha).toFixed(3)})`;
            ctx.fillRect(ax - 2, ay - 2, 4, 4);

            // Dark translucent backing plate + hairline technical frame
            ctx.fillStyle = `rgba(7, 7, 7, ${(0.88 * alpha).toFixed(3)})`;
            ctx.fillRect(cardX, cardY, cardW, cardH);
            ctx.strokeStyle = `rgba(255, 255, 255, ${(0.24 * alpha).toFixed(3)})`;
            ctx.strokeRect(cardX + 0.5, cardY + 0.5, cardW - 1, cardH - 1);

            // Row 1: Inverted white header bar (Primary AI Concept + Aesthetic Score)
            const headerH = 18;
            ctx.fillStyle = `rgba(255, 255, 255, ${(0.95 * alpha).toFixed(3)})`;
            ctx.fillRect(cardX, cardY, cardW, headerH);

            const hasScore = item.aestheticScore !== undefined && item.aestheticScore !== null;
            const rightBadge = hasScore ? `AES ${item.aestheticScore.toFixed(1)}` : `#${String(index + 1).padStart(4, '0')}`;

            ctx.font = '700 9px "Roboto Mono", monospace';
            ctx.fillStyle = '#050505';
            ctx.textBaseline = 'middle';
            ctx.textAlign = 'right';
            const badgeW = ctx.measureText(rightBadge).width;
            ctx.fillText(rightBadge, cardX + cardW - 6, cardY + headerH / 2 + 0.5);

            ctx.textAlign = 'left';
            const maxTitleW = cardW - badgeW - 18;
            let titleText = primaryConcept;
            while (titleText.length > 4 && ctx.measureText(titleText).width > maxTitleW) {
                titleText = titleText.slice(0, -2) + '…';
            }
            ctx.fillText(titleText, cardX + 6, cardY + headerH / 2 + 0.5);

            let cursorY = cardY + headerH + 6;
            const innerX = cardX + 6;
            const innerRight = cardX + cardW - 6;

            // Row 2: Secondary AI Concept Chips
            if (hasSubTags) {
                ctx.font = '600 7.5px "Roboto Mono", monospace';
                let chipX = innerX;
                for (let t = 0; t < subTags.length; t++) {
                    const tag = subTags[t];
                    const tw = ctx.measureText(tag).width + 8;
                    if (chipX + tw > innerRight) break;
                    ctx.fillStyle = `rgba(255, 255, 255, ${(0.07 * alpha).toFixed(3)})`;
                    ctx.fillRect(chipX, cursorY, tw, 13);
                    ctx.strokeStyle = `rgba(255, 255, 255, ${(0.24 * alpha).toFixed(3)})`;
                    ctx.strokeRect(chipX + 0.5, cursorY + 0.5, tw - 1, 12);
                    ctx.fillStyle = `rgba(235, 235, 235, ${(0.9 * alpha).toFixed(3)})`;
                    ctx.textAlign = 'left';
                    ctx.fillText(tag, chipX + 4, cursorY + 7);
                    chipX += tw + 4;
                }
                cursorY += 18;
            }

            // Row 3: Real Color Palette Swatches + Dominant Hex + Dimensions / Format
            if (hasPalette || item.width) {
                const swatches = (Array.isArray(item.palette) && item.palette.length > 0)
                    ? item.palette.slice(0, 4)
                    : (Array.isArray(item.color) && item.color.length >= 3 ? [item.color] : []);

                let sx = innerX;
                for (let c = 0; c < swatches.length; c++) {
                    const rgb = swatches[c];
                    if (!Array.isArray(rgb) || rgb.length < 3) continue;
                    ctx.fillStyle = `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${alpha.toFixed(3)})`;
                    ctx.fillRect(sx, cursorY + 2, 10, 9);
                    ctx.strokeStyle = `rgba(255, 255, 255, ${(0.28 * alpha).toFixed(3)})`;
                    ctx.strokeRect(sx + 0.5, cursorY + 2.5, 9, 8);
                    sx += 12;
                }

                if (swatches.length > 0 && Array.isArray(swatches[0])) {
                    const hex = '#' + swatches[0].slice(0, 3).map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('').toUpperCase();
                    ctx.font = '500 7.5px "Roboto Mono", monospace';
                    ctx.fillStyle = `rgba(195, 195, 195, ${(0.82 * alpha).toFixed(3)})`;
                    ctx.textAlign = 'left';
                    ctx.fillText(hex, sx + 2, cursorY + 7);
                }

                // Right-aligned resolution & extension
                const ext = item.path ? (item.path.split('.').pop() || '').toUpperCase().slice(0, 4) : '';
                const dimPart = (item.width && item.height) ? `${item.width}×${item.height}` : '';
                const specStr = [dimPart, ext].filter(Boolean).join(' · ');
                if (specStr) {
                    ctx.font = '500 7.5px "Roboto Mono", monospace';
                    ctx.fillStyle = `rgba(180, 180, 180, ${(0.78 * alpha).toFixed(3)})`;
                    ctx.textAlign = 'right';
                    ctx.fillText(specStr, innerRight, cursorY + 7);
                }
                cursorY += 18;
            }

            // Row 4: Cluster / Similarity Match Meter (when scanning or sorting by similarity)
            if (hasContext) {
                ctx.font = '600 7.5px "Roboto Mono", monospace';
                ctx.fillStyle = `rgba(255, 255, 255, ${(0.88 * alpha).toFixed(3)})`;
                ctx.textAlign = 'left';
                ctx.fillText(contextLabel, innerX, cursorY + 5);

                if (contextRatio !== null) {
                    const barY = cursorY + 11;
                    const barW = cardW - 12;
                    ctx.fillStyle = `rgba(255, 255, 255, ${(0.15 * alpha).toFixed(3)})`;
                    ctx.fillRect(innerX, barY, barW, 2);
                    ctx.fillStyle = `rgba(255, 255, 255, ${(0.92 * alpha).toFixed(3)})`;
                    ctx.fillRect(innerX, barY, Math.round(barW * contextRatio), 2);
                }
                cursorY += 19;
            }

            // Row 5 (Footer): Labeled SigLIP Vector Signature + Compact Coordinates
            ctx.strokeStyle = `rgba(255, 255, 255, ${(0.14 * alpha).toFixed(3)})`;
            ctx.beginPath();
            ctx.moveTo(innerX, cursorY - 2);
            ctx.lineTo(innerRight, cursorY - 2);
            ctx.stroke();

            ctx.font = '500 7px "Roboto Mono", monospace';
            ctx.fillStyle = `rgba(155, 155, 155, ${(0.78 * alpha).toFixed(3)})`;
            ctx.textAlign = 'left';
            ctx.fillText('VEC', innerX, cursorY + 7);

            const feat = item.features;
            if (feat && feat.length >= 20) {
                const bars = 20;
                const stride = Math.max(1, Math.floor(feat.length / bars));
                const baseY = cursorY + 12;
                const barStartX = innerX + 20;
                ctx.fillStyle = `rgba(255, 255, 255, ${(0.68 * alpha).toFixed(3)})`;
                for (let b = 0; b < bars; b++) {
                    const v = Math.min(1, Math.abs(feat[b * stride]) * 9.5);
                    const bh = Math.max(1, Math.round(v * 9));
                    ctx.fillRect(barStartX + b * 3, baseY - bh, 1.8, bh);
                }
            }

            const cxVal = this.is3D ? (item.x3 || 0) : (item.x || 0);
            const cyVal = this.is3D ? (item.y3 || 0) : (item.y || 0);
            const czVal = this.is3D ? (item.z3 || 0) : 0;
            const coordStr = this.is3D
                ? `${cxVal.toFixed(0)},${cyVal.toFixed(0)},${czVal.toFixed(0)}`
                : `X${cxVal >= 0 ? '+' : ''}${cxVal.toFixed(0)} Y${cyVal >= 0 ? '+' : ''}${cyVal.toFixed(0)}`;
            ctx.font = '400 7.5px "Roboto Mono", monospace';
            ctx.fillStyle = `rgba(170, 170, 170, ${(0.76 * alpha).toFixed(3)})`;
            ctx.textAlign = 'right';
            ctx.fillText(coordStr, innerRight, cursorY + 7);
        }

        ctx.restore();
    }

    // Subtle 1:24.000 cartographic scale bar, edge ticks, and camera telemetry reticle
    _drawCartographicHud(ctx) {
        const w = this.displayWidth;
        const h = this.displayHeight;
        if (w < 420 || h < 300) return;

        ctx.save();
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.18)';
        ctx.fillStyle = 'rgba(255, 255, 255, 0.34)';
        ctx.lineWidth = 1;
        ctx.font = '500 8px "Roboto Mono", monospace';

        // Top hairline scale ticks across center band
        const topY = 14;
        const spanStart = Math.round(w * 0.34);
        const spanEnd = Math.round(w * 0.66);
        const ticks = 12;
        ctx.beginPath();
        ctx.moveTo(spanStart, topY);
        ctx.lineTo(spanEnd, topY);
        for (let i = 0; i <= ticks; i++) {
            const tx = spanStart + ((spanEnd - spanStart) * i) / ticks;
            const tl = (i % 4 === 0) ? 7 : 3;
            ctx.moveTo(tx, topY);
            ctx.lineTo(tx, topY + tl);
        }
        ctx.stroke();

        // Ratio / camera readout centered under top ticks (1:24.000 style)
        const scaleRatio = this.is3D
            ? Math.max(100, Math.round(this.camera.z * 4.5))
            : Math.max(100, Math.round((1000 / Math.max(0.05, this.camera.scale))));
        const ratioStr = `1:${scaleRatio.toLocaleString('en-US')}`;
        const camStr = this.is3D
            ? `AZ ${this.camera.rotY.toFixed(1)}°  EL ${this.camera.rotX.toFixed(1)}°  Z ${Math.round(this.camera.z)}`
            : `CX ${Math.round(-this.camera.x / Math.max(0.01, this.camera.scale))}  CY ${Math.round(-this.camera.y / Math.max(0.01, this.camera.scale))}  ×${this.camera.scale.toFixed(2)}`;

        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillStyle = 'rgba(255, 255, 255, 0.45)';
        ctx.fillText(`${ratioStr}   ·   ${camStr}   ·   N=${this.items.length}`, w * 0.5, topY + 10);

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

    drawEntry(entry, isHovered, heroWeight = 0) {
        const ctx = this.ctx;
        const { item, index, screenX, screenY, depth } = entry;
        let size = entry.size;
        const isDiscoveryHero = heroWeight > 0.01;
        const isShiftHighlightOrigin = this.highlightOriginIndex === index && this._highlightBlend > 0.02;

        let opacity = 1;
        // Silky dual-layer scan highlight opacity — respects the user's DIM BG setting (0% = no dimming!)
        if (this._scanDimBlend > 0.004 && this.discoveryDim > 0.004 && !isHovered && !isDiscoveryHero) {
            const litCurr = this._highlightSet.has(index) ? this._highlightBlend : 0;
            const litPrev = this._prevHighlightSet.has(index) ? this._prevHighlightBlend : 0;
            const scanLit = Math.min(1, litCurr + litPrev);
            const scanBgAlpha = Math.max(0.05, 1 - this._scanDimBlend * this.discoveryDim);
            const scanAlpha = scanBgAlpha + (1 - scanBgAlpha) * scanLit;
            opacity = Math.min(opacity, scanAlpha);
        } else if (item._renderOpacity !== undefined) {
            opacity = item._renderOpacity;
        }

        // Smoothly dim non-focused images during Discovery Mode so active/departing heroes glide softly
        const effectiveDim = this._dimBlend * this.discoveryDim;
        let dimmedBgAlpha = 1;
        if (effectiveDim > 0.004 && !isHovered) {
            const baseBgAlpha = Math.max(0.05, 1 - effectiveDim);
            const inTrail = this.discoveryTrailPaths.length > 0 && this.discoveryTrailPaths.includes(item.path);
            dimmedBgAlpha = inTrail ? Math.min(0.68, baseBgAlpha * 1.9 + 0.08) : baseBgAlpha;
            if (!isDiscoveryHero) {
                opacity = Math.min(opacity, dimmedBgAlpha);
            } else {
                // Silky continuous opacity ramp between dimmed background and full hero brightness (no hard fade!)
                const heroAlpha = dimmedBgAlpha + (1 - dimmedBgAlpha) * heroWeight;
                opacity = Math.min(opacity, heroAlpha);
            }
        }

        // Adjustable 3D atmospheric depth fog (also smoothly eases out for heroWeight)
        if (this.is3D && !isHovered) {
            let fogAlpha = 1;
            if (this.fogIntensity > 0) {
                const fogStart = 1800 - this.fogIntensity * 1250;
                if (depth > fogStart) {
                    const fogRange = 6200 - this.fogIntensity * 4300;
                    const minAlpha = Math.max(0.02, 0.32 - this.fogIntensity * 0.3);
                    const factor = Math.exp(-((depth - fogStart) / Math.max(400, fogRange)) * (1.1 + this.fogIntensity * 2.4));
                    fogAlpha *= Math.max(minAlpha, factor);
                }
            }
            if (depth < 380) fogAlpha *= Math.max(0.15, (depth - 160) / 220);
            opacity *= isDiscoveryHero ? (fogAlpha + (1 - fogAlpha) * heroWeight) : fogAlpha;
        }

        const hasCustomBox = !this.is3D && item._boardW > 0 && item._boardH > 0;
        let drawW = hasCustomBox ? (item._boardW * this.camera.scale) : size;
        let drawH = hasCustomBox ? (item._boardH * this.camera.scale) : size;
        if (hasCustomBox) {
            size = Math.max(drawW, drawH);
        }

        const minVp = Math.min(this.displayWidth || 900, this.displayHeight || 700);
        if (isDiscoveryHero) {
            // Generous, commanding focus size with silky smooth scaling from base size -> full hero
            const maxHeroPx = Math.min(minVp * 0.64, 640);
            const targetHeroPx = this.is3D
                ? Math.min(maxHeroPx, Math.max(size * 2.35, minVp * 0.48))
                : Math.min(maxHeroPx, Math.max(size * (hasCustomBox ? 1.38 : 2.4), Math.min(minVp * 0.56, 500), 250));
            const newSize = size + (targetHeroPx - size) * heroWeight;
            if (hasCustomBox && size > 0) {
                const ratio = newSize / size;
                drawW *= ratio;
                drawH *= ratio;
            }
            size = newSize;
            if (isHovered) opacity = 1;
        } else if (isShiftHighlightOrigin) {
            // Prominent enlarged center anchor for Find Similar, Shift+Hover & Link Scan!
            const maxScanPx = Math.min(minVp * 0.52, 500);
            const targetScanPx = Math.min(maxScanPx, Math.max(size * (hasCustomBox ? 1.28 : 2.45), Math.min(minVp * 0.4, 340), 220));
            const newSize = size + (targetScanPx - size) * this._highlightBlend;
            if (hasCustomBox && size > 0) {
                const ratio = newSize / size;
                drawW *= ratio;
                drawH *= ratio;
            }
            size = newSize;
            opacity = 1;
        } else if (isHovered) {
            if (hasCustomBox) {
                const lift = 1 + (this._hoverScale - 1) * 0.14;
                drawW *= lift;
                drawH *= lift;
                size = Math.max(drawW, drawH);
            } else {
                size = Math.max(size * this._hoverScale, 72);
            }
            opacity = 1;
        }

        if (!hasCustomBox) {
            drawW = size;
            drawH = size;
        }

        // Compute zero-cost pre-blurred Depth of Field tier (0 = sharp, 1 = soft blur, 2 = deep bokeh)
        let dofTier = 0;
        if (this.dofIntensity > 0 && !isHovered && !isShiftHighlightOrigin && heroWeight < 0.35) {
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

        // Preload crisp full-res texture for large editorial Moodboard Hero tiles
        if (hasCustomBox && size >= 240 && item.path && !this.heroCache.has(item.path)) {
            this._preloadFullResHero(item.path);
        }

        // Use full-res hero cache for large Discovery focus, Shift+Hover, or large Moodboard tiles; pre-blurred atlas for DOF; 64px atlas for small tiles
        const wantFullRes = heroWeight > 0.2 || isShiftHighlightOrigin || (hasCustomBox && size >= 210);
        const fullResHero = wantFullRes && item.path ? this.heroCache.get(item.path) : null;
        const useAtlas = !fullResHero && this.microAtlas.has(textureKey) && (dofTier > 0 || (!isHovered && !isDiscoveryHero && !hasCustomBox && size <= 76));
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

            if (!hasCustomBox && this.cropMode === 'contain') {
                if (iw > ih) drawH = size * (ih / iw);
                else if (ih > iw) drawW = size * (iw / ih);
            }

            if (opacity !== 1) ctx.globalAlpha = opacity;

            const useShadow = isHovered || heroWeight > 0.08 || isShiftHighlightOrigin;
            if (useShadow) {
                ctx.save();
                const sw = isHovered ? 1 : Math.max(heroWeight, isShiftHighlightOrigin ? this._highlightBlend : 0);
                ctx.shadowColor = `rgba(0, 0, 0, ${(0.88 * sw).toFixed(2)})`;
                ctx.shadowBlur = Math.round(28 * sw);
                ctx.shadowOffsetY = Math.round(10 * sw);
            }

            const left = screenX - drawW / 2;
            const top = screenY - drawH / 2;

            if (hasCustomBox) {
                // Clean aspect-matched editorial cover fit inside the moodboard frame
                const targetAspect = drawW / Math.max(1, drawH);
                const imgAspect = iw / Math.max(1, ih);
                let sx = 0, sy = 0, sw = iw, sh = ih;
                if (imgAspect > targetAspect * 1.01) {
                    sw = ih * targetAspect;
                    sx = (iw - sw) / 2;
                } else if (imgAspect < targetAspect * 0.99) {
                    sh = iw / targetAspect;
                    sy = (ih - sh) / 2;
                }
                ctx.drawImage(texture, sx, sy, sw, sh, left, top, drawW, drawH);
            } else if (this.cropMode === 'cover' && iw !== ih) {
                const minSide = Math.min(iw, ih);
                const sx = (iw - minSide) / 2;
                const sy = (ih - minSide) / 2;
                ctx.drawImage(texture, sx, sy, minSide, minSide, left, top, drawW, drawH);
            } else {
                ctx.drawImage(texture, left, top, drawW, drawH);
            }

            if (useShadow) ctx.restore();

            if ((isVideoFile || isGifFile) && size >= 28) {
                this.drawMediaBadge(left, top, drawW, drawH, isVideoFile ? 'VID' : 'GIF', opacity);
            }
        } else {
            const left = screenX - drawW / 2;
            const top = screenY - drawH / 2;
            if (opacity !== 1) ctx.globalAlpha = opacity;

            if (item.color && Array.isArray(item.color)) {
                ctx.fillStyle = `rgb(${Math.round(item.color[0] * 0.35)},${Math.round(item.color[1] * 0.35)},${Math.round(item.color[2] * 0.35)})`;
            } else {
                ctx.fillStyle = '#141414';
            }
            ctx.fillRect(left, top, drawW, drawH);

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

        // Subtle luminous crisp border on linked neighbors so connections read clearly
        const isLinkedPeer = this._scanDimBlend > 0.05 && this._highlightSet.has(index) && !isShiftHighlightOrigin && !isDiscoveryHero;
        if (isLinkedPeer) {
            ctx.strokeStyle = `rgba(255, 255, 255, ${(0.42 * this._highlightBlend).toFixed(3)})`;
            ctx.lineWidth = 1;
            ctx.strokeRect(left - 0.5, top - 0.5, drawW + 1, drawH + 1);
        }

        if (isHovered || isSelected) {
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = isSelected ? 2 : 1;
            ctx.strokeRect(left - 1, top - 1, drawW + 2, drawH + 2);
        }

        // Minimal Sci-Fi Infographic Telemetry Callout directly on focused/hovered subject
        if (isShiftHighlightOrigin) {
            this._drawSubjectTelemetry(ctx, entry, drawW, drawH, this._highlightBlend);
        } else if (this.telemetryOverlay) {
            if (isDiscoveryHero && heroWeight > 0.12) {
                this._drawSubjectTelemetry(ctx, entry, drawW, drawH, heroWeight);
            } else if (isHovered || (isSelected && !this.discoveryFocusPath)) {
                this._drawSubjectTelemetry(ctx, entry, drawW, drawH, 0.92);
            }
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
            const defaultHalf = Math.max(this.imageSize2D / 2, 6 / cam.scale);
            const searchHalf = Math.max(defaultHalf, this._maxBoardHalf || 0);
            const cell = this._spatialCellSize;
            const minCX = Math.floor((worldX - searchHalf) / cell);
            const maxCX = Math.floor((worldX + searchHalf) / cell);
            const minCY = Math.floor((worldY - searchHalf) / cell);
            const maxCY = Math.floor((worldY + searchHalf) / cell);

            let best = null;
            let bestDistSq = Infinity;
            for (let cy = minCY; cy <= maxCY; cy++) {
                for (let cx = minCX; cx <= maxCX; cx++) {
                    const bucket = this._spatialGrid.get(`${cx},${cy}`);
                    if (!bucket) continue;
                    for (let k = bucket.length - 1; k >= 0; k--) {
                        const idx = bucket[k];
                        const item = this.items[idx];
                        const hw = item._boardW > 0 ? Math.max(item._boardW / 2, 6 / cam.scale) : defaultHalf;
                        const hh = item._boardH > 0 ? Math.max(item._boardH / 2, 6 / cam.scale) : defaultHalf;
                        const dx = worldX - (item.x || 0);
                        const dy = worldY - (item.y || 0);
                        if (Math.abs(dx) <= hw && Math.abs(dy) <= hh) {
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

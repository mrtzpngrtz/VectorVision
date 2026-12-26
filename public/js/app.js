// app.js - VectorVision renderer controller

const isElectron = window.electronAPI !== undefined;

// ============================================
// APPLICATION STATE
// ============================================

let images = [];
let currentVisibleImages = [];
let hoveredIndex = -1;
let pinnedItem = null;

// Multi-select & collections
let selectedPaths = new Set();
let favoritesSet = new Set();
let collections = []; // [{ id, name, paths: [] }]
let activeCollectionFilter = 'all'; // 'all' | 'favorites' | collectionId
let pendingCollectionPaths = [];

let libraries = [];
let currentLibrary = null;
let selectedLibraryId = null;
let pendingLibraryAction = null;
let isFolderWatching = false;
let isSyncingFolder = false;

// Filters & search
let searchMode = 'tags'; // 'tags' | 'ai'
let activeDedupFilter = 'all'; // 'all' | 'unique' | 'diffsize'
let dedupHiddenPaths = new Set(); // Lower-resolution copies hidden in 'unique' mode
let dedupDiffSizePaths = new Set(); // Same-content items with differing sizes shown in 'diffsize' mode
let dupScanMode = 'diffsize'; // 'diffsize' | 'visual'
let activeColorFilter = null;
let activeMediaFilter = 'all'; // 'all' | 'static' | 'video'
let activeScoreFilter = 0;
let filterRunId = 0;
let filterDebounceTimer = null;

// View & sorting
let is3D = false;
let currentSort = 'semantic'; // 'semantic' | 'similarity' | 'vibe' | 'color' | 'lightness' | 'grid'
let semanticLayout = 'som'; // 'som' | 'umap'
let similarityEngine = 'hybrid'; // 'hybrid' | 'semantic' | 'visual'
let similarityReferenceImage = null;
let similarityMaxImages = Math.max(0, Math.min(200, parseInt(localStorage.getItem('similarityMaxImages') || '0', 10) || 0));
let vibeAnchorStart = null;
let vibeAnchorEnd = null;
let isAnalyzing = false;

// Moodboard mode & generator state
let moodboardSource = localStorage.getItem('moodboardSource') || 'similar'; // 'similar' | 'vibe' | 'color' | 'best' | 'prompt' | 'mix'
let moodboardLayout = localStorage.getItem('moodboardLayout') || 'masonry'; // 'masonry' | 'hero' | 'grid'
let moodboardFormat = localStorage.getItem('moodboardFormat') || 'auto'; // 'auto' | '16:9' | 'a4' | '4:5' | '1:1' | 'custom'
let moodboardOrientation = localStorage.getItem('moodboardOrientation') || 'default'; // 'default' | 'flipped'
let moodboardCustomW = Math.max(1, parseInt(localStorage.getItem('moodboardCustomW') || '1920', 10) || 1920);
let moodboardCustomH = Math.max(1, parseInt(localStorage.getItem('moodboardCustomH') || '1080', 10) || 1080);
let moodboardMaxImages = Math.max(6, Math.min(120, parseInt(localStorage.getItem('moodboardMaxImages') || '24', 10) || 24));
let moodboardDiverse = localStorage.getItem('moodboardDiverse') !== 'false';
let moodboardSeed = 0;
let moodboardAnchorImage = null;
let currentMoodboardFrame = null;

// Duplicates modal state
let duplicateClusters = [];
let duplicateTrashSelection = new Set();

// World dimensions (2D & 3D)
let currentWorldWidth = 4000;
let currentWorldHeight = 4000;
let currentWorldDepth = 4000;

// Camera state
let scale = 1;
let pointX = 0;
let pointY = 0;
let rotX = -12;
let rotY = 20;
let transX = 0;
let transY = 0;
let camZ = 2600;
let camAnim = null;

// Input / interaction state
let isDragging = false;
let isMarqueeDragging = false;
let didDrag = false;
let dragMode = 'pan'; // 'pan' | 'rotate' | 'marquee'
let dragStartX = 0;
let dragStartY = 0;
let lastMouseX = 0;
let lastMouseY = 0;
let isSpacePressed = false;
let isShiftPressed = false;
let isHighlighting = false;
let contextTarget = null;

// 3D Auto-Orbit (OFF by default — user can toggle manually)
let isAutoMoveEnabled = false;
let driftTime = 0;
let driftVelRotY = 0.08;
let driftVelRotX = 0.015;
let targetVelRotY = 0.08;
let targetVelRotX = 0.015;

// Discovery Mode (Context-aware semantic flight from image to image)
let isDiscoveryActive = false;
let discoveryPace = 'normal'; // 'slow' | 'normal' | 'fast'
let discoveryStyle = localStorage.getItem('discoveryStyle') || 'focus'; // 'focus' | 'scan'
let discoveryZoom = Math.max(40, Math.min(200, parseInt(localStorage.getItem('discoveryZoom') || '100', 10) || 100));
let discoveryTimer = null;
let discoveryCurrentPath = null;
let discoveryVisited = [];
let discoveryTrail = [];
let discoveryContextText = '';
let discoveryDwellPhase = 0;

// Smooth organic camera inertia & damped wheel zoom
let inertiaX = 0;
let inertiaY = 0;
let inertiaRotX = 0;
let inertiaRotY = 0;
let smoothZoom = null; // { targetScale, anchorX, anchorY, worldX, worldY } or { targetCamZ }
let lastAnimNow = performance.now();

// Fullscreen & Data Overlay state
let isFullscreen = false;
let uiHiddenBeforeFullscreen = null;
let isDataOverlayEnabled = localStorage.getItem('dataOverlay') === 'true';
let overlayPreviewMode = localStorage.getItem('overlayPreviewMode') || 'auto'; // 'auto' | 'always'
let overlayPreviewSize = Math.max(260, Math.min(640, parseInt(localStorage.getItem('overlayPreviewSize') || '360', 10) || 360));
let overlayPreviewHeight = parseInt(localStorage.getItem('overlayPreviewHeight') || '0', 10) || 0;
let highlightClearTimer = null;

// Lightbox state
let currentLightboxIndex = -1;
let currentLightboxItem = null;

// DOM refs
const mainEl = document.getElementById('main');
const renderCanvas = document.getElementById('render-canvas');
const statusDiv = document.getElementById('status');
const statusDescDiv = document.getElementById('status-description');
const semanticInfoDiv = document.getElementById('semantic-info');
const fpsCounterEl = document.getElementById('fps-counter');
const zoomInfoEl = document.getElementById('zoom-info');
const countInfoEl = document.getElementById('count-info');
const lightboxEl = document.getElementById('lightbox');
const lightboxImg = document.getElementById('lightbox-img');
const lightboxVideo = document.getElementById('lightbox-video');
const contextMenuEl = document.getElementById('context-menu');

// ============================================
// UTILITIES
// ============================================

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function getFullMediaUrl(item) {
    if (!item) return '';
    if (isElectron && item.path) {
        return `vv-file://media?p=${encodeURIComponent(item.path)}`;
    }
    return item.url || item.thumbUrl || '';
}

function getThumbUrl(item) {
    if (!item) return '';
    if (item.thumbnailData) return item.thumbnailData;
    if (isElectron && item.path) {
        return `vv-thumb://image?p=${encodeURIComponent(item.path)}`;
    }
    return item.thumbUrl || item.url || '';
}

function isVideoFile(filePath) {
    return Boolean(filePath && /\.(mp4|webm)$/i.test(filePath));
}

function getFileExt(filePath) {
    if (!filePath) return '';
    const dot = filePath.lastIndexOf('.');
    return dot >= 0 ? filePath.slice(dot + 1).toUpperCase() : '';
}

function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function rgbToHex(c) {
    if (!c || c.length < 3) return '#000000';
    return '#' + c.slice(0, 3).map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('').toUpperCase();
}

function formatTimeAgo(ts) {
    if (!ts) return 'Never';
    const diffMs = Date.now() - ts;
    const mins = Math.floor(diffMs / 60000);
    if (mins < 1) return 'Just now';
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(diffMs / 3600000);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(diffMs / 86400000);
    if (days < 7) return `${days}d ago`;
    return new Date(ts).toLocaleDateString();
}

function showToast(message, duration = 2200) {
    const container = document.getElementById('toast-container');
    if (!container) return;

    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.textContent = message;
    container.appendChild(toast);

    requestAnimationFrame(() => toast.classList.add('visible'));

    setTimeout(() => {
        toast.classList.remove('visible');
        setTimeout(() => toast.remove(), 220);
    }, duration);
}

// ============================================
// VECTOR SIMILARITY (SIGLIP + DINOV2 HYBRID)
// ============================================

function cosineSimilarity(a, b) {
    if (!a || !b || a.length !== b.length) return 0;
    let dot = 0, normA = 0, normB = 0;
    for (let i = 0; i < a.length; i++) {
        dot += a[i] * b[i];
        normA += a[i] * a[i];
        normB += b[i] * b[i];
    }
    const denom = Math.sqrt(normA) * Math.sqrt(normB);
    return denom > 0 ? dot / denom : 0;
}

function normalizeVec(v) {
    let normSq = 0;
    for (let i = 0; i < v.length; i++) normSq += v[i] * v[i];
    const norm = Math.sqrt(normSq);
    if (norm === 0) return Array.from(v);
    const out = new Array(v.length);
    for (let i = 0; i < v.length; i++) out[i] = v[i] / norm;
    return out;
}

function computeSimilarity(imgA, imgB, engine = similarityEngine) {
    const hasSem = Boolean(imgA.features && imgB.features);
    const hasVis = Boolean(imgA.visualFeatures && imgB.visualFeatures);

    if (engine === 'visual' && hasVis) {
        return cosineSimilarity(imgA.visualFeatures, imgB.visualFeatures);
    }
    if (engine === 'semantic' && hasSem) {
        return cosineSimilarity(imgA.features, imgB.features);
    }
    if (hasSem && hasVis) {
        return 0.55 * cosineSimilarity(imgA.features, imgB.features) +
               0.45 * cosineSimilarity(imgA.visualFeatures, imgB.visualFeatures);
    }
    if (hasSem) return cosineSimilarity(imgA.features, imgB.features);
    if (hasVis) return cosineSimilarity(imgA.visualFeatures, imgB.visualFeatures);
    return 0;
}

function getCombinedEmbedding(img) {
    if (img.features && img.visualFeatures) {
        const s = normalizeVec(img.features);
        const v = normalizeVec(img.visualFeatures);
        return s.concat(v);
    }
    if (img.features) return normalizeVec(img.features);
    if (img.visualFeatures) return normalizeVec(img.visualFeatures);
    return null;
}

function findMasterImageByPath(filePath) {
    return images.find(img => img.path === filePath) || null;
}

// ============================================
// CANVAS RENDERER INITIALIZATION
// ============================================

let renderer = null;
if (renderCanvas) {
    renderer = new CanvasRenderer(renderCanvas, {
        worldSize: 4000,
        gridDotSize: 40,
        imageSize2D: 84,
        imageSize3D: 84
    });

    renderer.onHover = (item, index) => {
        if (item) {
            if (highlightClearTimer) {
                clearTimeout(highlightClearTimer);
                highlightClearTimer = null;
            }
            hoveredIndex = index;
            if (!pinnedItem) {
                renderInspector(item, false);
                if (!isShiftPressed) updateDataOverlay(item);
            }
            if (isShiftPressed && !isMarqueeDragging) {
                highlightNeighbors(index);
            }
        } else {
            hoveredIndex = -1;
            if (!pinnedItem && !isDiscoveryActive) {
                clearInspector();
                if (!isShiftPressed) updateDataOverlay(null);
            }
            if (isHighlighting && !(isDiscoveryActive && discoveryStyle === 'scan')) {
                const keepSimilarityWeb = currentSort === 'similarity' && Boolean(similarityReferenceImage) && !isShiftPressed;
                if (keepSimilarityWeb) {
                    // Preserve Find Similar connection web while browsing neighbors
                } else if (isShiftPressed) {
                    // Grace debounce so crossing tiny gaps between tiles never flashes the scan effect
                    if (highlightClearTimer) clearTimeout(highlightClearTimer);
                    highlightClearTimer = setTimeout(() => {
                        highlightClearTimer = null;
                        if (hoveredIndex === -1 && !(isDiscoveryActive && discoveryStyle === 'scan')) {
                            clearHighlight();
                        }
                    }, 180);
                } else {
                    clearHighlight();
                }
            }
        }
    };

    renderer.onClick = (item, index, event) => {
        hideContextMenu();
        if (didDrag) return;

        // Ctrl/Cmd + Click toggles item in multi-select
        if (item && event && (event.ctrlKey || event.metaKey)) {
            toggleMultiSelectPath(item.path);
            return;
        }

        if (item) {
            if (selectedPaths.size > 0) clearMultiSelection();
            pinSelection(item);
            if (event && event.altKey) {
                focusOnItem(item);
            }
        } else {
            if (selectedPaths.size > 0) clearMultiSelection();
            unpinSelection();
            clearHighlight();
        }
    };

    renderer.onDoubleClick = (item, index) => {
        hideContextMenu();
        if (item) {
            showLightbox(index);
        }
    };

    renderer.onRightClick = (item, index, event) => {
        if (!item) {
            hideContextMenu();
            return;
        }
        if (event && event.ctrlKey) {
            hideContextMenu();
            setVibeAnchorAuto(item);
            return;
        }
        openContextMenu(event.clientX, event.clientY, item, index);
    };

    renderCanvas.addEventListener('mousemove', (e) => renderer.handleMouseMove(e));
    renderCanvas.addEventListener('click', (e) => renderer.handleClick(e));
    renderCanvas.addEventListener('dblclick', (e) => renderer.handleDoubleClick(e));
    renderCanvas.addEventListener('contextmenu', (e) => renderer.handleRightClick(e));
}

// ============================================
// MULTI-SELECT & SELECTION BAR
// ============================================

function toggleMultiSelectPath(filePath) {
    if (!filePath) return;
    if (selectedPaths.has(filePath)) selectedPaths.delete(filePath);
    else selectedPaths.add(filePath);
    syncSelectionUi();
}

function clearMultiSelection() {
    if (selectedPaths.size === 0) return;
    selectedPaths.clear();
    syncSelectionUi();
}

function syncSelectionUi() {
    if (renderer) renderer.setMarkers({ selectedPaths });
    const bar = document.getElementById('selection-bar');
    const countEl = document.getElementById('selection-count');
    if (bar && countEl) {
        if (selectedPaths.size > 0) {
            countEl.textContent = `${selectedPaths.size} SELECTED`;
            bar.style.display = 'flex';
        } else {
            bar.style.display = 'none';
        }
    }
}

function batchFavoriteSelected() {
    if (selectedPaths.size === 0) return;
    const allFav = Array.from(selectedPaths).every(p => favoritesSet.has(p));
    selectedPaths.forEach(p => {
        if (allFav) favoritesSet.delete(p);
        else favoritesSet.add(p);
    });
    saveCollectionsState();
    renderCollectionsSidebar();
    if (renderer) renderer.setMarkers({ favoritePaths: favoritesSet });
    if (pinnedItem) renderInspector(pinnedItem, true);
    showToast(allFav ? `Removed ${selectedPaths.size} from Favorites` : `Added ${selectedPaths.size} to Favorites`);
}

function promptAddSelectedToCollection() {
    if (selectedPaths.size === 0) return;
    openCollectionModal(Array.from(selectedPaths));
}

async function batchExportFiles() {
    if (!isElectron || selectedPaths.size === 0) return;
    const res = await window.electronAPI.exportFiles(Array.from(selectedPaths));
    if (res && res.success) {
        showToast(`Exported ${res.copied} files`);
    }
}

async function batchExportContactSheet() {
    if (!isElectron) return;
    const paths = selectedPaths.size > 0
        ? Array.from(selectedPaths)
        : currentVisibleImages.map(i => i.path);
    if (paths.length === 0) return;

    const title = currentLibrary ? currentLibrary.name : 'VectorVision';
    showToast('Rendering contact sheet...');
    const res = await window.electronAPI.exportContactSheet({
        filePaths: paths,
        title,
        columns: Math.min(8, Math.max(3, Math.ceil(Math.sqrt(paths.length))))
    });
    if (res && res.success) {
        showToast(`Saved Contact Sheet (${res.count} assets)`);
    } else if (res && !res.canceled) {
        showToast(res.error || 'Export failed');
    }
}

async function batchTrashSelected() {
    if (!isElectron || selectedPaths.size === 0) return;
    await trashImagePaths(Array.from(selectedPaths));
}

// ============================================
// COLLECTIONS & FAVORITES
// ============================================

async function loadCollectionsState() {
    favoritesSet = new Set();
    collections = [];
    activeCollectionFilter = 'all';

    if (!isElectron || !currentLibrary) {
        renderCollectionsSidebar();
        return;
    }

    try {
        const data = await window.electronAPI.loadCollections(currentLibrary.id);
        favoritesSet = new Set(data.favorites || []);
        collections = Array.isArray(data.collections) ? data.collections : [];
    } catch (err) {
        console.warn('Could not load collections:', err);
    }
    if (renderer) renderer.setMarkers({ favoritePaths: favoritesSet });
    renderCollectionsSidebar();
}

async function saveCollectionsState() {
    if (!isElectron || !currentLibrary) return;
    try {
        await window.electronAPI.saveCollections({
            favorites: Array.from(favoritesSet),
            collections
        }, currentLibrary.id);
    } catch (err) {
        console.error('Failed to save collections:', err);
    }
}

function toggleFavoritePath(filePath) {
    if (!filePath) return;
    if (favoritesSet.has(filePath)) {
        favoritesSet.delete(filePath);
        showToast('Removed from Favorites');
    } else {
        favoritesSet.add(filePath);
        showToast('Added to Favorites ★');
    }
    saveCollectionsState();
    renderCollectionsSidebar();
    if (renderer) renderer.setMarkers({ favoritePaths: favoritesSet });
    if (pinnedItem && pinnedItem.path === filePath) renderInspector(pinnedItem, true);
    if (activeCollectionFilter === 'favorites') applyFilters();
}

function selectCollectionFilter(colId) {
    activeCollectionFilter = colId;
    renderCollectionsSidebar();
    applyFilters();
}

function deleteCollection(colId) {
    collections = collections.filter(c => c.id !== colId);
    if (activeCollectionFilter === colId) activeCollectionFilter = 'all';
    saveCollectionsState();
    renderCollectionsSidebar();
    applyFilters();
    showToast('Collection removed');
}

function renderCollectionsSidebar() {
    const el = document.getElementById('collections-list');
    if (!el) return;

    const existingSet = new Set(images.map(i => i.path));
    const favCount = images.length > 0
        ? Array.from(favoritesSet).filter(p => existingSet.has(p)).length
        : favoritesSet.size;

    let html = `
        <div class="collection-row ${activeCollectionFilter === 'all' ? 'active' : ''}" onclick="selectCollectionFilter('all')">
            <span class="collection-row-name">All Archive</span>
            <span class="collection-row-meta">${images.length}</span>
        </div>
        <div class="collection-row ${activeCollectionFilter === 'favorites' ? 'active' : ''}" onclick="selectCollectionFilter('favorites')">
            <span class="collection-row-name">★ Favorites</span>
            <span class="collection-row-meta">${favCount}</span>
        </div>
    `;

    collections.forEach(col => {
        const count = images.length > 0
            ? col.paths.filter(p => existingSet.has(p)).length
            : col.paths.length;
        html += `
            <div class="collection-row ${activeCollectionFilter === col.id ? 'active' : ''}" onclick="selectCollectionFilter('${escapeHtml(col.id)}')">
                <span class="collection-row-name" title="${escapeHtml(col.name)}">${escapeHtml(col.name)}</span>
                <span class="collection-row-meta">
                    <span>${count}</span>
                    <button class="collection-del-btn" onclick="event.stopPropagation(); deleteCollection('${escapeHtml(col.id)}')" title="Delete collection">✕</button>
                </span>
            </div>
        `;
    });

    el.innerHTML = html;
}

function promptCreateCollection() {
    openCollectionModal(selectedPaths.size > 0 ? Array.from(selectedPaths) : []);
}

function openCollectionModal(pathsToAssign = []) {
    pendingCollectionPaths = pathsToAssign;
    const modal = document.getElementById('collection-modal');
    const titleEl = document.getElementById('collection-modal-title');
    const pickEl = document.getElementById('collection-existing-list');
    const input = document.getElementById('collection-name-input');

    if (titleEl) {
        titleEl.textContent = pathsToAssign.length > 0
            ? `Add ${pathsToAssign.length} ${pathsToAssign.length === 1 ? 'Item' : 'Items'} to Collection`
            : 'New Collection';
    }

    if (pickEl) {
        if (pathsToAssign.length > 0 && collections.length > 0) {
            pickEl.style.display = 'flex';
            pickEl.innerHTML = '';
            collections.forEach(col => {
                const btn = document.createElement('button');
                btn.className = 'collection-pick-btn';
                btn.innerHTML = `<span>${escapeHtml(col.name)}</span><span>${col.paths.length}</span>`;
                btn.onclick = () => assignPathsToCollection(col.id, pendingCollectionPaths);
                pickEl.appendChild(btn);
            });
        } else {
            pickEl.style.display = 'none';
        }
    }

    if (input) {
        input.value = '';
        modal.style.display = 'flex';
        input.focus();
    }
}

function assignPathsToCollection(colId, paths) {
    const col = collections.find(c => c.id === colId);
    if (!col) return;
    const set = new Set(col.paths);
    paths.forEach(p => set.add(p));
    col.paths = Array.from(set);
    saveCollectionsState();
    renderCollectionsSidebar();
    closeCollectionModal();
    showToast(`Added ${paths.length} to "${col.name}"`);
}

function confirmCollectionModal() {
    const input = document.getElementById('collection-name-input');
    const name = input ? input.value.trim() : '';
    if (!name) return;

    const newCol = {
        id: 'col_' + Date.now(),
        name,
        paths: Array.from(new Set(pendingCollectionPaths))
    };
    collections.push(newCol);
    saveCollectionsState();
    renderCollectionsSidebar();
    closeCollectionModal();
    showToast(`Created "${name}"`);
}

function closeCollectionModal() {
    document.getElementById('collection-modal').style.display = 'none';
    pendingCollectionPaths = [];
}

// ============================================
// SAFE TRASH REMOVAL
// ============================================

async function trashImagePaths(pathsToTrash) {
    if (!isElectron || !pathsToTrash || pathsToTrash.length === 0) return;

    const confirmed = await customConfirm(
        'MOVE TO TRASH',
        `Move ${pathsToTrash.length} ${pathsToTrash.length === 1 ? 'file' : 'files'} to the system Trash / Recycle Bin?`
    );
    if (!confirmed) return;

    const res = await window.electronAPI.trashFiles(pathsToTrash);
    const trashedSet = new Set(res.trashed || []);
    if (trashedSet.size === 0) {
        showToast('Could not move files to Trash');
        return;
    }

    images = images.filter(img => !trashedSet.has(img.path));
    trashedSet.forEach(p => {
        selectedPaths.delete(p);
        favoritesSet.delete(p);
    });
    collections.forEach(col => {
        col.paths = col.paths.filter(p => !trashedSet.has(p));
    });

    if (pinnedItem && trashedSet.has(pinnedItem.path)) {
        unpinSelection();
    }

    await saveData();
    await saveCollectionsState();
    await updateLibraryImageCount();
    syncSelectionUi();
    renderCollectionsSidebar();
    if (renderer) renderer.setMarkers({ favoritePaths: favoritesSet });
    applyFilters();
    showToast(`Moved ${trashedSet.size} ${trashedSet.size === 1 ? 'file' : 'files'} to Trash`);
}

// ============================================
// INSPECTOR (HOVER + PINNED)
// ============================================

function pinSelection(item) {
    const master = findMasterImageByPath(item.path) || item;
    pinnedItem = master;
    if (renderer) renderer.setMarkers({ selectedPath: master.path });
    renderInspector(master, true);
    updateDataOverlay(master);
}

function unpinSelection() {
    if (!pinnedItem) return;
    pinnedItem = null;
    if (renderer) renderer.setMarkers({ selectedPath: null });
    clearInspector();
    updateDataOverlay(null);
}

function clearInspector() {
    const badge = document.getElementById('inspector-mode-badge');
    const unpinBtn = document.getElementById('inspector-unpin-btn');
    const actionsEl = document.getElementById('inspector-actions');
    const neighborsSec = document.getElementById('inspector-neighbors-section');
    const previewImg = document.getElementById('preview-img');
    const previewVideo = document.getElementById('preview-video');
    const placeholder = document.getElementById('preview-placeholder');

    if (badge) {
        badge.textContent = 'HOVER';
        badge.classList.remove('pinned');
    }
    if (unpinBtn) unpinBtn.style.display = 'none';
    if (actionsEl) actionsEl.style.display = 'none';
    if (neighborsSec) neighborsSec.style.display = 'none';

    if (previewVideo) {
        previewVideo.pause();
        previewVideo.removeAttribute('src');
        previewVideo.style.display = 'none';
    }
    if (previewImg) {
        previewImg.style.display = 'none';
        previewImg.removeAttribute('src');
    }
    if (placeholder) placeholder.style.display = 'block';

    if (semanticInfoDiv) {
        semanticInfoDiv.innerHTML = `
            <div class="inspector-empty-hint">
                Hover any image to inspect.<br>
                Click to pin · Shift+Drag to marquee-select.<br>
                Shift+Hover to highlight visual matches.
            </div>
        `;
    }
}

let previewLoadToken = 0;
let previewHiResTimer = null;

function renderInspector(item, isPinned) {
    const badge = document.getElementById('inspector-mode-badge');
    const unpinBtn = document.getElementById('inspector-unpin-btn');
    const actionsEl = document.getElementById('inspector-actions');
    const favBtn = document.getElementById('inspector-fav-btn');
    const neighborsSec = document.getElementById('inspector-neighbors-section');
    const previewImg = document.getElementById('preview-img');
    const previewVideo = document.getElementById('preview-video');
    const placeholder = document.getElementById('preview-placeholder');

    if (badge) {
        badge.textContent = isPinned ? 'PINNED' : 'HOVER';
        badge.classList.toggle('pinned', isPinned);
    }
    if (unpinBtn) unpinBtn.style.display = isPinned ? 'inline-block' : 'none';
    if (actionsEl) actionsEl.style.display = isPinned ? 'flex' : 'none';
    if (favBtn) {
        const isFav = favoritesSet.has(item.path);
        favBtn.classList.toggle('active', isFav);
        favBtn.textContent = isFav ? '★ Saved' : '★ Fav';
    }

    const token = ++previewLoadToken;
    if (previewHiResTimer) {
        clearTimeout(previewHiResTimer);
        previewHiResTimer = null;
    }

    const mediaUrl = getFullMediaUrl(item);
    const thumbFallback = getThumbUrl(item);

    if (isVideoFile(item.path)) {
        if (previewImg && thumbFallback) {
            previewImg.src = thumbFallback;
            previewImg.style.display = 'block';
        }
        if (placeholder) placeholder.style.display = 'none';
        if (previewVideo) {
            previewVideo.pause();
            previewVideo.style.display = 'none';
            const startVid = () => {
                if (token !== previewLoadToken) return;
                if (previewImg) previewImg.style.display = 'none';
                previewVideo.src = mediaUrl;
                previewVideo.style.display = 'block';
                previewVideo.play().catch(() => {});
            };
            if (isPinned) startVid();
            else previewHiResTimer = setTimeout(startVid, 220);
        }
    } else {
        if (previewVideo) {
            previewVideo.pause();
            previewVideo.removeAttribute('src');
            previewVideo.style.display = 'none';
        }
        if (previewImg && placeholder) {
            if (thumbFallback) {
                previewImg.src = thumbFallback;
                previewImg.style.display = 'block';
                placeholder.style.display = 'none';
            }
            const loadHiRes = () => {
                if (token !== previewLoadToken) return;
                const hiRes = new Image();
                hiRes.decoding = 'async';
                hiRes.onload = () => {
                    if (token !== previewLoadToken) return;
                    previewImg.src = mediaUrl;
                    previewImg.style.display = 'block';
                    placeholder.style.display = 'none';
                };
                hiRes.src = mediaUrl;
            };
            // Instant upgrade when pinned; debounced when sweeping cursor across 4,000+ tiles
            if (isPinned) loadHiRes();
            else previewHiResTimer = setTimeout(loadHiRes, 160);
        }
    }

    const ext = getFileExt(item.path);
    const dimText = (item.width && item.height) ? `${item.width}×${item.height}` : '';
    const sizeText = formatBytes(item.size);
    const dateText = item.created ? new Date(item.created).toLocaleDateString() : '';
    const subParts = [dimText, sizeText, dateText].filter(Boolean).join(' · ');

    let html = `
        <div class="meta-header-block">
            <div class="meta-filename" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
            <div class="meta-sub-row">
                ${ext ? `<span class="format-badge">${escapeHtml(ext)}</span>` : ''}
                <span>${escapeHtml(subParts)}</span>
            </div>
        </div>
    `;

    if (item._queryScore !== undefined) {
        html += `
            <div class="meta-field">
                <div class="score-row">
                    <span class="micro-label">PROMPT MATCH</span>
                    <span>${(item._queryScore * 100).toFixed(1)}%</span>
                </div>
            </div>
        `;
    } else if (item.similarity !== undefined && currentSort === 'similarity') {
        html += `
            <div class="meta-field">
                <div class="score-row">
                    <span class="micro-label">MATCH</span>
                    <span>${(item.similarity * 100).toFixed(1)}%</span>
                </div>
            </div>
        `;
    }

    if (item.aestheticScore !== undefined && item.aestheticScore !== null) {
        const pct = Math.max(0, Math.min(100, (item.aestheticScore / 10) * 100));
        const stars = '★'.repeat(Math.round(item.aestheticScore / 2));
        html += `
            <div class="meta-field">
                <div class="score-row">
                    <span class="micro-label">AESTHETIC</span>
                    <span>${item.aestheticScore.toFixed(2)} / 10 ${stars}</span>
                </div>
                <div class="score-bar-track"><div class="score-bar-fill" style="width:${pct}%"></div></div>
            </div>
        `;
    }

    if (item.keywords && item.keywords.length > 0) {
        const pills = item.keywords.map(k => {
            const name = k.className || k;
            return `<button class="inspector-tag-pill" data-tag="${escapeHtml(name)}" title="Filter by ${escapeHtml(name)}">${escapeHtml(name)}</button>`;
        }).join('');
        html += `
            <div class="meta-field">
                <span class="micro-label">TAGS</span>
                <div class="inspector-tags">${pills}</div>
            </div>
        `;
    }

    if (item.palette && item.palette.length > 0) {
        const swatches = item.palette.map(c => {
            const hex = rgbToHex(c);
            return `<div class="palette-swatch" data-rgb="${c[0]},${c[1]},${c[2]}" style="background:rgb(${c[0]},${c[1]},${c[2]})" title="${hex} — Click to filter"></div>`;
        }).join('');
        html += `
            <div class="meta-field">
                <span class="micro-label">PALETTE</span>
                <div class="inspector-palette">${swatches}</div>
            </div>
        `;
    }

    if (semanticInfoDiv) {
        semanticInfoDiv.innerHTML = html;

        semanticInfoDiv.querySelectorAll('.inspector-tag-pill').forEach(btn => {
            btn.onclick = () => {
                setSearchMode('tags');
                const searchInput = document.getElementById('search-input');
                if (searchInput) {
                    searchInput.value = btn.dataset.tag;
                    searchImages();
                }
            };
        });

        semanticInfoDiv.querySelectorAll('.palette-swatch').forEach(sw => {
            sw.onclick = () => {
                const rgb = sw.dataset.rgb.split(',').map(Number);
                filterByColor(rgb);
            };
        });
    }

    if (isPinned && neighborsSec) {
        renderInspectorNeighbors(item);
    } else if (neighborsSec) {
        neighborsSec.style.display = 'none';
    }
}

function renderInspectorNeighbors(target) {
    const sec = document.getElementById('inspector-neighbors-section');
    const grid = document.getElementById('inspector-neighbors-grid');
    const engineLabel = document.getElementById('inspector-neighbors-engine');
    if (!sec || !grid) return;

    if (!target.features && !target.visualFeatures) {
        sec.style.display = 'none';
        return;
    }

    const scored = [];
    for (let i = 0; i < images.length; i++) {
        const cand = images[i];
        if (cand.path === target.path) continue;
        if (!cand.features && !cand.visualFeatures) continue;
        scored.push({ img: cand, sim: computeSimilarity(target, cand) });
    }

    scored.sort((a, b) => b.sim - a.sim);
    const top6 = scored.slice(0, 6);

    if (top6.length === 0) {
        sec.style.display = 'none';
        return;
    }

    if (engineLabel) engineLabel.textContent = similarityEngine.toUpperCase();
    grid.innerHTML = '';

    top6.forEach(({ img, sim }) => {
        const btn = document.createElement('button');
        btn.className = 'neighbor-thumb';
        btn.title = `${img.name} (${Math.round(sim * 100)}% match)`;
        btn.innerHTML = `
            <img src="${escapeHtml(getThumbUrl(img))}" loading="lazy" alt="">
            <span class="neighbor-sim">${Math.round(sim * 100)}%</span>
        `;
        btn.onclick = () => {
            pinSelection(img);
            const visibleMatch = currentVisibleImages.find(v => v.path === img.path);
            if (visibleMatch) focusOnItem(visibleMatch);
        };
        grid.appendChild(btn);
    });

    sec.style.display = 'flex';
}

function inspectorAction(action) {
    if (!pinnedItem) return;
    performItemAction(action, pinnedItem);
}

// ============================================
// CONTEXT MENU & ITEM ACTIONS
// ============================================

function openContextMenu(clientX, clientY, item, index) {
    if (!contextMenuEl) return;
    contextTarget = { item, index };
    contextMenuEl.style.display = 'flex';

    const menuW = 220;
    const menuH = 330;
    const left = Math.min(clientX, window.innerWidth - menuW - 8);
    const top = Math.min(clientY, window.innerHeight - menuH - 8);
    contextMenuEl.style.left = `${Math.max(8, left)}px`;
    contextMenuEl.style.top = `${Math.max(8, top)}px`;
}

function hideContextMenu() {
    if (contextMenuEl) contextMenuEl.style.display = 'none';
    contextTarget = null;
}

function contextMenuAction(action) {
    const target = contextTarget;
    hideContextMenu();
    if (!target || !target.item) return;

    if (action === 'lightbox') {
        showLightbox(target.index);
        return;
    }
    if (action === 'focus') {
        pinSelection(target.item);
        focusOnItem(target.item);
        return;
    }
    performItemAction(action, target.item);
}

async function performItemAction(action, item) {
    const master = findMasterImageByPath(item.path) || item;

    if (action === 'lightbox') {
        const idx = currentVisibleImages.findIndex(v => v.path === master.path);
        if (idx >= 0) showLightbox(idx);
        else showLightboxItem(master);
    } else if (action === 'favorite') {
        toggleFavoritePath(master.path);
    } else if (action === 'add-collection') {
        openCollectionModal([master.path]);
    } else if (action === 'similar') {
        setReferenceImage(master);
        if (currentSort !== 'similarity') await setSorting('similarity');
        else await sortBySimilarity();
    } else if (action === 'moodboard') {
        await buildMoodboardFromItem(master);
    } else if (action === 'vibe-a') {
        setVibeAnchorSlot('start', master);
    } else if (action === 'vibe-b') {
        setVibeAnchorSlot('end', master);
    } else if (action === 'copy') {
        if (!isElectron || !master.path) return;
        const res = await window.electronAPI.copyToClipboard(master.path);
        showToast(res.success ? 'Copied to clipboard' : (res.error || 'Copy failed'));
    } else if (action === 'save') {
        if (!isElectron || !master.path) return;
        const res = await window.electronAPI.saveImage(master.path);
        if (res.success) showToast('Saved copy');
    } else if (action === 'folder') {
        if (!isElectron || !master.path) return;
        await window.electronAPI.openInFolder(master.path);
    } else if (action === 'trash') {
        await trashImagePaths([master.path]);
    }
}

document.addEventListener('mousedown', (e) => {
    if (contextMenuEl && contextMenuEl.style.display !== 'none' && !contextMenuEl.contains(e.target)) {
        hideContextMenu();
    }
});

// ============================================
// STATUS & LOADING OVERLAY
// ============================================

function updateStatus(code, description = null) {
    if (statusDiv) statusDiv.textContent = code;
    if (!statusDescDiv) return;

    if (description !== null) {
        statusDescDiv.textContent = description;
        return;
    }

    const descriptions = {
        'FILESYSTEM_SCAN': 'Scanning folder for supported media files...',
        'INIT_DB_LOAD': 'Loading binary vector index and metadata...',
        'LOADING_NATIVE_CLIP': 'Initializing ONNX models (SigLIP + DINOv2 + Aesthetic)...',
        'ANALYZING_NATIVE': 'Extracting semantic embeddings, visual vectors, colors & scores...',
        'MAPPING_SEMANTIC_2D': 'Training Self-Organizing Map for 2D semantic layout...',
        'MAPPING_SEMANTIC_3D': 'Training Self-Organizing Map for 3D spatial cloud...',
        'MAPPING_UMAP': 'Computing organic semantic islands via k-NN UMAP...',
        'MAPPING_COLOR_SPACE': 'Mapping images onto chromatic spectrum...',
        'MAPPING_LIGHTNESS': 'Sorting images by perceptual luminance...',
        'FORCING_RESCAN': 'Re-analyzing library with current ML models and labels...'
    };

    if (code.startsWith('TRAINING:')) {
        statusDescDiv.textContent = 'Organizing images by visual and semantic proximity...';
    } else if (code.startsWith('MAPPING:')) {
        statusDescDiv.textContent = 'Assigning images to nearest semantic map coordinates...';
    } else if (code.startsWith('NEIGHBORS:')) {
        statusDescDiv.textContent = 'Finding nearest semantic neighbors for organic layout...';
    } else if (code.startsWith('LAYOUT:') || code.startsWith('UMAP:')) {
        statusDescDiv.textContent = 'Optimizing organic island positions...';
    } else if (descriptions[code]) {
        statusDescDiv.textContent = descriptions[code];
    }
}

function setLoading(active, showCancel = false) {
    const overlay = document.getElementById('loading-overlay');
    const cancelBtn = document.getElementById('cancel-analysis-btn');
    if (overlay) overlay.style.display = active ? 'flex' : 'none';
    if (cancelBtn) {
        cancelBtn.style.display = showCancel ? 'block' : 'none';
        cancelBtn.disabled = false;
        cancelBtn.textContent = 'Cancel & Keep Progress';
    }
    if (!active) {
        const modelEl = document.getElementById('model-system-status');
        if (modelEl) modelEl.style.display = 'none';
    }
}

async function cancelActiveAnalysis() {
    if (!isElectron || !isAnalyzing) return;
    const cancelBtn = document.getElementById('cancel-analysis-btn');
    if (cancelBtn) {
        cancelBtn.disabled = true;
        cancelBtn.textContent = 'Stopping after current image...';
    }
    await window.electronAPI.cancelAnalysis();
}

// ============================================
// UI TOGGLES & CONTROLS
// ============================================

function setSidebarTab(tab) {
    const valid = ['explore', 'view', 'discover'].includes(tab) ? tab : 'explore';
    localStorage.setItem('sidebarTab', valid);
    ['explore', 'view', 'discover'].forEach(t => {
        document.getElementById(`stab-${t}`)?.classList.toggle('active', t === valid);
        document.getElementById(`stab-panel-${t}`)?.classList.toggle('active', t === valid);
    });
}

function toggleSidebarSection(id) {
    const el = document.getElementById(id);
    if (!el) return;
    const chevron = el.parentElement.querySelector('.chevron');
    const isHidden = el.style.display === 'none';
    el.style.display = isHidden ? 'flex' : 'none';
    if (chevron) chevron.style.transform = isHidden ? 'rotate(0deg)' : 'rotate(-90deg)';
}

function setUiHidden(hidden) {
    const isHidden = Boolean(hidden);
    document.body.classList.toggle('ui-hidden', isHidden);
    const btn = document.getElementById('sidebar-hide-btn');
    if (btn) btn.textContent = isHidden ? 'Show UI' : 'Hide UI';
    if (isFullscreen) {
        if (!isHidden) clearFullscreenTimers();
        else {
            scheduleFullscreenIdle();
            scheduleFullscreenAutoDiscovery();
        }
    }
}

function toggleUI() {
    setUiHidden(!document.body.classList.contains('ui-hidden'));
}

async function toggleFullscreenMode() {
    if (isElectron && window.electronAPI.toggleFullscreen) {
        const res = await window.electronAPI.toggleFullscreen();
        syncFullscreenUi(Boolean(res && res.isFullscreen));
    } else if (document.fullscreenElement) {
        await document.exitFullscreen().catch(() => {});
        syncFullscreenUi(false);
    } else {
        await document.documentElement.requestFullscreen().catch(() => {});
        syncFullscreenUi(true);
    }
}

let fsIdleTimer = null;
let fsPeekHideTimer = null;
let fsAutoDiscoveryTimer = null;
const FS_AUTO_DISCOVERY_MS = 10000;

function hasOpenModalOrOverlay() {
    const ids = [
        'lightbox',
        'loading-overlay',
        'duplicates-modal',
        'export-db-modal',
        'collection-modal',
        'library-modal',
        'library-selection-modal',
        'start-popup'
    ];
    for (let i = 0; i < ids.length; i++) {
        const el = document.getElementById(ids[i]);
        if (el && el.style.display && el.style.display !== 'none') return true;
    }
    const activeTag = document.activeElement?.tagName;
    if (activeTag === 'INPUT' || activeTag === 'TEXTAREA') return true;
    return false;
}

function clearFullscreenAutoDiscovery() {
    if (fsAutoDiscoveryTimer) {
        clearTimeout(fsAutoDiscoveryTimer);
        fsAutoDiscoveryTimer = null;
    }
}

function scheduleFullscreenAutoDiscovery() {
    clearFullscreenAutoDiscovery();
    if (!isFullscreen || isDiscoveryActive) return;
    fsAutoDiscoveryTimer = setTimeout(() => {
        fsAutoDiscoveryTimer = null;
        if (
            isFullscreen &&
            !isDiscoveryActive &&
            !isDragging &&
            !isMarqueeDragging &&
            !isAnalyzing &&
            !hasOpenModalOrOverlay() &&
            currentVisibleImages.length >= 2
        ) {
            startDiscoveryMode();
        }
    }, FS_AUTO_DISCOVERY_MS);
}

function clearFullscreenTimers() {
    if (fsIdleTimer) { clearTimeout(fsIdleTimer); fsIdleTimer = null; }
    if (fsPeekHideTimer) { clearTimeout(fsPeekHideTimer); fsPeekHideTimer = null; }
    clearFullscreenAutoDiscovery();
    document.body.classList.remove('fs-hud-peek', 'fs-cursor-hidden');
}

function scheduleFullscreenIdle() {
    if (fsIdleTimer) clearTimeout(fsIdleTimer);
    if (!isFullscreen || !document.body.classList.contains('ui-hidden')) {
        document.body.classList.remove('fs-cursor-hidden');
        return;
    }
    fsIdleTimer = setTimeout(() => {
        if (isFullscreen && document.body.classList.contains('ui-hidden') && !isDragging && !document.body.classList.contains('fs-hud-peek')) {
            document.body.classList.add('fs-cursor-hidden');
        }
    }, 2000);
}

function initFullscreenExperience() {
    if (window.__vvFsBound) return;
    window.__vvFsBound = true;

    const resetFsActivity = () => {
        if (!isFullscreen) return;
        scheduleFullscreenAutoDiscovery();
    };

    window.addEventListener('mousemove', (e) => {
        if (!isFullscreen) return;
        scheduleFullscreenAutoDiscovery();

        if (!document.body.classList.contains('ui-hidden')) return;
        document.body.classList.remove('fs-cursor-hidden');

        const nearBottom = e.clientY >= window.innerHeight - 92;
        const overHud = Boolean(e.target && e.target.closest && e.target.closest('#canvas-hud, #floating-show-ui'));

        if (nearBottom || overHud) {
            if (fsPeekHideTimer) { clearTimeout(fsPeekHideTimer); fsPeekHideTimer = null; }
            document.body.classList.add('fs-hud-peek');
        } else if (document.body.classList.contains('fs-hud-peek')) {
            if (!fsPeekHideTimer) {
                fsPeekHideTimer = setTimeout(() => {
                    fsPeekHideTimer = null;
                    document.body.classList.remove('fs-hud-peek');
                    scheduleFullscreenIdle();
                }, 650);
            }
        }

        if (!nearBottom && !overHud) {
            scheduleFullscreenIdle();
        }
    }, { passive: true });

    window.addEventListener('mousedown', resetFsActivity, { passive: true });
    window.addEventListener('wheel', resetFsActivity, { passive: true });
    window.addEventListener('keydown', resetFsActivity, { passive: true });

    document.addEventListener('fullscreenchange', () => {
        if (!isElectron) {
            syncFullscreenUi(Boolean(document.fullscreenElement));
        }
    });
}

function syncFullscreenUi(active) {
    const prev = isFullscreen;
    isFullscreen = Boolean(active);
    document.body.classList.toggle('fullscreen-mode', isFullscreen);

    // Automatically hide all UI chrome when entering fullscreen and restore previous state on exit
    if (isFullscreen && !prev) {
        uiHiddenBeforeFullscreen = document.body.classList.contains('ui-hidden');
        setUiHidden(true);
        document.body.classList.remove('fs-hud-peek', 'fs-cursor-hidden');
        scheduleFullscreenIdle();
        scheduleFullscreenAutoDiscovery();
        showToast('Fullscreen · ESC / F11 to exit', 2000);
    } else if (!isFullscreen && prev) {
        clearFullscreenTimers();
        if (uiHiddenBeforeFullscreen !== null) {
            setUiHidden(uiHiddenBeforeFullscreen);
            uiHiddenBeforeFullscreen = null;
        }
    }

    const sideBtn = document.getElementById('fullscreen-toggle-btn');
    const hudBtn = document.getElementById('hud-fullscreen-btn');
    if (sideBtn) {
        sideBtn.textContent = isFullscreen ? 'Exit Fullscreen' : 'Fullscreen';
        sideBtn.classList.toggle('active', isFullscreen);
    }
    if (hudBtn) {
        hudBtn.classList.toggle('active', isFullscreen);
        hudBtn.textContent = isFullscreen ? '✕' : '⛶';
        hudBtn.title = isFullscreen ? 'Exit Fullscreen [ESC / F11]' : 'Fullscreen [F11]';
    }

    // Re-sync HiDPI canvas cleanly to new monitor bounds
    if (renderer) {
        requestAnimationFrame(() => renderer.handleResize());
        setTimeout(() => renderer.handleResize(), 140);
    }
}

let dataOverlayHideTimer = null;

function toggleDataOverlay() {
    isDataOverlayEnabled = !isDataOverlayEnabled;
    localStorage.setItem('dataOverlay', String(isDataOverlayEnabled));
    syncDataOverlayUi();
    const activeItem = pinnedItem || (hoveredIndex >= 0 ? currentVisibleImages[hoveredIndex] : null);
    updateDataOverlay(activeItem);
}

function setOverlayPreviewSize(px, customHeight = null) {
    const clampedW = Math.max(260, Math.min(640, Math.round(px)));
    overlayPreviewSize = clampedW;
    localStorage.setItem('overlayPreviewSize', String(clampedW));

    const previewH = customHeight !== null
        ? Math.max(120, Math.min(620, Math.round(customHeight)))
        : Math.round(clampedW * 0.68);
    overlayPreviewHeight = customHeight !== null ? previewH : 0;
    if (overlayPreviewHeight > 0) localStorage.setItem('overlayPreviewHeight', String(overlayPreviewHeight));
    else localStorage.removeItem('overlayPreviewHeight');

    const el = document.getElementById('data-overlay');
    if (el) {
        el.style.setProperty('--overlay-width', `${clampedW}px`);
        el.style.setProperty('--overlay-preview-h', `${previewH}px`);
    }
    const slider = document.getElementById('preview-size-slider');
    const val = document.getElementById('preview-size-value');
    if (slider) slider.value = String(clampedW);
    if (val) val.textContent = `${clampedW}px`;
}

function nudgeOverlayPreviewSize(delta) {
    setOverlayPreviewSize(overlayPreviewSize + delta, null);
}

function resetOverlayWindow() {
    localStorage.removeItem('overlayPos');
    localStorage.removeItem('overlayPreviewHeight');
    overlayPreviewHeight = 0;
    const el = document.getElementById('data-overlay');
    if (el) {
        el.classList.remove('custom-pos');
        el.style.left = '';
        el.style.top = '';
        el.style.bottom = '';
    }
    setOverlayPreviewSize(360, null);
    showToast('Preview window reset');
}

function initOverlayWindowInteraction() {
    const el = document.getElementById('data-overlay');
    if (!el || el.dataset.interactiveBound) return;
    el.dataset.interactiveBound = '1';

    // Restore custom position if previously dragged
    try {
        const saved = JSON.parse(localStorage.getItem('overlayPos') || 'null');
        if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
            const maxX = Math.max(12, window.innerWidth - 180);
            const maxY = Math.max(12, window.innerHeight - 120);
            el.style.left = `${Math.max(8, Math.min(maxX, saved.x))}px`;
            el.style.top = `${Math.max(8, Math.min(maxY, saved.y))}px`;
            el.style.bottom = 'auto';
            el.classList.add('custom-pos');
        }
    } catch (_) {}

    // Prevent canvas pan/zoom when interacting with preview window
    el.addEventListener('wheel', (e) => e.stopPropagation(), { passive: true });

    let mode = null; // 'drag' | 'tl' | 'tr' | 'bl' | 'br'
    let startX = 0, startY = 0;
    let startLeft = 0, startTop = 0, startW = 360, startH = 245, startBoxH = 320;

    el.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        if (e.target.closest('button')) return;
        e.stopPropagation();
        e.preventDefault();

        const rect = el.getBoundingClientRect();
        const parentRect = (el.offsetParent || document.body).getBoundingClientRect();
        const previewEl = document.getElementById('data-overlay-preview');

        startX = e.clientX;
        startY = e.clientY;
        startLeft = rect.left - parentRect.left;
        startTop = rect.top - parentRect.top;
        startW = rect.width;
        startBoxH = rect.height;
        startH = previewEl && previewEl.offsetHeight > 0 ? previewEl.offsetHeight : Math.round(startW * 0.68);

        // Lock current position into top/left coordinates before moving/resizing
        el.style.left = `${startLeft}px`;
        el.style.top = `${startTop}px`;
        el.style.bottom = 'auto';
        el.classList.add('custom-pos');

        const corner = e.target.closest('.overlay-corner');
        mode = corner ? (corner.dataset.resize || 'br') : 'drag';
        el.classList.add(mode === 'drag' ? 'dragging' : 'resizing');
    });

    window.addEventListener('mousemove', (e) => {
        if (!mode) return;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        const parentRect = (el.offsetParent || document.body).getBoundingClientRect();

        if (mode === 'drag') {
            const nx = Math.max(8, Math.min(parentRect.width - startW - 8, startLeft + dx));
            const ny = Math.max(8, Math.min(parentRect.height - startBoxH - 8, startTop + dy));
            el.style.left = `${nx}px`;
            el.style.top = `${ny}px`;
            return;
        }

        // 4-corner resize keeping the opposite corner anchored like a native window
        const growRight = mode === 'tr' || mode === 'br';
        const growBottom = mode === 'bl' || mode === 'br';

        const rawW = growRight ? (startW + dx) : (startW - dx);
        const newW = Math.max(260, Math.min(640, Math.round(rawW)));
        const deltaW = newW - startW;

        const rawH = growBottom ? (startH + dy) : (startH - dy);
        const newH = Math.max(120, Math.min(620, Math.round(rawH)));
        const deltaH = newH - startH;

        if (!growRight) {
            el.style.left = `${Math.max(8, startLeft - deltaW)}px`;
        }
        if (!growBottom) {
            el.style.top = `${Math.max(8, startTop - deltaH)}px`;
        }
        setOverlayPreviewSize(newW, newH);
    });

    window.addEventListener('mouseup', () => {
        if (!mode) return;
        el.classList.remove('dragging', 'resizing');
        const curLeft = parseFloat(el.style.left);
        const curTop = parseFloat(el.style.top);
        if (Number.isFinite(curLeft) && Number.isFinite(curTop)) {
            localStorage.setItem('overlayPos', JSON.stringify({ x: Math.round(curLeft), y: Math.round(curTop) }));
        }
        mode = null;
    });
}

function setOverlayPreviewMode(mode) {
    overlayPreviewMode = mode === 'always' ? 'always' : 'auto';
    localStorage.setItem('overlayPreviewMode', overlayPreviewMode);
    document.getElementById('preview-mode-auto')?.classList.toggle('active', overlayPreviewMode === 'auto');
    document.getElementById('preview-mode-always')?.classList.toggle('active', overlayPreviewMode === 'always');
    const activeItem = pinnedItem || (hoveredIndex >= 0 ? currentVisibleImages[hoveredIndex] : null);
    if (activeItem) updateDataOverlay(activeItem);
}

function syncDataOverlayUi() {
    const sideBtn = document.getElementById('data-overlay-toggle');
    const hudBtn = document.getElementById('hud-overlay-btn');
    if (sideBtn) {
        sideBtn.textContent = `Overlay: ${isDataOverlayEnabled ? 'ON' : 'OFF'}`;
        sideBtn.classList.toggle('active', isDataOverlayEnabled);
    }
    if (hudBtn) hudBtn.classList.toggle('active', isDataOverlayEnabled);
    document.getElementById('preview-mode-auto')?.classList.toggle('active', overlayPreviewMode === 'auto');
    document.getElementById('preview-mode-always')?.classList.toggle('active', overlayPreviewMode === 'always');
    setOverlayPreviewSize(overlayPreviewSize, overlayPreviewHeight > 0 ? overlayPreviewHeight : null);
    if (renderer) renderer.setTelemetryOverlay(isDataOverlayEnabled);
}

function updateDataOverlay(item, options = {}) {
    const el = document.getElementById('data-overlay');
    if (!el) return;

    const { forceShow = false, showPreview = false, links = null, modeLabel = null } = options;
    const shouldShow = Boolean(item) && (isDataOverlayEnabled || forceShow);

    if (dataOverlayHideTimer) {
        clearTimeout(dataOverlayHideTimer);
        dataOverlayHideTimer = null;
    }

    if (!shouldShow) {
        el.classList.remove('visible');
        dataOverlayHideTimer = setTimeout(() => {
            dataOverlayHideTimer = null;
            if (!el.classList.contains('visible')) el.style.display = 'none';
        }, 480);
        return;
    }

    const previewWrap = document.getElementById('data-overlay-preview');
    const previewImg = document.getElementById('data-overlay-preview-img');
    const ctxEl = document.getElementById('data-overlay-context');
    const nodeEl = document.getElementById('data-overlay-node');
    const scoreEl = document.getElementById('data-overlay-score');
    const titleEl = document.getElementById('data-overlay-title');
    const coordsEl = document.getElementById('data-overlay-coords');
    const subEl = document.getElementById('data-overlay-sub');
    const vecEl = document.getElementById('data-overlay-vector');
    const linksEl = document.getElementById('data-overlay-links');
    const tagsEl = document.getElementById('data-overlay-tags');
    const palEl = document.getElementById('data-overlay-palette');

    // Focus Preview image on Shift+Hover, Discovery Link Scan, or Preview Mode = Always
    const displayPreview = Boolean(
        showPreview ||
        overlayPreviewMode === 'always' ||
        (isShiftPressed && isHighlighting) ||
        (isDiscoveryActive && discoveryStyle === 'scan')
    );
    if (previewWrap && previewImg) {
        if (displayPreview && item.path) {
            const isVid = /\.(mp4|webm)$/i.test(item.path);
            const src = isElectron
                ? (isVid
                    ? `vv-thumb://image?p=${encodeURIComponent(item.path)}`
                    : `vv-file://media?p=${encodeURIComponent(item.path)}`)
                : (item.url || item.thumbUrl || '');
            if (previewImg.dataset.srcPath !== item.path) {
                previewImg.dataset.srcPath = item.path;
                previewImg.src = src;
            }
            previewWrap.style.display = 'block';
        } else {
            previewWrap.style.display = 'none';
        }
    }

    const visIdx = currentVisibleImages.findIndex(v => v.path === item.path);
    if (nodeEl) {
        nodeEl.textContent = `NODE_${String(visIdx >= 0 ? visIdx + 1 : 0).padStart(4, '0')}`;
    }

    if (ctxEl) {
        if (modeLabel) {
            ctxEl.textContent = modeLabel;
        } else if (isShiftPressed && isHighlighting) {
            ctxEl.textContent = 'SHIFT · LINK SCAN';
        } else if (isDiscoveryActive && discoveryContextText) {
            ctxEl.textContent = discoveryContextText;
        } else {
            ctxEl.textContent = (pinnedItem && pinnedItem.path === item.path) ? 'FOCUSED' : 'INSPECT';
        }
    }

    if (scoreEl) {
        if (item.aestheticScore !== undefined && item.aestheticScore !== null) {
            scoreEl.textContent = `AES ${item.aestheticScore.toFixed(1)}`;
        } else {
            scoreEl.textContent = '';
        }
    }

    if (titleEl) titleEl.textContent = item.name || '';

    if (coordsEl) {
        const cxVal = is3D ? (item.x3 || 0) : (item.x || 0);
        const cyVal = is3D ? (item.y3 || 0) : (item.y || 0);
        const czVal = is3D ? (item.z3 || 0) : 0;
        const fmt = (n) => `${n >= 0 ? '+' : ''}${n.toFixed(1)}`;
        coordsEl.textContent = is3D
            ? `X ${fmt(cxVal)}   Y ${fmt(cyVal)}   Z ${fmt(czVal)}`
            : `X ${fmt(cxVal)}   Y ${fmt(cyVal)}   2D/${semanticLayout.toUpperCase()}`;
    }

    if (subEl) {
        const parts = [
            getFileExt(item.path),
            (item.width && item.height) ? `${item.width}×${item.height}` : '',
            formatBytes(item.size),
            item.created ? new Date(item.created).toLocaleDateString() : ''
        ].filter(Boolean);
        subEl.textContent = parts.join(' · ');
    }

    // Live 28-bar Vector Signature sparkline (Detroit Underground DUCD4 style)
    if (vecEl) {
        const feat = item.features;
        if (feat && feat.length >= 28) {
            const bars = 28;
            const stride = Math.max(1, Math.floor(feat.length / bars));
            let html = '';
            for (let b = 0; b < bars; b++) {
                const pct = Math.max(8, Math.min(100, Math.round(Math.abs(feat[b * stride]) * 950)));
                html += `<span class="vec-bar" style="height:${pct}%"></span>`;
            }
            vecEl.innerHTML = html;
            vecEl.style.display = 'flex';
        } else {
            vecEl.style.display = 'none';
        }
    }

    // Connected nodes readout during Shift+Hover link scan
    if (linksEl) {
        const activeLinks = Array.isArray(links) ? links.filter(l => l.item && l.item.path !== item.path).slice(0, 4) : [];
        if (activeLinks.length > 0) {
            linksEl.innerHTML = activeLinks.map((l, i) => {
                const nm = (l.item.name || '').replace(/\.[^/.]+$/, '');
                const shortNm = nm.length > 22 ? nm.slice(0, 21) + '…' : nm;
                const pct = Math.round(Math.max(0, l.sim) * 100);
                return `<div class="data-link-row"><span class="data-link-idx">${String(i + 1).padStart(2, '0')}</span><span class="data-link-pill">${escapeHtml(shortNm)}</span><span class="data-link-sim">${pct}%</span></div>`;
            }).join('');
            linksEl.style.display = 'flex';
        } else {
            linksEl.style.display = 'none';
            linksEl.innerHTML = '';
        }
    }

    if (tagsEl) {
        const skip = new Set(['static', 'video']);
        const tags = (item.keywords || [])
            .map(k => (k.className || k).trim())
            .filter(t => t && !skip.has(t.toLowerCase()))
            .slice(0, 5);
        tagsEl.innerHTML = tags.map(t => `<span class="data-overlay-tag">${escapeHtml(t)}</span>`).join('');
    }

    if (palEl) {
        if (item.palette && item.palette.length > 0) {
            const swatches = item.palette.slice(0, 5).map(c =>
                `<span class="data-overlay-swatch" style="background:rgb(${c[0]},${c[1]},${c[2]})"></span>`
            ).join('');
            palEl.innerHTML = `${swatches}<span class="data-overlay-hex">${rgbToHex(item.palette[0])}</span>`;
        } else {
            palEl.innerHTML = '';
        }
    }

    el.style.display = 'flex';
    requestAnimationFrame(() => el.classList.add('visible'));
}

function setCropMode(mode) {
    document.getElementById('crop-contain')?.classList.toggle('active', mode === 'contain');
    document.getElementById('crop-cover')?.classList.toggle('active', mode === 'cover');
    localStorage.setItem('cropMode', mode);
    if (renderer) renderer.setCropMode(mode);
}

function setSearchMode(mode) {
    searchMode = mode;
    document.getElementById('search-mode-tags')?.classList.toggle('active', mode === 'tags');
    document.getElementById('search-mode-ai')?.classList.toggle('active', mode === 'ai');

    const input = document.getElementById('search-input');
    if (input) {
        input.placeholder = mode === 'ai'
            ? 'Describe a scene (e.g. "red coat in rain")...'
            : 'Search tags, filenames... [/]';
        if (input.value.trim()) applyFilters();
    }
}

async function setSemanticLayout(layout) {
    if (semanticLayout === layout) return;
    semanticLayout = layout;
    document.getElementById('layout-som')?.classList.toggle('active', layout === 'som');
    document.getElementById('layout-umap')?.classList.toggle('active', layout === 'umap');

    if (currentSort !== 'semantic') {
        await setSorting('semantic');
        return;
    }

    if (images.length === 0) return;

    if (layout === 'umap') {
        const featCount = images.filter(img => img.features).length;
        const readyCount = images.filter(img => is3D ? img.xUmap3 !== undefined : img.xUmap !== undefined).length;
        if (readyCount < featCount) {
            await trainUMAP(is3D);
        }
    }

    if (hasActiveFilters()) await applyFilters();
    else {
        displayImages(images);
        if (!is3D) centerMap();
    }
}

function setSimilarityEngine(engine) {
    similarityEngine = engine;
    ['hybrid', 'semantic', 'visual'].forEach(e => {
        document.getElementById(`sim-engine-${e}`)?.classList.toggle('active', e === engine);
        document.getElementById(`mb-engine-${e}`)?.classList.toggle('active', e === engine);
    });
    showToast(`Similarity: ${engine.toUpperCase()}`);

    if (pinnedItem) renderInspectorNeighbors(pinnedItem);
    if (currentSort === 'similarity' && similarityReferenceImage) sortBySimilarity();
    else if (currentSort === 'moodboard') buildMoodboard();
    else if (currentSort === 'vibe' && vibeAnchorStart && vibeAnchorEnd) sortByVibeGradient();
}

function updateHudHint() {
    const hintEl = document.getElementById('hud-hint');
    if (!hintEl) return;

    let hint = '';
    if (isDiscoveryActive) {
        hint = discoveryContextText || 'Flying through semantic context...';
    } else if (currentSort === 'moodboard') {
        const fmtTag = moodboardFormat !== 'auto' ? ` · ${getMoodboardFormatSpec().label}` : '';
        hint = `MOODBOARD · ${moodboardSource.toUpperCase()} · ${moodboardLayout.toUpperCase()}${fmtTag} (${currentVisibleImages.length}/${moodboardMaxImages})`;
    } else if (currentSort === 'similarity' && !similarityReferenceImage) {
        hint = 'Right-click an image to set similarity reference';
    } else if (currentSort === 'vibe' && (!vibeAnchorStart || !vibeAnchorEnd)) {
        hint = 'Right-click two images to set Vibe A → B anchors';
    } else if (is3D) {
        hint = 'Drag to orbit · Right-drag to pan · Scroll to zoom';
    } else if (selectedPaths.size === 0 && images.length > 0) {
        hint = 'Shift+Drag to multi-select';
    }

    if (hint) {
        hintEl.textContent = hint;
        hintEl.style.display = 'inline';
    } else {
        hintEl.style.display = 'none';
    }
}

function updateCountInfo() {
    if (!countInfoEl) return;
    if (images.length === 0) {
        countInfoEl.textContent = '0 IMG';
    } else if (currentVisibleImages.length !== images.length) {
        countInfoEl.textContent = `${currentVisibleImages.length} / ${images.length}`;
    } else {
        countInfoEl.textContent = `${images.length} IMG`;
    }
}

// ============================================
// LIGHTBOX
// ============================================

function showLightbox(index) {
    if (index < 0 || index >= currentVisibleImages.length) return;
    currentLightboxIndex = index;
    showLightboxItem(currentVisibleImages[index], index);
}

function showLightboxItem(img, index = -1) {
    if (isDiscoveryActive) stopDiscoveryMode(true);
    currentLightboxItem = img;
    const url = getFullMediaUrl(img);
    const isVid = isVideoFile(img.path);

    lightboxVideo.pause();
    lightboxVideo.removeAttribute('src');

    if (isVid) {
        lightboxImg.style.display = 'none';
        lightboxImg.removeAttribute('src');
        lightboxVideo.style.display = 'block';
        lightboxVideo.src = url;
        lightboxVideo.play().catch(() => {});
    } else {
        lightboxVideo.style.display = 'none';
        lightboxImg.style.display = 'block';
        lightboxImg.src = url;
    }

    const counterEl = document.getElementById('lightbox-counter');
    const nameEl = document.getElementById('lightbox-filename');
    if (counterEl) {
        counterEl.textContent = index >= 0 ? `${index + 1} / ${currentVisibleImages.length}` : '1 / 1';
    }
    if (nameEl) nameEl.textContent = img.name || '';

    lightboxEl.style.display = 'flex';
}

function closeLightbox() {
    lightboxVideo.pause();
    lightboxVideo.removeAttribute('src');
    lightboxImg.removeAttribute('src');
    lightboxEl.style.display = 'none';
    currentLightboxItem = null;
}

function navigateLightbox(direction) {
    if (currentLightboxIndex === -1 || currentVisibleImages.length === 0) return;
    let next = currentLightboxIndex + direction;
    if (next < 0) next = currentVisibleImages.length - 1;
    if (next >= currentVisibleImages.length) next = 0;
    showLightbox(next);
}

async function copyLightboxImage() {
    if (!currentLightboxItem || !isElectron) return;
    const res = await window.electronAPI.copyToClipboard(currentLightboxItem.path);
    showToast(res.success ? 'Copied to clipboard' : (res.error || 'Copy failed'));
}

async function saveLightboxImage() {
    if (!currentLightboxItem || !isElectron) return;
    const res = await window.electronAPI.saveImage(currentLightboxItem.path);
    if (res.success) showToast('Saved copy');
}

async function openLightboxFolder() {
    if (!currentLightboxItem || !isElectron) return;
    await window.electronAPI.openInFolder(currentLightboxItem.path);
}

async function findSimilarFromLightbox() {
    if (!currentLightboxItem) return;
    const item = currentLightboxItem;
    closeLightbox();
    await performItemAction('similar', item);
}

lightboxEl.onclick = (e) => {
    if (e.target === lightboxEl) closeLightbox();
};

// ============================================
// SOM / UMAP / DUPLICATES WEB WORKER
// ============================================

let somWorker = null;
let activeLayoutCancel = null;

function resetSOMWorker() {
    if (somWorker) {
        try {
            somWorker.terminate();
        } catch (_) {}
        somWorker = null;
    }
}

function cancelActiveLayout() {
    if (activeLayoutCancel) {
        const cancelFn = activeLayoutCancel;
        activeLayoutCancel = null;
        cancelFn();
    }
}

function initSOMWorker() {
    if (somWorker) return somWorker;
    somWorker = new Worker('js/som-worker.js');
    somWorker.onerror = (error) => {
        console.error('Worker Error:', error);
        resetSOMWorker();
        setLoading(false);
        showToast('Clustering worker error');
    };
    return somWorker;
}

function runWorkerLayout(type, payload) {
    // Supersede any in-flight layout job cleanly so workers can never queue or deadlock
    if (activeLayoutCancel) {
        cancelActiveLayout();
        resetSOMWorker();
    }

    return new Promise((resolve, reject) => {
        const worker = initSOMWorker();
        const startTime = Date.now();
        let settled = false;

        const bar = document.getElementById('progress-bar');
        const pctEl = document.getElementById('progress-percentage');
        const statProcessed = document.getElementById('stat-processed');
        const statTotal = document.getElementById('stat-total');
        const statSpeed = document.getElementById('stat-speed');
        const statEta = document.getElementById('stat-eta');
        if (bar) bar.style.width = '0%';
        if (pctEl) pctEl.textContent = '0%';
        if (statProcessed) statProcessed.textContent = '0';
        if (statTotal) statTotal.textContent = String(payload.vectors ? payload.vectors.length : 0);
        if (statSpeed) statSpeed.textContent = '--';
        if (statEta) statEta.textContent = '--';

        const cleanup = () => {
            worker.removeEventListener('message', onMessage);
            worker.removeEventListener('error', onError);
            if (activeLayoutCancel === cancelJob) {
                activeLayoutCancel = null;
            }
        };

        const cancelJob = () => {
            if (settled) return;
            settled = true;
            cleanup();
            const abortErr = new Error('Layout superseded');
            abortErr.name = 'AbortError';
            reject(abortErr);
        };

        const onMessage = (e) => {
            if (settled) return;
            const { type: msgType, data } = e.data || {};
            if (msgType === 'progress') {
                const pct = Math.max(0, Math.min(100, Math.round((data.current / Math.max(1, data.total)) * 100)));
                const phaseLabel = data.phase || 'TRAINING';
                updateStatus(`${phaseLabel}: ${pct}%`);
                if (bar) bar.style.width = `${pct}%`;
                if (pctEl) pctEl.textContent = `${pct}%`;
                if (data.done !== undefined && data.totalItems !== undefined) {
                    if (statProcessed) statProcessed.textContent = String(data.done);
                    if (statTotal) statTotal.textContent = String(data.totalItems);
                }
                const elapsed = Math.max(0.1, (Date.now() - startTime) / 1000);
                if (pct > 2 && pct < 100) {
                    const estRemaining = (elapsed * (100 - pct)) / pct;
                    if (statEta) {
                        statEta.textContent = estRemaining < 60
                            ? `${Math.max(1, Math.round(estRemaining))}s`
                            : `${Math.floor(estRemaining / 60)}m ${Math.round(estRemaining % 60)}s`;
                    }
                } else if (pct >= 100 && statEta) {
                    statEta.textContent = '0s';
                }
            } else if (msgType === 'complete') {
                settled = true;
                cleanup();
                resolve(data.positions);
            } else if (msgType === 'error') {
                settled = true;
                cleanup();
                reject(new Error(data && data.message ? data.message : 'Clustering worker failed'));
            }
        };

        const onError = (err) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
        };

        activeLayoutCancel = cancelJob;
        worker.addEventListener('message', onMessage);
        worker.addEventListener('error', onError);
        worker.postMessage({ type, data: payload });
    });
}

function trainSOMAsync(vectors, width, height, depth, iterations) {
    return runWorkerLayout('train', { width, height, depth, vectors, iterations });
}

function trainUMAPAsync(vectors, is3DMode) {
    return runWorkerLayout('umap', { vectors, is3D: is3DMode, nNeighbors: 12, epochs: 160 });
}

function findDuplicatesAsync(vectors, threshold) {
    return new Promise((resolve, reject) => {
        const worker = initSOMWorker();

        const onMessage = (e) => {
            const { type, data } = e.data || {};
            if (type === 'duplicates-progress') {
                const summary = document.getElementById('duplicates-summary');
                if (summary) {
                    summary.textContent = `Scanning embeddings... ${Math.round((data.current / Math.max(1, data.total)) * 100)}%`;
                }
            } else if (type === 'duplicates-complete') {
                worker.removeEventListener('message', onMessage);
                worker.removeEventListener('error', onError);
                resolve(data.clusters);
            } else if (type === 'error') {
                worker.removeEventListener('message', onMessage);
                worker.removeEventListener('error', onError);
                reject(new Error(data && data.message ? data.message : 'Duplicate scan failed'));
            }
        };

        const onError = (err) => {
            worker.removeEventListener('message', onMessage);
            worker.removeEventListener('error', onError);
            reject(err);
        };

        worker.addEventListener('message', onMessage);
        worker.addEventListener('error', onError);
        worker.postMessage({ type: 'duplicates', data: { vectors, threshold } });
    });
}

// ============================================
// SCANNING, LIVE WATCHER & ML ANALYSIS
// ============================================

async function toggleFolderWatch() {
    if (!isElectron || !currentLibrary) return;
    if (isFolderWatching) {
        await window.electronAPI.unwatchFolder();
        isFolderWatching = false;
        updateWatchButton();
        showToast('Folder watch paused');
    } else {
        const res = await window.electronAPI.watchFolder(currentLibrary.path, Boolean(currentLibrary.recursive));
        isFolderWatching = Boolean(res && res.watching);
        updateWatchButton();
        showToast(isFolderWatching ? 'Watching folder for changes' : 'Could not watch folder');
    }
}

function updateWatchButton() {
    const btn = document.getElementById('watch-toggle-btn');
    if (btn) {
        btn.textContent = isFolderWatching ? 'Watch: ON' : 'Watch: OFF';
        btn.classList.toggle('active', isFolderWatching);
    }
}

async function syncCurrentLibrary(silent = false) {
    if (!currentLibrary || !currentLibrary.path || !isElectron || isAnalyzing || isSyncingFolder) return;
    isSyncingFolder = true;

    try {
        const data = await window.electronAPI.scanFolder(currentLibrary.path, Boolean(currentLibrary.recursive));
        const diskMap = new Map(data.images.map(img => [img.path, img]));
        const currentMap = new Map(images.map(img => [img.path, img]));

        const removedCount = images.filter(img => !diskMap.has(img.path)).length;
        const addedFiles = data.images.filter(img => !currentMap.has(img.path));

        if (removedCount === 0 && addedFiles.length === 0) {
            if (!silent) showToast('Library is up to date');
            return;
        }

        // Remove deleted files
        if (removedCount > 0) {
            images = images.filter(img => diskMap.has(img.path));
        }

        // Add & analyze new files
        if (addedFiles.length > 0) {
            addedFiles.forEach(f => images.push(f));
            showToast(`Found ${addedFiles.length} new ${addedFiles.length === 1 ? 'file' : 'files'} — analyzing...`);
            await processImagesNative(addedFiles, false);
        } else {
            await saveData();
            await updateLibraryImageCount();
            applyFilters();
            showToast(`Removed ${removedCount} missing ${removedCount === 1 ? 'file' : 'files'}`);
        }
    } catch (err) {
        console.error('Sync error:', err);
        if (!silent) showToast(`Sync failed: ${err.message}`);
    } finally {
        isSyncingFolder = false;
    }
}

async function scanFolder() {
    if (!currentLibrary || !currentLibrary.path || !isElectron) return;

    updateStatus('INIT_DB_LOAD');
    setLoading(true, false);

    try {
        const dbRes = await window.electronAPI.loadDatabase(currentLibrary.id);
        let dbData = {};
        if (Array.isArray(dbRes.data)) {
            dbRes.data.forEach(item => { if (item && item.path) dbData[item.path] = item; });
        } else if (dbRes.data) {
            dbData = dbRes.data;
        }

        // Case-insensitive normalized lookup so Windows drive-letter casing (C: vs c:) never causes cache misses
        const normalizePathKey = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();
        const dbByNormPath = new Map();
        for (const [k, v] of Object.entries(dbData)) {
            if (!v) continue;
            dbByNormPath.set(normalizePathKey(v.path || k), v);
        }

        updateStatus('FILESYSTEM_SCAN');
        const recursive = Boolean(currentLibrary.recursive);
        const data = await window.electronAPI.scanFolder(currentLibrary.path, recursive);
        if (data.error) throw new Error(data.error);

        images = data.images.map(img => {
            const cached = dbData[img.path] || dbByNormPath.get(normalizePathKey(img.path));
            if (cached) {
                return {
                    ...img,
                    ...cached,
                    path: img.path,
                    size: img.size,
                    created: img.created || cached.created
                };
            }
            return img;
        });

        await loadCollectionsState();

        if (images.length === 0) {
            setLoading(false);
            displayImages([]);
            showEmptyState('EMPTY FOLDER', 'No supported images or videos were found in this folder.', false);
            return;
        }

        // Optional pre-scan perceptual dedup (skips smaller copies of identical content BEFORE ML analysis)
        if (currentLibrary.skipDuplicates && !currentLibrary.imported) {
            const skipped = await applyPreScanDeduplication(images);
            if (skipped > 0) {
                showToast(`Scan dedup: skipped ${skipped} smaller copies (kept highest res)`, 3500);
            }
        }

        const analyzedItems = images.filter(img => img.features && img.color);
        const toAnalyze = images.filter(img => !img.features || !img.color);

        let skipAutoAnalyze = false;
        if (toAnalyze.length > 0 && analyzedItems.length > 0) {
            if (currentLibrary.imported) {
                skipAutoAnalyze = true;
            } else if (window.electronAPI.hasCachedModels) {
                const mRes = await window.electronAPI.hasCachedModels().catch(() => ({ cached: true }));
                if (!mRes || !mRes.cached) {
                    skipAutoAnalyze = true;
                }
            }
        }

        if (toAnalyze.length > 0 && !skipAutoAnalyze) {
            await processImagesNative(toAnalyze, false);
        } else {
            if (skipAutoAnalyze) {
                // Keep only already-analyzed DB items so fresh installations open instantly with zero model download!
                images = analyzedItems;
                showToast(
                    `Loaded ${analyzedItems.length} analyzed items · ${toAnalyze.length} unanalyzed skipped (click Sync to analyze)`,
                    4200
                );
            }
            const hasCoords = images.some(img => img.x !== undefined);
            if (!hasCoords) {
                await train2D();
            } else {
                setLoading(false);
                displayImages(images);
                centerMap();
                updateLibraryImageCount();
            }
        }
    } catch (error) {
        console.error('Scan error:', error);
        setLoading(false);
        showToast(`Error: ${error.message}`, 3500);
    }
}

async function rescanFolder(skipConfirmation = false) {
    if (!currentLibrary || !currentLibrary.path || !isElectron) return;

    if (!skipConfirmation) {
        const confirmed = await customConfirm(
            'FORCE RESCAN',
            `Re-analyze all files in "${currentLibrary.name}" with current ML models and labels?\n\nThis may take several minutes for large libraries.`
        );
        if (!confirmed) return;
    }

    updateStatus('FILESYSTEM_SCAN');
    setLoading(true, false);

    try {
        const recursive = Boolean(currentLibrary.recursive);
        const data = await window.electronAPI.scanFolder(currentLibrary.path, recursive);
        if (data.error) throw new Error(data.error);

        images = data.images.map(img => ({
            ...img,
            features: null,
            visualFeatures: null,
            keywords: null,
            color: null,
            colorVector: null,
            palette: null,
            aestheticScore: null,
            dHash: null,
            width: null,
            height: null,
            x: undefined, y: undefined,
            x3: undefined, y3: undefined, z3: undefined,
            xUmap: undefined, yUmap: undefined,
            xUmap3: undefined, yUmap3: undefined, zUmap3: undefined,
            xC: undefined, yC: undefined, xC3: undefined, yC3: undefined, zC3: undefined,
            xLight: undefined, yLight: undefined, zLight: undefined
        }));

        if (currentLibrary.skipDuplicates) {
            const skipped = await applyPreScanDeduplication(images);
            if (skipped > 0) {
                showToast(`Scan dedup: skipped ${skipped} smaller copies`, 3500);
            }
        }

        updateStatus('FORCING_RESCAN');
        await processImagesNative(images, true);

        if (currentLibrary) {
            currentLibrary.lastScanned = Date.now();
            const lib = libraries.find(l => l.id === currentLibrary.id);
            if (lib) {
                lib.lastScanned = currentLibrary.lastScanned;
                await window.electronAPI.saveLibraries(libraries);
                renderLibrariesList();
            }
        }
    } catch (error) {
        console.error('Rescan error:', error);
        setLoading(false);
        showToast(`Rescan failed: ${error.message}`, 3500);
    }
}

async function processImagesNative(toAnalyzeList, forceReloadLabels = false) {
    isAnalyzing = true;
    try {
        updateStatus('LOADING_NATIVE_CLIP');
        setLoading(true, true);

        const startTime = Date.now();
        const total = toAnalyzeList.length;

        const progressBar = document.getElementById('progress-bar');
        const progressPercentage = document.getElementById('progress-percentage');
        const statProcessed = document.getElementById('stat-processed');
        const statTotal = document.getElementById('stat-total');
        const statSpeed = document.getElementById('stat-speed');
        const statEta = document.getElementById('stat-eta');
        const detectedTagsEl = document.getElementById('detected-tags');

        if (progressBar) progressBar.style.width = '0%';
        if (progressPercentage) progressPercentage.textContent = '0%';
        if (statProcessed) statProcessed.textContent = '0';
        if (statTotal) statTotal.textContent = String(total);
        if (statSpeed) statSpeed.textContent = '0/s';
        if (statEta) statEta.textContent = '--';
        if (detectedTagsEl) detectedTagsEl.innerHTML = '';

        const byPath = new Map(images.map(img => [img.path, img]));

        const applyAnalyzedEntry = (analyzed) => {
            const img = byPath.get(analyzed.path);
            if (img && !analyzed.error) {
                img.features = analyzed.features;
                img.visualFeatures = analyzed.visualFeatures;
                img.keywords = analyzed.keywords;
                img.color = analyzed.color;
                img.colorVector = analyzed.colorVector;
                img.palette = analyzed.palette;
                img.aestheticScore = analyzed.aestheticScore;
                if (analyzed.dHash) img.dHash = analyzed.dHash;
                if (analyzed.width) img.width = analyzed.width;
                if (analyzed.height) img.height = analyzed.height;
                return true;
            }
            return false;
        };

        window.electronAPI.onModelDownloadProgress((progress) => {
            const { modelName, percent, loaded, total: totalBytes } = progress;
            const loadedMB = (loaded / 1048576).toFixed(1);
            const totalMB = (totalBytes / 1048576).toFixed(1);
            updateStatus(
                `DOWNLOADING ${modelName.toUpperCase()}`,
                `${loadedMB} MB / ${totalMB} MB (${percent}%)`
            );
            if (progressBar) progressBar.style.width = `${percent}%`;
            if (progressPercentage) progressPercentage.textContent = `${percent}%`;
        });

        window.electronAPI.onModelDownloadComplete((data) => {
            updateStatus(`${data.modelName.toUpperCase()} READY`, 'Initializing ONNX runtime...');
        });

        window.electronAPI.onModelSystemInfo((info) => {
            const modelEl = document.getElementById('model-system-status');
            if (modelEl) {
                const sys = info.modelSystem || (info.hasAestheticModel ? 'TRIPLE' : 'DUAL');
                const hw = info.hardwareProvider || 'CPU';
                modelEl.textContent = `${sys} MODEL · ${hw}`;
                modelEl.style.color = info.hasAestheticModel ? '#9ef0a1' : '#f0c674';
                modelEl.style.display = 'inline-block';
            }
        });

        // Incremental checkpoint autosave every 25 images
        window.electronAPI.onAnalysisCheckpoint(({ batch }) => {
            if (!batch || batch.length === 0) return;
            batch.forEach(applyAnalyzedEntry);
            saveData();
        });

        const detectedTagsSet = new Set();

        window.electronAPI.onAnalysisProgress((progress) => {
            const { current, total: progressTotal, keywords } = progress;
            const pct = (current / progressTotal) * 100;

            if (progressBar) progressBar.style.width = `${pct}%`;
            if (progressPercentage) progressPercentage.textContent = `${Math.round(pct)}%`;
            if (statProcessed) statProcessed.textContent = String(current);

            const elapsed = Math.max(0.1, (Date.now() - startTime) / 1000);
            const speed = current / elapsed;
            const remaining = progressTotal - current;
            const eta = speed > 0 ? remaining / speed : 0;

            if (statSpeed) statSpeed.textContent = `${speed.toFixed(1)}/s`;
            if (statEta) {
                if (eta <= 0) statEta.textContent = '0s';
                else if (eta < 60) statEta.textContent = `${Math.round(eta)}s`;
                else statEta.textContent = `${Math.floor(eta / 60)}m ${Math.round(eta % 60)}s`;
            }

            if (keywords && detectedTagsEl) {
                keywords.forEach(kw => {
                    const tag = kw.className || kw;
                    if (!detectedTagsSet.has(tag)) {
                        detectedTagsSet.add(tag);
                        const tagEl = document.createElement('span');
                        tagEl.className = 'tag-item';
                        tagEl.textContent = tag;
                        detectedTagsEl.appendChild(tagEl);
                        detectedTagsEl.scrollTop = detectedTagsEl.scrollHeight;
                    }
                });
            }
        });

        updateStatus('ANALYZING_NATIVE');

        const imagePaths = toAnalyzeList.map(img => img.path);
        const result = await window.electronAPI.analyzeImages(imagePaths, forceReloadLabels);

        let successCount = 0;
        result.results.forEach(analyzed => {
            if (applyAnalyzedEntry(analyzed)) successCount++;
        });

        window.electronAPI.removeAnalysisProgressListener();
        if (detectedTagsEl) detectedTagsEl.innerHTML = '';

        if (result.cancelled) {
            showToast(`Analysis stopped — saved ${successCount} analyzed images`, 3200);
        }

        const hasAnalyzed = images.some(img => img.features);
        if (hasAnalyzed) {
            if (semanticLayout === 'umap') await trainUMAP(is3D);
            else await train2D();
        } else {
            await saveData();
            setLoading(false);
            displayImages(images);
            centerMap();
        }
    } catch (error) {
        window.electronAPI.removeAnalysisProgressListener();
        setLoading(false);
        console.error('Native analysis error:', error);
        showToast(`Analysis error: ${error.message}`, 3500);
    } finally {
        isAnalyzing = false;
    }
}

// ============================================
// CLUSTERING & COLLISION RESOLUTION
// ============================================

function resolveCollisions2D(list, xKey = 'x', yKey = 'y') {
    const occupied = new Set();
    list.forEach(img => {
        if (img[xKey] === undefined || img[yKey] === undefined) return;
        const x = Math.round(img[xKey]);
        const y = Math.round(img[yKey]);
        const key = `${x},${y}`;
        if (!occupied.has(key)) {
            occupied.add(key);
            img[xKey] = x;
            img[yKey] = y;
            return;
        }
        let found = false;
        for (let r = 1; r < 60 && !found; r++) {
            for (let dx = -r; dx <= r && !found; dx++) {
                for (let dy = -r; dy <= r && !found; dy++) {
                    if (Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
                    const nx = x + dx;
                    const ny = y + dy;
                    const nKey = `${nx},${ny}`;
                    if (!occupied.has(nKey)) {
                        img[xKey] = nx;
                        img[yKey] = ny;
                        occupied.add(nKey);
                        found = true;
                    }
                }
            }
        }
    });
}

function resolveCollisions3D(list, xKey = 'x3', yKey = 'y3', zKey = 'z3') {
    const occupied = new Set();
    list.forEach(img => {
        if (img[xKey] === undefined || img[yKey] === undefined || img[zKey] === undefined) return;
        const x = Math.round(img[xKey]);
        const y = Math.round(img[yKey]);
        const z = Math.round(img[zKey]);
        const key = `${x},${y},${z}`;
        if (!occupied.has(key)) {
            occupied.add(key);
            img[xKey] = x;
            img[yKey] = y;
            img[zKey] = z;
            return;
        }
        let found = false;
        for (let r = 1; r < 25 && !found; r++) {
            for (let dx = -r; dx <= r && !found; dx++) {
                for (let dy = -r; dy <= r && !found; dy++) {
                    for (let dz = -r; dz <= r && !found; dz++) {
                        if (Math.abs(dx) !== r && Math.abs(dy) !== r && Math.abs(dz) !== r) continue;
                        const nx = x + dx;
                        const ny = y + dy;
                        const nz = z + dz;
                        const nKey = `${nx},${ny},${nz}`;
                        if (!occupied.has(nKey)) {
                            img[xKey] = nx;
                            img[yKey] = ny;
                            img[zKey] = nz;
                            occupied.add(nKey);
                            found = true;
                        }
                    }
                }
            }
        }
    });
}

async function train2D() {
    const valid = images.filter(i => i.features);
    if (valid.length === 0) {
        setLoading(false);
        return;
    }

    updateStatus('MAPPING_SEMANTIC_2D');
    setLoading(true, false);

    try {
        const vectors = valid.map(i => i.features);
        const gridSize = Math.min(78, Math.max(2, Math.ceil(Math.sqrt(vectors.length) * 1.18)));
        const iterations = Math.min(2400, Math.max(500, vectors.length));

        const positions = await trainSOMAsync(vectors, gridSize, gridSize, 1, iterations);

        valid.forEach((img, i) => {
            img.x = positions[i].x;
            img.y = positions[i].y;
        });

        resolveCollisions2D(valid, 'x', 'y');
        displayImages(images);
        centerMap();
        updateLibraryImageCount();
        if (!activeLayoutCancel) setLoading(false);
        await saveData();
    } catch (err) {
        if (err && err.name !== 'AbortError') {
            console.error('2D SOM training failed:', err);
            showToast('2D semantic mapping failed');
        }
    } finally {
        if (!activeLayoutCancel) setLoading(false);
    }
}

async function train3D() {
    const valid = images.filter(i => i.features);
    if (valid.length === 0) {
        setLoading(false);
        return;
    }

    updateStatus('MAPPING_SEMANTIC_3D');
    setLoading(true, false);

    try {
        const vectors = valid.map(i => i.features);
        const gridSize = Math.min(17, Math.max(2, Math.ceil(Math.cbrt(vectors.length) * 1.28)));
        const iterations = Math.min(2400, Math.max(500, vectors.length));

        const positions = await trainSOMAsync(vectors, gridSize, gridSize, gridSize, iterations);

        valid.forEach((img, i) => {
            img.x3 = positions[i].x;
            img.y3 = positions[i].y;
            img.z3 = positions[i].z;
        });

        resolveCollisions3D(valid, 'x3', 'y3', 'z3');
        displayImages(images);
        if (!activeLayoutCancel) setLoading(false);
        await saveData();
    } catch (err) {
        if (err && err.name !== 'AbortError') {
            console.error('3D SOM training failed:', err);
            showToast('3D semantic mapping failed');
        }
    } finally {
        if (!activeLayoutCancel) setLoading(false);
    }
}

async function trainUMAP(is3DMode) {
    const valid = images.filter(i => i.features);
    if (valid.length === 0) {
        setLoading(false);
        return;
    }

    updateStatus('MAPPING_UMAP');
    setLoading(true, false);

    try {
        const vectors = valid.map(i => i.features);
        const positions = await trainUMAPAsync(vectors, is3DMode);

        valid.forEach((img, i) => {
            if (is3DMode) {
                img.xUmap3 = positions[i].x;
                img.yUmap3 = positions[i].y;
                img.zUmap3 = positions[i].z;
            } else {
                img.xUmap = positions[i].x;
                img.yUmap = positions[i].y;
            }
        });

        if (!activeLayoutCancel) setLoading(false);
        await saveData();
    } catch (err) {
        if (err && err.name !== 'AbortError') {
            console.error('UMAP layout failed:', err);
            showToast('UMAP layout failed');
        }
    } finally {
        if (!activeLayoutCancel) setLoading(false);
    }
}

async function trainColor(is3DMode) {
    const valid = images.filter(i => i.colorVector);
    if (valid.length === 0) {
        setLoading(false);
        return;
    }

    updateStatus('MAPPING_COLOR_SPACE');
    setLoading(true, false);

    try {
        const vectors = valid.map(i => i.colorVector);
        const iterations = Math.min(2000, Math.max(500, vectors.length));
        let positions;

        if (is3DMode) {
            const gridSize = Math.min(17, Math.max(2, Math.ceil(Math.cbrt(vectors.length) * 1.28)));
            positions = await trainSOMAsync(vectors, gridSize, gridSize, gridSize, iterations);
        } else {
            const gridSize = Math.min(78, Math.max(2, Math.ceil(Math.sqrt(vectors.length) * 1.18)));
            positions = await trainSOMAsync(vectors, gridSize, gridSize, 1, iterations);
        }

        valid.forEach((img, i) => {
            const pos = positions[i];
            if (is3DMode) {
                img.xC3 = pos.x;
                img.yC3 = pos.y;
                img.zC3 = pos.z;
            } else {
                img.xC = pos.x;
                img.yC = pos.y;
            }
        });

        if (is3DMode) resolveCollisions3D(valid, 'xC3', 'yC3', 'zC3');
        else resolveCollisions2D(valid, 'xC', 'yC');

        if (!activeLayoutCancel) setLoading(false);
        await saveData();
    } catch (err) {
        if (err && err.name !== 'AbortError') {
            console.error('Color mapping failed:', err);
            showToast('Color mapping failed');
        }
    } finally {
        if (!activeLayoutCancel) setLoading(false);
    }
}

function calculateLightness(is3DMode) {
    const valid = images.filter(i => i.color);
    valid.forEach(img => {
        const [r, g, b] = img.color;
        img.luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    });

    const sorted = [...valid].sort((a, b) => a.luminance - b.luminance);
    if (is3DMode) {
        // Crisp integer 3D architectural luminance cube (dark -> light across layers)
        const side = Math.max(1, Math.ceil(Math.cbrt(sorted.length)));
        sorted.forEach((img, i) => {
            img.xLight = i % side;
            img.yLight = Math.floor(i / side) % side;
            img.zLight = Math.floor(i / (side * side));
        });
    } else {
        const cols = Math.max(1, Math.ceil(Math.sqrt(sorted.length)));
        sorted.forEach((img, i) => {
            img.xLight = i % cols;
            img.yLight = Math.floor(i / cols);
            img.zLight = 0;
        });
    }
    saveData();
}

async function saveData() {
    if (!isElectron || !currentLibrary) return;

    const dataToSave = {};
    images.forEach(img => {
        dataToSave[img.path] = {
            path: img.path,
            created: img.created,
            features: img.features,
            visualFeatures: img.visualFeatures,
            color: img.color,
            colorVector: img.colorVector,
            keywords: img.keywords,
            palette: img.palette,
            aestheticScore: img.aestheticScore,
            dHash: img.dHash || null,
            width: img.width || null,
            height: img.height || null,
            x: img.x, y: img.y,
            x3: img.x3, y3: img.y3, z3: img.z3,
            xUmap: img.xUmap, yUmap: img.yUmap,
            xUmap3: img.xUmap3, yUmap3: img.yUmap3, zUmap3: img.zUmap3,
            xC: img.xC, yC: img.yC,
            xC3: img.xC3, yC3: img.yC3, zC3: img.zC3,
            xLight: img.xLight, yLight: img.yLight, zLight: img.zLight
        };
    });

    try {
        await window.electronAPI.saveDatabase(dataToSave, currentLibrary.id);
    } catch (error) {
        console.error('Error saving database:', error);
    }
}

// ============================================
// PERCEPTUAL SAME-CONTENT / DIFF-SIZE DEDUP ENGINE
// ============================================

function popcount32(x) {
    x = x - ((x >>> 1) & 0x55555555);
    x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
    return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function getImagePixelCount(img) {
    return (img && img.width && img.height) ? (img.width * img.height) : 0;
}

// Fast 64-bit dHash clustering (~8ms for 4,500 images)
function computeSameContentGroups(list, maxHamming = 4) {
    const valid = [];
    const hiArr = [];
    const loArr = [];

    for (let i = 0; i < list.length; i++) {
        const img = list[i];
        if (!img.dHash || img.dHash.length !== 16) continue;
        valid.push(img);
        hiArr.push(parseInt(img.dHash.slice(0, 8), 16) >>> 0);
        loArr.push(parseInt(img.dHash.slice(8, 16), 16) >>> 0);
    }

    const n = valid.length;
    const parent = new Int32Array(n);
    for (let i = 0; i < n; i++) parent[i] = i;

    const find = (x) => {
        while (parent[x] !== x) {
            parent[x] = parent[parent[x]];
            x = parent[x];
        }
        return x;
    };

    const maxSim = new Float32Array(n);

    for (let i = 0; i < n; i++) {
        const hiA = hiArr[i];
        const loA = loArr[i];
        for (let j = i + 1; j < n; j++) {
            const dHi = popcount32((hiA ^ hiArr[j]) >>> 0);
            if (dHi > maxHamming) continue;
            const dist = dHi + popcount32((loA ^ loArr[j]) >>> 0);
            if (dist <= maxHamming) {
                const ra = find(i);
                const rb = find(j);
                if (ra !== rb) parent[rb] = ra;
                const sim = 1 - dist / 64;
                if (sim > maxSim[i]) maxSim[i] = sim;
                if (sim > maxSim[j]) maxSim[j] = sim;
            }
        }
    }

    const groupMap = new Map();
    for (let i = 0; i < n; i++) {
        const root = find(i);
        let arr = groupMap.get(root);
        if (!arr) {
            arr = [];
            groupMap.set(root, arr);
        }
        arr.push({ img: valid[i], sim: maxSim[i] || 1 });
    }

    const clusters = [];
    const diffSizeClusters = [];
    const smallerPaths = new Set();
    const diffSizePaths = new Set();

    for (const members of groupMap.values()) {
        if (members.length < 2) continue;

        // Sort strictly by highest pixel resolution first, then largest file size, then aesthetic score
        members.sort((a, b) =>
            (getImagePixelCount(b.img) - getImagePixelCount(a.img)) ||
            ((b.img.size || 0) - (a.img.size || 0)) ||
            ((b.img.aestheticScore || 0) - (a.img.aestheticScore || 0))
        );

        clusters.push(members);
        for (let k = 1; k < members.length; k++) {
            smallerPaths.add(members[k].img.path);
        }

        // Check if members differ in pixel resolution or file size
        const firstPx = getImagePixelCount(members[0].img);
        const firstSz = members[0].img.size || 0;
        const hasDiffSize = members.some(m =>
            getImagePixelCount(m.img) !== firstPx || (m.img.size || 0) !== firstSz
        );
        if (hasDiffSize) {
            diffSizeClusters.push(members);
            members.forEach(m => diffSizePaths.add(m.img.path));
        }
    }

    clusters.sort((a, b) => b.length - a.length);
    diffSizeClusters.sort((a, b) => b.length - a.length);
    return { clusters, diffSizeClusters, smallerPaths, diffSizePaths };
}

// Fast Sharp-only fingerprint backfill (~500 img/s, cached permanently in DB)
async function ensureFingerprints(targetList, showOverlay = true) {
    if (!isElectron || !targetList || targetList.length === 0) return false;
    const missing = targetList.filter(img => !isVideoFile(img.path) && (!img.dHash || !img.width));
    if (missing.length === 0) return false;

    const progressBar = document.getElementById('progress-bar');
    const progressPct = document.getElementById('progress-percentage');
    const statProcessed = document.getElementById('stat-processed');
    const statTotal = document.getElementById('stat-total');

    if (showOverlay) {
        updateStatus('FINGERPRINTING IMAGES', `Computing perceptual hashes & resolutions for ${missing.length} images...`);
        setLoading(true, false);
        if (progressBar) progressBar.style.width = '0%';
        if (progressPct) progressPct.textContent = '0%';
        if (statProcessed) statProcessed.textContent = '0';
        if (statTotal) statTotal.textContent = String(missing.length);
    }

    window.electronAPI.onFingerprintProgress(({ current, total }) => {
        const pct = Math.round((current / Math.max(total, 1)) * 100);
        if (progressBar) progressBar.style.width = `${pct}%`;
        if (progressPct) progressPct.textContent = `${pct}%`;
        if (statProcessed) statProcessed.textContent = String(current);
    });

    try {
        const res = await window.electronAPI.fingerprintImages(missing.map(m => m.path));
        const byPath = new Map(targetList.map(img => [img.path, img]));
        (res.results || []).forEach(fp => {
            const img = byPath.get(fp.path);
            if (img) {
                if (fp.dHash) img.dHash = fp.dHash;
                if (fp.width) img.width = fp.width;
                if (fp.height) img.height = fp.height;
            }
        });
        await saveData();
    } finally {
        window.electronAPI.removeFingerprintProgressListener();
        if (showOverlay) setLoading(false);
    }
    return true;
}

async function applyPreScanDeduplication(list) {
    await ensureFingerprints(list, true);
    const { smallerPaths } = computeSameContentGroups(list, 4);
    if (smallerPaths.size === 0) return 0;

    const before = images.length;
    images = images.filter(img => !smallerPaths.has(img.path));
    return before - images.length;
}

function rebuildDedupIndex() {
    const { smallerPaths, diffSizePaths } = computeSameContentGroups(images, 4);
    dedupHiddenPaths = smallerPaths;
    dedupDiffSizePaths = diffSizePaths;
}

async function setDedupFilter(mode) {
    activeDedupFilter = mode;
    ['all', 'unique', 'diffsize'].forEach(m => {
        document.getElementById(`dedup-${m}`)?.classList.toggle('active', m === mode);
    });

    if (mode !== 'all' && images.length > 0) {
        await ensureFingerprints(images, true);
        rebuildDedupIndex();
        if (mode === 'unique') {
            showToast(`Unique filter: hiding ${dedupHiddenPaths.size} smaller duplicate copies`);
        } else if (mode === 'diffsize') {
            showToast(`Found ${dedupDiffSizePaths.size} same-content images with different sizes`);
        }
    }

    await applyFilters();
}

// ============================================
// NEAR-DUPLICATE FINDER
// ============================================

function setDupScanMode(mode) {
    dupScanMode = mode;
    document.getElementById('dup-mode-diffsize')?.classList.toggle('active', mode === 'diffsize');
    document.getElementById('dup-mode-visual')?.classList.toggle('active', mode === 'visual');
    const slider = document.getElementById('dup-threshold-slider');
    const val = document.getElementById('dup-threshold-value');
    if (slider) slider.style.opacity = mode === 'visual' ? '1' : '0.35';
    if (val) val.style.opacity = mode === 'visual' ? '1' : '0.35';
}

function openDuplicatesModal() {
    if (images.length < 2) {
        showToast('Load a library with at least 2 images first');
        return;
    }
    duplicateClusters = [];
    duplicateTrashSelection.clear();
    setDupScanMode(dupScanMode);
    document.getElementById('duplicates-list').innerHTML = '';
    document.getElementById('duplicates-summary').textContent = 'Click Scan to find identical-content images in different resolutions/sizes or visually similar pairs.';
    updateDupTrashBtn();
    document.getElementById('duplicates-modal').style.display = 'flex';
}

function closeDuplicatesModal() {
    document.getElementById('duplicates-modal').style.display = 'none';
}

async function scanForDuplicates() {
    const summaryEl = document.getElementById('duplicates-summary');

    if (dupScanMode === 'diffsize') {
        if (summaryEl) summaryEl.textContent = 'Computing perceptual hashes & pixel dimensions...';
        await ensureFingerprints(images, false);
        const { diffSizeClusters, clusters } = computeSameContentGroups(images, 4);
        const chosen = diffSizeClusters.length > 0 ? diffSizeClusters : clusters;

        duplicateTrashSelection.clear();
        duplicateClusters = chosen;
        chosen.forEach(members => {
            members.slice(1).forEach(entry => duplicateTrashSelection.add(entry.img.path));
        });
        renderDuplicatesList();
        return;
    }

    const valid = images.filter(img => img.visualFeatures || img.features);
    if (valid.length < 2) {
        showToast('No analyzed embeddings found');
        return;
    }

    const slider = document.getElementById('dup-threshold-slider');
    const threshold = slider ? parseFloat(slider.value) : 0.94;
    if (summaryEl) summaryEl.textContent = 'Scanning embeddings...';

    const vectors = valid.map(img => img.visualFeatures || img.features);
    const rawClusters = await findDuplicatesAsync(vectors, threshold);

    duplicateTrashSelection.clear();
    duplicateClusters = rawClusters.map(members => {
        const items = members.map(m => ({ img: valid[m.index], sim: m.similarity }));
        items.sort((a, b) =>
            (getImagePixelCount(b.img) - getImagePixelCount(a.img)) ||
            ((b.img.size || 0) - (a.img.size || 0)) ||
            ((b.img.aestheticScore || 0) - (a.img.aestheticScore || 0))
        );
        items.slice(1).forEach(entry => duplicateTrashSelection.add(entry.img.path));
        return items;
    });

    renderDuplicatesList();
}

function renderDuplicatesList() {
    const listEl = document.getElementById('duplicates-list');
    const summaryEl = document.getElementById('duplicates-summary');
    if (!listEl || !summaryEl) return;

    if (duplicateClusters.length === 0) {
        summaryEl.textContent = dupScanMode === 'diffsize'
            ? 'No same-content duplicates with different sizes found.'
            : 'No near-duplicates found at this threshold.';
        listEl.innerHTML = '';
        updateDupTrashBtn();
        return;
    }

    const totalDups = duplicateClusters.reduce((acc, c) => acc + c.length - 1, 0);
    summaryEl.textContent = `Found ${duplicateClusters.length} clusters (${totalDups} smaller copies pre-marked). Largest resolution kept by default — click any tile to toggle.`;
    listEl.innerHTML = '';

    duplicateClusters.forEach((cluster, cIdx) => {
        const box = document.createElement('div');
        box.className = 'dup-cluster';

        const maxSim = Math.max(...cluster.map(c => c.sim));
        box.innerHTML = `
            <div class="dup-cluster-header">
                <span>GROUP #${cIdx + 1} · ${cluster.length} COPIES</span>
                <span>MATCH: ${Math.round(maxSim * 100)}%</span>
            </div>
            <div class="dup-cluster-grid"></div>
        `;

        const grid = box.querySelector('.dup-cluster-grid');
        cluster.forEach(({ img }, idx) => {
            const marked = duplicateTrashSelection.has(img.path);
            const dimLabel = (img.width && img.height) ? `${img.width}×${img.height}` : '—';
            const card = document.createElement('div');
            card.className = 'dup-item' + (marked ? ' marked-trash' : '');
            card.title = `${img.path}\n${dimLabel} · ${formatBytes(img.size)}`;
            card.innerHTML = `
                <img src="${escapeHtml(getThumbUrl(img))}" loading="lazy" alt="">
                <div class="dup-item-meta">${escapeHtml(img.name)}</div>
                <div class="dup-item-meta">${dimLabel} · ${formatBytes(img.size)}</div>
                <div class="dup-badge ${marked ? 'trash' : 'keep'}">${marked ? 'SMALLER · TRASH' : (idx === 0 ? 'LARGEST · KEEP' : 'KEEP')}</div>
            `;
            card.onclick = () => {
                if (duplicateTrashSelection.has(img.path)) duplicateTrashSelection.delete(img.path);
                else duplicateTrashSelection.add(img.path);
                renderDuplicatesList();
            };
            grid.appendChild(card);
        });

        listEl.appendChild(box);
    });

    updateDupTrashBtn();
}

function updateDupTrashBtn() {
    const btn = document.getElementById('dup-trash-btn');
    if (!btn) return;
    btn.disabled = duplicateTrashSelection.size === 0;
    btn.textContent = `Move Selected to Trash (${duplicateTrashSelection.size})`;
}

async function trashSelectedDuplicates() {
    if (duplicateTrashSelection.size === 0) return;
    const paths = Array.from(duplicateTrashSelection);
    closeDuplicatesModal();
    await trashImagePaths(paths);
}

// ============================================
// VIEW MODE & SORTING
// ============================================

async function setViewMode(to3D) {
    if (is3D === to3D) return;
    is3D = to3D;
    camAnim = null;

    document.getElementById('view-2d')?.classList.toggle('active', !is3D);
    document.getElementById('view-3d')?.classList.toggle('active', is3D);
    const hudModeBtn = document.getElementById('hud-mode-btn');
    if (hudModeBtn) hudModeBtn.textContent = is3D ? '3D' : '2D';

    const presetCtrl = document.getElementById('view-presets');
    if (presetCtrl) presetCtrl.style.display = is3D ? 'flex' : 'none';

    updateHudHint();
    await setSorting(currentSort);
    if (is3D) reset3DView();
    else centerMap();
}

async function toggleView() {
    await setViewMode(!is3D);
}

async function setSorting(mode) {
    currentSort = mode;
    document.querySelectorAll('[id^="sort-"]').forEach(b => b.classList.remove('active'));
    document.getElementById(`sort-${mode}`)?.classList.add('active');

    const simInfo = document.getElementById('similarity-info');
    if (simInfo) simInfo.style.display = mode === 'similarity' ? 'flex' : 'none';
    const mbInfo = document.getElementById('moodboard-info');
    if (mbInfo) mbInfo.style.display = mode === 'moodboard' ? 'flex' : 'none';
    const semLayoutCtrl = document.getElementById('semantic-layout-control');
    if (semLayoutCtrl) semLayoutCtrl.style.display = mode === 'semantic' ? '' : 'none';

    updateVibeAnchorDisplay();
    updateMoodboardUi();
    updateHudHint();

    if (mode !== 'similarity' && isHighlighting && !(isDiscoveryActive && discoveryStyle === 'scan')) {
        clearHighlight(true);
    }

    if (images.length === 0) return;

    if (mode === 'moodboard') {
        await buildMoodboard();
        return;
    }

    if (mode === 'vibe') {
        if (!vibeAnchorStart || !vibeAnchorEnd) {
            showToast('Right-click two images to set Vibe A & B anchors');
            await applyFilters();
            return;
        }
        await sortByVibeGradient();
        return;
    }

    if (mode === 'similarity') {
        if (!similarityReferenceImage || (!similarityReferenceImage.features && !similarityReferenceImage.visualFeatures)) {
            showToast('Right-click an image to set similarity reference');
            await applyFilters();
            return;
        }
        await sortBySimilarity();
        return;
    }

    if (mode === 'color') {
        const trainedCount = images.filter(img => is3D ? img.xC3 !== undefined : img.xC !== undefined).length;
        const colorableCount = images.filter(img => img.colorVector).length;
        if (trainedCount < colorableCount) await trainColor(is3D);
    } else if (mode === 'lightness') {
        calculateLightness(is3D);
    } else if (mode === 'semantic') {
        const featCount = images.filter(img => img.features).length;
        if (semanticLayout === 'umap') {
            const readyCount = images.filter(img => is3D ? img.xUmap3 !== undefined : img.xUmap !== undefined).length;
            if (readyCount < featCount) await trainUMAP(is3D);
        } else {
            const trainedCount = images.filter(img => is3D ? img.x3 !== undefined : img.x !== undefined).length;
            if (trainedCount < featCount) {
                if (is3D) await train3D();
                else await train2D();
            }
        }
    }

    if (hasActiveFilters()) {
        await applyFilters();
    } else {
        displayImages(images);
        if (!is3D) centerMap();
    }
}

// ============================================
// DISPLAY PIPELINE (WORLD SCALING & 3D CENTERING)
// ============================================

function showEmptyState(title, subtitle, showClearBtn = true) {
    const el = document.getElementById('empty-state');
    const titleEl = document.getElementById('empty-state-title');
    const subEl = document.getElementById('empty-state-sub');
    const btnEl = document.getElementById('empty-state-btn');
    if (!el) return;
    if (titleEl) titleEl.textContent = title;
    if (subEl) subEl.textContent = subtitle;
    if (btnEl) btnEl.style.display = showClearBtn ? 'inline-block' : 'none';
    el.style.display = 'flex';
}

function hideEmptyState() {
    const el = document.getElementById('empty-state');
    if (el) el.style.display = 'none';
}

function displayImages(imageList) {
    if (!renderer) return;

    if (!imageList || imageList.length === 0) {
        currentVisibleImages = [];
        renderer.setItems([]);
        updateCountInfo();
        updateWordCloud();
        updateColorFilter();
        return;
    }

    hideEmptyState();

    const workingList = currentSort === 'grid'
        ? [...imageList].sort((a, b) => (b.created || 0) - (a.created || 0))
        : imageList;

    const itemsWithCoords = workingList.map((img, i) => {
        const item = { ...img };

        if (currentSort === 'grid') {
            if (is3D) {
                const side = Math.max(1, Math.ceil(Math.cbrt(workingList.length)));
                item.x3 = i % side;
                item.y3 = Math.floor(i / side) % side;
                item.z3 = Math.floor(i / (side * side));
            } else {
                const cols = Math.max(1, Math.ceil(Math.sqrt(workingList.length)));
                item.x = i % cols;
                item.y = Math.floor(i / cols);
            }
        } else if (currentSort === 'color') {
            if (is3D) { item.x3 = img.xC3; item.y3 = img.yC3; item.z3 = img.zC3; }
            else { item.x = img.xC; item.y = img.yC; }
        } else if (currentSort === 'lightness') {
            if (is3D) { item.x3 = img.xLight; item.y3 = img.yLight; item.z3 = img.zLight; }
            else { item.x = img.xLight; item.y = img.yLight; }
        } else if (currentSort === 'similarity' && img.xSim !== undefined) {
            if (is3D) { item.x3 = img.xSim; item.y3 = img.ySim; item.z3 = img.zSim || 0; }
            else { item.x = img.xSim; item.y = img.ySim; }
        } else if (currentSort === 'vibe' && img.xVibe !== undefined) {
            if (is3D) { item.x3 = img.xVibe; item.y3 = img.yVibe; item.z3 = img.zVibe || 0; }
            else { item.x = img.xVibe; item.y = img.yVibe; }
        } else if (currentSort === 'semantic' && semanticLayout === 'umap') {
            if (is3D && img.xUmap3 !== undefined) {
                item.x3 = img.xUmap3; item.y3 = img.yUmap3; item.z3 = img.zUmap3;
            } else if (!is3D && img.xUmap !== undefined) {
                item.x = img.xUmap; item.y = img.yUmap;
            }
        }

        // Preserve AI Search relevance grid order if _queryScore is active
        if (item._queryScore !== undefined && currentSort === 'semantic' && item.xQuery !== undefined) {
            item.x = item.xQuery;
            item.y = item.yQuery;
            if (is3D) {
                item.x3 = item.xQuery;
                item.y3 = item.yQuery;
                item.z3 = (1 - item._queryScore) * 10;
            }
        }

        if (is3D && item.x3 === undefined && item.x !== undefined) {
            item.x3 = item.x;
            item.y3 = item.y;
            item.z3 = 0;
        }

        return item;
    });

    const validItems = itemsWithCoords.filter(item =>
        is3D
            ? (item.x3 !== undefined && item.y3 !== undefined && item.z3 !== undefined)
            : (item.x !== undefined && item.y !== undefined)
    );

    if (validItems.length === 0) {
        currentVisibleImages = [];
        renderer.setItems([]);
        updateCountInfo();
        return;
    }

    const isPreScaledBoard = !is3D && validItems.length > 0 && Boolean(validItems[0]._boardPreScaled);
    let scaledItems;

    if (isPreScaledBoard) {
        // Editorial Moodboard coordinates are already exact world-space pixel boxes (_boardW x _boardH)
        if (currentMoodboardFrame) {
            const margin = 64;
            currentWorldWidth = currentMoodboardFrame.width + margin * 2;
            currentWorldHeight = currentMoodboardFrame.height + margin * 2;
            currentWorldDepth = 1000;
            scaledItems = validItems.map(item => ({
                ...item,
                x: item.x + margin,
                y: item.y + margin
            }));
            renderer.setBoardFrame({
                ...currentMoodboardFrame,
                x: margin,
                y: margin
            });
        } else {
            let bMinX = Infinity, bMaxX = -Infinity, bMinY = Infinity, bMaxY = -Infinity;
            for (const item of validItems) {
                const hw = (item._boardW || renderer.imageSize2D) * 0.5;
                const hh = (item._boardH || renderer.imageSize2D) * 0.5;
                if (item.x - hw < bMinX) bMinX = item.x - hw;
                if (item.x + hw > bMaxX) bMaxX = item.x + hw;
                if (item.y - hh < bMinY) bMinY = item.y - hh;
                if (item.y + hh > bMaxY) bMaxY = item.y + hh;
            }
            const pad = 48;
            currentWorldWidth = Math.max(200, (bMaxX - bMinX) + pad * 2);
            currentWorldHeight = Math.max(200, (bMaxY - bMinY) + pad * 2);
            currentWorldDepth = 1000;
            scaledItems = validItems.map(item => ({
                ...item,
                x: item.x - bMinX + pad,
                y: item.y - bMinY + pad
            }));
            renderer.setBoardFrame(null);
        }
    } else {
        renderer.setBoardFrame(null);
        const MIN_SPACING = Math.max(105, renderer.imageSize2D * 1.32);

        let minX = Infinity, maxX = -Infinity;
        let minY = Infinity, maxY = -Infinity;
        let minZ = Infinity, maxZ = -Infinity;

        for (const item of validItems) {
            const cx = is3D ? item.x3 : item.x;
            const cy = is3D ? item.y3 : item.y;
            const cz = is3D ? item.z3 : 0;
            if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
            if (cy < minY) minY = cy; if (cy > maxY) maxY = cy;
            if (cz < minZ) minZ = cz; if (cz > maxZ) maxZ = cz;
        }

        const rangeX = Math.max(maxX - minX, 1);
        const rangeY = Math.max(maxY - minY, 1);
        const rangeZ = Math.max(maxZ - minZ, 1);

        const isOrganic = currentSort === 'semantic' && semanticLayout === 'umap' && !validItems[0]._queryScore;
        const maxRange2D = Math.max(rangeX, rangeY);
        // Uniform architectural Swiss Grid spacing for all grid-based 2D & 3D views (no stretching!)
        let scaleX, scaleY, scaleZ;
        if (isOrganic) {
            const uScale = Math.max(3600 / (maxRange2D + 2), 92);
            scaleX = uScale;
            scaleY = uScale;
            scaleZ = Math.max(2600 / (rangeZ + 2), 92);
        } else {
            const gridStep = Math.max(MIN_SPACING, renderer.imageSize2D * 1.38);
            const targetSpan = is3D ? 2800 : 3600;
            const maxRange = is3D ? Math.max(rangeX, rangeY, rangeZ) : maxRange2D;
            const uniformCell = Math.max(targetSpan / (maxRange + 2), gridStep);
            scaleX = uniformCell;
            scaleY = uniformCell;
            scaleZ = uniformCell;
        }

        currentWorldWidth = scaleX * rangeX + MIN_SPACING * 2;
        currentWorldHeight = scaleY * rangeY + MIN_SPACING * 2;
        currentWorldDepth = scaleZ * rangeZ + MIN_SPACING * 2;

        const midX = (minX + maxX) / 2;
        const midY = (minY + maxY) / 2;
        const midZ = (minZ + maxZ) / 2;

        scaledItems = validItems.map(item => {
            const scaled = { ...item };
            if (is3D) {
                scaled.x3 = (item.x3 - midX) * scaleX;
                scaled.y3 = (item.y3 - midY) * scaleY;
                scaled.z3 = (item.z3 - midZ) * scaleZ;
            } else {
                scaled.x = (item.x - minX) * scaleX + MIN_SPACING;
                scaled.y = (item.y - minY) * scaleY + MIN_SPACING;
            }
            return scaled;
        });
    }

    currentVisibleImages = scaledItems;

    renderer.setupHighDPI();
    renderer.set3DMode(is3D);
    renderer.setCamera({
        x: is3D ? transX : pointX,
        y: is3D ? transY : pointY,
        z: is3D ? camZ : 0,
        scale: is3D ? 1 : scale,
        rotX: is3D ? rotX : 0,
        rotY: is3D ? rotY : 0
    });
    renderer.setItems(scaledItems);

    updateCountInfo();
    updateWordCloud();
    updateColorFilter();
}

// ============================================
// SEMANTIC NEIGHBOR HIGHLIGHTING (SHIFT + HOVER)
// ============================================

function highlightNeighbors(targetIndex, opts = {}) {
    if (!renderer) return;
    const items = renderer.items;
    const target = items[targetIndex];
    if (!target || (!target.features && !target.visualFeatures)) return;

    if (highlightClearTimer) {
        clearTimeout(highlightClearTimer);
        highlightClearTimer = null;
    }

    isHighlighting = true;
    renderer.preloadHero(target.path);

    const scored = [];
    for (let i = 0; i < items.length; i++) {
        const img = items[i];
        if (!img.features && !img.visualFeatures) continue;
        scored.push({ idx: i, sim: computeSimilarity(target, img) });
    }

    scored.sort((a, b) => b.sim - a.sim);
    const topMatches = scored.slice(0, 16);

    // Smooth dual-layer crossfade handled directly in CanvasRenderer (zero hard opacity snaps!)
    renderer.setHighlightLinks(targetIndex, topMatches);
    renderer.requestRender();

    // Show Focus Preview & linked telemetry nodes in the Sci-Fi overlay
    const linkedEntries = topMatches
        .filter(m => m.idx !== targetIndex)
        .slice(0, 5)
        .map(m => ({ item: items[m.idx], sim: m.sim }));
    const modeLabel = opts.fromDiscovery
        ? (discoveryContextText || 'DISCOVERY · LINK SCAN')
        : (opts.fromSimilarity ? 'SIMILARITY · TOP MATCHES' : 'SHIFT · LINK SCAN');
    updateDataOverlay(target, {
        forceShow: !opts.fromSimilarity,
        showPreview: !opts.fromSimilarity,
        links: linkedEntries,
        modeLabel
    });
}

function showSimilarityReferenceLinks() {
    if (!renderer || currentSort !== 'similarity' || !similarityReferenceImage) return;
    const refIdx = renderer.items.findIndex(v => v.path === similarityReferenceImage.path);
    if (refIdx >= 0) {
        highlightNeighbors(refIdx, { fromSimilarity: true });
    }
}

function clearHighlight(force = false) {
    if (highlightClearTimer) {
        clearTimeout(highlightClearTimer);
        highlightClearTimer = null;
    }
    // If releasing Shift while in Similarity Sort, smoothly restore the REF connection web
    if (!force && currentSort === 'similarity' && similarityReferenceImage && !isShiftPressed) {
        showSimilarityReferenceLinks();
        return;
    }
    if (!isHighlighting) return;
    isHighlighting = false;
    if (renderer) {
        renderer.clearHighlightLinks();
        renderer.requestRender();
    }
    const fallbackItem = isDataOverlayEnabled
        ? (pinnedItem || (hoveredIndex >= 0 ? currentVisibleImages[hoveredIndex] : null))
        : null;
    updateDataOverlay(fallbackItem);
}

// ============================================
// FILTERS & TRUE AI TEXT-TO-IMAGE SEARCH
// ============================================

function hasActiveFilters() {
    const searchInput = document.getElementById('search-input');
    const keyword = searchInput ? searchInput.value.trim() : '';
    return keyword.length > 0 ||
           activeDedupFilter !== 'all' ||
           activeColorFilter !== null ||
           activeMediaFilter !== 'all' ||
           activeScoreFilter > 0 ||
           activeCollectionFilter !== 'all';
}

function updateFilterUiIndicators() {
    const resetBtn = document.getElementById('clear-filters-inline');
    if (resetBtn) {
        resetBtn.style.display = hasActiveFilters() ? 'inline-block' : 'none';
    }
    updateActiveTagDisplay();
}

function filterByMediaType(type) {
    activeMediaFilter = type;
    document.querySelectorAll('[id^="media-"]').forEach(btn => btn.classList.remove('active'));
    document.getElementById(`media-${type}`)?.classList.add('active');
    applyFilters();
}

function clearSearchInput() {
    const input = document.getElementById('search-input');
    if (input) input.value = '';
    applyFilters();
}

function searchImages() {
    applyFilters();
}

function filterByColor(targetColor) {
    if (
        activeColorFilter &&
        Math.abs(targetColor[0] - activeColorFilter[0]) < 2 &&
        Math.abs(targetColor[1] - activeColorFilter[1]) < 2 &&
        Math.abs(targetColor[2] - activeColorFilter[2]) < 2
    ) {
        activeColorFilter = null;
    } else {
        activeColorFilter = targetColor;
    }
    updateColorFilter();
    applyFilters();
}

function clearAll() {
    const searchInput = document.getElementById('search-input');
    if (searchInput) searchInput.value = '';
    activeDedupFilter = 'all';
    activeColorFilter = null;
    activeMediaFilter = 'all';
    activeScoreFilter = 0;
    activeCollectionFilter = 'all';

    ['all', 'unique', 'diffsize'].forEach(m => {
        document.getElementById(`dedup-${m}`)?.classList.toggle('active', m === 'all');
    });

    const scoreSlider = document.getElementById('score-slider');
    const scoreValue = document.getElementById('score-value');
    if (scoreSlider) scoreSlider.value = 0;
    if (scoreValue) scoreValue.textContent = 'All';

    document.querySelectorAll('[id^="media-"]').forEach(btn => btn.classList.remove('active'));
    document.getElementById('media-all')?.classList.add('active');

    renderCollectionsSidebar();
    updateFilterUiIndicators();
    clearHighlight();

    if (images.length > 0) {
        if (currentSort === 'moodboard') {
            buildMoodboard();
        } else if (currentSort === 'similarity' && similarityReferenceImage) {
            sortBySimilarity();
        } else if (currentSort === 'vibe' && vibeAnchorStart && vibeAnchorEnd) {
            sortByVibeGradient();
        } else {
            displayImages(images);
            if (!is3D) centerMap();
        }
    }
}

function updateActiveTagDisplay() {
    const searchInput = document.getElementById('search-input');
    const keyword = searchInput ? searchInput.value.trim() : '';
    const tagDisplay = document.getElementById('active-tag-display');
    if (!tagDisplay) return;

    tagDisplay.innerHTML = '';

    if (keyword) {
        const span = document.createElement('span');
        span.id = 'active-tag-text';
        span.textContent = searchMode === 'ai' ? `“${keyword}”` : keyword;
        tagDisplay.appendChild(span);

        const closeBtn = document.createElement('button');
        closeBtn.id = 'active-tag-close';
        closeBtn.textContent = '✕';
        closeBtn.onclick = clearAll;
        tagDisplay.appendChild(closeBtn);
        tagDisplay.classList.add('visible');
    } else if (activeColorFilter) {
        const span = document.createElement('span');
        span.id = 'active-tag-text';
        span.textContent = rgbToHex(activeColorFilter).toLowerCase() + ' ';

        const dot = document.createElement('span');
        dot.style.cssText = `display:inline-block;width:0.75em;height:0.75em;background:rgb(${activeColorFilter.join(',')});vertical-align:middle;border:2px solid #fff;margin-left:4px;`;
        span.appendChild(dot);
        tagDisplay.appendChild(span);

        const closeBtn = document.createElement('button');
        closeBtn.id = 'active-tag-close';
        closeBtn.textContent = '✕';
        closeBtn.onclick = clearAll;
        tagDisplay.appendChild(closeBtn);
        tagDisplay.classList.add('visible');
    } else if (activeCollectionFilter !== 'all') {
        const label = activeCollectionFilter === 'favorites'
            ? '★ favorites'
            : (collections.find(c => c.id === activeCollectionFilter)?.name || 'collection');
        const span = document.createElement('span');
        span.id = 'active-tag-text';
        span.textContent = label;
        tagDisplay.appendChild(span);

        const closeBtn = document.createElement('button');
        closeBtn.id = 'active-tag-close';
        closeBtn.textContent = '✕';
        closeBtn.onclick = clearAll;
        tagDisplay.appendChild(closeBtn);
        tagDisplay.classList.add('visible');
    } else if (activeDedupFilter !== 'all') {
        const span = document.createElement('span');
        span.id = 'active-tag-text';
        span.textContent = activeDedupFilter === 'unique' ? 'unique (largest)' : 'same content · diff size';
        tagDisplay.appendChild(span);

        const closeBtn = document.createElement('button');
        closeBtn.id = 'active-tag-close';
        closeBtn.textContent = '✕';
        closeBtn.onclick = clearAll;
        tagDisplay.appendChild(closeBtn);
        tagDisplay.classList.add('visible');
    } else {
        tagDisplay.classList.remove('visible');
    }
}

function getFilteredBaseImages(skipTextFilter = false) {
    const searchInput = document.getElementById('search-input');
    const rawQuery = searchInput ? searchInput.value.toLowerCase().trim() : '';
    const terms = (!skipTextFilter && searchMode === 'tags' && rawQuery)
        ? rawQuery.split(/[\s,]+/).filter(Boolean)
        : [];

    let filtered = images;

    // First-level perceptual deduplication filter (same content, different size)
    if (activeDedupFilter === 'unique' && dedupHiddenPaths.size > 0) {
        filtered = filtered.filter(img => !dedupHiddenPaths.has(img.path));
    } else if (activeDedupFilter === 'diffsize') {
        filtered = filtered.filter(img => dedupDiffSizePaths.has(img.path));
    }

    // Collection / Favorites filter
    if (activeCollectionFilter === 'favorites') {
        filtered = filtered.filter(img => favoritesSet.has(img.path));
    } else if (activeCollectionFilter !== 'all') {
        const col = collections.find(c => c.id === activeCollectionFilter);
        const colSet = new Set(col ? col.paths : []);
        filtered = filtered.filter(img => colSet.has(img.path));
    }

    // Score filter
    if (activeScoreFilter > 0) {
        const hasScored = filtered.some(img => img.aestheticScore !== undefined && img.aestheticScore !== null);
        if (hasScored) {
            filtered = filtered.filter(img =>
                img.aestheticScore !== undefined &&
                img.aestheticScore !== null &&
                img.aestheticScore >= activeScoreFilter
            );
        }
    }

    // Media type filter
    if (activeMediaFilter !== 'all') {
        filtered = filtered.filter(img => {
            if (img.mediaType) return img.mediaType === activeMediaFilter;
            if (img.keywords && Array.isArray(img.keywords)) {
                return img.keywords.some(kw => (kw.className || kw).toLowerCase() === activeMediaFilter);
            }
            return false;
        });
    }

    // Color filter
    if (activeColorFilter) {
        const threshold = 48;
        const [tr, tg, tb] = activeColorFilter;
        filtered = filtered.filter(img => {
            if (img.color) {
                const d = Math.hypot(img.color[0] - tr, img.color[1] - tg, img.color[2] - tb);
                if (d < threshold) return true;
            }
            if (img.palette && Array.isArray(img.palette)) {
                return img.palette.some(c => Math.hypot(c[0] - tr, c[1] - tg, c[2] - tb) < threshold * 0.85);
            }
            return false;
        });
    }

    // Tag / filename search
    if (terms.length > 0) {
        filtered = filtered.filter(img => {
            const nameLower = (img.name || '').toLowerCase();
            const tagStrings = (img.keywords || []).map(k => (k.className || k).toLowerCase());
            return terms.every(term =>
                nameLower.includes(term) || tagStrings.some(t => t.includes(term))
            );
        });
    }

    return filtered;
}

async function applyFilters() {
    const runId = ++filterRunId;
    updateFilterUiIndicators();

    if (images.length === 0) return;

    const searchInput = document.getElementById('search-input');
    const rawQuery = searchInput ? searchInput.value.trim() : '';

    if (currentSort === 'moodboard') {
        await buildMoodboard();
        return;
    }

    // True Zero-Shot Natural Language Search via SigLIP Text Encoder
    if (searchMode === 'ai' && rawQuery.length > 0 && isElectron) {
        const base = getFilteredBaseImages(true);
        if (base.length === 0) {
            displayImages([]);
            showEmptyState('NO MATCHING IMAGES', 'No items match the active collection/media/color filters.', true);
            return;
        }

        const res = await window.electronAPI.encodeTextQuery(rawQuery);
        if (runId !== filterRunId) return;

        if (!res || !res.embedding) {
            showToast(res && res.error ? res.error : 'Text encoder unavailable');
            return;
        }

        const queryVec = res.embedding;
        const scored = [];
        for (let i = 0; i < base.length; i++) {
            const img = base[i];
            if (!img.features) continue;
            const sim = cosineSimilarity(queryVec, img.features);
            scored.push({ ...img, _queryScore: sim });
        }

        scored.sort((a, b) => b._queryScore - a._queryScore);
        // Keep top matches (up to 160 or above 0.08 cosine sim) ordered left-to-right by relevance
        const matches = scored.slice(0, Math.min(160, scored.length));
        const cols = Math.max(1, Math.min(14, Math.ceil(Math.sqrt(matches.length * 1.4))));
        matches.forEach((img, idx) => {
            img.xQuery = idx % cols;
            img.yQuery = Math.floor(idx / cols);
        });

        if (matches.length === 0) {
            displayImages([]);
            showEmptyState('NO EMBEDDINGS', 'Analyze images first to use AI Prompt search.', true);
            return;
        }

        displayImages(matches);
        if (!is3D) centerMap();
        return;
    }

    const filtered = getFilteredBaseImages(false);

    if (filtered.length === 0) {
        displayImages([]);
        showEmptyState('NO MATCHING IMAGES', 'Try broadening your search, color, media, or score filters.', true);
        return;
    }

    hideEmptyState();

    if (filtered.length === images.length && !hasActiveFilters()) {
        if (currentSort === 'similarity' && similarityReferenceImage) {
            await sortBySimilarity();
        } else if (currentSort === 'vibe' && vibeAnchorStart && vibeAnchorEnd) {
            await sortByVibeGradient();
        } else {
            displayImages(images);
        }
        return;
    }

    if (currentSort === 'similarity' && similarityReferenceImage) {
        await sortBySimilarity(filtered);
        return;
    }
    if (currentSort === 'vibe' && vibeAnchorStart && vibeAnchorEnd) {
        await sortByVibeGradient(filtered);
        return;
    }

    // Only re-cluster small filtered subsets (<= 600); large subsets (e.g. UNIQUE dedup on 4k images)
    // keep their existing semantic coordinates for instant switching.
    if (currentSort === 'semantic' && semanticLayout === 'som' && !is3D && filtered.length < images.length && filtered.length <= 600) {
        const matchedCopies = filtered.map(img => ({ ...img }));
        const valid = matchedCopies.filter(img => img.features);

        if (valid.length > 2) {
            updateStatus(`CLUSTERING ${valid.length} MATCHES`);
            setLoading(true, false);
            try {
                const gridSize = Math.min(36, Math.max(2, Math.ceil(Math.sqrt(valid.length) * 1.25)));
                const iterations = Math.min(450, Math.max(120, valid.length * 4));
                const positions = await trainSOMAsync(valid.map(i => i.features), gridSize, gridSize, 1, iterations);

                if (runId !== filterRunId) return;

                valid.forEach((img, i) => {
                    img.x = positions[i].x;
                    img.y = positions[i].y;
                });
                resolveCollisions2D(valid, 'x', 'y');
            } catch (err) {
                if (err && err.name === 'AbortError') return;
                console.error('Subset clustering failed:', err);
            } finally {
                if (runId === filterRunId) setLoading(false);
            }
        } else {
            valid.forEach((img, i) => { img.x = i; img.y = 0; });
        }

        if (runId !== filterRunId) return;
        displayImages(matchedCopies);
        centerMap();
        return;
    }

    if (!isAnalyzing && activeLayoutCancel) {
        cancelActiveLayout();
        resetSOMWorker();
        setLoading(false);
    }

    displayImages(filtered);
    if (!is3D) centerMap();
}

function debounceFilters(delay = 220) {
    if (filterDebounceTimer) clearTimeout(filterDebounceTimer);
    filterDebounceTimer = setTimeout(() => applyFilters(), delay);
}

// ============================================
// SIMILARITY SORT & VIBE GRADIENT
// ============================================

function setReferenceImage(img) {
    const master = findMasterImageByPath(img.path) || img;
    similarityReferenceImage = master;
    if (renderer) renderer.setMarkers({ referencePath: master.path });

    const refNameEl = document.getElementById('similarity-ref-name');
    if (refNameEl) refNameEl.textContent = `Ref: ${master.name}`;
    updateHudHint();
    showToast(`Reference set: ${master.name}`);
}

function clearSimilarityReference() {
    similarityReferenceImage = null;
    if (renderer) renderer.setMarkers({ referencePath: null });
    const refNameEl = document.getElementById('similarity-ref-name');
    if (refNameEl) refNameEl.textContent = 'Right-click an image to set reference';
    setSorting('semantic');
}

async function sortBySimilarity(sourceList = null) {
    if (!similarityReferenceImage || (!similarityReferenceImage.features && !similarityReferenceImage.visualFeatures)) {
        showToast('Right-click an image to set similarity reference');
        return;
    }

    const base = sourceList || (hasActiveFilters() ? getFilteredBaseImages() : images);
    let scored = base.map(img => ({
        ...img,
        similarity: img.path === similarityReferenceImage.path
            ? 1.0
            : computeSimilarity(similarityReferenceImage, img)
    }));

    scored.sort((a, b) => b.similarity - a.similarity);
    if (similarityMaxImages > 0 && scored.length > similarityMaxImages) {
        scored = scored.slice(0, similarityMaxImages);
    }

    // Crisp architectural integer Square-Spiral Grid radiating from reference at (0, 0)
    let gx = 0, gy = 0;
    let dx = 1, dy = 0;
    let segLen = 1, segPassed = 0, turns = 0;
    scored.forEach((img, i) => {
        img.xSim = gx;
        img.ySim = gy;
        const ring = Math.max(Math.abs(gx), Math.abs(gy));
        img.zSim = Math.floor(ring / 2);

        if (i < scored.length - 1) {
            gx += dx;
            gy += dy;
            segPassed++;
            if (segPassed === segLen) {
                segPassed = 0;
                const tmp = dx;
                dx = -dy;
                dy = tmp;
                turns++;
                if (turns % 2 === 0) segLen++;
            }
        }
    });

    displayImages(scored);
    zoomToSimilarityCenter();
    showSimilarityReferenceLinks();
}

function zoomToSimilarityCenter() {
    if (!currentVisibleImages || currentVisibleImages.length === 0) return;
    const ref = (similarityReferenceImage && currentVisibleImages.find(v => v.path === similarityReferenceImage.path))
        || currentVisibleImages[0];
    if (!ref) return;

    smoothZoom = null;
    inertiaX = 0; inertiaY = 0; inertiaRotX = 0; inertiaRotY = 0;

    if (is3D) {
        const zScale = renderer ? renderer.zScale : 1;
        const targetRotX = -8;
        const targetRotY = 12;
        const rx = (targetRotX * Math.PI) / 180;
        const ry = (targetRotY * Math.PI) / 180;
        const tx = ref.x3 || 0;
        const ty = ref.y3 || 0;
        const tz = (ref.z3 || 0) * zScale;

        const x1 = tx * Math.cos(ry) - tz * Math.sin(ry);
        const z1 = tx * Math.sin(ry) + tz * Math.cos(ry);
        const y1 = ty * Math.cos(rx) - z1 * Math.sin(rx);
        const z2 = ty * Math.sin(rx) + z1 * Math.cos(rx);

        // Frame the reference image + its closest 3D similarity neighborhood cleanly
        const targetDepth = 860;
        const targetCamZ = Math.max(320, Math.min(8500, targetDepth - z2));
        const pScale = 1100 / Math.max(200, z2 + targetCamZ);
        const toTX = -x1 * pScale;
        const toTY = -y1 * pScale;

        camAnim = {
            elapsed: 0,
            start: performance.now(),
            duration: 720,
            easeMode: 'smoother',
            from: { transX, transY, camZ, rotX, rotY },
            to: { transX: toTX, transY: toTY, camZ: targetCamZ, rotX: targetRotX, rotY: targetRotY }
        };
    } else {
        const bounds = getVisibleCanvasBounds();
        const cx = bounds.left + bounds.width / 2;
        const cy = bounds.top + bounds.height / 2;

        // Measure actual spiral cell spacing so top ~5x5–7x7 closest matches fill the viewport crisply
        const second = currentVisibleImages.length > 1 ? currentVisibleImages[1] : null;
        const measuredCell = second
            ? Math.hypot((second.x || 0) - (ref.x || 0), (second.y || 0) - (ref.y || 0))
            : 0;
        const cellPx = Math.max(105, measuredCell || ((renderer ? renderer.imageSize2D : 84) * 1.38));
        const visibleCells = Math.min(6.4, Math.max(3.2, Math.sqrt(Math.min(currentVisibleImages.length, 36))));
        const minSide = Math.min(bounds.width, bounds.height);
        const targetScale = Math.max(0.8, Math.min(2.1, (minSide * 0.86) / (visibleCells * cellPx)));

        // Start centered slightly wider and glide calmly straight into the reference cluster
        const startScale = Math.max(0.28, targetScale * 0.48);
        const fromX = cx - (ref.x || 0) * startScale;
        const fromY = cy - (ref.y || 0) * startScale;
        const toX = cx - (ref.x || 0) * targetScale;
        const toY = cy - (ref.y || 0) * targetScale;

        pointX = fromX;
        pointY = fromY;
        scale = startScale;
        updateTransform();

        camAnim = {
            elapsed: 0,
            start: performance.now(),
            duration: 680,
            easeMode: 'smoother',
            from: { pointX: fromX, pointY: fromY, scale: startScale },
            to: { pointX: toX, pointY: toY, scale: targetScale }
        };
    }
}

function setVibeAnchorSlot(slot, img) {
    const master = findMasterImageByPath(img.path) || img;
    if (slot === 'start') {
        vibeAnchorStart = master;
        if (renderer) renderer.setMarkers({ vibeStartPath: master.path });
        showToast(`Vibe Start [A]: ${master.name}`);
    } else {
        vibeAnchorEnd = master;
        if (renderer) renderer.setMarkers({ vibeEndPath: master.path });
        showToast(`Vibe End [B]: ${master.name}`);
    }

    updateVibeAnchorDisplay();
    updateHudHint();

    if (vibeAnchorStart && vibeAnchorEnd) {
        if (currentSort !== 'vibe') setSorting('vibe');
        else sortByVibeGradient();
    }
}

function setVibeAnchorAuto(img) {
    if (!vibeAnchorStart) setVibeAnchorSlot('start', img);
    else if (!vibeAnchorEnd) setVibeAnchorSlot('end', img);
    else {
        vibeAnchorStart = vibeAnchorEnd;
        if (renderer) renderer.setMarkers({ vibeStartPath: vibeAnchorStart.path });
        setVibeAnchorSlot('end', img);
    }
}

function clearVibeAnchors() {
    vibeAnchorStart = null;
    vibeAnchorEnd = null;
    if (renderer) renderer.setMarkers({ vibeStartPath: null, vibeEndPath: null });
    updateVibeAnchorDisplay();
    setSorting('semantic');
}

function updateVibeAnchorDisplay() {
    const vibeInfo = document.getElementById('vibe-info');
    const startEl = document.getElementById('vibe-anchor-start');
    const endEl = document.getElementById('vibe-anchor-end');
    if (!vibeInfo || !startEl || !endEl) return;

    startEl.textContent = vibeAnchorStart ? `A: ${vibeAnchorStart.name}` : 'A: None (Right-click → Vibe A)';
    endEl.textContent = vibeAnchorEnd ? `B: ${vibeAnchorEnd.name}` : 'B: None (Right-click → Vibe B)';
    vibeInfo.style.display = currentSort === 'vibe' ? 'flex' : 'none';
}

async function sortByVibeGradient(sourceList = null) {
    if (!vibeAnchorStart || !vibeAnchorEnd) return;

    const startVec = getCombinedEmbedding(vibeAnchorStart);
    const endVec = getCombinedEmbedding(vibeAnchorEnd);
    if (!startVec || !endVec || startVec.length !== endVec.length) {
        showToast('Anchors missing embeddings');
        return;
    }

    const vibeVec = new Array(startVec.length);
    let normSq = 0;
    for (let i = 0; i < startVec.length; i++) {
        const d = endVec[i] - startVec[i];
        vibeVec[i] = d;
        normSq += d * d;
    }
    if (normSq === 0) {
        showToast('Choose two different anchor images');
        return;
    }

    const base = sourceList || (hasActiveFilters() ? getFilteredBaseImages() : images);
    const projected = base.map(img => {
        const vec = getCombinedEmbedding(img);
        if (!vec || vec.length !== startVec.length) {
            return { ...img, vibePosition: 0.5 };
        }
        let dot = 0;
        for (let j = 0; j < vec.length; j++) {
            dot += (vec[j] - startVec[j]) * vibeVec[j];
        }
        return { ...img, vibePosition: dot / normSq };
    });

    projected.sort((a, b) => a.vibePosition - b.vibePosition);

    // Balanced architectural Swiss Grid (2D) & integer lattice cube (3D) from Anchor A -> Anchor B
    if (is3D) {
        const side = Math.max(2, Math.ceil(Math.cbrt(projected.length)));
        projected.forEach((img, i) => {
            img.xVibe = Math.floor(i / (side * side));
            img.yVibe = Math.floor(i / side) % side;
            img.zVibe = i % side;
        });
    } else {
        const cols = Math.max(4, Math.ceil(Math.sqrt(projected.length * 1.3)));
        projected.forEach((img, i) => {
            img.xVibe = i % cols;
            img.yVibe = Math.floor(i / cols);
            img.zVibe = 0;
        });
    }

    displayImages(projected);
    if (!is3D) centerMap();
}

// ============================================
// MOODBOARD GENERATOR & EDITORIAL LAYOUTS
// ============================================

function getMoodboardAnchor(pool) {
    const candidates = [moodboardAnchorImage, similarityReferenceImage, pinnedItem];
    for (const c of candidates) {
        if (!c) continue;
        const found = pool.find(img => img.path === c.path) || findMasterImageByPath(c.path);
        if (found) return found;
    }
    return pool.find(img => img.features || img.visualFeatures) || pool[0] || null;
}

function areNearDuplicatesForBoard(a, b) {
    if (!a || !b) return false;
    if (a.dHash && b.dHash && a.dHash.length === 16 && b.dHash.length === 16) {
        const hi = (parseInt(a.dHash.slice(0, 8), 16) ^ parseInt(b.dHash.slice(0, 8), 16)) >>> 0;
        const lo = (parseInt(a.dHash.slice(8, 16), 16) ^ parseInt(b.dHash.slice(8, 16), 16)) >>> 0;
        if (popcount32(hi) + popcount32(lo) <= 6) return true;
    }
    const sim = computeSimilarity(a, b);
    return sim >= 0.955;
}

function selectDiverseTop(orderedList, maxCount, diverse = true) {
    if (!orderedList || orderedList.length === 0) return [];
    const cap = Math.max(1, Math.min(maxCount, orderedList.length));
    if (!diverse) return orderedList.slice(0, cap);

    const picked = [];
    const deferred = [];
    for (let i = 0; i < orderedList.length && picked.length < cap; i++) {
        const cand = orderedList[i];
        let dup = false;
        for (let j = 0; j < picked.length; j++) {
            if (areNearDuplicatesForBoard(cand, picked[j])) {
                dup = true;
                break;
            }
        }
        if (!dup) picked.push(cand);
        else deferred.push(cand);
    }

    // Fill remaining slots gracefully if strict diversity had fewer items than requested
    for (let i = 0; i < deferred.length && picked.length < cap; i++) {
        picked.push(deferred[i]);
    }
    return picked;
}

function seededNoise(str, seed) {
    let h = (2166136261 ^ (seed * 16777619)) >>> 0;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619) >>> 0;
    }
    return (h / 4294967295) - 0.5;
}

function getMoodboardRgbDistance(img, targetRgb) {
    if (!targetRgb || targetRgb.length < 3) return 999;
    const [tr, tg, tb] = targetRgb;
    let best = 999;
    if (Array.isArray(img.color) && img.color.length >= 3) {
        best = Math.min(best, Math.hypot(img.color[0] - tr, img.color[1] - tg, img.color[2] - tb));
    }
    if (Array.isArray(img.palette)) {
        for (let i = 0; i < Math.min(3, img.palette.length); i++) {
            const c = img.palette[i];
            if (Array.isArray(c) && c.length >= 3) {
                const d = Math.hypot(c[0] - tr, c[1] - tg, c[2] - tb) + i * 8;
                if (d < best) best = d;
            }
        }
    }
    return best;
}

function pickDiverseMix(pool, maxCount, seed) {
    const valid = pool.filter(img => img.features || img.visualFeatures);
    const list = valid.length >= 2 ? valid : pool;
    const cap = Math.max(1, Math.min(maxCount, list.length));
    if (list.length <= cap) return [...list];

    // Sort once by aesthetic score + deterministic seed offset to pick strong starting centerpiece
    const startIdx = Math.abs(seed * 7) % Math.min(list.length, 24);
    const byScore = [...list].sort((a, b) => (b.aestheticScore || 0) - (a.aestheticScore || 0));
    const picked = [byScore[startIdx]];
    const pickedSet = new Set([picked[0].path]);

    // Sample candidate window (up to 400 items) for fast O(N*K) farthest-point visual diversity
    const step = Math.max(1, Math.floor(list.length / 400));
    const sample = [];
    for (let i = 0; i < list.length; i += step) sample.push(list[i]);

    const maxSimToPicked = new Float32Array(sample.length).fill(-1);
    for (let i = 0; i < sample.length; i++) {
        maxSimToPicked[i] = computeSimilarity(picked[0], sample[i]);
    }

    while (picked.length < cap) {
        let bestIdx = -1;
        let bestObjective = Infinity;
        for (let i = 0; i < sample.length; i++) {
            const cand = sample[i];
            if (pickedSet.has(cand.path)) continue;
            // Lower maxSim = more visually distinct from what's already on the board; slight aesthetic bonus
            const aesBonus = ((cand.aestheticScore || 5) / 10) * 0.08;
            const jitter = seed > 0 ? seededNoise(cand.path, seed) * 0.05 : 0;
            const obj = maxSimToPicked[i] - aesBonus + jitter;
            if (obj < bestObjective) {
                bestObjective = obj;
                bestIdx = i;
            }
        }
        if (bestIdx < 0) break;
        const chosen = sample[bestIdx];
        picked.push(chosen);
        pickedSet.add(chosen.path);
        for (let i = 0; i < sample.length; i++) {
            if (pickedSet.has(sample[i].path)) continue;
            const s = computeSimilarity(chosen, sample[i]);
            if (s > maxSimToPicked[i]) maxSimToPicked[i] = s;
        }
    }
    return picked;
}

function getMoodboardFormatSpec() {
    const flipped = moodboardOrientation === 'flipped';
    if (moodboardFormat === '16:9') {
        const w = flipped ? 2160 : 3840;
        const h = flipped ? 3840 : 2160;
        return { id: '16:9', ratio: w / h, exportW: w, exportH: h, label: `${flipped ? '9:16' : '16:9'} · ${w}×${h}` };
    }
    if (moodboardFormat === 'a4') {
        const w = flipped ? 3508 : 2480;
        const h = flipped ? 2480 : 3508;
        return { id: 'a4', ratio: w / h, exportW: w, exportH: h, label: `A4 ${flipped ? 'LANDSCAPE' : 'PORTRAIT'} · ${w}×${h}` };
    }
    if (moodboardFormat === '4:5') {
        const w = flipped ? 2700 : 2160;
        const h = flipped ? 2160 : 2700;
        return { id: '4:5', ratio: w / h, exportW: w, exportH: h, label: `${flipped ? '5:4' : '4:5'} · ${w}×${h}` };
    }
    if (moodboardFormat === '1:1') {
        return { id: '1:1', ratio: 1, exportW: 2400, exportH: 2400, label: '1:1 · 2400×2400' };
    }
    if (moodboardFormat === 'custom') {
        const cw = Math.max(1, moodboardCustomW || 1920);
        const ch = Math.max(1, moodboardCustomH || 1080);
        const ratio = Math.max(0.25, Math.min(4.0, cw / ch));
        let exportW, exportH;
        const maxSide = Math.max(cw, ch);
        if (maxSide >= 600) {
            const capScale = maxSide > 4096 ? (4096 / maxSide) : 1;
            exportW = Math.max(320, Math.round(cw * capScale));
            exportH = Math.max(320, Math.round(ch * capScale));
        } else {
            // User entered ratio or mm (e.g. 210x297 or 3x2) -> render crisp 2800px long edge
            if (ratio >= 1) {
                exportW = 2800;
                exportH = Math.max(400, Math.round(2800 / ratio));
            } else {
                exportH = 2800;
                exportW = Math.max(400, Math.round(2800 * ratio));
            }
        }
        return { id: 'custom', ratio, exportW, exportH, label: `CUSTOM · ${cw}×${ch}` };
    }
    return { id: 'auto', ratio: null, exportW: null, exportH: null, label: 'AUTO' };
}

function packMoodboardColumns(items, cols, layoutMode) {
    const n = items.length;
    const gap = 16;
    const getAspect = (img) => {
        if (img.width > 0 && img.height > 0) {
            return Math.max(0.56, Math.min(1.85, img.width / img.height));
        }
        return 1.0;
    };

    const boxes = new Array(n);

    if (layoutMode === 'grid') {
        const cell = 220;
        const step = cell + gap;
        const rows = Math.ceil(n / cols);
        for (let i = 0; i < n; i++) {
            const c = i % cols;
            const r = Math.floor(i / cols);
            boxes[i] = {
                x: c * step + cell * 0.5,
                y: r * step + cell * 0.5,
                w: cell,
                h: cell,
                x3: c - (cols - 1) * 0.5,
                y3: r - (rows - 1) * 0.5,
                z3: 0
            };
        }
        return {
            boxes,
            contentW: cols * cell + Math.max(0, cols - 1) * gap,
            contentH: rows * cell + Math.max(0, rows - 1) * gap
        };
    }

    // Masonry or Editorial Hero
    const colW = 240;
    const colStep = colW + gap;
    const isHero = layoutMode === 'hero' && n >= 4 && cols >= 3;
    const colHeights = new Array(cols).fill(0);

    let startIndex = 0;
    if (isHero) {
        const heroW = colW * 2 + gap;
        const heroAr = getAspect(items[0]);
        const heroH = Math.round(Math.max(colW * 1.2, Math.min(colW * 2.15, heroW / heroAr)));
        boxes[0] = { x: heroW * 0.5, y: heroH * 0.5, w: heroW, h: heroH, x3: 0, y3: 0, z3: 1.5 };
        colHeights[0] = heroH + gap;
        colHeights[1] = heroH + gap;
        startIndex = 1;
    }

    for (let i = startIndex; i < n; i++) {
        let bestCol = 0;
        for (let c = 1; c < cols; c++) {
            if (colHeights[c] < colHeights[bestCol]) bestCol = c;
        }
        const ar = getAspect(items[i]);
        const h = Math.round(colW / ar);
        const yCenter = colHeights[bestCol] + h * 0.5;
        boxes[i] = {
            x: bestCol * colStep + colW * 0.5,
            y: yCenter,
            w: colW,
            h,
            x3: bestCol - (cols - 1) * 0.5,
            y3: (yCenter / colStep) - 2,
            z3: (i % 3) * 0.35
        };
        colHeights[bestCol] += h + gap;
    }

    const contentW = cols * colW + Math.max(0, cols - 1) * gap;
    const contentH = Math.max(colW, Math.max(...colHeights) - gap);
    return { boxes, contentW, contentH };
}

function applyMoodboardLayout(items) {
    const n = items.length;
    if (n === 0) {
        currentMoodboardFrame = null;
        return [];
    }

    const spec = getMoodboardFormatSpec();
    const isHero = moodboardLayout === 'hero' && n >= 4;
    const minCols = isHero ? 3 : Math.min(2, n);
    const maxCols = Math.max(minCols, Math.min(10, n));

    let chosenPack;
    if (spec.ratio) {
        // Choose the column count whose packed composition naturally best matches the target format ratio!
        let bestErr = Infinity;
        for (let cols = minCols; cols <= maxCols; cols++) {
            const pack = packMoodboardColumns(items, cols, moodboardLayout);
            const r = pack.contentW / Math.max(1, pack.contentH);
            const err = Math.abs(Math.log(r / spec.ratio));
            if (err < bestErr) {
                bestErr = err;
                chosenPack = pack;
            }
        }
    } else {
        const defaultCols = moodboardLayout === 'grid'
            ? Math.max(2, Math.min(8, Math.ceil(Math.sqrt(n * 1.35))))
            : Math.max(minCols, Math.min(7, Math.round(Math.sqrt(n * (isHero ? 1.25 : 1.45)))));
        chosenPack = packMoodboardColumns(items, Math.min(maxCols, defaultCols), moodboardLayout);
    }

    let offsetX = 0;
    let offsetY = 0;

    if (spec.ratio) {
        const pad = Math.round(Math.max(chosenPack.contentW, chosenPack.contentH) * 0.045);
        const needW = chosenPack.contentW + pad * 2;
        const needH = chosenPack.contentH + pad * 2;
        let boardW, boardH;
        if (needW / needH < spec.ratio) {
            boardH = needH;
            boardW = Math.round(boardH * spec.ratio);
        } else {
            boardW = needW;
            boardH = Math.round(boardW / spec.ratio);
        }
        offsetX = (boardW - chosenPack.contentW) * 0.5;
        offsetY = (boardH - chosenPack.contentH) * 0.5;
        currentMoodboardFrame = {
            x: 0,
            y: 0,
            width: boardW,
            height: boardH,
            exportW: spec.exportW,
            exportH: spec.exportH,
            label: `${spec.label} · ${n} IMG`
        };
    } else {
        currentMoodboardFrame = null;
    }

    return items.map((img, i) => {
        const b = chosenPack.boxes[i];
        return {
            ...img,
            _boardPreScaled: true,
            x: b.x + offsetX,
            y: b.y + offsetY,
            _boardW: b.w,
            _boardH: b.h,
            x3: b.x3,
            y3: b.y3,
            z3: b.z3
        };
    });
}

function updateMoodboardUi() {
    ['similar', 'vibe', 'color', 'best', 'prompt', 'mix'].forEach(src => {
        document.getElementById(`mb-src-${src}`)?.classList.toggle('active', moodboardSource === src);
    });
    ['masonry', 'hero', 'grid'].forEach(lay => {
        document.getElementById(`mb-lay-${lay}`)?.classList.toggle('active', moodboardLayout === lay);
    });
    ['auto', '16:9', 'a4', '4:5', '1:1', 'custom'].forEach(fmt => {
        document.getElementById(`mb-fmt-${fmt.replace(':', '-')}`)?.classList.toggle('active', moodboardFormat === fmt);
    });
    ['hybrid', 'semantic', 'visual'].forEach(eng => {
        document.getElementById(`mb-engine-${eng}`)?.classList.toggle('active', similarityEngine === eng);
    });

    const customRow = document.getElementById('mb-custom-format-row');
    if (customRow) customRow.style.display = moodboardFormat === 'custom' ? 'flex' : 'none';
    const cwInput = document.getElementById('mb-custom-w');
    const chInput = document.getElementById('mb-custom-h');
    if (cwInput && document.activeElement !== cwInput) cwInput.value = String(moodboardCustomW);
    if (chInput && document.activeElement !== chInput) chInput.value = String(moodboardCustomH);

    const flipBtn = document.getElementById('mb-flip-btn');
    if (flipBtn) {
        const canFlip = moodboardFormat !== 'auto' && moodboardFormat !== '1:1';
        flipBtn.style.display = canFlip ? 'inline-block' : 'none';
        const spec = getMoodboardFormatSpec();
        flipBtn.textContent = spec.ratio && spec.ratio < 1 ? '↕ PORTRAIT' : '↔ LANDSCAPE';
    }

    const engRow = document.getElementById('mb-engine-row');
    if (engRow) engRow.style.display = moodboardSource === 'similar' ? '' : 'none';

    const maxSlider = document.getElementById('mb-max-slider');
    const maxVal = document.getElementById('mb-max-value');
    if (maxSlider) maxSlider.value = String(moodboardMaxImages);
    if (maxVal) maxVal.textContent = String(moodboardMaxImages);

    const divBtn = document.getElementById('mb-diverse-btn');
    if (divBtn) {
        divBtn.textContent = moodboardDiverse ? 'Unique: ON' : 'Unique: OFF';
        divBtn.classList.toggle('active', moodboardDiverse);
    }

    const anchorEl = document.getElementById('mb-anchor-name');
    if (anchorEl) {
        const anchor = moodboardAnchorImage || similarityReferenceImage || pinnedItem;
        if (moodboardSource === 'vibe') {
            anchorEl.textContent = (vibeAnchorStart && vibeAnchorEnd)
                ? `${vibeAnchorStart.name} → ${vibeAnchorEnd.name}`
                : 'Right-click two images → Vibe A & B';
        } else if (moodboardSource === 'best') {
            anchorEl.textContent = `Top ${moodboardMaxImages} by Aesthetic Score`;
        } else if (moodboardSource === 'mix') {
            anchorEl.textContent = `Curated diverse mix (${moodboardMaxImages} max)`;
        } else if (moodboardSource === 'prompt') {
            const q = document.getElementById('search-input')?.value.trim() || '';
            anchorEl.textContent = q ? `Query: "${q}"` : 'Type in Search / AI Prompt below';
        } else {
            anchorEl.textContent = anchor ? `Anchor: ${anchor.name}` : 'Right-click any image → Build Moodboard';
        }
    }
}

async function setMoodboardFormat(fmt) {
    moodboardFormat = fmt;
    moodboardOrientation = 'default';
    localStorage.setItem('moodboardFormat', fmt);
    localStorage.setItem('moodboardOrientation', 'default');
    updateMoodboardUi();
    if (currentSort === 'moodboard') await buildMoodboard();
}

async function flipMoodboardOrientation() {
    if (moodboardFormat === 'custom') {
        const tmp = moodboardCustomW;
        moodboardCustomW = moodboardCustomH;
        moodboardCustomH = tmp;
        localStorage.setItem('moodboardCustomW', String(moodboardCustomW));
        localStorage.setItem('moodboardCustomH', String(moodboardCustomH));
    } else {
        moodboardOrientation = moodboardOrientation === 'flipped' ? 'default' : 'flipped';
        localStorage.setItem('moodboardOrientation', moodboardOrientation);
    }
    updateMoodboardUi();
    if (currentSort === 'moodboard') await buildMoodboard();
}

async function applyCustomMoodboardFormat() {
    const cw = parseInt(document.getElementById('mb-custom-w')?.value || '1920', 10);
    const ch = parseInt(document.getElementById('mb-custom-h')?.value || '1080', 10);
    if (!Number.isFinite(cw) || !Number.isFinite(ch) || cw < 1 || ch < 1) {
        showToast('Enter valid Width and Height');
        return;
    }
    moodboardCustomW = Math.min(20000, cw);
    moodboardCustomH = Math.min(20000, ch);
    moodboardFormat = 'custom';
    localStorage.setItem('moodboardCustomW', String(moodboardCustomW));
    localStorage.setItem('moodboardCustomH', String(moodboardCustomH));
    localStorage.setItem('moodboardFormat', 'custom');
    updateMoodboardUi();
    if (currentSort === 'moodboard') await buildMoodboard();
}

async function setMoodboardSource(source) {
    moodboardSource = source;
    localStorage.setItem('moodboardSource', source);
    updateMoodboardUi();
    if (currentSort === 'moodboard') await buildMoodboard();
}

async function setMoodboardLayout(layout) {
    moodboardLayout = layout;
    localStorage.setItem('moodboardLayout', layout);
    updateMoodboardUi();
    if (currentSort === 'moodboard') await buildMoodboard();
}

async function setMoodboardMaxImages(val) {
    moodboardMaxImages = Math.max(6, Math.min(120, parseInt(val, 10) || 24));
    localStorage.setItem('moodboardMaxImages', String(moodboardMaxImages));
    updateMoodboardUi();
    if (currentSort === 'moodboard') await buildMoodboard();
}

async function toggleMoodboardDiversity() {
    moodboardDiverse = !moodboardDiverse;
    localStorage.setItem('moodboardDiverse', String(moodboardDiverse));
    updateMoodboardUi();
    if (currentSort === 'moodboard') await buildMoodboard();
}

async function remixMoodboard() {
    moodboardSeed++;
    if (currentSort !== 'moodboard') await setSorting('moodboard');
    else await buildMoodboard();
}

async function buildMoodboardFromItem(item, sourceOverride = null) {
    const master = findMasterImageByPath(item.path) || item;
    moodboardAnchorImage = master;
    similarityReferenceImage = master;
    if (renderer) renderer.setMarkers({ referencePath: master.path });
    const refNameEl = document.getElementById('similarity-ref-name');
    if (refNameEl) refNameEl.textContent = `Ref: ${master.name}`;

    if (sourceOverride) {
        moodboardSource = sourceOverride;
        localStorage.setItem('moodboardSource', sourceOverride);
    } else if (!['similar', 'color'].includes(moodboardSource)) {
        moodboardSource = 'similar';
        localStorage.setItem('moodboardSource', 'similar');
    }

    moodboardSeed = 0;
    if (currentSort !== 'moodboard') await setSorting('moodboard');
    else await buildMoodboard();
    showToast(`Moodboard (${moodboardMaxImages} max) from ${master.name}`);
}

async function openCurrentAsMoodboard(source) {
    moodboardSource = source;
    localStorage.setItem('moodboardSource', source);
    if (similarityReferenceImage) moodboardAnchorImage = similarityReferenceImage;
    await setSorting('moodboard');
}

async function buildMoodboard() {
    if (images.length === 0) return;
    updateMoodboardUi();

    const searchInput = document.getElementById('search-input');
    const rawQuery = searchInput ? searchInput.value.trim() : '';
    const pool = getFilteredBaseImages(moodboardSource === 'prompt' && searchMode === 'ai' && rawQuery.length > 0);

    if (pool.length === 0) {
        displayImages([]);
        showEmptyState('NO MATCHING IMAGES', 'Broaden active filters to generate a moodboard.', true);
        return;
    }
    hideEmptyState();

    const maxCount = Math.max(2, Math.min(moodboardMaxImages, pool.length));
    let ordered = [];

    if (moodboardSource === 'prompt' && rawQuery.length > 0 && searchMode === 'ai' && isElectron) {
        const res = await window.electronAPI.encodeTextQuery(rawQuery);
        if (res && res.embedding) {
            const qv = res.embedding;
            ordered = pool
                .filter(img => img.features)
                .map(img => ({ ...img, _queryScore: cosineSimilarity(qv, img.features) }))
                .sort((a, b) => b._queryScore - a._queryScore);
        } else {
            ordered = [...pool];
        }
    } else if (moodboardSource === 'vibe') {
        if (vibeAnchorStart && vibeAnchorEnd) {
            const startVec = getCombinedEmbedding(vibeAnchorStart);
            const endVec = getCombinedEmbedding(vibeAnchorEnd);
            if (startVec && endVec && startVec.length === endVec.length) {
                const vibeVec = new Array(startVec.length);
                let normSq = 0;
                for (let i = 0; i < startVec.length; i++) {
                    const d = endVec[i] - startVec[i];
                    vibeVec[i] = d;
                    normSq += d * d;
                }
                if (normSq > 0) {
                    const proj = pool.map(img => {
                        const vec = getCombinedEmbedding(img);
                        if (!vec || vec.length !== startVec.length) return { ...img, vibePosition: 0.5 };
                        let dot = 0;
                        for (let j = 0; j < vec.length; j++) dot += (vec[j] - startVec[j]) * vibeVec[j];
                        return { ...img, vibePosition: dot / normSq };
                    }).sort((a, b) => a.vibePosition - b.vibePosition);

                    // Evenly sample across the full A -> B continuum!
                    const sampled = [];
                    const used = new Set();
                    for (let k = 0; k < maxCount; k++) {
                        const frac = maxCount === 1 ? 0.5 : k / (maxCount - 1);
                        let idx = Math.round(frac * (proj.length - 1));
                        if (moodboardSeed > 0 && k > 0 && k < maxCount - 1) {
                            idx = Math.max(0, Math.min(proj.length - 1, idx + ((moodboardSeed * 3 + k) % 5) - 2));
                        }
                        while (idx < proj.length && used.has(proj[idx].path)) idx++;
                        if (idx < proj.length) {
                            used.add(proj[idx].path);
                            sampled.push(proj[idx]);
                        }
                    }
                    ordered = sampled;
                }
            }
        } else {
            showToast('Right-click two images for Vibe A & B — showing Similarity board');
        }
    } else if (moodboardSource === 'color') {
        const anchor = getMoodboardAnchor(pool);
        const targetRgb = activeColorFilter || (anchor && (anchor.color || (anchor.palette && anchor.palette[0]))) || [128, 128, 128];
        ordered = pool
            .map(img => {
                const dist = getMoodboardRgbDistance(img, targetRgb);
                const jitter = moodboardSeed > 0 ? seededNoise(img.path, moodboardSeed) * 18 : 0;
                return { ...img, _colorDist: (anchor && img.path === anchor.path && !activeColorFilter) ? -1 : (dist + jitter) };
            })
            .sort((a, b) => a._colorDist - b._colorDist);
    } else if (moodboardSource === 'best') {
        ordered = [...pool].sort((a, b) => {
            const sa = (a.aestheticScore || 0) + (moodboardSeed > 0 ? seededNoise(a.path, moodboardSeed) * 0.55 : 0);
            const sb = (b.aestheticScore || 0) + (moodboardSeed > 0 ? seededNoise(b.path, moodboardSeed) * 0.55 : 0);
            return sb - sa;
        });
    } else if (moodboardSource === 'mix') {
        ordered = pickDiverseMix(pool, maxCount, moodboardSeed);
    }

    // Default / fallback: Similarity around Anchor image
    if (ordered.length === 0) {
        const anchor = getMoodboardAnchor(pool);
        if (anchor) {
            moodboardAnchorImage = anchor;
            ordered = pool.map(img => {
                const rawSim = img.path === anchor.path ? 1.0 : computeSimilarity(anchor, img);
                const jitter = (moodboardSeed > 0 && img.path !== anchor.path)
                    ? seededNoise(img.path, moodboardSeed) * 0.06
                    : 0;
                return { ...img, similarity: rawSim, _mbSort: rawSim + jitter };
            }).sort((a, b) => b._mbSort - a._mbSort);
        } else {
            ordered = [...pool];
        }
    }

    const picked = (moodboardSource === 'vibe' || moodboardSource === 'mix')
        ? ordered.slice(0, maxCount)
        : selectDiverseTop(ordered, maxCount, moodboardDiverse);

    const laidOut = applyMoodboardLayout(picked);
    updateMoodboardUi();
    displayImages(laidOut);
    updateHudHint();
    if (!is3D) centerMap();
}

function saveMoodboardAsCollection() {
    if (!currentVisibleImages || currentVisibleImages.length === 0) {
        showToast('No images on moodboard to save');
        return;
    }
    const paths = currentVisibleImages.map(i => i.path);
    openCollectionModal(paths);

    // Pre-fill a helpful default moodboard name in the collection modal input
    const input = document.getElementById('collection-name-input');
    if (input) {
        const anchor = moodboardAnchorImage || similarityReferenceImage || pinnedItem;
        const firstTag = anchor && Array.isArray(anchor.keywords) && anchor.keywords.length > 0
            ? (anchor.keywords[0].className || anchor.keywords[0])
            : '';
        const srcLabel = moodboardSource.toUpperCase();
        const hint = firstTag ? `${firstTag}` : srcLabel;
        input.value = `Moodboard · ${hint} (${paths.length})`;
        input.select();
    }
}

async function exportMoodboardPng() {
    if (!isElectron || !currentVisibleImages || currentVisibleImages.length === 0) return;
    const paths = currentVisibleImages.map(i => i.path);
    const spec = getMoodboardFormatSpec();
    const title = `MOODBOARD · ${moodboardSource.toUpperCase()} · ${spec.label}`;

    // Build exact 1:1 normalized artboard layout so exported PNG matches the canvas format & arrangement!
    let boardLayout = null;
    if (currentVisibleImages.every(i => i._boardW > 0 && i._boardH > 0)) {
        let frameX, frameY, frameW, frameH, outW, outH;
        if (currentMoodboardFrame && renderer && renderer.boardFrame) {
            frameX = renderer.boardFrame.x;
            frameY = renderer.boardFrame.y;
            frameW = renderer.boardFrame.width;
            frameH = renderer.boardFrame.height;
            outW = currentMoodboardFrame.exportW;
            outH = currentMoodboardFrame.exportH;
        } else {
            let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
            for (const it of currentVisibleImages) {
                minX = Math.min(minX, it.x - it._boardW * 0.5);
                maxX = Math.max(maxX, it.x + it._boardW * 0.5);
                minY = Math.min(minY, it.y - it._boardH * 0.5);
                maxY = Math.max(maxY, it.y + it._boardH * 0.5);
            }
            const pad = Math.round(Math.max(maxX - minX, maxY - minY) * 0.04);
            frameX = minX - pad;
            frameY = minY - pad;
            frameW = Math.max(100, (maxX - minX) + pad * 2);
            frameH = Math.max(100, (maxY - minY) + pad * 2);
            const ar = frameW / frameH;
            if (ar >= 1) { outW = 3000; outH = Math.max(600, Math.round(3000 / ar)); }
            else { outH = 3000; outW = Math.max(600, Math.round(3000 * ar)); }
        }

        boardLayout = {
            width: outW,
            height: outH,
            formatLabel: spec.label,
            items: currentVisibleImages.map(it => ({
                path: it.path,
                x: (it.x - it._boardW * 0.5 - frameX) / frameW,
                y: (it.y - it._boardH * 0.5 - frameY) / frameH,
                w: it._boardW / frameW,
                h: it._boardH / frameH
            }))
        };
    }

    showToast(`Rendering ${paths.length}-image Moodboard PNG (${boardLayout ? `${boardLayout.width}×${boardLayout.height}` : spec.label})...`);
    const res = await window.electronAPI.exportContactSheet({
        filePaths: paths,
        title,
        columns: Math.min(7, Math.max(2, Math.ceil(Math.sqrt(paths.length * 1.35)))),
        boardLayout
    });
    if (res && res.success) {
        showToast(`Saved Moodboard PNG (${res.count} images · ${res.width}×${res.height})`);
    } else if (res && !res.canceled) {
        showToast(res.error || 'Moodboard export failed');
    }
}

// ============================================
// COLOR FILTER & WORD CLOUD
// ============================================

function updateColorFilter() {
    const section = document.getElementById('color-filter-section');
    const paletteEl = document.getElementById('color-palette');
    if (!section || !paletteEl) return;

    if (!currentLibrary || images.length === 0) {
        section.style.display = 'none';
        return;
    }

    const colorCounts = {};
    const colorValues = {};
    const step = 42;

    images.forEach(img => {
        if (!img.color) return;
        const r = Math.min(255, Math.floor(img.color[0] / step) * step + Math.floor(step / 2));
        const g = Math.min(255, Math.floor(img.color[1] / step) * step + Math.floor(step / 2));
        const b = Math.min(255, Math.floor(img.color[2] / step) * step + Math.floor(step / 2));
        const key = `${r},${g},${b}`;
        colorCounts[key] = (colorCounts[key] || 0) + 1;
        colorValues[key] = [r, g, b];
    });

    const sortedColors = Object.entries(colorCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 16);

    if (sortedColors.length === 0) {
        section.style.display = 'none';
        return;
    }

    section.style.display = 'block';
    paletteEl.innerHTML = '';

    sortedColors.forEach(([key, count]) => {
        const rgb = colorValues[key];
        const swatch = document.createElement('div');
        swatch.className = 'palette-swatch';
        swatch.style.background = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
        swatch.title = `${rgbToHex(rgb)} (${count} images)`;

        if (
            activeColorFilter &&
            Math.abs(activeColorFilter[0] - rgb[0]) < 2 &&
            Math.abs(activeColorFilter[1] - rgb[1]) < 2 &&
            Math.abs(activeColorFilter[2] - rgb[2]) < 2
        ) {
            swatch.classList.add('active');
        }

        swatch.onclick = () => filterByColor(rgb);
        paletteEl.appendChild(swatch);
    });
}

function updateWordCloud() {
    const section = document.getElementById('library-wordcloud-section');
    const cloudEl = document.getElementById('library-wordcloud');
    if (!section || !cloudEl) return;

    if (!currentLibrary || images.length === 0) {
        section.style.display = 'none';
        return;
    }

    const tagCounts = {};
    images.forEach(img => {
        if (img.keywords && Array.isArray(img.keywords)) {
            img.keywords.forEach(kw => {
                const tag = (kw.className || kw).trim();
                if (!tag || tag === 'static' || tag === 'video') return;
                tagCounts[tag] = (tagCounts[tag] || 0) + 1;
            });
        }
    });

    const sortedTags = Object.entries(tagCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 36);

    if (sortedTags.length === 0) {
        section.style.display = 'none';
        return;
    }

    section.style.display = 'block';
    cloudEl.innerHTML = '';

    const searchInput = document.getElementById('search-input');
    const currentQuery = searchInput ? searchInput.value.toLowerCase().trim() : '';

    sortedTags.forEach(([tag, count]) => {
        const el = document.createElement('button');
        el.className = 'wordcloud-tag';
        el.textContent = tag;
        el.title = `${count} images — Click to filter`;
        if (searchMode === 'tags' && currentQuery === tag.toLowerCase()) {
            el.classList.add('active');
        }
        el.onclick = () => {
            if (!searchInput) return;
            setSearchMode('tags');
            if (searchInput.value.toLowerCase().trim() === tag.toLowerCase()) {
                searchInput.value = '';
            } else {
                searchInput.value = tag;
            }
            searchImages();
        };
        cloudEl.appendChild(el);
    });
}

// ============================================
// CAMERA, NAVIGATION & ANIMATION LOOP
// ============================================

function getVisibleCanvasBounds() {
    const rect = mainEl.getBoundingClientRect();
    const uiHidden = document.body.classList.contains('ui-hidden');
    const leftPad = uiHidden ? 24 : 284 + 24;
    const rightPad = uiHidden ? 24 : 284 + 24;
    const topPad = 48;
    const bottomPad = 64;

    return {
        left: leftPad,
        top: topPad,
        width: Math.max(200, rect.width - leftPad - rightPad),
        height: Math.max(200, rect.height - topPad - bottomPad)
    };
}

function updateTransform() {
    if (!renderer) return;
    renderer.setCamera({
        x: is3D ? transX : pointX,
        y: is3D ? transY : pointY,
        z: is3D ? camZ : 0,
        scale: is3D ? 1 : scale,
        rotX: is3D ? rotX : 0,
        rotY: is3D ? rotY : 0
    });
    updateZoomInfo();
}

function updateZoomInfo() {
    if (!zoomInfoEl) return;
    if (is3D) zoomInfoEl.textContent = `Z ${Math.round(camZ)}`;
    else zoomInfoEl.textContent = `${Math.round(scale * 100)}%`;
}

function reset3DView() {
    camAnim = null;
    rotX = -12;
    rotY = 20;
    transX = 0;
    transY = 0;
    camZ = Math.max(1800, Math.min(4800, currentWorldWidth * 0.72));
    updateTransform();
}

function centerMap() {
    camAnim = null;
    if (is3D) {
        reset3DView();
        return;
    }

    const bounds = getVisibleCanvasBounds();
    const scaleX = bounds.width / Math.max(currentWorldWidth, 1);
    const scaleY = bounds.height / Math.max(currentWorldHeight, 1);
    scale = Math.max(0.05, Math.min(1.5, Math.min(scaleX, scaleY) * 0.96));

    pointX = bounds.left + (bounds.width - currentWorldWidth * scale) / 2;
    pointY = bounds.top + (bounds.height - currentWorldHeight * scale) / 2;
    updateTransform();
}

function focusOnItem(item) {
    if (!item) return;
    smoothZoom = null;
    inertiaX = 0; inertiaY = 0; inertiaRotX = 0; inertiaRotY = 0;

    if (is3D) {
        const zScale = renderer ? renderer.zScale : 1;
        const targetDepth = 520;
        const targetCamZ = Math.max(320, Math.min(8500, targetDepth - (item.z3 || 0) * zScale));
        const pScale = 1100 / ((item.z3 || 0) * zScale + targetCamZ);
        camAnim = {
            start: performance.now(),
            duration: 520,
            easeMode: 'smoother',
            from: { transX, transY, camZ, rotX, rotY },
            to: {
                transX: -(item.x3 || 0) * pScale,
                transY: -(item.y3 || 0) * pScale,
                camZ: targetCamZ,
                rotX: 0,
                rotY: 0
            }
        };
    } else {
        const bounds = getVisibleCanvasBounds();
        const cx = bounds.left + bounds.width / 2;
        const cy = bounds.top + bounds.height / 2;
        const tileBase = renderer ? renderer.imageSize2D : 84;
        const targetScale = Math.max(scale, Math.min(3.2, (bounds.height * 0.28) / Math.max(tileBase, 48)));
        const targetX = cx - (item.x || 0) * targetScale;
        const targetY = cy - (item.y || 0) * targetScale;

        camAnim = {
            start: performance.now(),
            duration: 460,
            easeMode: 'smoother',
            from: { pointX, pointY, scale },
            to: { pointX: targetX, pointY: targetY, scale: targetScale }
        };
    }
}

function zoomAtCenter(factor) {
    camAnim = null;
    inertiaX = 0; inertiaY = 0;
    if (is3D) {
        const baseZ = (smoothZoom && smoothZoom.targetCamZ !== undefined) ? smoothZoom.targetCamZ : camZ;
        smoothZoom = { targetCamZ: Math.max(260, Math.min(9000, baseZ / factor)) };
    } else {
        const bounds = getVisibleCanvasBounds();
        const cx = bounds.left + bounds.width / 2;
        const cy = bounds.top + bounds.height / 2;
        const baseScale = (smoothZoom && smoothZoom.targetScale !== undefined) ? smoothZoom.targetScale : scale;
        const nextScale = Math.max(0.04, Math.min(6, baseScale * factor));
        const worldX = (cx - pointX) / scale;
        const worldY = (cy - pointY) / scale;
        smoothZoom = { targetScale: nextScale, anchorX: cx, anchorY: cy, worldX, worldY };
    }
}

function zoomIn() { zoomAtCenter(1.25); }
function zoomOut() { zoomAtCenter(0.8); }

function toggleAutoMove() {
    isAutoMoveEnabled = !isAutoMoveEnabled;
    const btn = document.getElementById('auto-move-toggle');
    if (btn) {
        btn.textContent = `Orbit: ${isAutoMoveEnabled ? 'ON' : 'OFF'}`;
        btn.classList.toggle('active', isAutoMoveEnabled);
    }
    if (isAutoMoveEnabled) randomizeDriftVector();
}

function randomizeDriftVector() {
    const dirY = Math.random() > 0.5 ? 1 : -1;
    const dirX = Math.random() > 0.5 ? 1 : -1;
    targetVelRotY = dirY * (0.06 + Math.random() * 0.1);
    targetVelRotX = dirX * (0.01 + Math.random() * 0.03);
}

function changeDriftDirection() {
    randomizeDriftVector();
    showToast('Orbit direction updated');
}

// ============================================
// DISCOVERY MODE (SEMANTIC CONTEXT FLIGHT)
// ============================================

function getDiscoveryTimings() {
    if (discoveryPace === 'slow') return { flightMs: 3200, dwellMs: 4200 };
    if (discoveryPace === 'fast') return { flightMs: 1450, dwellMs: 1750 };
    return { flightMs: 2250, dwellMs: 3000 };
}

function setDiscoveryPace(pace) {
    discoveryPace = pace;
    ['slow', 'normal', 'fast'].forEach(p => {
        document.getElementById(`pace-${p}`)?.classList.toggle('active', p === pace);
    });
}

function setDiscoveryStyle(style) {
    discoveryStyle = style === 'scan' ? 'scan' : 'focus';
    localStorage.setItem('discoveryStyle', discoveryStyle);
    document.getElementById('disc-style-focus')?.classList.toggle('active', discoveryStyle === 'focus');
    document.getElementById('disc-style-scan')?.classList.toggle('active', discoveryStyle === 'scan');

    if (isDiscoveryActive) {
        if (discoveryStyle === 'scan' && discoveryCurrentPath) {
            const idx = currentVisibleImages.findIndex(v => v.path === discoveryCurrentPath);
            if (idx >= 0) highlightNeighbors(idx, { fromDiscovery: true });
        } else {
            clearHighlight(true);
            const cur = currentVisibleImages.find(v => v.path === discoveryCurrentPath);
            if (cur) updateDataOverlay(cur);
        }
    }
}

function updateDiscoveryUi() {
    const sideBtn = document.getElementById('discovery-toggle-btn');
    const sideNext = document.getElementById('discovery-next-btn');
    const hudBtn = document.getElementById('hud-discover-btn');
    const hudNext = document.getElementById('hud-discover-next');

    if (sideBtn) {
        sideBtn.textContent = isDiscoveryActive ? '■ Stop Discovery' : '▶ Discovery Mode';
        sideBtn.classList.toggle('active', isDiscoveryActive);
    }
    if (sideNext) sideNext.style.display = isDiscoveryActive ? 'inline-flex' : 'none';
    if (hudBtn) {
        hudBtn.textContent = isDiscoveryActive ? '■ DISCOVER' : '▶ DISCOVER';
        hudBtn.classList.toggle('active', isDiscoveryActive);
    }
    if (hudNext) hudNext.style.display = isDiscoveryActive ? 'inline-block' : 'none';
    document.getElementById('disc-style-focus')?.classList.toggle('active', discoveryStyle === 'focus');
    document.getElementById('disc-style-scan')?.classList.toggle('active', discoveryStyle === 'scan');
    updateHudHint();
}

function toggleDiscoveryMode() {
    if (isDiscoveryActive) stopDiscoveryMode();
    else startDiscoveryMode();
}

function startDiscoveryMode() {
    if (currentVisibleImages.length < 2) {
        showToast('Load at least 2 images to start Discovery Mode');
        return;
    }

    // Pause continuous 3D spin so flight is clean and focused
    if (isAutoMoveEnabled) toggleAutoMove();
    if (discoveryStyle !== 'scan' && isHighlighting) clearHighlight(true);

    isDiscoveryActive = true;
    clearFullscreenAutoDiscovery();
    discoveryVisited = [];
    discoveryTrail = [];
    discoveryContextText = 'Starting semantic context flight...';
    updateDiscoveryUi();

    // Seed from pinned item, hovered item, or a random visible image
    let seed = null;
    if (pinnedItem) {
        seed = currentVisibleImages.find(v => v.path === pinnedItem.path) || null;
    }
    if (!seed && hoveredIndex >= 0 && currentVisibleImages[hoveredIndex]) {
        seed = currentVisibleImages[hoveredIndex];
    }
    if (!seed) {
        seed = currentVisibleImages[Math.floor(Math.random() * currentVisibleImages.length)];
    }

    flyToDiscoveryItem(seed, null, 1.0);
}

function stopDiscoveryMode(silent = false) {
    if (!isDiscoveryActive) return;
    isDiscoveryActive = false;
    if (discoveryTimer) {
        clearTimeout(discoveryTimer);
        discoveryTimer = null;
    }
    camAnim = null;
    discoveryContextText = '';
    discoveryTrail = [];
    if (renderer) {
        renderer.setDiscoveryTrail([]);
        renderer.setDiscoveryFocus(null);
    }
    if (isHighlighting) clearHighlight();
    updateDiscoveryUi();
    if (isFullscreen) scheduleFullscreenAutoDiscovery();
    if (!silent) showToast('Discovery Mode stopped');
}

function getSharedContextTag(a, b) {
    if (!a || !b || !a.keywords || !b.keywords) return '';
    const skip = new Set(['static', 'video']);
    const tagsA = new Set(
        a.keywords.map(k => (k.className || k).toLowerCase()).filter(t => t && !skip.has(t))
    );
    for (const k of b.keywords) {
        const t = (k.className || k).toLowerCase();
        if (tagsA.has(t)) return t.toUpperCase();
    }
    return '';
}

function computeWorldDistance(a, b) {
    if (!a || !b) return 0;
    if (is3D) {
        const zs = renderer ? renderer.zScale : 1;
        return Math.hypot((b.x3 || 0) - (a.x3 || 0), (b.y3 || 0) - (a.y3 || 0), ((b.z3 || 0) - (a.z3 || 0)) * zs);
    }
    return Math.hypot((b.x || 0) - (a.x || 0), (b.y || 0) - (a.y || 0));
}

function pickNextDiscoveryItem(current) {
    const pool = currentVisibleImages;
    if (!pool || pool.length < 2) return null;

    const recentLimit = Math.min(80, Math.floor(pool.length * 0.65));
    const recentSet = new Set(discoveryVisited.slice(-recentLimit));

    const candidates = [];
    for (let i = 0; i < pool.length; i++) {
        const cand = pool[i];
        if (cand.path === current.path) continue;
        if (recentSet.has(cand.path)) continue;
        const sim = computeSimilarity(current, cand);
        const dist = computeWorldDistance(current, cand);
        candidates.push({ item: cand, sim, dist });
    }

    // If all visible items were visited, clear memory and continue seamlessly
    if (candidates.length === 0) {
        discoveryVisited = [current.path];
        for (let i = 0; i < pool.length; i++) {
            const cand = pool[i];
            if (cand.path === current.path) continue;
            candidates.push({
                item: cand,
                sim: computeSimilarity(current, cand),
                dist: computeWorldDistance(current, cand)
            });
        }
    }

    if (candidates.length === 0) return null;

    // Estimate local neighborhood scale (25th percentile spatial distance) for calm, coherent routing
    const dists = candidates.map(c => c.dist).sort((a, b) => a - b);
    const localScale = Math.max(240, dists[Math.min(dists.length - 1, Math.floor(dists.length * 0.18))] || 600);

    // 88% calm local spatial+semantic glide; 12% graceful medium-range cluster bridge
    const bridgeJump = Math.random() < 0.12 && candidates.length > 10;

    for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        const distNorm = Math.min(3.0, c.dist / localScale);
        if (bridgeJump) {
            // Prefer semantically related images at a pleasant mid-range (avoid cross-map chaos!)
            const idealMidPenalty = Math.abs(distNorm - 1.15) * 0.32;
            c.score = c.sim * 0.82 - idealMidPenalty - Math.max(0, distNorm - 2.0) * 0.5;
        } else {
            // Calm intelligent neighborhood glide: strongly balances semantic kinship AND spatial proximity
            c.score = c.sim * 0.72 - distNorm * 0.44;
        }
    }

    candidates.sort((a, b) => b.score - a.score);

    const choices = candidates.slice(0, Math.min(bridgeJump ? 8 : 5, candidates.length));
    const r = Math.random() * Math.random();
    return choices[Math.min(choices.length - 1, Math.floor(r * choices.length))];
}

function discoveryNextHop() {
    if (!isDiscoveryActive || currentVisibleImages.length < 2) return;
    if (discoveryTimer) {
        clearTimeout(discoveryTimer);
        discoveryTimer = null;
    }

    const current = currentVisibleImages.find(v => v.path === discoveryCurrentPath) || currentVisibleImages[0];
    const next = pickNextDiscoveryItem(current);
    if (!next) {
        stopDiscoveryMode(true);
        return;
    }

    flyToDiscoveryItem(next.item, current, next.sim);
}

function flyToDiscoveryItem(target, prevItem, similarity) {
    if (!isDiscoveryActive || !target) return;

    discoveryCurrentPath = target.path;
    discoveryVisited.push(target.path);
    if (discoveryVisited.length > 120) discoveryVisited.shift();

    discoveryTrail.push(target.path);
    if (discoveryTrail.length > 7) discoveryTrail.shift();
    if (renderer) {
        renderer.preloadHero(target.path);
        renderer.setDiscoveryTrail(discoveryTrail);
        renderer.setDiscoveryFocus(target.path, Boolean(prevItem));
    }

    // Update context label in HUD
    if (prevItem) {
        const sharedTag = getSharedContextTag(prevItem, target);
        const pct = `${Math.round(Math.max(0, similarity) * 100)}%`;
        discoveryContextText = sharedTag
            ? `CONTEXT: ${sharedTag} · ${pct}`
            : `CONTEXT MATCH · ${pct}`;
    } else {
        discoveryContextText = `DISCOVERING · ${target.name}`;
    }
    updateHudHint();

    // In Link Scan style, trigger the Shift+Hover-style circuit web & preview right away (silky crossfade!)
    if (discoveryStyle === 'scan') {
        const targetIdx = currentVisibleImages.findIndex(v => v.path === target.path);
        if (targetIdx >= 0) {
            highlightNeighbors(targetIdx, { fromDiscovery: true });
        } else {
            updateDataOverlay(target);
        }
    } else {
        // Update lightweight overlay immediately without blocking takeoff with heavy Inspector neighbor math
        updateDataOverlay(target);
    }

    const { flightMs: baseFlightMs, dwellMs } = getDiscoveryTimings();
    smoothZoom = null;
    inertiaX = 0; inertiaY = 0; inertiaRotX = 0; inertiaRotY = 0;
    discoveryDwellPhase = 0;

    const onLanded = () => {
        if (!isDiscoveryActive || discoveryCurrentPath !== target.path) return;
        if (renderer) renderer.setDiscoveryFlightProgress(1);
        // Sync full Inspector after smooth landing (zero takeoff frame drop!)
        pinSelection(target);
        // Re-apply scan overlay if Discovery Link Scan is active so linked nodes stay visible
        if (discoveryStyle === 'scan') {
            const targetIdx = currentVisibleImages.findIndex(v => v.path === target.path);
            if (targetIdx >= 0) highlightNeighbors(targetIdx, { fromDiscovery: true });
        }
        discoveryTimer = setTimeout(() => {
            if (isDiscoveryActive) discoveryNextHop();
        }, dwellMs);
    };

    if (is3D) {
        const zScale = renderer ? renderer.zScale : 1;
        // Keep 3D camera orientation locked & architectural (zero random twisting or wobble!)
        const nextRotX = rotX;
        const nextRotY = rotY;

        const rx = (nextRotX * Math.PI) / 180;
        const ry = (nextRotY * Math.PI) / 180;
        const tx = target.x3 || 0;
        const ty = target.y3 || 0;
        const tz = (target.z3 || 0) * zScale;

        const x1 = tx * Math.cos(ry) - tz * Math.sin(ry);
        const z1 = tx * Math.sin(ry) + tz * Math.cos(ry);
        const y1 = ty * Math.cos(rx) - z1 * Math.sin(rx);
        const z2 = ty * Math.sin(rx) + z1 * Math.cos(rx);

        // Consistent foreground framing scaled by user's Discovery Zoom slider (40%..200%)
        const zoomMult = Math.max(0.4, Math.min(2.0, discoveryZoom / 100));
        const baseDepth = discoveryStyle === 'scan' ? 420 : 300;
        const desiredDepth = baseDepth / zoomMult;
        const targetCamZ = Math.max(200, Math.min(8500, desiredDepth - z2));
        const actualDepth = Math.max(200, z2 + targetCamZ);
        const pScale = 1100 / actualDepth;
        const toTX = -x1 * pScale;
        const toTY = -y1 * pScale;

        const travel3D = Math.hypot(toTX - transX, toTY - transY, targetCamZ - camZ);
        const distFactor = Math.max(0.85, Math.min(2.1, 0.85 + travel3D / 1400));
        const flightMs = Math.round(baseFlightMs * distFactor);

        // Clean straight rail glide (zero sideways wobble; subtle straight Z breath only on longer hops)
        const pullbackZ = travel3D > 350 ? Math.min(260, travel3D * 0.14) : 0;
        const ctrlTX = (transX + toTX) * 0.5;
        const ctrlTY = (transY + toTY) * 0.5;
        const ctrlZ = Math.max(camZ, targetCamZ) + pullbackZ;

        camAnim = {
            elapsed: 0,
            start: performance.now(),
            duration: flightMs,
            easeMode: 'smoother',
            isDiscoveryFlight: true,
            bezier3D: {
                fromTX: transX, fromTY: transY, fromZ: camZ, fromRX: rotX, fromRY: rotY,
                ctrlTX, ctrlTY, ctrlZ,
                toTX, toTY, toZ: targetCamZ, toRX: nextRotX, toRY: nextRotY
            },
            onComplete: onLanded
        };
    } else {
        const bounds = getVisibleCanvasBounds();
        const cx = bounds.left + bounds.width / 2;
        const cy = bounds.top + bounds.height / 2;
        const tileBase = renderer ? renderer.imageSize2D : 84;
        // In Scan style, keep slight extra context around target so radiating circuit links shine
        const zoomMult = Math.max(0.4, Math.min(2.0, discoveryZoom / 100));
        const vpFactor = discoveryStyle === 'scan' ? 0.24 : 0.36;
        const baseTargetScale = Math.max(1.8, Math.min(4.6, (bounds.height * vpFactor) / Math.max(tileBase, 48)));
        const targetScale = Math.max(0.65, Math.min(7.5, baseTargetScale * zoomMult));
        const startWorldX = (cx - pointX) / Math.max(scale, 0.01);
        const startWorldY = (cy - pointY) / Math.max(scale, 0.01);
        const endWorldX = target.x || 0;
        const endWorldY = target.y || 0;
        const dx = endWorldX - startWorldX;
        const dy = endWorldY - startWorldY;
        const travelDist = Math.hypot(dx, dy);

        // Distance-adaptive serene flight time — long bridges glide smoothly instead of rushing!
        const distFactor = Math.max(0.85, Math.min(2.15, 0.85 + travelDist / 1600));
        const flightMs = Math.round(baseFlightMs * distFactor);

        // Razor-clean straight axial glide (zero random sideways sway!)
        const ctrlWX = (startWorldX + endWorldX) * 0.5;
        const ctrlWY = (startWorldY + endWorldY) * 0.5;

        // Gentle altitude pullback only on longer hops so grid stays crisp and readable
        const minMidScale = travelDist > 360
            ? Math.max(0.68, Math.min(targetScale * 0.86, 1450 / Math.max(travelDist, 1)))
            : targetScale * 0.96;

        camAnim = {
            elapsed: 0,
            start: performance.now(),
            duration: flightMs,
            easeMode: 'smoother',
            isDiscoveryFlight: true,
            arc2D: {
                cx, cy,
                fromWX: startWorldX, fromWY: startWorldY,
                ctrlWX, ctrlWY,
                toWX: endWorldX, toWY: endWorldY,
                fromScale: scale, toScale: targetScale,
                midScale: minMidScale
            },
            onComplete: onLanded
        };
    }
}

let frameCount = 0;
let fpsUpdateTime = performance.now();

function animationLoop(now) {
    const dt = Math.min(0.05, Math.max(0.001, (now - lastAnimNow) / 1000));
    lastAnimNow = now;

    frameCount++;
    if (now - fpsUpdateTime > 500) {
        const fps = Math.round((frameCount * 1000) / (now - fpsUpdateTime));
        if (fpsCounterEl) fpsCounterEl.textContent = `${fps} FPS`;
        frameCount = 0;
        fpsUpdateTime = now;
    }

    let moved = false;

    if (camAnim) {
        // Advance animation clock using clamped dt so single frame spikes NEVER cause flight skips or teleports!
        if (camAnim.elapsed === undefined) camAnim.elapsed = Math.max(0, now - camAnim.start);
        else camAnim.elapsed += Math.min(0.032, dt) * 1000;

        const t = Math.min(1, camAnim.elapsed / Math.max(1, camAnim.duration));
        // Quintic smootherstep (zero jerk at takeoff & landing)
        const ease = camAnim.easeMode === 'smoother'
            ? (t * t * t * (t * (t * 6 - 15) + 10))
            : (1 - Math.pow(1 - t, 3));
        const inv = 1 - ease;

        if (camAnim.isDiscoveryFlight && renderer) {
            renderer.setDiscoveryFlightProgress(ease);
        }

        if (camAnim.arc2D && !is3D) {
            const a = camAnim.arc2D;
            const wx = inv * inv * a.fromWX + 2 * inv * ease * a.ctrlWX + ease * ease * a.toWX;
            const wy = inv * inv * a.fromWY + 2 * inv * ease * a.ctrlWY + ease * ease * a.toWY;
            const baseScale = a.fromScale + (a.toScale - a.fromScale) * ease;
            const dip = Math.sin(Math.PI * ease);
            scale = baseScale - (baseScale - a.midScale) * dip * 0.72;
            pointX = a.cx - wx * scale;
            pointY = a.cy - wy * scale;
        } else if (camAnim.bezier3D && is3D) {
            const b = camAnim.bezier3D;
            transX = inv * inv * b.fromTX + 2 * inv * ease * b.ctrlTX + ease * ease * b.toTX;
            transY = inv * inv * b.fromTY + 2 * inv * ease * b.ctrlTY + ease * ease * b.toTY;
            camZ = inv * inv * b.fromZ + 2 * inv * ease * b.ctrlZ + ease * ease * b.toZ;
            rotX = b.fromRX + (b.toRX - b.fromRX) * ease;
            rotY = b.fromRY + (b.toRY - b.fromRY) * ease;
        } else if (is3D) {
            transX = camAnim.from.transX + (camAnim.to.transX - camAnim.from.transX) * ease;
            transY = camAnim.from.transY + (camAnim.to.transY - camAnim.from.transY) * ease;
            camZ = camAnim.from.camZ + (camAnim.to.camZ - camAnim.from.camZ) * ease;
            if (camAnim.from.rotX !== undefined) {
                rotX = camAnim.from.rotX + (camAnim.to.rotX - camAnim.from.rotX) * ease;
                rotY = camAnim.from.rotY + (camAnim.to.rotY - camAnim.from.rotY) * ease;
            }
        } else {
            pointX = camAnim.from.pointX + (camAnim.to.pointX - camAnim.from.pointX) * ease;
            pointY = camAnim.from.pointY + (camAnim.to.pointY - camAnim.from.pointY) * ease;
            scale = camAnim.from.scale + (camAnim.to.scale - camAnim.from.scale) * ease;
        }

        moved = true;
        if (t >= 1) {
            const done = camAnim.onComplete;
            camAnim = null;
            if (done) done();
        }
    } else {
        if (isDiscoveryActive && !isDragging) {
            // Calm architectural stillness while dwelling on the landed image (zero wobbling or drift!)
            discoveryDwellPhase += dt;
        }
        // Smooth exponentially-damped wheel & live Discovery zoom
        if (smoothZoom) {
            const k = 1 - Math.exp(-dt * 14);
            if (is3D && smoothZoom.targetCamZ !== undefined) {
                const diff = smoothZoom.targetCamZ - camZ;
                if (Math.abs(diff) > 0.5) {
                    camZ += diff * k;
                    moved = true;
                } else {
                    camZ = smoothZoom.targetCamZ;
                    smoothZoom = null;
                    moved = true;
                }
            } else if (!is3D && smoothZoom.targetScale !== undefined) {
                const diff = smoothZoom.targetScale - scale;
                if (Math.abs(diff) > 0.0008) {
                    scale += diff * k;
                    pointX = smoothZoom.anchorX - smoothZoom.worldX * scale;
                    pointY = smoothZoom.anchorY - smoothZoom.worldY * scale;
                    moved = true;
                } else {
                    scale = smoothZoom.targetScale;
                    pointX = smoothZoom.anchorX - smoothZoom.worldX * scale;
                    pointY = smoothZoom.anchorY - smoothZoom.worldY * scale;
                    smoothZoom = null;
                    moved = true;
                }
            }
        }

        // Velvety pan / 3D orbit inertia after releasing drag
        if (!isDragging) {
            const decay = Math.exp(-dt * 7.5);
            if (Math.abs(inertiaX) > 0.15 || Math.abs(inertiaY) > 0.15) {
                if (is3D) { transX += inertiaX; transY += inertiaY; }
                else { pointX += inertiaX; pointY += inertiaY; }
                inertiaX *= decay;
                inertiaY *= decay;
                moved = true;
            } else {
                inertiaX = 0; inertiaY = 0;
            }

            if (is3D && (Math.abs(inertiaRotX) > 0.01 || Math.abs(inertiaRotY) > 0.01)) {
                rotY += inertiaRotY;
                rotX = Math.max(-85, Math.min(85, rotX + inertiaRotX));
                inertiaRotX *= decay;
                inertiaRotY *= decay;
                moved = true;
            } else {
                inertiaRotX = 0; inertiaRotY = 0;
            }
        }

        // Optional manual 3D Orbit
        if (is3D && isAutoMoveEnabled && !isDragging && currentVisibleImages.length > 0) {
            driftTime += dt;
            driftVelRotY += (targetVelRotY - driftVelRotY) * 0.02;
            driftVelRotX += (targetVelRotX - driftVelRotX) * 0.02;
            rotY += driftVelRotY;
            rotX = Math.max(-55, Math.min(55, rotX + Math.sin(driftTime * 0.6) * driftVelRotX));
            moved = true;
        }
    }

    if (moved) updateTransform();
    requestAnimationFrame(animationLoop);
}
requestAnimationFrame(animationLoop);

// ============================================
// MOUSE & KEYBOARD INTERACTION (INCL. MARQUEE)
// ============================================

mainEl.addEventListener('contextmenu', (e) => e.preventDefault());

mainEl.addEventListener('mousedown', (e) => {
    if (e.target !== renderCanvas) return;
    if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;

    if (isDiscoveryActive) stopDiscoveryMode(true);
    camAnim = null;
    smoothZoom = null;
    inertiaX = 0; inertiaY = 0; inertiaRotX = 0; inertiaRotY = 0;
    isDragging = true;
    didDrag = false;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    lastMouseX = e.clientX;
    lastMouseY = e.clientY;

    if (e.button === 0 && e.shiftKey) {
        dragMode = 'marquee';
        isMarqueeDragging = true;
        clearHighlight();
    } else if (is3D) {
        dragMode = (e.button === 0 && !isSpacePressed) ? 'rotate' : 'pan';
    } else {
        dragMode = 'pan';
    }

    mainEl.classList.add('dragging');
    if (renderer) renderer.isDragging = true;
});

window.addEventListener('mousemove', (e) => {
    if (!isDragging) return;
    const dx = e.clientX - lastMouseX;
    const dy = e.clientY - lastMouseY;
    lastMouseX = e.clientX;
    lastMouseY = e.clientY;

    if (!didDrag && Math.hypot(e.clientX - dragStartX, e.clientY - dragStartY) > 4) {
        didDrag = true;
        hideContextMenu();
    }

    if (dragMode === 'marquee' && renderer) {
        const rect = renderCanvas.getBoundingClientRect();
        renderer.setMarqueeRect({
            x1: dragStartX - rect.left,
            y1: dragStartY - rect.top,
            x2: e.clientX - rect.left,
            y2: e.clientY - rect.top
        });
        return;
    }

    if (is3D) {
        if (dragMode === 'rotate') {
            const dRY = dx * 0.28;
            const dRX = -dy * 0.28;
            rotY += dRY;
            rotX = Math.max(-85, Math.min(85, rotX + dRX));
            inertiaRotY = inertiaRotY * 0.55 + dRY * 0.45;
            inertiaRotX = inertiaRotX * 0.55 + dRX * 0.45;
        } else {
            transX += dx;
            transY += dy;
            inertiaX = inertiaX * 0.55 + dx * 0.45;
            inertiaY = inertiaY * 0.55 + dy * 0.45;
        }
    } else {
        pointX += dx;
        pointY += dy;
        inertiaX = inertiaX * 0.55 + dx * 0.45;
        inertiaY = inertiaY * 0.55 + dy * 0.45;
    }

    updateTransform();
});

window.addEventListener('mouseup', (e) => {
    if (!isDragging) return;

    if (dragMode === 'marquee' && renderer) {
        if (didDrag) {
            const rect = renderCanvas.getBoundingClientRect();
            const hits = renderer.getItemsInRect(
                dragStartX - rect.left,
                dragStartY - rect.top,
                e.clientX - rect.left,
                e.clientY - rect.top
            );
            hits.forEach(item => selectedPaths.add(item.path));
            syncSelectionUi();
        }
        renderer.setMarqueeRect(null);
        isMarqueeDragging = false;
    }

    isDragging = false;
    mainEl.classList.remove('dragging');
    if (renderer) renderer.isDragging = false;
    setTimeout(() => { didDrag = false; }, 0);
});

mainEl.addEventListener('wheel', (e) => {
    if (e.target !== renderCanvas) return;
    e.preventDefault();
    if (isDiscoveryActive) stopDiscoveryMode(true);
    camAnim = null;
    inertiaX = 0; inertiaY = 0;

    if (is3D) {
        const baseZ = (smoothZoom && smoothZoom.targetCamZ !== undefined) ? smoothZoom.targetCamZ : camZ;
        const factor = e.deltaY > 0 ? 1.14 : 0.87;
        smoothZoom = { targetCamZ: Math.max(240, Math.min(9000, baseZ * factor)) };
    } else {
        const rect = mainEl.getBoundingClientRect();
        const mouseX = e.clientX - rect.left;
        const mouseY = e.clientY - rect.top;
        const worldX = (mouseX - pointX) / scale;
        const worldY = (mouseY - pointY) / scale;
        const baseScale = (smoothZoom && smoothZoom.targetScale !== undefined) ? smoothZoom.targetScale : scale;
        const factor = e.deltaY < 0 ? 1.16 : 0.86;
        const nextScale = Math.max(0.04, Math.min(6, baseScale * factor));
        smoothZoom = { targetScale: nextScale, anchorX: mouseX, anchorY: mouseY, worldX, worldY };
    }
}, { passive: false });

window.addEventListener('keydown', (e) => {
    const activeTag = document.activeElement?.tagName;
    const isTyping = activeTag === 'INPUT' || activeTag === 'TEXTAREA';

    if (e.code === 'Escape') {
        hideContextMenu();
        if (lightboxEl.style.display !== 'none') { closeLightbox(); return; }
        if (document.getElementById('duplicates-modal').style.display !== 'none') { closeDuplicatesModal(); return; }
        if (document.getElementById('export-db-modal')?.style.display !== 'none') { closeExportDbModal(); return; }
        if (document.getElementById('collection-modal').style.display !== 'none') { closeCollectionModal(); return; }
        if (document.getElementById('library-modal').style.display !== 'none') { cancelLibraryName(); return; }
        if (document.getElementById('start-popup').style.display !== 'none') { closeStartPopup(false); return; }
        const selModal = document.getElementById('library-selection-modal');
        if (selModal && selModal.style.display !== 'none' && currentLibrary) { closeLibrarySelection(); return; }
        if (isTyping) { document.activeElement.blur(); return; }
        if (isFullscreen) { toggleFullscreenMode(); return; }
        if (isDiscoveryActive) { stopDiscoveryMode(); return; }
        if (selectedPaths.size > 0) { clearMultiSelection(); return; }
        if (isHighlighting) { clearHighlight(); return; }
        if (pinnedItem) { unpinSelection(); return; }
        if (hasActiveFilters()) { clearAll(); return; }
        return;
    }

    if (isTyping) return;

    if (e.key === '/' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f')) {
        e.preventDefault();
        const searchInput = document.getElementById('search-input');
        if (searchInput) {
            if (document.body.classList.contains('ui-hidden')) toggleUI();
            searchInput.focus();
            searchInput.select();
        }
        return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a' && currentVisibleImages.length > 0) {
        e.preventDefault();
        currentVisibleImages.forEach(img => selectedPaths.add(img.path));
        syncSelectionUi();
        return;
    }

    if (lightboxEl.style.display !== 'none') {
        if (e.code === 'Space') { e.preventDefault(); closeLightbox(); return; }
        if (e.code === 'ArrowLeft') { e.preventDefault(); navigateLightbox(-1); return; }
        if (e.code === 'ArrowRight') { e.preventDefault(); navigateLightbox(1); return; }
        if (e.key.toLowerCase() === 'c') { copyLightboxImage(); return; }
        if (e.key.toLowerCase() === 's') { findSimilarFromLightbox(); return; }
        return;
    }

    if (e.code === 'Space') {
        isSpacePressed = true;
        if (hoveredIndex !== -1) {
            e.preventDefault();
            showLightbox(hoveredIndex);
        } else if (pinnedItem) {
            e.preventDefault();
            performItemAction('lightbox', pinnedItem);
        }
    } else if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') {
        isShiftPressed = true;
        if (hoveredIndex !== -1 && !isMarqueeDragging) highlightNeighbors(hoveredIndex);
    } else if (e.key.toLowerCase() === 'h') {
        toggleUI();
    } else if (e.key.toLowerCase() === 'f' || e.key === '0') {
        centerMap();
    } else if (e.key.toLowerCase() === 'v') {
        toggleView();
    } else if (e.key.toLowerCase() === 'd') {
        toggleDiscoveryMode();
    } else if (e.key.toLowerCase() === 'o') {
        toggleDataOverlay();
    } else if (e.code === 'ArrowRight' && isDiscoveryActive) {
        e.preventDefault();
        discoveryNextHop();
    } else if (e.key === '?' || (e.shiftKey && e.key === '/')) {
        openHelp();
    } else if (e.key === '+' || e.key === '=') {
        zoomIn();
    } else if (e.key === '-') {
        zoomOut();
    }
});

window.addEventListener('keyup', (e) => {
    if (e.code === 'Space') isSpacePressed = false;
    if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') {
        isShiftPressed = false;
        clearHighlight();
    }
});

// ============================================
// LIBRARY MANAGEMENT
// ============================================

async function loadLibraries() {
    if (!isElectron) return;
    try {
        const result = await window.electronAPI.getLibraries();
        libraries = result.libraries || [];
        renderLibrariesList();
    } catch (error) {
        console.error('Error loading libraries:', error);
    }
}

async function loadSelectedLibrary() {
    if (!selectedLibraryId) return;
    const lib = libraries.find(l => l.id === selectedLibraryId);
    if (!lib) return;

    document.getElementById('library-selection-modal').style.display = 'none';
    await switchLibrary(selectedLibraryId);
}

async function loadLibraryFromModal(libraryId) {
    selectedLibraryId = libraryId;
    await loadSelectedLibrary();
}

function renderLibrariesList() {
    const currentLibDisplay = document.getElementById('current-library-display');
    const selectionListEl = document.getElementById('selection-libraries-list');

    if (currentLibDisplay) {
        if (!currentLibrary) {
            currentLibDisplay.className = 'library-item';
            currentLibDisplay.innerHTML = `
                <div class="library-info">
                    <div class="library-name">No Library Active</div>
                    <div class="library-path">Open or add a folder below</div>
                </div>
            `;
        } else {
            const count = currentLibrary.imageCount || 0;
            const countText = `${count} ${count === 1 ? 'item' : 'items'}`;
            const recBadge = currentLibrary.recursive ? ' · Subfolders' : '';
            currentLibDisplay.className = 'library-item active';
            currentLibDisplay.innerHTML = `
                <div class="library-info">
                    <div class="library-name" title="${escapeHtml(currentLibrary.name)}">${escapeHtml(currentLibrary.name)}</div>
                    <div class="library-path" title="${escapeHtml(currentLibrary.path)}">${escapeHtml(currentLibrary.path)}</div>
                    <div class="library-updated">${countText}${recBadge} · ${formatTimeAgo(currentLibrary.lastUpdated)}</div>
                </div>
                <div class="library-actions">
                    <button class="library-btn" onclick="syncCurrentLibrary()" title="Check for new or deleted files">Sync</button>
                    <button class="library-btn" onclick="rescanCurrentLibrary()" title="Force re-analyze all files">Rescan</button>
                    <button class="library-btn" onclick="exportLibraryDatabase('${escapeHtml(currentLibrary.id)}')" title="Export portable database backup (.vvdb / .csv / .json)">Export</button>
                    <button class="library-btn" onclick="renameLibrary('${escapeHtml(currentLibrary.id)}')">Edit</button>
                </div>
            `;
        }
    }

    if (selectionListEl) {
        const loadBtn = document.getElementById('load-library-btn');

        if (libraries.length === 0) {
            selectionListEl.innerHTML = '<div style="padding: 28px; text-align: center; color: var(--fg-subtle); font-family: var(--font-mono); font-size: 0.72rem;">No libraries yet.<br>Add a local image folder to begin.</div>';
            if (loadBtn) loadBtn.disabled = true;
            return;
        }

        if (selectedLibraryId && !libraries.find(l => l.id === selectedLibraryId)) {
            selectedLibraryId = null;
        }
        if (!selectedLibraryId && libraries.length > 0) {
            selectedLibraryId = currentLibrary ? currentLibrary.id : libraries[0].id;
        }
        if (loadBtn) loadBtn.disabled = !selectedLibraryId;

        selectionListEl.innerHTML = '';

        libraries.forEach(lib => {
            const item = document.createElement('div');
            item.className = 'library-item' + (lib.id === selectedLibraryId ? ' active' : '');

            const count = lib.imageCount || 0;
            const recText = lib.recursive ? ' · Recursive' : '';
            item.innerHTML = `
                <div class="library-info">
                    <div class="library-name">${escapeHtml(lib.name)}</div>
                    <div class="library-path" title="${escapeHtml(lib.path)}">${escapeHtml(lib.path)}</div>
                    <div class="library-updated">${count} items${recText} · ${formatTimeAgo(lib.lastUpdated)}</div>
                </div>
                <div class="library-actions">
                    <button class="library-btn" onclick="event.stopPropagation(); loadLibraryFromModal('${escapeHtml(lib.id)}')">Open</button>
                    <button class="library-btn" onclick="event.stopPropagation(); exportLibraryDatabase('${escapeHtml(lib.id)}')" title="Export portable backup (.vvdb / .csv / .json)">Export</button>
                    <button class="library-btn" onclick="event.stopPropagation(); renameLibrary('${escapeHtml(lib.id)}')">Edit</button>
                    <button class="library-btn delete-btn" onclick="event.stopPropagation(); deleteLibrary('${escapeHtml(lib.id)}')">Delete</button>
                </div>
            `;

            const infoDiv = item.querySelector('.library-info');
            infoDiv.onclick = () => {
                selectedLibraryId = lib.id;
                renderLibrariesList();
            };
            infoDiv.ondblclick = () => {
                selectedLibraryId = lib.id;
                loadSelectedLibrary();
            };

            selectionListEl.appendChild(item);
        });
    }
}

let pendingExportLibraryId = null;

function exportLibraryDatabase(libraryId) {
    if (!isElectron || !window.electronAPI.exportDatabase) return;
    const lib = libraries.find(l => l.id === libraryId) || (currentLibrary && currentLibrary.id === libraryId ? currentLibrary : null);
    if (!lib) {
        showToast('Library not found');
        return;
    }

    pendingExportLibraryId = lib.id;
    const modal = document.getElementById('export-db-modal');
    const titleEl = document.getElementById('export-db-title');
    const subEl = document.getElementById('export-db-subtitle');
    if (titleEl) titleEl.textContent = `Export "${lib.name}"`;
    if (subEl) {
        const cnt = lib.imageCount || (currentLibrary && currentLibrary.id === lib.id ? images.length : 0);
        subEl.textContent = `${cnt} items · Choose "Full Package" to copy DB + all media into one portable folder for USB or another PC.`;
    }
    if (modal) modal.style.display = 'flex';
}

function closeExportDbModal() {
    pendingExportLibraryId = null;
    const modal = document.getElementById('export-db-modal');
    if (modal) modal.style.display = 'none';
}

async function runDatabaseExport(mode) {
    const libraryId = pendingExportLibraryId;
    closeExportDbModal();
    if (!libraryId || !isElectron) return;

    const lib = libraries.find(l => l.id === libraryId) || (currentLibrary && currentLibrary.id === libraryId ? currentLibrary : null);
    if (!lib) {
        showToast('Library not found');
        return;
    }

    const libraryMeta = {
        id: lib.id,
        name: lib.name,
        path: lib.path,
        recursive: Boolean(lib.recursive),
        skipDuplicates: Boolean(lib.skipDuplicates)
    };

    try {
        // Ensure latest in-memory coords & metadata are flushed if exporting active library
        if (currentLibrary && currentLibrary.id === lib.id && images.length > 0) {
            await saveData();
        }

        if (mode === 'package') {
            if (!window.electronAPI.exportLibraryPackage) return;
            const startTime = Date.now();
            const progressBar = document.getElementById('progress-bar');
            const progressPercentage = document.getElementById('progress-percentage');
            const statProcessed = document.getElementById('stat-processed');
            const statTotal = document.getElementById('stat-total');
            const statSpeed = document.getElementById('stat-speed');
            const statEta = document.getElementById('stat-eta');

            let overlayShown = false;
            window.electronAPI.onExportPackageProgress(({ current, total, fileName }) => {
                if (!overlayShown) {
                    overlayShown = true;
                    setLoading(true, false);
                }
                const pct = total > 0 ? Math.round((current / total) * 100) : 0;
                updateStatus(`EXPORTING PACKAGE: ${pct}%`, fileName ? `Copying ${fileName}` : 'Copying media & packing database...');
                if (progressBar) progressBar.style.width = `${pct}%`;
                if (progressPercentage) progressPercentage.textContent = `${pct}%`;
                if (statProcessed) statProcessed.textContent = String(current);
                if (statTotal) statTotal.textContent = String(total);

                const elapsed = Math.max(0.1, (Date.now() - startTime) / 1000);
                const speed = current / elapsed;
                const remaining = Math.max(0, total - current);
                const eta = speed > 0 ? remaining / speed : 0;
                if (statSpeed) statSpeed.textContent = `${speed.toFixed(0)}/s`;
                if (statEta) {
                    statEta.textContent = eta < 60
                        ? `${Math.round(eta)}s`
                        : `${Math.floor(eta / 60)}m ${Math.round(eta % 60)}s`;
                }
            });

            let res;
            try {
                res = await window.electronAPI.exportLibraryPackage({ libraryId: lib.id, libraryMeta });
            } finally {
                window.electronAPI.removeExportPackageProgressListener();
                if (overlayShown) setLoading(false);
            }

            if (!res || res.cancelled) return;
            if (!res.success) {
                showToast(res.error || 'Package export failed', 3800);
                return;
            }
            const sizeStr = formatBytes(res.bytes || 0);
            const skipNote = res.skipped > 0 ? ` (${res.skipped} missing)` : '';
            showToast(`Exported package: ${res.copied} files + DB (${sizeStr})${skipNote}`, 4500);
            return;
        }

        // Database-only export (.vvdb / .csv / .json)
        const res = await window.electronAPI.exportDatabase({ libraryId: lib.id, libraryMeta });
        if (!res || res.cancelled) return;
        if (!res.success) {
            showToast(res.error || 'Database export failed', 3500);
            return;
        }
        const sizeStr = formatBytes(res.bytes || 0);
        const fmt = (res.format || 'vvdb').toUpperCase();
        showToast(`Exported ${res.count} items (${sizeStr} · ${fmt})`, 3600);
    } catch (err) {
        console.error('Export DB error:', err);
        showToast(`Export failed: ${err.message}`, 3500);
    }
}

async function importLibraryDatabase() {
    if (!isElectron || !window.electronAPI.importDatabase) return;
    try {
        const res = await window.electronAPI.importDatabase();
        if (!res || res.cancelled) return;
        if (!res.success) {
            showToast(res.error || 'Database import failed', 3500);
            return;
        }

        await loadLibraries();
        if (res.library && res.library.id) {
            selectedLibraryId = res.library.id;
            renderLibrariesList();
            const selModal = document.getElementById('library-selection-modal');
            if (selModal) selModal.style.display = 'none';
            showToast(`Imported "${res.library.name}" (${res.itemCount} items)`, 3200);
            await switchLibrary(res.library.id);
        }
    } catch (err) {
        console.error('Import DB error:', err);
        showToast(`Import failed: ${err.message}`, 3500);
    }
}

async function createNewLibrary(isFromSelectionModal = false) {
    if (!isElectron) return;
    try {
        const result = await window.electronAPI.selectFolder();
        if (!result.path) return;

        pendingLibraryAction = { type: 'add', folderPath: result.path, fromSelection: isFromSelectionModal };
        const modal = document.getElementById('library-modal');
        const titleEl = document.getElementById('library-modal-title');
        const input = document.getElementById('library-name-input');
        const recursiveCheckbox = document.getElementById('library-recursive-checkbox');
        const skipDupesCheckbox = document.getElementById('library-skip-dupes-checkbox');

        const folderBase = result.path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'New Library';
        if (titleEl) titleEl.textContent = 'New Library';
        input.value = folderBase;
        if (recursiveCheckbox) recursiveCheckbox.checked = false;
        if (skipDupesCheckbox) skipDupesCheckbox.checked = false;

        modal.style.display = 'flex';
        input.focus();
        input.select();
    } catch (error) {
        console.error('Error creating library:', error);
        showToast('Failed to select folder');
    }
}

function renameLibrary(libraryId) {
    const lib = libraries.find(l => l.id === libraryId);
    if (!lib) return;

    pendingLibraryAction = { type: 'rename', libraryId };
    const modal = document.getElementById('library-modal');
    const titleEl = document.getElementById('library-modal-title');
    const input = document.getElementById('library-name-input');
    const recursiveCheckbox = document.getElementById('library-recursive-checkbox');
    const skipDupesCheckbox = document.getElementById('library-skip-dupes-checkbox');

    if (titleEl) titleEl.textContent = 'Edit Library';
    input.value = lib.name;
    if (recursiveCheckbox) recursiveCheckbox.checked = Boolean(lib.recursive);
    if (skipDupesCheckbox) skipDupesCheckbox.checked = Boolean(lib.skipDuplicates);

    modal.style.display = 'flex';
    input.focus();
    input.select();
}

async function confirmLibraryName() {
    const input = document.getElementById('library-name-input');
    const name = input.value.trim();
    if (!name || !pendingLibraryAction) return;

    const recursiveCheckbox = document.getElementById('library-recursive-checkbox');
    const skipDupesCheckbox = document.getElementById('library-skip-dupes-checkbox');
    const recursive = recursiveCheckbox ? recursiveCheckbox.checked : false;
    const skipDuplicates = skipDupesCheckbox ? skipDupesCheckbox.checked : false;

    document.getElementById('library-modal').style.display = 'none';

    if (pendingLibraryAction.type === 'add') {
        const newLibrary = {
            id: 'lib_' + Date.now(),
            name,
            path: pendingLibraryAction.folderPath,
            created: Date.now(),
            lastUpdated: Date.now(),
            recursive,
            skipDuplicates
        };

        libraries.push(newLibrary);
        await window.electronAPI.saveLibraries(libraries);
        currentLibrary = newLibrary;
        selectedLibraryId = newLibrary.id;
        renderLibrariesList();

        if (pendingLibraryAction.fromSelection) {
            document.getElementById('library-selection-modal').style.display = 'none';
        }

        pendingLibraryAction = null;
        await scanFolder();
    } else if (pendingLibraryAction.type === 'rename') {
        const lib = libraries.find(l => l.id === pendingLibraryAction.libraryId);
        const action = pendingLibraryAction;
        pendingLibraryAction = null;

        if (lib) {
            const scanSettingsChanged = Boolean(lib.recursive) !== recursive || Boolean(lib.skipDuplicates) !== skipDuplicates;
            lib.name = name;
            lib.recursive = recursive;
            lib.skipDuplicates = skipDuplicates;
            if (currentLibrary && currentLibrary.id === lib.id) {
                currentLibrary.name = name;
                currentLibrary.recursive = recursive;
                currentLibrary.skipDuplicates = skipDuplicates;
            }
            await window.electronAPI.saveLibraries(libraries);
            renderLibrariesList();
            showToast('Library updated');

            if (scanSettingsChanged && currentLibrary && currentLibrary.id === action.libraryId) {
                await scanFolder();
            }
        }
    }
}

function cancelLibraryName() {
    document.getElementById('library-modal').style.display = 'none';
    pendingLibraryAction = null;
}

async function switchLibrary(libraryId) {
    const lib = libraries.find(l => l.id === libraryId);
    if (!lib) return;

    if (isDiscoveryActive) stopDiscoveryMode(true);

    if (isElectron && isFolderWatching) {
        await window.electronAPI.unwatchFolder();
        isFolderWatching = false;
        updateWatchButton();
    }

    currentLibrary = lib;
    selectedLibraryId = lib.id;
    pinnedItem = null;
    selectedPaths.clear();
    syncSelectionUi();
    similarityReferenceImage = null;
    vibeAnchorStart = null;
    vibeAnchorEnd = null;
    activeDedupFilter = 'all';
    dedupHiddenPaths = new Set();
    dedupDiffSizePaths = new Set();
    activeColorFilter = null;
    activeMediaFilter = 'all';
    activeScoreFilter = 0;
    activeCollectionFilter = 'all';

    ['all', 'unique', 'diffsize'].forEach(m => {
        document.getElementById(`dedup-${m}`)?.classList.toggle('active', m === 'all');
    });

    const searchInput = document.getElementById('search-input');
    if (searchInput) searchInput.value = '';
    const scoreSlider = document.getElementById('score-slider');
    const scoreValue = document.getElementById('score-value');
    if (scoreSlider) scoreSlider.value = 0;
    if (scoreValue) scoreValue.textContent = 'All';

    document.querySelectorAll('[id^="media-"]').forEach(b => b.classList.remove('active'));
    document.getElementById('media-all')?.classList.add('active');

    if (renderer) {
        renderer.microAtlas.clear();
        renderer.textureCache.clear();
        renderer.heroCache.clear();
        renderer.failedTextures.clear();
        renderer.pendingTextures.clear();
        renderer.loadQueue = [];
        renderer.setMarkers({ selectedPath: null, selectedPaths: new Set(), favoritePaths: new Set(), referencePath: null, vibeStartPath: null, vibeEndPath: null });
        renderer.setItems([]);
    }
    clearInspector();
    updateFilterUiIndicators();
    renderLibrariesList();

    images = [];
    currentVisibleImages = [];
    await scanFolder();
}

async function rescanCurrentLibrary() {
    if (!currentLibrary) return;
    await rescanFolder(false);
}

async function deleteLibrary(libraryId) {
    const lib = libraries.find(l => l.id === libraryId);
    if (!lib) return;

    const confirmed = await customConfirm(
        'DELETE LIBRARY',
        `Remove "${lib.name}" and its cached index?\n\nYour original files on disk will NOT be touched.`
    );
    if (!confirmed) return;

    libraries = libraries.filter(l => l.id !== libraryId);
    await window.electronAPI.saveLibraries(libraries);
    await window.electronAPI.deleteLibraryDb(libraryId);

    if (currentLibrary && currentLibrary.id === libraryId) {
        if (isElectron && isFolderWatching) {
            await window.electronAPI.unwatchFolder();
            isFolderWatching = false;
            updateWatchButton();
        }
        currentLibrary = null;
        images = [];
        currentVisibleImages = [];
        pinnedItem = null;
        selectedPaths.clear();
        syncSelectionUi();
        if (renderer) renderer.setItems([]);
        clearInspector();
        updateCountInfo();
        renderCollectionsSidebar();
    }

    renderLibrariesList();
    showToast(`Deleted "${lib.name}"`);
}

async function updateLibraryImageCount() {
    if (!isElectron || !currentLibrary) return;
    currentLibrary.imageCount = images.length;
    currentLibrary.lastUpdated = Date.now();

    const lib = libraries.find(l => l.id === currentLibrary.id);
    if (lib) {
        lib.imageCount = images.length;
        lib.lastUpdated = currentLibrary.lastUpdated;
        await window.electronAPI.saveLibraries(libraries);
        renderLibrariesList();
    }
}

function customConfirm(title, message) {
    return new Promise((resolve) => {
        const modal = document.getElementById('confirm-modal');
        const titleEl = document.getElementById('confirm-title');
        const msgEl = document.getElementById('confirm-message');
        const okBtn = document.getElementById('confirm-ok-btn');
        const cancelBtn = document.getElementById('confirm-cancel-btn');

        titleEl.textContent = title;
        msgEl.textContent = message;
        modal.style.display = 'flex';

        const cleanup = () => {
            okBtn.removeEventListener('click', onOk);
            cancelBtn.removeEventListener('click', onCancel);
        };
        const onOk = () => { modal.style.display = 'none'; cleanup(); resolve(true); };
        const onCancel = () => { modal.style.display = 'none'; cleanup(); resolve(false); };

        okBtn.addEventListener('click', onOk);
        cancelBtn.addEventListener('click', onCancel);
    });
}

// ============================================
// MODALS & STARTUP
// ============================================

function showLibrarySelection() {
    const modal = document.getElementById('library-selection-modal');
    const closeBtn = document.getElementById('close-selection-modal-btn');
    if (closeBtn) closeBtn.style.display = currentLibrary ? 'inline-block' : 'none';
    modal.style.display = 'flex';
    renderLibrariesList();
}

function closeLibrarySelection() {
    document.getElementById('library-selection-modal').style.display = 'none';
}

function openHelp() {
    document.getElementById('start-popup').style.display = 'flex';
}

function closeStartPopup(openSelectionIfEmpty = true) {
    const popup = document.getElementById('start-popup');
    const checkbox = document.getElementById('dont-show-again');
    if (checkbox && checkbox.checked) {
        localStorage.setItem('hideStartPopup', 'true');
    }
    popup.style.display = 'none';
    if (openSelectionIfEmpty && !currentLibrary) {
        showLibrarySelection();
    }
}

// ============================================
// WIRE SLIDERS, INPUTS & INITIALIZATION
// ============================================

(function bootstrap() {
    const driftBtn = document.getElementById('auto-move-toggle');
    if (driftBtn) {
        driftBtn.textContent = `Orbit: ${isAutoMoveEnabled ? 'ON' : 'OFF'}`;
        driftBtn.classList.toggle('active', isAutoMoveEnabled);
    }

    const savedCrop = localStorage.getItem('cropMode');
    if (savedCrop === 'cover' || savedCrop === 'contain') {
        setCropMode(savedCrop);
    }

    const tileSlider = document.getElementById('tile-size-slider');
    const tileVal = document.getElementById('tile-size-value');
    if (tileSlider) {
        const savedSize = parseInt(localStorage.getItem('tileSize') || '84', 10);
        if (!Number.isNaN(savedSize)) {
            tileSlider.value = savedSize;
            if (tileVal) tileVal.textContent = String(savedSize);
            if (renderer) renderer.setImageSize(savedSize);
        }
        let tileSizeTimer = null;
        tileSlider.addEventListener('input', (e) => {
            const val = parseInt(e.target.value, 10);
            if (tileVal) tileVal.textContent = String(val);
            localStorage.setItem('tileSize', String(val));
            if (tileSizeTimer) clearTimeout(tileSizeTimer);
            tileSizeTimer = setTimeout(() => {
                if (renderer) renderer.setImageSize(val);
            }, 60);
        });
    }

    const zSlider = document.getElementById('z-scale-slider');
    const zVal = document.getElementById('z-scale-value');
    if (zSlider) {
        zSlider.addEventListener('input', (e) => {
            const val = parseFloat(e.target.value);
            if (zVal) zVal.textContent = `${val.toFixed(1)}×`;
            if (renderer) renderer.setZScale(val);
        });
    }

    const fogSlider = document.getElementById('fog-slider');
    const fogVal = document.getElementById('fog-value');
    if (fogSlider) {
        const savedFog = parseInt(localStorage.getItem('fogIntensity') ?? '45', 10);
        const initFog = Number.isNaN(savedFog) ? 45 : savedFog;
        fogSlider.value = initFog;
        if (fogVal) fogVal.textContent = initFog === 0 ? 'OFF' : `${initFog}%`;
        if (renderer) renderer.setFogIntensity(initFog / 100);

        fogSlider.addEventListener('input', (e) => {
            const pct = parseInt(e.target.value, 10);
            if (fogVal) fogVal.textContent = pct === 0 ? 'OFF' : `${pct}%`;
            localStorage.setItem('fogIntensity', String(pct));
            if (renderer) renderer.setFogIntensity(pct / 100);
        });
    }

    const dimSlider = document.getElementById('discovery-dim-slider');
    const dimVal = document.getElementById('discovery-dim-value');
    if (dimSlider) {
        const savedDim = parseInt(localStorage.getItem('discoveryDim') ?? '82', 10);
        const initDim = Number.isNaN(savedDim) ? 82 : savedDim;
        dimSlider.value = initDim;
        if (dimVal) dimVal.textContent = initDim === 0 ? 'OFF' : `${initDim}%`;
        if (renderer) renderer.setDiscoveryDim(initDim / 100);

        dimSlider.addEventListener('input', (e) => {
            const pct = parseInt(e.target.value, 10);
            if (dimVal) dimVal.textContent = pct === 0 ? 'OFF' : `${pct}%`;
            localStorage.setItem('discoveryDim', String(pct));
            if (renderer) renderer.setDiscoveryDim(pct / 100);
        });
    }

    const dofSlider = document.getElementById('dof-slider');
    const dofVal = document.getElementById('dof-value');
    if (dofSlider) {
        const savedDof = parseInt(localStorage.getItem('dofIntensity') ?? '45', 10);
        const initDof = Number.isNaN(savedDof) ? 45 : savedDof;
        dofSlider.value = initDof;
        if (dofVal) dofVal.textContent = initDof === 0 ? 'OFF' : `${initDof}%`;
        if (renderer) renderer.setDofIntensity(initDof / 100);

        dofSlider.addEventListener('input', (e) => {
            const pct = parseInt(e.target.value, 10);
            if (dofVal) dofVal.textContent = pct === 0 ? 'OFF' : `${pct}%`;
            localStorage.setItem('dofIntensity', String(pct));
            if (renderer) renderer.setDofIntensity(pct / 100);
        });
    }

    const discoveryZoomSlider = document.getElementById('discovery-zoom-slider');
    const discoveryZoomVal = document.getElementById('discovery-zoom-value');
    if (discoveryZoomSlider) {
        discoveryZoomSlider.value = String(discoveryZoom);
        if (discoveryZoomVal) discoveryZoomVal.textContent = `${discoveryZoom}%`;
        discoveryZoomSlider.addEventListener('input', (e) => {
            discoveryZoom = Math.max(40, Math.min(200, parseInt(e.target.value, 10) || 100));
            localStorage.setItem('discoveryZoom', String(discoveryZoom));
            if (discoveryZoomVal) discoveryZoomVal.textContent = `${discoveryZoom}%`;

            // Live-apply zoom smoothly if Discovery is currently landed on an image
            if (isDiscoveryActive && !camAnim && discoveryCurrentPath) {
                const cur = currentVisibleImages.find(v => v.path === discoveryCurrentPath);
                if (cur) {
                    const zoomMult = discoveryZoom / 100;
                    if (is3D) {
                        const zScale = renderer ? renderer.zScale : 1;
                        const rx = (rotX * Math.PI) / 180;
                        const ry = (rotY * Math.PI) / 180;
                        const tx = cur.x3 || 0, ty = cur.y3 || 0, tz = (cur.z3 || 0) * zScale;
                        const z1 = tx * Math.sin(ry) + tz * Math.cos(ry);
                        const z2 = ty * Math.sin(rx) + z1 * Math.cos(rx);
                        const baseDepth = discoveryStyle === 'scan' ? 420 : 300;
                        const newCamZ = Math.max(200, Math.min(8500, (baseDepth / zoomMult) - z2));
                        smoothZoom = { targetCamZ: newCamZ };
                    } else {
                        const bounds = getVisibleCanvasBounds();
                        const cx = bounds.left + bounds.width / 2;
                        const cy = bounds.top + bounds.height / 2;
                        const tileBase = renderer ? renderer.imageSize2D : 84;
                        const vpFactor = discoveryStyle === 'scan' ? 0.24 : 0.36;
                        const baseTargetScale = Math.max(1.8, Math.min(4.6, (bounds.height * vpFactor) / Math.max(tileBase, 48)));
                        const newScale = Math.max(0.65, Math.min(7.5, baseTargetScale * zoomMult));
                        smoothZoom = { targetScale: newScale, anchorX: cx, anchorY: cy, worldX: cur.x || 0, worldY: cur.y || 0 };
                    }
                }
            }
        });
    }

    const mbMaxSlider = document.getElementById('mb-max-slider');
    if (mbMaxSlider) {
        mbMaxSlider.value = String(moodboardMaxImages);
        let mbTimer = null;
        mbMaxSlider.addEventListener('input', (e) => {
            const val = Math.max(6, Math.min(120, parseInt(e.target.value, 10) || 24));
            moodboardMaxImages = val;
            localStorage.setItem('moodboardMaxImages', String(val));
            const maxVal = document.getElementById('mb-max-value');
            if (maxVal) maxVal.textContent = String(val);
            if (mbTimer) clearTimeout(mbTimer);
            mbTimer = setTimeout(() => {
                if (currentSort === 'moodboard') buildMoodboard();
            }, 90);
        });
    }

    const simMaxSlider = document.getElementById('sim-max-slider');
    const simMaxVal = document.getElementById('sim-max-value');
    if (simMaxSlider) {
        simMaxSlider.value = String(similarityMaxImages);
        if (simMaxVal) simMaxVal.textContent = similarityMaxImages === 0 ? 'All' : String(similarityMaxImages);
        let simTimer = null;
        simMaxSlider.addEventListener('input', (e) => {
            const val = Math.max(0, Math.min(200, parseInt(e.target.value, 10) || 0));
            similarityMaxImages = val;
            localStorage.setItem('similarityMaxImages', String(val));
            if (simMaxVal) simMaxVal.textContent = val === 0 ? 'All' : String(val);
            if (simTimer) clearTimeout(simTimer);
            simTimer = setTimeout(() => {
                if (currentSort === 'similarity' && similarityReferenceImage) sortBySimilarity();
            }, 110);
        });
    }

    ['mb-custom-w', 'mb-custom-h'].forEach(id => {
        const inp = document.getElementById(id);
        if (!inp) return;
        inp.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') applyCustomMoodboardFormat();
        });
        inp.addEventListener('change', () => applyCustomMoodboardFormat());
    });

    updateMoodboardUi();

    const previewSizeSlider = document.getElementById('preview-size-slider');
    if (previewSizeSlider) {
        previewSizeSlider.value = String(overlayPreviewSize);
        previewSizeSlider.addEventListener('input', (e) => {
            setOverlayPreviewSize(parseInt(e.target.value, 10), null);
        });
    }

    setSidebarTab(localStorage.getItem('sidebarTab') || 'explore');
    initOverlayWindowInteraction();
    syncDataOverlayUi();
    updateDiscoveryUi();
    initFullscreenExperience();
    if (isElectron && window.electronAPI.onFullscreenChanged) {
        window.electronAPI.onFullscreenChanged(({ isFullscreen: active }) => syncFullscreenUi(active));
    }
    if (isElectron && window.electronAPI.getFullscreen) {
        window.electronAPI.getFullscreen().then((res) => {
            if (res && res.isFullscreen) syncFullscreenUi(true);
        }).catch(() => {});
    }

    const dupSlider = document.getElementById('dup-threshold-slider');
    const dupVal = document.getElementById('dup-threshold-value');
    if (dupSlider && dupVal) {
        dupSlider.addEventListener('input', (e) => {
            dupVal.textContent = `${Math.round(parseFloat(e.target.value) * 100)}%`;
        });
    }

    const scoreSlider = document.getElementById('score-slider');
    const scoreValue = document.getElementById('score-value');
    if (scoreSlider && scoreValue) {
        scoreSlider.addEventListener('input', (e) => {
            const val = parseFloat(e.target.value);
            scoreValue.textContent = val > 0 ? `${val}+` : 'All';
            activeScoreFilter = val;
            debounceFilters(240);
        });
    }

    const searchInput = document.getElementById('search-input');
    if (searchInput) {
        searchInput.addEventListener('input', () => {
            debounceFilters(searchMode === 'ai' ? 380 : 220);
        });
        searchInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                if (filterDebounceTimer) clearTimeout(filterDebounceTimer);
                searchImages();
            }
        });
    }

    const libNameInput = document.getElementById('library-name-input');
    if (libNameInput) {
        libNameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') confirmLibraryName();
        });
    }

    const colNameInput = document.getElementById('collection-name-input');
    if (colNameInput) {
        colNameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') confirmCollectionModal();
        });
    }

    if (isElectron && window.electronAPI.onFolderChanged) {
        window.electronAPI.onFolderChanged(() => {
            syncCurrentLibrary(true);
        });
    }

    randomizeDriftVector();
    centerMap();
    renderCollectionsSidebar();
    updateHudHint();

    if (isElectron) {
        loadLibraries();
    }

    const dontShow = localStorage.getItem('hideStartPopup');
    if (!dontShow) {
        document.getElementById('start-popup').style.display = 'flex';
    } else {
        showLibrarySelection();
    }
})();

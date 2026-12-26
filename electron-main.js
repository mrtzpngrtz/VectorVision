const { app, BrowserWindow, ipcMain, dialog, Menu, clipboard, shell, protocol, net, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const sharp = require('sharp');
const analyzer = require('./server/analyzer');

// Register custom local media protocols before app is ready
protocol.registerSchemesAsPrivileged([
    {
        scheme: 'vv-thumb',
        privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true }
    },
    {
        scheme: 'vv-file',
        privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true }
    }
]);

let mainWindow = null;
let analysisCancelled = false;
let activeWatcher = null;
let watchDebounceTimer = null;
const inflightThumbs = new Map();

function getDataDir() {
    const dir = app.isPackaged
        ? app.getPath('userData')
        : path.join(__dirname, 'server');
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
}

function getThumbCacheDir() {
    const dir = path.join(app.getPath('userData'), 'thumb-cache');
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
}

function getLibrariesFile() {
    return path.join(getDataDir(), 'libraries.json');
}

function getDbPaths(libraryId) {
    const base = libraryId
        ? path.join(getDataDir(), `db_${libraryId}`)
        : path.join(getDataDir(), 'database');
    return {
        legacyJson: `${base}.json`,
        metaJson: `${base}.meta.json`,
        vecBin: `${base}.vec`,
        collectionsJson: `${base}.collections.json`
    };
}

function writeFileAtomic(filePath, content) {
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, content);
    try {
        fs.renameSync(tmpPath, filePath);
    } catch (err) {
        try { fs.unlinkSync(tmpPath); } catch (_) {}
        fs.writeFileSync(filePath, content);
    }
}

// ============================================
// BINARY FLOAT32 DATABASE (5x smaller, 10x faster)
// ============================================

function saveBinaryDatabase(data, libraryId) {
    const { metaJson, vecBin } = getDbPaths(libraryId);
    const entries = Object.entries(data || {});

    // Pass 1: compute total float32 elements needed
    let totalFloats = 0;
    for (let i = 0; i < entries.length; i++) {
        const item = entries[i][1];
        if (item.features && item.features.length) totalFloats += item.features.length;
        if (item.visualFeatures && item.visualFeatures.length) totalFloats += item.visualFeatures.length;
    }

    // Pass 2: pack all vectors into one contiguous Float32Array and build light metadata map
    const vecArray = new Float32Array(totalFloats);
    const metaItems = {};
    let offset = 0;

    for (let i = 0; i < entries.length; i++) {
        const [key, item] = entries[i];
        const { features, visualFeatures, ...rest } = item;

        if (features && features.length) {
            vecArray.set(features, offset);
            rest._fOff = offset;
            rest._fLen = features.length;
            offset += features.length;
        }
        if (visualFeatures && visualFeatures.length) {
            vecArray.set(visualFeatures, offset);
            rest._vOff = offset;
            rest._vLen = visualFeatures.length;
            offset += visualFeatures.length;
        }
        metaItems[key] = rest;
    }

    const binBuf = Buffer.from(vecArray.buffer, vecArray.byteOffset, vecArray.byteLength);
    writeFileAtomic(vecBin, binBuf);
    writeFileAtomic(metaJson, JSON.stringify({ version: 2, totalFloats, items: metaItems }));
}

function loadBinaryDatabase(libraryId) {
    const { legacyJson, metaJson, vecBin } = getDbPaths(libraryId);

    // Prefer v2 binary format
    if (fs.existsSync(metaJson)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(metaJson, 'utf8'));
            const metaItems = parsed.items || {};
            let vecArray = null;

            if (fs.existsSync(vecBin)) {
                const rawBuf = fs.readFileSync(vecBin);
                // Copy into aligned ArrayBuffer for Float32Array view
                const ab = rawBuf.buffer.slice(rawBuf.byteOffset, rawBuf.byteOffset + rawBuf.byteLength);
                vecArray = new Float32Array(ab);
            }

            const result = {};
            for (const [key, meta] of Object.entries(metaItems)) {
                const { _fOff, _fLen, _vOff, _vLen, ...item } = meta;
                if (vecArray && _fLen > 0 && _fOff + _fLen <= vecArray.length) {
                    item.features = vecArray.slice(_fOff, _fOff + _fLen);
                }
                if (vecArray && _vLen > 0 && _vOff + _vLen <= vecArray.length) {
                    item.visualFeatures = vecArray.slice(_vOff, _vOff + _vLen);
                }
                result[key] = item;
            }
            return result;
        } catch (err) {
            console.error('Failed to load v2 binary database, checking legacy fallback:', err.message);
        }
    }

    // Automatic transparent migration fallback for legacy v1 JSON DBs
    if (fs.existsSync(legacyJson)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(legacyJson, 'utf8'));
            let normalized = parsed;
            if (Array.isArray(parsed)) {
                normalized = {};
                parsed.forEach(item => { if (item && item.path) normalized[item.path] = item; });
            }
            // Convert arrays to Float32Array for memory efficiency
            for (const item of Object.values(normalized)) {
                if (item.features && !(item.features instanceof Float32Array)) {
                    item.features = Float32Array.from(item.features);
                }
                if (item.visualFeatures && !(item.visualFeatures instanceof Float32Array)) {
                    item.visualFeatures = Float32Array.from(item.visualFeatures);
                }
            }
            return normalized;
        } catch (err) {
            console.error('Failed to parse legacy database:', err.message);
        }
    }

    return null;
}

// ============================================
// THUMBNAIL & MEDIA HELPERS
// ============================================

function isVideo(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    return ['.mp4', '.webm'].includes(ext);
}

function extractVideoFrame(videoPath) {
    return new Promise((resolve, reject) => {
        const ffmpeg = require('fluent-ffmpeg');
        const tempDir = path.join(app.getPath('temp'), 'vectorvision_frames');
        if (!fs.existsSync(tempDir)) {
            fs.mkdirSync(tempDir, { recursive: true });
        }

        const tempImagePath = path.join(
            tempDir,
            `frame_${Date.now()}_${Math.random().toString(36).slice(2, 11)}.jpg`
        );

        ffmpeg()
            .input(videoPath)
            .inputOptions(['-ss', '0'])
            .outputOptions([
                '-vframes', '1',
                '-vf', 'scale=320:320:force_original_aspect_ratio=decrease'
            ])
            .output(tempImagePath)
            .on('end', () => resolve(tempImagePath))
            .on('error', (err) => reject(err))
            .run();
    });
}

let cachedThumbDir = null;
const knownThumbPaths = new Map(); // imagePath -> thumbPath (avoids statSync/existsSync on repeat hits)
let activeSharpJobs = 0;
const sharpJobQueue = [];
const MAX_CONCURRENT_SHARP = 4;

function runWithSharpLimit(fn) {
    return new Promise((resolve, reject) => {
        const exec = () => {
            activeSharpJobs++;
            Promise.resolve()
                .then(fn)
                .then(resolve, reject)
                .finally(() => {
                    activeSharpJobs--;
                    if (sharpJobQueue.length > 0) {
                        const next = sharpJobQueue.shift();
                        next();
                    }
                });
        };
        if (activeSharpJobs < MAX_CONCURRENT_SHARP) exec();
        else sharpJobQueue.push(exec);
    });
}

function getThumbCacheDirFast() {
    if (!cachedThumbDir) {
        cachedThumbDir = getThumbCacheDir();
    }
    return cachedThumbDir;
}

async function getOrCreateThumbnail(imagePath) {
    const cached = knownThumbPaths.get(imagePath);
    if (cached) return cached;

    const stats = await fs.promises.stat(imagePath);
    const cacheKey = crypto
        .createHash('sha1')
        .update(`${imagePath}|${stats.mtimeMs}|${stats.size}`)
        .digest('hex');

    const thumbPath = path.join(getThumbCacheDirFast(), `${cacheKey}.jpg`);
    try {
        await fs.promises.access(thumbPath);
        knownThumbPaths.set(imagePath, thumbPath);
        return thumbPath;
    } catch (_) {
        // Not cached yet
    }

    if (inflightThumbs.has(cacheKey)) {
        return inflightThumbs.get(cacheKey);
    }

    const job = runWithSharpLimit(async () => {
        let tempFrame = null;
        try {
            let source = imagePath;
            if (isVideo(imagePath)) {
                tempFrame = await extractVideoFrame(imagePath);
                source = tempFrame;
            }

            const buffer = await sharp(source, { animated: false })
                .rotate()
                .resize(256, 256, { fit: 'inside', withoutEnlargement: true })
                .jpeg({ quality: 78, mozjpeg: false })
                .toBuffer();

            await fs.promises.writeFile(thumbPath, buffer);
            knownThumbPaths.set(imagePath, thumbPath);
            return thumbPath;
        } finally {
            if (tempFrame) {
                fs.promises.unlink(tempFrame).catch(() => {});
            }
            inflightThumbs.delete(cacheKey);
        }
    });

    inflightThumbs.set(cacheKey, job);
    return job;
}

function registerProtocols() {
    protocol.handle('vv-thumb', async (request) => {
        try {
            const parsed = new URL(request.url);
            const filePath = parsed.searchParams.get('p');
            if (!filePath) {
                return new Response('Not found', { status: 404 });
            }

            try {
                const thumbPath = await getOrCreateThumbnail(filePath);
                const data = await fs.promises.readFile(thumbPath);
                return new Response(data, {
                    headers: {
                        'Content-Type': 'image/jpeg',
                        'Cache-Control': 'public, max-age=31536000, immutable'
                    }
                });
            } catch (_) {
                if (!isVideo(filePath)) {
                    try {
                        await fs.promises.access(filePath);
                        return net.fetch(pathToFileURL(filePath).href);
                    } catch (__) {
                        return new Response('Not found', { status: 404 });
                    }
                }
                return new Response('Thumbnail unavailable', { status: 404 });
            }
        } catch (_) {
            return new Response('Bad request', { status: 400 });
        }
    });

    protocol.handle('vv-file', async (request) => {
        try {
            const parsed = new URL(request.url);
            const filePath = parsed.searchParams.get('p');
            if (!filePath || !fs.existsSync(filePath)) {
                return new Response('Not found', { status: 404 });
            }
            return net.fetch(pathToFileURL(filePath).href, {
                headers: request.headers
            });
        } catch (_) {
            return new Response('Bad request', { status: 400 });
        }
    });
}

// ============================================
// FOLDER WATCHER (LIVE INCREMENTAL SYNC)
// ============================================

function stopActiveWatcher() {
    if (watchDebounceTimer) {
        clearTimeout(watchDebounceTimer);
        watchDebounceTimer = null;
    }
    if (activeWatcher) {
        try { activeWatcher.close(); } catch (_) {}
        activeWatcher = null;
    }
}

function startFolderWatcher(folderPath, recursive, sender) {
    stopActiveWatcher();
    if (!folderPath || !fs.existsSync(folderPath)) return false;

    const supportedExts = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.mp4', '.webm']);

    try {
        activeWatcher = fs.watch(folderPath, { recursive: Boolean(recursive) }, (eventType, filename) => {
            if (filename) {
                const base = path.basename(filename);
                if (base.startsWith('.')) return;
                const ext = path.extname(base).toLowerCase();
                if (ext && !supportedExts.has(ext)) return;
            }

            if (watchDebounceTimer) clearTimeout(watchDebounceTimer);
            watchDebounceTimer = setTimeout(() => {
                if (sender && !sender.isDestroyed()) {
                    sender.send('folder-changed', { folderPath, eventType, filename: filename || '' });
                }
            }, 1500);
        });

        activeWatcher.on('error', (err) => {
            console.warn('Folder watcher error:', err.message);
            stopActiveWatcher();
        });
        return true;
    } catch (err) {
        console.warn('Could not start folder watcher:', err.message);
        stopActiveWatcher();
        return false;
    }
}

// ============================================
// WINDOW LIFECYCLE
// ============================================

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1680,
        height: 980,
        minWidth: 1024,
        minHeight: 680,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false
        },
        backgroundColor: '#050505',
        autoHideMenuBar: true,
        fullscreenable: true,
        title: 'VectorVision'
    });

    mainWindow.loadFile(path.join(__dirname, 'public', 'index.html'));

    if (process.argv.includes('--dev')) {
        mainWindow.webContents.openDevTools();
    }

    mainWindow.webContents.on('before-input-event', (event, input) => {
        if (input.type !== 'keyDown') return;
        if (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i')) {
            mainWindow.webContents.toggleDevTools();
        } else if (input.key === 'F11' || (input.alt && input.key === 'Enter')) {
            event.preventDefault();
            mainWindow.setFullScreen(!mainWindow.isFullScreen());
        }
    });

    mainWindow.on('enter-full-screen', () => {
        if (mainWindow && !mainWindow.webContents.isDestroyed()) {
            mainWindow.webContents.send('fullscreen-changed', { isFullscreen: true });
        }
    });

    mainWindow.on('leave-full-screen', () => {
        if (mainWindow && !mainWindow.webContents.isDestroyed()) {
            mainWindow.webContents.send('fullscreen-changed', { isFullscreen: false });
        }
    });

    mainWindow.on('closed', () => {
        analysisCancelled = true;
        stopActiveWatcher();
        mainWindow = null;
    });
}

app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    registerProtocols();
    createWindow();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createWindow();
        }
    });
});

app.on('window-all-closed', () => {
    stopActiveWatcher();
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

// ============================================
// IPC HANDLERS
// ============================================

function scanDirectory(dirPath, recursive = false) {
    const images = [];
    const supportedExts = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.mp4', '.webm']);

    function scan(currentPath) {
        let entries;
        try {
            entries = fs.readdirSync(currentPath, { withFileTypes: true });
        } catch (readErr) {
            console.warn(`Could not read directory ${currentPath}:`, readErr.message);
            return;
        }

        for (const entry of entries) {
            if (entry.name.startsWith('.')) continue;
            const itemPath = path.join(currentPath, entry.name);

            try {
                if (entry.isDirectory()) {
                    if (recursive) scan(itemPath);
                } else if (entry.isFile()) {
                    const ext = path.extname(entry.name).toLowerCase();
                    if (supportedExts.has(ext)) {
                        const stats = fs.statSync(itemPath);
                        const mediaType = (ext === '.mp4' || ext === '.webm' || ext === '.gif') ? 'video' : 'static';
                        images.push({
                            name: entry.name,
                            path: itemPath,
                            size: stats.size,
                            created: stats.birthtimeMs || stats.mtimeMs,
                            mediaType
                        });
                    }
                }
            } catch (statErr) {
                console.warn(`Could not stat ${itemPath}:`, statErr.message);
            }
        }
    }

    scan(dirPath);
    return images;
}

ipcMain.handle('scan-folder', async (event, folderPath, recursive = false) => {
    if (!folderPath || !fs.existsSync(folderPath)) {
        throw new Error('Folder path does not exist');
    }
    return { images: scanDirectory(folderPath, recursive) };
});

ipcMain.handle('load-database', async (event, libraryId) => {
    return { data: loadBinaryDatabase(libraryId) };
});

ipcMain.handle('save-database', async (event, data, libraryId) => {
    try {
        saveBinaryDatabase(data, libraryId);
        return { success: true };
    } catch (err) {
        console.error('Failed to save binary database:', err);
        throw new Error('Failed to save database');
    }
});

ipcMain.handle('load-collections', async (event, libraryId) => {
    const { collectionsJson } = getDbPaths(libraryId);
    if (fs.existsSync(collectionsJson)) {
        try {
            return JSON.parse(fs.readFileSync(collectionsJson, 'utf8'));
        } catch (_) {}
    }
    return { favorites: [], collections: [] };
});

ipcMain.handle('save-collections', async (event, payload, libraryId) => {
    try {
        const { collectionsJson } = getDbPaths(libraryId);
        writeFileAtomic(collectionsJson, JSON.stringify(payload, null, 2));
        return { success: true };
    } catch (err) {
        throw new Error('Failed to save collections');
    }
});

ipcMain.handle('get-libraries', async () => {
    const file = getLibrariesFile();
    if (fs.existsSync(file)) {
        try {
            return { libraries: JSON.parse(fs.readFileSync(file, 'utf8')) };
        } catch (_) {
            return { libraries: [] };
        }
    }
    return { libraries: [] };
});

ipcMain.handle('save-libraries', async (event, libraries) => {
    try {
        writeFileAtomic(getLibrariesFile(), JSON.stringify(libraries, null, 2));
        return { success: true };
    } catch (_) {
        throw new Error('Failed to save libraries');
    }
});

ipcMain.handle('delete-library-db', async (event, libraryId) => {
    try {
        const paths = getDbPaths(libraryId);
        [paths.legacyJson, paths.metaJson, paths.vecBin, paths.collectionsJson].forEach(p => {
            if (fs.existsSync(p)) fs.unlinkSync(p);
        });
        return { success: true };
    } catch (_) {
        throw new Error('Failed to delete library database');
    }
});

ipcMain.handle('watch-folder', async (event, folderPath, recursive = false) => {
    const ok = startFolderWatcher(folderPath, recursive, event.sender);
    return { watching: ok };
});

ipcMain.handle('unwatch-folder', async () => {
    stopActiveWatcher();
    return { watching: false };
});

ipcMain.handle('cancel-analysis', async () => {
    analysisCancelled = true;
    return { success: true };
});

// Fast perceptual fingerprint pass (dHash + pixel width/height) — runs ~500 img/s without GPU/ML
ipcMain.handle('fingerprint-images', async (event, imagePaths) => {
    const sender = event.sender;
    const total = (imagePaths || []).length;
    const results = new Array(total);
    const CONCURRENCY = 8;
    let completed = 0;

    for (let i = 0; i < total; i += CONCURRENCY) {
        if (sender.isDestroyed()) break;
        const slice = imagePaths.slice(i, i + CONCURRENCY);
        const batch = await Promise.all(
            slice.map(async (p) => {
                const fp = await analyzer.extractFastFingerprint(p);
                return { path: p, ...fp };
            })
        );
        for (let j = 0; j < batch.length; j++) {
            results[i + j] = batch[j];
        }
        completed += batch.length;
        if (!sender.isDestroyed()) {
            sender.send('fingerprint-progress', { current: completed, total });
        }
    }

    return { results: results.filter(Boolean) };
});

// Zero-shot natural-language text query encoding via SigLIP Text Encoder
ipcMain.handle('encode-text-query', async (event, query) => {
    try {
        const embedding = await analyzer.encodeTextQuery(query, event.sender);
        return { embedding: embedding ? Float32Array.from(embedding) : null };
    } catch (error) {
        console.error('Error encoding text query:', error);
        return { embedding: null, error: error.message };
    }
});

ipcMain.handle('analyze-images', async (event, imagePaths, forceReloadLabels = false) => {
    analysisCancelled = false;
    const sender = event.sender;

    try {
        const modelInfo = await analyzer.loadModel(sender);

        if (!sender.isDestroyed()) {
            sender.send('model-system-info', {
                modelSystem: modelInfo.modelSystem,
                hasAestheticModel: modelInfo.hasAestheticModel,
                hardwareProvider: modelInfo.hardwareProvider
            });
        }

        if (forceReloadLabels) {
            await analyzer.reloadLabels();
        }

        const results = [];
        const batchBuffer = [];
        const CHECKPOINT_SIZE = 25;
        const total = imagePaths.length;
        let cancelled = false;

        for (let i = 0; i < total; i++) {
            if (analysisCancelled || sender.isDestroyed()) {
                cancelled = true;
                break;
            }

            const imgPath = imagePaths[i];

            try {
                const result = await analyzer.extractFeatures(imgPath);
                if (result) {
                    const entry = {
                        path: imgPath,
                        features: result.features ? Float32Array.from(result.features) : null,
                        visualFeatures: result.visualFeatures ? Float32Array.from(result.visualFeatures) : null,
                        keywords: result.keywords,
                        color: result.color,
                        colorVector: result.colorVector,
                        palette: result.palette,
                        aestheticScore: result.aestheticScore,
                        dHash: result.dHash || null,
                        width: result.width || null,
                        height: result.height || null
                    };
                    results.push(entry);
                    batchBuffer.push(entry);

                    if (!sender.isDestroyed()) {
                        sender.send('analysis-progress', {
                            current: i + 1,
                            total,
                            fileName: path.basename(imgPath),
                            keywords: result.keywords
                        });

                        // Flush incremental checkpoint batch every 25 images for crash-safe autosave
                        if (batchBuffer.length >= CHECKPOINT_SIZE) {
                            sender.send('analysis-checkpoint', { batch: batchBuffer.splice(0) });
                        }
                    }
                }
            } catch (err) {
                console.error(`Error analyzing ${imgPath}:`, err);
                results.push({ path: imgPath, error: err.message });

                if (!sender.isDestroyed()) {
                    sender.send('analysis-progress', {
                        current: i + 1,
                        total,
                        fileName: path.basename(imgPath)
                    });
                }
            }
        }

        if (batchBuffer.length > 0 && !sender.isDestroyed()) {
            sender.send('analysis-checkpoint', { batch: batchBuffer.splice(0) });
        }

        return { results, cancelled };
    } catch (error) {
        throw new Error(error.message);
    }
});

ipcMain.handle('get-image-data', async (event, imagePath) => {
    try {
        const thumbPath = await getOrCreateThumbnail(imagePath);
        const buffer = await fs.promises.readFile(thumbPath);
        return { dataUrl: `data:image/jpeg;base64,${buffer.toString('base64')}` };
    } catch (error) {
        throw new Error(error.message);
    }
});

ipcMain.handle('select-folder', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
        properties: ['openDirectory']
    });
    if (!result.canceled && result.filePaths.length > 0) {
        return { path: result.filePaths[0] };
    }
    return { path: null };
});

ipcMain.handle('copy-to-clipboard', async (event, imagePath) => {
    try {
        const image = nativeImage.createFromPath(imagePath);
        if (image.isEmpty()) {
            return { success: false, error: 'Unsupported format for image clipboard' };
        }
        clipboard.writeImage(image);
        return { success: true };
    } catch (error) {
        return { success: false, error: error.message };
    }
});

ipcMain.handle('save-image', async (event, sourcePath) => {
    try {
        const ext = path.extname(sourcePath);
        const base = path.basename(sourcePath);
        const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
            defaultPath: base,
            filters: [{ name: 'Media', extensions: [ext.replace('.', '')] }]
        });
        if (canceled || !filePath) return { canceled: true };
        fs.copyFileSync(sourcePath, filePath);
        return { success: true, filePath };
    } catch (error) {
        return { success: false, error: error.message };
    }
});

// Safe OS Recycle Bin / Trash removal (never permanently unlinks)
ipcMain.handle('trash-files', async (event, filePaths) => {
    const trashed = [];
    const failed = [];
    for (const filePath of (filePaths || [])) {
        try {
            if (fs.existsSync(filePath)) {
                await shell.trashItem(filePath);
                trashed.push(filePath);
            }
        } catch (err) {
            failed.push({ path: filePath, error: err.message });
        }
    }
    return { trashed, failed };
});

// Export selected / collection files into a target folder
ipcMain.handle('export-files', async (event, filePaths) => {
    if (!filePaths || filePaths.length === 0) return { canceled: true };

    const result = await dialog.showOpenDialog(mainWindow, {
        title: 'Choose Export Destination Folder',
        properties: ['openDirectory', 'createDirectory']
    });
    if (result.canceled || result.filePaths.length === 0) return { canceled: true };

    const destDir = result.filePaths[0];
    let copied = 0;

    for (const srcPath of filePaths) {
        if (!fs.existsSync(srcPath)) continue;
        const ext = path.extname(srcPath);
        const nameNoExt = path.basename(srcPath, ext);
        let destPath = path.join(destDir, `${nameNoExt}${ext}`);
        let counter = 1;
        while (fs.existsSync(destPath)) {
            destPath = path.join(destDir, `${nameNoExt}_${counter++}${ext}`);
        }
        try {
            fs.copyFileSync(srcPath, destPath);
            copied++;
        } catch (err) {
            console.warn(`Export failed for ${srcPath}:`, err.message);
        }
    }

    return { success: true, copied, destDir };
});

// Export a sleek Swiss dark-mode Contact Sheet or Exact-Format Moodboard PNG using Sharp
ipcMain.handle('export-contact-sheet', async (event, options) => {
    const { filePaths = [], title = 'VECTORVISION', columns = 6, tileSize = 320, boardLayout = null } = options || {};
    const validPaths = filePaths.filter(p => fs.existsSync(p)).slice(0, 144);
    if (validPaths.length === 0) return { success: false, error: 'No files to export' };

    const safeName = title.toLowerCase().replace(/[^a-z0-9_-]+/g, '_') || 'contact_sheet';
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
        defaultPath: `${safeName}${boardLayout ? '' : '_sheet'}.png`,
        filters: [{ name: 'PNG Image', extensions: ['png'] }]
    });
    if (canceled || !filePath) return { canceled: true };

    try {
        // Exact 1:1 Moodboard artboard export (16:9, A4, 4:5, 1:1, Custom W×H, Masonry / Hero / Grid)
        if (boardLayout && Array.isArray(boardLayout.items) && boardLayout.items.length > 0 && boardLayout.width > 0 && boardLayout.height > 0) {
            const width = Math.max(320, Math.min(4096, Math.round(boardLayout.width)));
            const height = Math.max(320, Math.min(4096, Math.round(boardLayout.height)));
            const composites = [];
            let renderedCount = 0;

            for (const entry of boardLayout.items.slice(0, 144)) {
                if (!entry || !entry.path || !fs.existsSync(entry.path)) continue;
                let source = entry.path;
                if (isVideo(entry.path)) {
                    try { source = await getOrCreateThumbnail(entry.path); } catch (_) { continue; }
                }

                const tw = Math.max(16, Math.round(entry.w * width));
                const th = Math.max(16, Math.round(entry.h * height));
                const left = Math.max(0, Math.min(width - tw, Math.round(entry.x * width)));
                const top = Math.max(0, Math.min(height - th, Math.round(entry.y * height)));

                try {
                    const tileBuf = await sharp(source, { animated: false })
                        .rotate()
                        .resize(tw, th, { fit: 'cover', position: 'centre' })
                        .png()
                        .toBuffer();

                    composites.push({ input: tileBuf, left, top });
                    renderedCount++;
                } catch (tileErr) {
                    console.warn(`Moodboard PNG skipped ${entry.path}:`, tileErr.message);
                }
            }

            await sharp({
                create: {
                    width,
                    height,
                    channels: 4,
                    background: { r: 10, g: 10, b: 10, alpha: 1 }
                }
            })
                .composite(composites)
                .png({ compressionLevel: 6 })
                .toFile(filePath);

            return { success: true, filePath, count: renderedCount, width, height };
        }

        const cols = Math.min(Math.max(1, columns), validPaths.length);
        const rows = Math.ceil(validPaths.length / cols);
        const gap = 16;
        const pad = 40;
        const headerH = 56;
        const width = pad * 2 + cols * tileSize + (cols - 1) * gap;
        const height = pad * 2 + headerH + rows * tileSize + (rows - 1) * gap;

        const composites = [];

        // Minimal Swiss typographic SVG header
        const cleanTitle = String(title).replace(/[&<>"]/g, '');
        const headerSvg = Buffer.from(
            `<svg width="${width}" height="${headerH}" xmlns="http://www.w3.org/2000/svg">` +
            `<text x="${pad}" y="34" fill="#f0f0f0" font-family="monospace" font-size="18" font-weight="700" letter-spacing="3">${cleanTitle.toUpperCase()}</text>` +
            `<text x="${width - pad}" y="34" text-anchor="end" fill="#777777" font-family="monospace" font-size="13">${validPaths.length} ASSETS · VECTORVISION</text>` +
            `<line x1="${pad}" y1="${headerH - 4}" x2="${width - pad}" y2="${headerH - 4}" stroke="#262626" stroke-width="1"/>` +
            `</svg>`
        );
        composites.push({ input: headerSvg, top: pad, left: 0 });

        for (let i = 0; i < validPaths.length; i++) {
            const p = validPaths[i];
            let source = p;
            if (isVideo(p)) {
                try { source = await getOrCreateThumbnail(p); } catch (_) { continue; }
            }

            try {
                const tileBuf = await sharp(source, { animated: false })
                    .rotate()
                    .resize(tileSize, tileSize, {
                        fit: 'contain',
                        background: { r: 10, g: 10, b: 10, alpha: 1 }
                    })
                    .png()
                    .toBuffer();

                const col = i % cols;
                const row = Math.floor(i / cols);
                composites.push({
                    input: tileBuf,
                    left: pad + col * (tileSize + gap),
                    top: pad + headerH + row * (tileSize + gap)
                });
            } catch (tileErr) {
                console.warn(`Contact sheet skipped ${p}:`, tileErr.message);
            }
        }

        await sharp({
            create: {
                width,
                height,
                channels: 4,
                background: { r: 5, g: 5, b: 5, alpha: 1 }
            }
        })
            .composite(composites)
            .png({ compressionLevel: 6 })
            .toFile(filePath);

        return { success: true, filePath, count: validPaths.length, width, height };
    } catch (error) {
        console.error('Contact sheet export error:', error);
        return { success: false, error: error.message };
    }
});

ipcMain.handle('open-in-folder', async (event, filePath) => {
    try {
        shell.showItemInFolder(filePath);
        return { success: true };
    } catch (error) {
        return { success: false, error: error.message };
    }
});

ipcMain.handle('toggle-fullscreen', async () => {
    if (!mainWindow) return { isFullscreen: false };
    const next = !mainWindow.isFullScreen();
    mainWindow.setFullScreen(next);
    return { isFullscreen: next };
});

ipcMain.handle('get-fullscreen', async () => {
    return { isFullscreen: mainWindow ? mainWindow.isFullScreen() : false };
});

ipcMain.handle('has-cached-models', async () => {
    return { cached: analyzer.hasCachedModels() };
});

// ============================================
// DATABASE EXPORT (.vvdb / .csv / .json) & PORTABLE IMPORT (.vvdb)
// ============================================

function toRelativePosixPath(fullPath, rootPath) {
    if (!fullPath) return '';
    if (!rootPath) return fullPath;
    const rel = path.relative(rootPath, fullPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        return fullPath;
    }
    return rel.split(path.sep).join('/');
}

function fromRelativePosixPath(relOrAbs, targetRoot) {
    if (!relOrAbs) return '';
    if (path.isAbsolute(relOrAbs) || /^[a-zA-Z]:[\\/]/.test(relOrAbs)) {
        return relOrAbs;
    }
    return path.join(targetRoot, ...relOrAbs.split('/'));
}

function csvEscape(val) {
    const str = val === null || val === undefined ? '' : String(val);
    if (/[",\r\n]/.test(str)) {
        return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
}

function rgbArrayToHex(rgb) {
    if (!Array.isArray(rgb) || rgb.length < 3) return '';
    return '#' + rgb.slice(0, 3).map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
}

ipcMain.handle('export-database', async (event, options = {}) => {
    const { libraryId, libraryMeta } = options;
    if (!libraryId) return { success: false, error: 'No library selected' };

    const db = loadBinaryDatabase(libraryId);
    if (!db || Object.keys(db).length === 0) {
        return { success: false, error: 'Database is empty or not analyzed yet' };
    }

    const safeName = (libraryMeta && libraryMeta.name ? libraryMeta.name : libraryId)
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'library';

    const saveRes = await dialog.showSaveDialog(mainWindow, {
        title: 'Export VectorVision Database',
        defaultPath: path.join(app.getPath('desktop'), `${safeName}.vvdb`),
        filters: [
            { name: 'VectorVision Portable Backup (.vvdb — Full + Vectors)', extensions: ['vvdb'] },
            { name: 'Spreadsheet Table (.csv — Metadata)', extensions: ['csv'] },
            { name: 'JSON Metadata (.json)', extensions: ['json'] }
        ]
    });

    if (saveRes.canceled || !saveRes.filePath) {
        return { success: false, cancelled: true };
    }

    const destPath = saveRes.filePath;
    const ext = path.extname(destPath).toLowerCase();
    const rootPath = (libraryMeta && libraryMeta.path) ? libraryMeta.path : '';
    const rawEntries = Object.entries(db);
    // Keep only analyzed items in portable .vvdb exports so failed/null ghosts never trigger model downloads on import
    const entries = ext === '.vvdb'
        ? rawEntries.filter(([, item]) => item && item.features && item.color)
        : rawEntries;

    // Load collections if present
    let collectionsData = { favorites: [], collections: [] };
    const { collectionsJson } = getDbPaths(libraryId);
    if (fs.existsSync(collectionsJson)) {
        try {
            collectionsData = JSON.parse(fs.readFileSync(collectionsJson, 'utf8')) || collectionsData;
        } catch (_) {}
    }

    try {
        if (ext === '.csv') {
            const header = [
                'filename', 'relative_path', 'full_path', 'width', 'height',
                'aesthetic_score', 'tags', 'dominant_hex', 'x', 'y', 'x3', 'y3', 'z3', 'dhash'
            ].join(',');

            const lines = [header];
            for (const [key, item] of entries) {
                const fullPath = item.path || key;
                const relPath = toRelativePosixPath(fullPath, rootPath);
                const tags = Array.isArray(item.keywords)
                    ? item.keywords.map(k => (typeof k === 'string' ? k : (k && k.className) || '')).filter(Boolean).join('; ')
                    : '';
                const hex = rgbArrayToHex(item.color || (Array.isArray(item.palette) && item.palette[0]));
                lines.push([
                    csvEscape(path.basename(fullPath)),
                    csvEscape(relPath),
                    csvEscape(fullPath),
                    csvEscape(item.width || ''),
                    csvEscape(item.height || ''),
                    csvEscape(item.aestheticScore !== undefined && item.aestheticScore !== null ? item.aestheticScore.toFixed(2) : ''),
                    csvEscape(tags),
                    csvEscape(hex),
                    csvEscape(item.x !== undefined ? item.x : ''),
                    csvEscape(item.y !== undefined ? item.y : ''),
                    csvEscape(item.x3 !== undefined ? item.x3 : ''),
                    csvEscape(item.y3 !== undefined ? item.y3 : ''),
                    csvEscape(item.z3 !== undefined ? item.z3 : ''),
                    csvEscape(item.dHash || '')
                ].join(','));
            }

            const buf = Buffer.from('\uFEFF' + lines.join('\r\n'), 'utf8');
            writeFileAtomic(destPath, buf);
            return { success: true, filePath: destPath, format: 'csv', count: entries.length, bytes: buf.length };
        }

        if (ext === '.json') {
            const cleanItems = entries.map(([key, item]) => {
                const fullPath = item.path || key;
                const { features, visualFeatures, ...rest } = item;
                return {
                    ...rest,
                    path: fullPath,
                    relativePath: toRelativePosixPath(fullPath, rootPath)
                };
            });

            const payload = {
                version: 1,
                exportedAt: new Date().toISOString(),
                library: {
                    name: (libraryMeta && libraryMeta.name) || safeName,
                    path: rootPath,
                    recursive: Boolean(libraryMeta && libraryMeta.recursive),
                    skipDuplicates: Boolean(libraryMeta && libraryMeta.skipDuplicates)
                },
                itemCount: cleanItems.length,
                collections: collectionsData,
                items: cleanItems
            };

            const buf = Buffer.from(JSON.stringify(payload, null, 2), 'utf8');
            writeFileAtomic(destPath, buf);
            return { success: true, filePath: destPath, format: 'json', count: cleanItems.length, bytes: buf.length };
        }

        // Default: Portable Binary Bundle (.vvdb) with full Float32 embeddings + relative paths + collections
        const { buffer: fullBuf, itemCount } = buildVvdbBuffer(entries, collectionsData, libraryMeta, safeName, (fullPath) => toRelativePosixPath(fullPath, rootPath), null);
        writeFileAtomic(destPath, fullBuf);
        return {
            success: true,
            filePath: destPath,
            format: 'vvdb',
            count: itemCount,
            bytes: fullBuf.length
        };
    } catch (error) {
        console.error('Database export error:', error);
        return { success: false, error: error.message };
    }
});

function buildVvdbBuffer(entries, collectionsData, libraryMeta, safeName, pathMapper, portableMediaDir = null) {
    let totalFloats = 0;
    for (const [, item] of entries) {
        if (item && item.features && item.features.length) totalFloats += item.features.length;
        if (item && item.visualFeatures && item.visualFeatures.length) totalFloats += item.visualFeatures.length;
    }

    const vecArray = new Float32Array(totalFloats);
    let floatCursor = 0;
    const metaItems = {};

    for (const [key, item] of entries) {
        if (!item) continue;
        const fullPath = item.path || key;
        const relKey = pathMapper(fullPath);
        const { features, visualFeatures, ...rest } = item;
        const clean = { ...rest, path: relKey };

        if (features && features.length) {
            clean._fOff = floatCursor;
            clean._fLen = features.length;
            vecArray.set(features, floatCursor);
            floatCursor += features.length;
        }
        if (visualFeatures && visualFeatures.length) {
            clean._vOff = floatCursor;
            clean._vLen = visualFeatures.length;
            vecArray.set(visualFeatures, floatCursor);
            floatCursor += visualFeatures.length;
        }
        metaItems[relKey] = clean;
    }

    const relCollections = {
        favorites: Array.isArray(collectionsData.favorites)
            ? collectionsData.favorites.map(p => pathMapper(p))
            : [],
        collections: Array.isArray(collectionsData.collections)
            ? collectionsData.collections.map(c => ({
                ...c,
                paths: Array.isArray(c.paths) ? c.paths.map(p => pathMapper(p)) : []
            }))
            : []
    };

    const headerObj = {
        version: 1,
        exportedAt: Date.now(),
        portableMediaDir: portableMediaDir || null,
        library: {
            name: (libraryMeta && libraryMeta.name) || safeName,
            path: (libraryMeta && libraryMeta.path) || '',
            recursive: Boolean(libraryMeta && libraryMeta.recursive),
            skipDuplicates: Boolean(libraryMeta && libraryMeta.skipDuplicates)
        },
        itemCount: Object.keys(metaItems).length,
        collections: relCollections,
        items: metaItems
    };

    const headerJsonBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
    const prefixBuf = Buffer.alloc(12);
    prefixBuf.write('VVDB', 0, 4, 'ascii');
    prefixBuf.writeUInt32LE(1, 4);
    prefixBuf.writeUInt32LE(headerJsonBuf.length, 8);
    const vecBuf = Buffer.from(vecArray.buffer, vecArray.byteOffset, vecArray.byteLength);

    return {
        buffer: Buffer.concat([prefixBuf, headerJsonBuf, vecBuf]),
        itemCount: headerObj.itemCount
    };
}

// Export self-contained portable folder: <Dest>/<Name>_VectorVision/ (library.vvdb + media/)
ipcMain.handle('export-library-package', async (event, options = {}) => {
    const { libraryId, libraryMeta } = options;
    if (!libraryId) return { success: false, error: 'No library selected' };

    const db = loadBinaryDatabase(libraryId);
    if (!db || Object.keys(db).length === 0) {
        return { success: false, error: 'Database is empty or not analyzed yet' };
    }

    const safeName = (libraryMeta && libraryMeta.name ? libraryMeta.name : libraryId)
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'library';

    const folderPick = await dialog.showOpenDialog(mainWindow, {
        title: `Choose Destination Folder for "${safeName}_VectorVision" Package`,
        properties: ['openDirectory', 'createDirectory']
    });

    if (folderPick.canceled || !folderPick.filePaths || folderPick.filePaths.length === 0) {
        return { success: false, cancelled: true };
    }

    const parentDest = folderPick.filePaths[0];
    let packageDir = path.join(parentDest, `${safeName}_VectorVision`);
    if (fs.existsSync(packageDir)) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        packageDir = path.join(parentDest, `${safeName}_VectorVision_${stamp}`);
    }
    const mediaDir = path.join(packageDir, 'media');
    const rootPath = (libraryMeta && libraryMeta.path) ? libraryMeta.path : '';
    // Only bundle properly analyzed items so importing on a fresh PC never triggers model downloads!
    const entries = Object.entries(db).filter(([, item]) => item && item.features && item.color);
    if (entries.length === 0) {
        return { success: false, error: 'No analyzed items found in database' };
    }

    // Load collections if present
    let collectionsData = { favorites: [], collections: [] };
    const { collectionsJson } = getDbPaths(libraryId);
    if (fs.existsSync(collectionsJson)) {
        try {
            collectionsData = JSON.parse(fs.readFileSync(collectionsJson, 'utf8')) || collectionsData;
        } catch (_) {}
    }

    try {
        await fs.promises.mkdir(mediaDir, { recursive: true });

        // Build deterministic unique relative paths inside media/ for every entry
        const usedRelPaths = new Set();
        const pathMap = new Map(); // originalFullPath -> relPosixPath inside media/
        const copyJobs = [];

        for (const [key, item] of entries) {
            if (!item) continue;
            const fullPath = item.path || key;
            let relPosix = toRelativePosixPath(fullPath, rootPath);
            if (!relPosix || path.isAbsolute(relPosix) || /^[a-zA-Z]:[\\/]/.test(relPosix) || relPosix.startsWith('..')) {
                relPosix = `_external/${path.basename(fullPath)}`;
            }
            // Prevent collisions if two external paths share a basename
            if (usedRelPaths.has(relPosix.toLowerCase())) {
                const parsed = path.posix.parse(relPosix);
                let n = 1;
                let candidate = `${parsed.dir ? parsed.dir + '/' : ''}${parsed.name}_${n}${parsed.ext}`;
                while (usedRelPaths.has(candidate.toLowerCase())) {
                    n++;
                    candidate = `${parsed.dir ? parsed.dir + '/' : ''}${parsed.name}_${n}${parsed.ext}`;
                }
                relPosix = candidate;
            }
            usedRelPaths.add(relPosix.toLowerCase());
            pathMap.set(fullPath, relPosix);
            copyJobs.push({ src: fullPath, relPosix, dest: path.join(mediaDir, ...relPosix.split('/')) });
        }

        // Copy media files in parallel batches of 8 with live progress events
        const total = copyJobs.length;
        let completed = 0;
        let copied = 0;
        let skipped = 0;
        let totalBytes = 0;
        let jobCursor = 0;
        let lastProgressAt = 0;

        const sendProgress = (force = false, fileName = '') => {
            const now = Date.now();
            if (!force && now - lastProgressAt < 75) return;
            lastProgressAt = now;
            if (mainWindow && !mainWindow.webContents.isDestroyed()) {
                mainWindow.webContents.send('export-package-progress', {
                    current: completed,
                    total,
                    copied,
                    skipped,
                    fileName
                });
            }
        };

        sendProgress(true, 'Preparing media folder...');

        const CONCURRENCY = 8;
        const workers = Array.from({ length: Math.min(CONCURRENCY, Math.max(1, total)) }, async () => {
            while (jobCursor < total) {
                const job = copyJobs[jobCursor++];
                try {
                    await fs.promises.mkdir(path.dirname(job.dest), { recursive: true });
                    await fs.promises.copyFile(job.src, job.dest);
                    try {
                        const st = await fs.promises.stat(job.dest);
                        totalBytes += st.size;
                    } catch (_) {}
                    copied++;
                } catch (err) {
                    skipped++;
                }
                completed++;
                sendProgress(completed === total, path.basename(job.src));
            }
        });

        await Promise.all(workers);

        // Write portable library.vvdb referencing sibling media/ folder
        const mappedLibraryMeta = {
            ...(libraryMeta || {}),
            recursive: true // Ensure subfolders inside media/ are always included on sync
        };
        const { buffer: vvdbBuf, itemCount } = buildVvdbBuffer(
            entries,
            collectionsData,
            mappedLibraryMeta,
            safeName,
            (fullPath) => pathMap.get(fullPath) || toRelativePosixPath(fullPath, rootPath),
            'media'
        );

        const vvdbPath = path.join(packageDir, 'library.vvdb');
        writeFileAtomic(vvdbPath, vvdbBuf);
        totalBytes += vvdbBuf.length;

        // Open exported folder in Explorer so user sees their ready-to-copy portable bundle
        shell.showItemInFolder(vvdbPath);

        return {
            success: true,
            packageDir,
            vvdbPath,
            copied,
            skipped,
            count: itemCount,
            bytes: totalBytes
        };
    } catch (error) {
        console.error('Full package export error:', error);
        return { success: false, error: error.message };
    }
});

ipcMain.handle('import-database', async () => {
    const pickRes = await dialog.showOpenDialog(mainWindow, {
        title: 'Import VectorVision Database (.vvdb)',
        properties: ['openFile'],
        filters: [
            { name: 'VectorVision Portable Backup (.vvdb)', extensions: ['vvdb'] }
        ]
    });

    if (pickRes.canceled || !pickRes.filePaths || pickRes.filePaths.length === 0) {
        return { success: false, cancelled: true };
    }

    const srcFile = pickRes.filePaths[0];
    try {
        const raw = fs.readFileSync(srcFile);
        if (raw.length < 12 || raw.toString('ascii', 0, 4) !== 'VVDB') {
            return { success: false, error: 'Invalid .vvdb file header' };
        }
        const version = raw.readUInt32LE(4);
        if (version !== 1) {
            return { success: false, error: `Unsupported .vvdb version: ${version}` };
        }
        const headerLen = raw.readUInt32LE(8);
        if (12 + headerLen > raw.length) {
            return { success: false, error: 'Corrupted .vvdb bundle (truncated header)' };
        }

        const headerObj = JSON.parse(raw.toString('utf8', 12, 12 + headerLen));
        const vecBytes = raw.subarray(12 + headerLen);
        const alignedBuf = Buffer.allocUnsafe(vecBytes.length);
        vecBytes.copy(alignedBuf);
        const vecArray = new Float32Array(alignedBuf.buffer, alignedBuf.byteOffset, Math.floor(alignedBuf.byteLength / 4));

        const origPath = headerObj.library && headerObj.library.path ? headerObj.library.path : '';
        const libName = (headerObj.library && headerObj.library.name) || path.basename(srcFile, '.vvdb');
        let targetFolder = '';

        // Auto-detect bundled sibling media/ folder from a Full Package export (plug-and-play on USB / other PC!)
        const bundledMediaName = headerObj.portableMediaDir || 'media';
        const siblingMediaDir = path.join(path.dirname(srcFile), bundledMediaName);
        if (fs.existsSync(siblingMediaDir) && fs.statSync(siblingMediaDir).isDirectory()) {
            const choice = await dialog.showMessageBox(mainWindow, {
                type: 'question',
                buttons: ['Use Bundled Media Folder', 'Choose Different Folder…', 'Cancel'],
                defaultId: 0,
                cancelId: 2,
                title: 'Import Portable Package',
                message: `Import "${libName}" (${headerObj.itemCount || 0} items)`,
                detail: `Bundled media folder detected next to database:\n${siblingMediaDir}\n\nLoad images directly from this portable package?`
            });
            if (choice.response === 2) return { success: false, cancelled: true };
            if (choice.response === 0) targetFolder = siblingMediaDir;
        } else if (origPath && fs.existsSync(origPath)) {
            const choice = await dialog.showMessageBox(mainWindow, {
                type: 'question',
                buttons: ['Use Original Folder', 'Choose Different Folder…', 'Cancel'],
                defaultId: 0,
                cancelId: 2,
                title: 'Import Database Folder',
                message: `Import "${libName}" (${headerObj.itemCount || 0} items)`,
                detail: `Original image folder found on this computer:\n${origPath}\n\nUse this folder or select another folder where the images are located?`
            });
            if (choice.response === 2) return { success: false, cancelled: true };
            if (choice.response === 0) targetFolder = origPath;
        }

        if (!targetFolder) {
            const folderPick = await dialog.showOpenDialog(mainWindow, {
                title: `Select Image Folder for "${libName}"`,
                properties: ['openDirectory'],
                defaultPath: origPath && fs.existsSync(origPath) ? origPath : undefined
            });
            if (folderPick.canceled || !folderPick.filePaths || folderPick.filePaths.length === 0) {
                return { success: false, cancelled: true };
            }
            targetFolder = folderPick.filePaths[0];
        }

        // Reconstruct binary DB & remap relative paths to targetFolder
        const newLibId = `lib_${Date.now()}`;
        const remappedDb = {};
        const itemsObj = headerObj.items || {};

        for (const [relKey, rawItem] of Object.entries(itemsObj)) {
            if (!rawItem) continue;
            const { _fOff, _fLen, _vOff, _vLen, ...rest } = rawItem;
            const absPath = fromRelativePosixPath(rawItem.path || relKey, targetFolder);
            const item = { ...rest, path: absPath };

            if (_fLen > 0 && _fOff + _fLen <= vecArray.length) {
                item.features = vecArray.slice(_fOff, _fOff + _fLen);
            }
            if (_vLen > 0 && _vOff + _vLen <= vecArray.length) {
                item.visualFeatures = vecArray.slice(_vOff, _vOff + _vLen);
            }
            remappedDb[absPath] = item;
        }

        saveBinaryDatabase(remappedDb, newLibId);

        // Save remapped collections & favorites
        if (headerObj.collections) {
            const remappedCols = {
                favorites: Array.isArray(headerObj.collections.favorites)
                    ? headerObj.collections.favorites.map(p => fromRelativePosixPath(p, targetFolder))
                    : [],
                collections: Array.isArray(headerObj.collections.collections)
                    ? headerObj.collections.collections.map(c => ({
                        ...c,
                        paths: Array.isArray(c.paths) ? c.paths.map(p => fromRelativePosixPath(p, targetFolder)) : []
                    }))
                    : []
            };
            const { collectionsJson } = getDbPaths(newLibId);
            writeFileAtomic(collectionsJson, JSON.stringify(remappedCols, null, 2));
        }

        // Register imported library in libraries.json
        const libsFile = getLibrariesFile();
        let existingLibs = [];
        if (fs.existsSync(libsFile)) {
            try { existingLibs = JSON.parse(fs.readFileSync(libsFile, 'utf8')) || []; } catch (_) {}
        }

        const itemCount = Object.keys(remappedDb).length;
        const newLibEntry = {
            id: newLibId,
            name: libName,
            path: targetFolder,
            recursive: Boolean(headerObj.library && headerObj.library.recursive),
            skipDuplicates: Boolean(headerObj.library && headerObj.library.skipDuplicates),
            imported: true,
            imageCount: itemCount,
            lastUpdated: Date.now()
        };
        existingLibs.push(newLibEntry);
        writeFileAtomic(libsFile, JSON.stringify(existingLibs, null, 2));

        return { success: true, library: newLibEntry, itemCount };
    } catch (error) {
        console.error('Database import error:', error);
        return { success: false, error: error.message };
    }
});

ipcMain.handle('open-external', async (event, url) => {
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            return { success: false, error: 'Blocked non-HTTP(S) URL' };
        }
        await shell.openExternal(url);
        return { success: true };
    } catch (error) {
        return { success: false, error: error.message };
    }
});

console.log('VectorVision Electron App Started');
console.log('Hardware acceleration enabled via ONNX Runtime');

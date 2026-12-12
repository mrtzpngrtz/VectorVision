const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
    // Folder scanning & live watching
    scanFolder: (folderPath, recursive = false) => ipcRenderer.invoke('scan-folder', folderPath, recursive),
    watchFolder: (folderPath, recursive = false) => ipcRenderer.invoke('watch-folder', folderPath, recursive),
    unwatchFolder: () => ipcRenderer.invoke('unwatch-folder'),
    onFolderChanged: (callback) => {
        ipcRenderer.removeAllListeners('folder-changed');
        ipcRenderer.on('folder-changed', (event, data) => callback(data));
    },

    // Binary v2 database (with transparent v1 migration)
    loadDatabase: (libraryId) => ipcRenderer.invoke('load-database', libraryId),
    saveDatabase: (data, libraryId) => ipcRenderer.invoke('save-database', data, libraryId),
    exportDatabase: (options) => ipcRenderer.invoke('export-database', options),
    exportLibraryPackage: (options) => ipcRenderer.invoke('export-library-package', options),
    onExportPackageProgress: (callback) => {
        ipcRenderer.removeAllListeners('export-package-progress');
        ipcRenderer.on('export-package-progress', (event, data) => callback(data));
    },
    removeExportPackageProgressListener: () => {
        ipcRenderer.removeAllListeners('export-package-progress');
    },
    importDatabase: () => ipcRenderer.invoke('import-database'),

    // Collections & favorites per library
    loadCollections: (libraryId) => ipcRenderer.invoke('load-collections', libraryId),
    saveCollections: (payload, libraryId) => ipcRenderer.invoke('save-collections', payload, libraryId),

    // Library management
    getLibraries: () => ipcRenderer.invoke('get-libraries'),
    saveLibraries: (libraries) => ipcRenderer.invoke('save-libraries', libraries),
    deleteLibraryDb: (libraryId) => ipcRenderer.invoke('delete-library-db', libraryId),

    // ML Analysis, fast perceptual fingerprinting & zero-shot text search
    fingerprintImages: (imagePaths) => ipcRenderer.invoke('fingerprint-images', imagePaths),
    onFingerprintProgress: (callback) => {
        ipcRenderer.removeAllListeners('fingerprint-progress');
        ipcRenderer.on('fingerprint-progress', (event, data) => callback(data));
    },
    removeFingerprintProgressListener: () => {
        ipcRenderer.removeAllListeners('fingerprint-progress');
    },
    analyzeImages: (imagePaths, forceReloadLabels = false) =>
        ipcRenderer.invoke('analyze-images', imagePaths, forceReloadLabels),
    hasCachedModels: () => ipcRenderer.invoke('has-cached-models'),
    cancelAnalysis: () => ipcRenderer.invoke('cancel-analysis'),
    encodeTextQuery: (query) => ipcRenderer.invoke('encode-text-query', query),

    // Thumbnail fallback data URL
    getImageData: (imagePath) => ipcRenderer.invoke('get-image-data', imagePath),

    // Folder dialog
    selectFolder: () => ipcRenderer.invoke('select-folder'),

    // Analysis event listeners
    onAnalysisProgress: (callback) => {
        ipcRenderer.removeAllListeners('analysis-progress');
        ipcRenderer.on('analysis-progress', (event, data) => callback(data));
    },
    onAnalysisCheckpoint: (callback) => {
        ipcRenderer.removeAllListeners('analysis-checkpoint');
        ipcRenderer.on('analysis-checkpoint', (event, data) => callback(data));
    },
    onModelSystemInfo: (callback) => {
        ipcRenderer.removeAllListeners('model-system-info');
        ipcRenderer.on('model-system-info', (event, data) => callback(data));
    },
    onModelDownloadProgress: (callback) => {
        ipcRenderer.removeAllListeners('model-download-progress');
        ipcRenderer.on('model-download-progress', (event, data) => callback(data));
    },
    onModelDownloadComplete: (callback) => {
        ipcRenderer.removeAllListeners('model-download-complete');
        ipcRenderer.on('model-download-complete', (event, data) => callback(data));
    },
    removeAnalysisProgressListener: () => {
        ipcRenderer.removeAllListeners('analysis-progress');
        ipcRenderer.removeAllListeners('analysis-checkpoint');
        ipcRenderer.removeAllListeners('model-system-info');
        ipcRenderer.removeAllListeners('model-download-progress');
        ipcRenderer.removeAllListeners('model-download-complete');
    },

    // Window fullscreen control
    toggleFullscreen: () => ipcRenderer.invoke('toggle-fullscreen'),
    getFullscreen: () => ipcRenderer.invoke('get-fullscreen'),
    onFullscreenChanged: (callback) => {
        ipcRenderer.removeAllListeners('fullscreen-changed');
        ipcRenderer.on('fullscreen-changed', (event, data) => callback(data));
    },

    // Clipboard, export, trash & OS integration
    copyToClipboard: (imagePath) => ipcRenderer.invoke('copy-to-clipboard', imagePath),
    saveImage: (sourcePath) => ipcRenderer.invoke('save-image', sourcePath),
    trashFiles: (filePaths) => ipcRenderer.invoke('trash-files', filePaths),
    exportFiles: (filePaths) => ipcRenderer.invoke('export-files', filePaths),
    exportContactSheet: (options) => ipcRenderer.invoke('export-contact-sheet', options),
    openInFolder: (filePath) => ipcRenderer.invoke('open-in-folder', filePath),
    openExternal: (url) => ipcRenderer.invoke('open-external', url)
});

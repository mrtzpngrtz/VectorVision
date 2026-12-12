const ort = require('onnxruntime-node');
const sharp = require('sharp');
const path = require('path');
const fs = require('fs');
const axios = require('axios');
const ffmpeg = require('fluent-ffmpeg');
const { cleanLabel } = require('./labels');

let visionSession = null;
let textSession = null;
let dinoSession = null; // DINOv2 for visual similarity
let aestheticSession = null; // Aesthetic Predictor V2.5
let hardwareProvider = 'cpu';
let clipTokenizer = null;
let AutoTokenizer = null;

// Cache for pre-encoded text features (for performance)
let cachedTextFeatures = null;
let cachedCandidateLabels = null;

// SigLIP model URLs (ONNX format) - Using Xenova's properly converted models
// SigLIP provides better zero-shot classification than CLIP
const MODEL_URLS = {
    vision: 'https://huggingface.co/Xenova/siglip-base-patch16-224/resolve/main/onnx/vision_model.onnx',
    text: 'https://huggingface.co/Xenova/siglip-base-patch16-224/resolve/main/onnx/text_model.onnx',
    dino: 'https://huggingface.co/Xenova/dinov2-small/resolve/main/onnx/model.onnx',
    // Aesthetic Predictor V2.5 - Uses raw image input (224x224)
    // Official ONNX conversion from fsw on Hugging Face
    aesthetic: 'https://huggingface.co/fsw/aesthetic-predictor-v2-5_onnx/resolve/main/aesthetic_predictor_v2_5.onnx'
};

const MODELS_DIR = path.join(__dirname, '..', 'models');
const VISION_MODEL_PATH = path.join(MODELS_DIR, 'siglip_vision.onnx');
const TEXT_MODEL_PATH = path.join(MODELS_DIR, 'siglip_text.onnx');
const DINO_MODEL_PATH = path.join(MODELS_DIR, 'dinov2_small.onnx');
const AESTHETIC_MODEL_PATH = path.join(MODELS_DIR, 'aesthetic_predictor.onnx');
const TEMP_DIR = path.join(__dirname, '../temp_frames');

// Ensure models directory exists
if (!fs.existsSync(MODELS_DIR)) {
    fs.mkdirSync(MODELS_DIR, { recursive: true });
}

// Ensure temp directory exists
if (!fs.existsSync(TEMP_DIR)) {
    fs.mkdirSync(TEMP_DIR, { recursive: true });
}

// Helper function to check if file is a video
function isVideo(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    return ['.mp4', '.webm'].includes(ext);
}

// Extract first frame from video as a temporary image
function extractVideoFrame(videoPath) {
    return new Promise((resolve, reject) => {
        const tempImagePath = path.join(TEMP_DIR, `frame_${Date.now()}_${Math.random().toString(36).slice(2, 11)}.jpg`);
        
        ffmpeg()
            .input(videoPath)
            .inputOptions(['-ss', '0'])
            .outputOptions([
                '-vframes', '1',
                '-vf', 'scale=384:384:force_original_aspect_ratio=decrease,pad=384:384:(ow-iw)/2:(oh-ih)/2'
            ])
            .output(tempImagePath)
            .on('end', () => {
                resolve(tempImagePath);
            })
            .on('error', (err) => {
                reject(err);
            })
            .run();
    });
}

// Download model atomically (writes to .part first so interrupted downloads never corrupt cache)
async function downloadModel(url, outputPath, modelName, eventSender) {
    if (fs.existsSync(outputPath)) {
        const stat = fs.statSync(outputPath);
        if (stat.size > 0) {
            console.log(`Model already exists: ${outputPath}`);
            return;
        }
        // Remove empty leftover file
        fs.unlinkSync(outputPath);
    }

    console.log(`Downloading model from ${url}...`);
    const partPath = `${outputPath}.part`;
    const writer = fs.createWriteStream(partPath);

    try {
        const response = await axios({
            url,
            method: 'GET',
            responseType: 'stream',
            onDownloadProgress: (progressEvent) => {
                if (eventSender && !eventSender.isDestroyed() && progressEvent.total) {
                    const percentComplete = Math.round((progressEvent.loaded / progressEvent.total) * 100);
                    eventSender.send('model-download-progress', {
                        modelName,
                        loaded: progressEvent.loaded,
                        total: progressEvent.total,
                        percent: percentComplete
                    });
                }
            }
        });

        response.data.pipe(writer);

        await new Promise((resolve, reject) => {
            writer.on('finish', resolve);
            writer.on('error', reject);
            response.data.on('error', reject);
        });

        fs.renameSync(partPath, outputPath);
        console.log(`Model downloaded: ${outputPath}`);
        if (eventSender && !eventSender.isDestroyed()) {
            eventSender.send('model-download-complete', { modelName });
        }
    } catch (err) {
        writer.destroy();
        if (fs.existsSync(partPath)) {
            try { fs.unlinkSync(partPath); } catch (_) {}
        }
        throw err;
    }
}

// Detect and configure hardware acceleration
function getExecutionProviders() {
    const platform = process.platform;
    
    if (platform === 'win32') {
        // Windows: Try DirectML first
        try {
            console.log('Attempting to use DirectML execution provider (Windows GPU)...');
            hardwareProvider = 'DirectML';
            return ['dml', 'cpu'];
        } catch (e) {
            console.log('DirectML not available, falling back to CPU');
            hardwareProvider = 'CPU';
            return ['cpu'];
        }
    } else if (platform === 'darwin') {
        // macOS: Try CoreML
        try {
            console.log('Attempting to use CoreML execution provider (macOS Neural Engine)...');
            hardwareProvider = 'CoreML';
            return ['coreml', 'cpu'];
        } catch (e) {
            console.log('CoreML not available, falling back to CPU');
            hardwareProvider = 'CPU';
            return ['cpu'];
        }
    } else {
        // Linux: Try CUDA if available
        hardwareProvider = 'CPU';
        return ['cpu'];
    }
}

async function loadModel(eventSender = null) {
    if (visionSession && textSession && dinoSession) {
        return {
            hardwareProvider,
            modelSystem: aestheticSession ? 'TRIPLE' : 'DUAL',
            hasAestheticModel: !!aestheticSession
        };
    }

    try {
        // Download models if needed
        console.log('Checking models...');
        await downloadModel(MODEL_URLS.vision, VISION_MODEL_PATH, 'SigLIP Vision', eventSender);
        await downloadModel(MODEL_URLS.text, TEXT_MODEL_PATH, 'SigLIP Text', eventSender);
        await downloadModel(MODEL_URLS.dino, DINO_MODEL_PATH, 'DINOv2', eventSender);
        
        // Aesthetic model is optional
        if (MODEL_URLS.aesthetic && fs.existsSync(AESTHETIC_MODEL_PATH)) {
            console.log('Aesthetic model available');
        } else if (MODEL_URLS.aesthetic) {
            try {
                await downloadModel(MODEL_URLS.aesthetic, AESTHETIC_MODEL_PATH, 'Aesthetic Predictor', eventSender);
            } catch (e) {
                console.warn('Aesthetic model not available, continuing without it:', e.message);
            }
        }

        const executionProviders = getExecutionProviders();
        console.log('Using execution providers:', executionProviders);

        // Load SigLIP vision model for semantic embeddings
        if (!visionSession) {
            visionSession = await ort.InferenceSession.create(VISION_MODEL_PATH, {
                executionProviders: executionProviders
            });
            console.log('SigLIP Vision model loaded');
        }

        // Load SigLIP text model for zero-shot classification (reuse if loaded for text search)
        if (!textSession) {
            textSession = await ort.InferenceSession.create(TEXT_MODEL_PATH, {
                executionProviders: executionProviders
            });
            console.log('SigLIP Text model loaded');
        }

        // Load DINOv2 model for visual similarity (color, texture, style)
        if (!dinoSession) {
            dinoSession = await ort.InferenceSession.create(DINO_MODEL_PATH, {
                executionProviders: executionProviders
            });
            console.log('DINOv2 model loaded (Visual Expert)');
        }

        // Load Aesthetic Predictor (optional) for quality scoring
        if (fs.existsSync(AESTHETIC_MODEL_PATH)) {
            try {
                aestheticSession = await ort.InferenceSession.create(AESTHETIC_MODEL_PATH, {
                    executionProviders: executionProviders
                });
                console.log('Aesthetic Predictor loaded');
            } catch (e) {
                console.warn('Could not load aesthetic model:', e.message);
                aestheticSession = null;
            }
        } else {
            console.log('Aesthetic Predictor not available (feature disabled)');
            aestheticSession = null;
        }

        // Load the proper SigLIP tokenizer
        await loadTokenizer();

        // Pre-encode all text labels for zero-shot classification (performance optimization)
        console.log('Pre-encoding text labels for fast classification...');
        await preEncodeTextLabels();
        console.log('Text labels pre-encoded and cached');

        console.log(`Hardware acceleration: ${hardwareProvider}`);
        const modelCount = aestheticSession ? 'TRIPLE' : 'DUAL';
        console.log(`=== ${modelCount} MODEL SYSTEM READY ===`);
        console.log('  SigLIP: Semantic understanding & tags');
        console.log('  DINOv2: Visual similarity (color, texture, style)');
        if (aestheticSession) {
            console.log('  Aesthetic Predictor: Quality scoring');
        }
        return { 
            hardwareProvider,
            modelSystem: modelCount,
            hasAestheticModel: !!aestheticSession
        };
    } catch (error) {
        console.error('Error loading models:', error);
        throw error;
    }
}

// Pre-encode all candidate labels for fast classification (sequential to avoid DirectML OOM)
async function preEncodeTextLabels() {
    const labelsPath = require.resolve('./labels');
    delete require.cache[labelsPath];
    const { CANDIDATE_LABELS: freshLabels } = require('./labels');

    cachedCandidateLabels = freshLabels;
    const encoded = new Array(freshLabels.length);
    for (let i = 0; i < freshLabels.length; i++) {
        encoded[i] = await extractTextFeatures(freshLabels[i]);
    }
    cachedTextFeatures = encoded;

    console.log(`\n=== LABELS LOADED: ${cachedTextFeatures.length} categories ===`);
}

// Reload labels and re-encode them (called when user edits labels.js and rescans)
async function reloadLabels() {
    console.log('Reloading labels from labels.js...');
    cachedTextFeatures = null;
    cachedCandidateLabels = null;
    await preEncodeTextLabels();
    console.log('Labels reloaded successfully');
}

// Build SigLIP tensor from a pre-decoded 224x224 RGB raw buffer
function buildSiglipTensor(raw224) {
    const pixelCount = 224 * 224;
    const float32Data = new Float32Array(3 * pixelCount);
    const inv = 1 / 127.5; // (v/255 - 0.5) / 0.5 === v / 127.5 - 1

    for (let i = 0; i < pixelCount; i++) {
        const idx = i * 3;
        float32Data[i] = raw224[idx] * inv - 1.0;
        float32Data[pixelCount + i] = raw224[idx + 1] * inv - 1.0;
        float32Data[pixelCount * 2 + i] = raw224[idx + 2] * inv - 1.0;
    }

    return new ort.Tensor('float32', float32Data, [1, 3, 224, 224]);
}

// Build DINOv2 tensor from a pre-decoded 224x224 RGB raw buffer (ImageNet normalization)
function buildDinoTensor(raw224) {
    const pixelCount = 224 * 224;
    const float32Data = new Float32Array(3 * pixelCount);
    const inv255 = 1 / 255.0;

    for (let i = 0; i < pixelCount; i++) {
        const idx = i * 3;
        float32Data[i] = (raw224[idx] * inv255 - 0.485) / 0.229;
        float32Data[pixelCount + i] = (raw224[idx + 1] * inv255 - 0.456) / 0.224;
        float32Data[pixelCount * 2 + i] = (raw224[idx + 2] * inv255 - 0.406) / 0.225;
    }

    return new ort.Tensor('float32', float32Data, [1, 3, 224, 224]);
}

// Build Aesthetic Predictor tensor from a pre-decoded 384x384 RGB raw buffer
function buildAestheticTensor(raw384) {
    const pixelCount = 384 * 384;
    const float32Data = new Float32Array(3 * pixelCount);
    const inv = 1 / 127.5;

    for (let i = 0; i < pixelCount; i++) {
        const idx = i * 3;
        float32Data[i] = raw384[idx] * inv - 1.0;
        float32Data[pixelCount + i] = raw384[idx + 1] * inv - 1.0;
        float32Data[pixelCount * 2 + i] = raw384[idx + 2] * inv - 1.0;
    }

    return new ort.Tensor('float32', float32Data, [1, 3, 384, 384]);
}

// Compute 64-bit perceptual difference hash (dHash) from a 9x8 grayscale buffer
// Invariant to image resolution, scaling, and JPEG compression
function computeDHashFromGray9x8(buf) {
    if (!buf || buf.length < 72) return null;
    let hash = 0n;
    for (let row = 0; row < 8; row++) {
        const rowOff = row * 9;
        for (let col = 0; col < 8; col++) {
            hash <<= 1n;
            if (buf[rowOff + col] > buf[rowOff + col + 1]) {
                hash |= 1n;
            }
        }
    }
    return hash.toString(16).padStart(16, '0');
}

// Fast standalone fingerprint (resolution + 64-bit dHash, ~1ms/image, no ML required)
async function extractFastFingerprint(imagePath) {
    if (isVideo(imagePath)) {
        return { width: null, height: null, dHash: null };
    }
    try {
        const inst = sharp(imagePath, { animated: false });
        const [meta, gray9x8] = await Promise.all([
            inst.metadata(),
            inst.clone().rotate().grayscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer()
        ]);
        // Respect EXIF orientation for effective displayed width/height
        const swapped = meta.orientation && meta.orientation >= 5 && meta.orientation <= 8;
        const width = swapped ? meta.height : meta.width;
        const height = swapped ? meta.width : meta.height;
        return {
            width: width || null,
            height: height || null,
            dHash: computeDHashFromGray9x8(gray9x8)
        };
    } catch (_) {
        return { width: null, height: null, dHash: null };
    }
}

// Single-decode image preprocessing: decodes file ONCE (with EXIF auto-orient) and derives all required sizes + dHash + resolution
async function decodeImageBuffers(imagePath, need384 = false) {
    const rawInst = sharp(imagePath, { animated: false });
    const base = rawInst.clone().rotate().removeAlpha();

    const tasks = [
        base.clone().resize(224, 224, { fit: 'cover' }).raw().toBuffer(),
        base.clone().resize(50, 50, { fit: 'cover' }).raw().toBuffer({ resolveWithObject: true }),
        need384 ? base.clone().resize(384, 384, { fit: 'cover' }).raw().toBuffer() : Promise.resolve(null),
        base.clone().grayscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer(),
        rawInst.metadata().catch(() => ({}))
    ];

    const [raw224, raw50Obj, raw384, gray9x8, meta] = await Promise.all(tasks);
    const swapped = meta.orientation && meta.orientation >= 5 && meta.orientation <= 8;
    const width = swapped ? meta.height : meta.width;
    const height = swapped ? meta.width : meta.height;

    return {
        raw224,
        raw50: raw50Obj.data,
        raw50Info: raw50Obj.info,
        raw384,
        dHash: computeDHashFromGray9x8(gray9x8),
        width: width || null,
        height: height || null
    };
}

// Preprocess image for SigLIP (standalone fallback)
async function preprocessImage(imagePath) {
    const raw224 = await sharp(imagePath)
        .rotate()
        .resize(224, 224, { fit: 'cover' })
        .removeAlpha()
        .raw()
        .toBuffer();
    return buildSiglipTensor(raw224);
}

// Load SigLIP tokenizer
async function loadTokenizer() {
    if (clipTokenizer) return clipTokenizer;
    
    // Dynamically import ES module
    if (!AutoTokenizer) {
        const transformers = await import('@xenova/transformers');
        AutoTokenizer = transformers.AutoTokenizer;
    }
    
    console.log('Loading SigLIP tokenizer...');
    clipTokenizer = await AutoTokenizer.from_pretrained('Xenova/siglip-base-patch16-224');
    console.log('SigLIP tokenizer loaded');
    return clipTokenizer;
}

// SigLIP tokenizer using SentencePiece
async function tokenizeText(text) {
    if (!clipTokenizer) {
        await loadTokenizer();
    }
    
    const encoded = await clipTokenizer(text, {
        padding: 'max_length',
        max_length: 64,
        truncation: true,
        return_tensors: false
    });
    
    // Extract token IDs - handle different return formats
    let tokenIds;
    if (encoded.input_ids && Array.isArray(encoded.input_ids)) {
        tokenIds = encoded.input_ids;
    } else if (encoded.input_ids && encoded.input_ids.data) {
        // Tensor format
        tokenIds = Array.from(encoded.input_ids.data);
    } else if (Array.isArray(encoded)) {
        tokenIds = encoded;
    } else {
        console.error('Unexpected tokenizer output format:', encoded);
        tokenIds = [1, 2]; // Fallback: [BOS, EOS] for SigLIP
    }
    
    // Debug first 3 calls
    if (!tokenizeText.callCount) tokenizeText.callCount = 0;
    if (tokenizeText.callCount < 3) {
        console.log(`\nTokenizing "${text}":`, tokenIds.slice(0, 10));
        tokenizeText.callCount++;
    }
    
    // Convert to BigInt64Array for ONNX
    const tokens = new BigInt64Array(64);
    for (let i = 0; i < Math.min(tokenIds.length, 64); i++) {
        tokens[i] = BigInt(tokenIds[i]);
    }
    
    return new ort.Tensor('int64', tokens, [1, 64]);
}


// L2-normalize a vector safely
function normalizeVector(vec) {
    let normSq = 0;
    for (let i = 0; i < vec.length; i++) {
        normSq += vec[i] * vec[i];
    }
    const norm = Math.sqrt(normSq);
    if (norm === 0 || !Number.isFinite(norm)) return vec;
    const out = new Array(vec.length);
    for (let i = 0; i < vec.length; i++) {
        out[i] = vec[i] / norm;
    }
    return out;
}

// Extract image features using SigLIP (accepts either a pre-decoded 224x224 raw buffer or a file path)
async function extractImageFeatures(sourceOrRaw224) {
    try {
        const imageTensor = Buffer.isBuffer(sourceOrRaw224)
            ? buildSiglipTensor(sourceOrRaw224)
            : await preprocessImage(sourceOrRaw224);

        const results = await visionSession.run({ pixel_values: imageTensor });
        const embedding = results.image_embeds || results.pooler_output;
        return Array.from(embedding.data);
    } catch (error) {
        console.error('Error extracting image features:', error);
        throw error;
    }
}

// Extract visual features using DINOv2 (for color, texture, style)
async function extractVisualFeatures(raw224) {
    try {
        const imageTensor = buildDinoTensor(raw224);
        const results = await dinoSession.run({ pixel_values: imageTensor });
        const embedding = results.last_hidden_state || results.pooler_output;
        // DINOv2 returns [batch, seq_len, hidden_dim]; take CLS token (first 384 dims)
        return Array.from(embedding.data.subarray(0, 384));
    } catch (error) {
        console.error('Error extracting visual features (DINO):', error);
        throw error;
    }
}

// Compute cosine similarity between two vectors (with zero-norm guard)
function cosineSimilarity(a, b) {
    let dotProduct = 0;
    let normA = 0;
    let normB = 0;

    for (let i = 0; i < a.length; i++) {
        dotProduct += a[i] * b[i];
        normA += a[i] * a[i];
        normB += b[i] * b[i];
    }

    const denom = Math.sqrt(normA) * Math.sqrt(normB);
    return denom > 0 ? dotProduct / denom : 0;
}

// Softmax function
function softmax(logits) {
    const maxLogit = Math.max(...logits);
    const exps = logits.map(x => Math.exp(x - maxLogit));
    const sumExps = exps.reduce((a, b) => a + b, 0);
    return sumExps > 0 ? exps.map(x => x / sumExps) : logits.map(() => 0);
}

// Extract text features using SigLIP text encoder
async function extractTextFeatures(text) {
    try {
        const inputIds = await tokenizeText(text);
        const results = await textSession.run({ input_ids: inputIds });
        const embedding = results.text_embeds || results.pooler_output;
        return normalizeVector(Array.from(embedding.data));
    } catch (error) {
        console.error('Error extracting text features:', error);
        throw error;
    }
}

// Zero-shot classification with SigLIP — reuses already-extracted image features (avoids running SigLIP twice!)
async function classifyImage(imageFeaturesOrPath) {
    try {
        const imageFeatures = typeof imageFeaturesOrPath === 'string'
            ? await extractImageFeatures(imageFeaturesOrPath)
            : imageFeaturesOrPath;

        if (!cachedTextFeatures || !cachedCandidateLabels || !imageFeatures) {
            return [];
        }

        const normalizedImageFeatures = normalizeVector(imageFeatures);

        // Both vectors are unit-normalized, so dot product === cosine similarity
        const similarities = new Array(cachedTextFeatures.length);
        for (let i = 0; i < cachedTextFeatures.length; i++) {
            const textFeat = cachedTextFeatures[i];
            let dot = 0;
            for (let j = 0; j < normalizedImageFeatures.length; j++) {
                dot += normalizedImageFeatures[j] * textFeat[j];
            }
            similarities[i] = dot;
        }

        const temperature = 100;
        const logits = similarities.map(s => s * temperature);
        const probabilities = softmax(logits);

        const results = cachedCandidateLabels.map((label, i) => ({
            label: cleanLabel(label),
            probability: probabilities[i],
            similarity: similarities[i]
        }));

        results.sort((a, b) => b.probability - a.probability);

        const threshold = 0.01;
        const keywords = results
            .filter(r => r.probability >= threshold)
            .slice(0, 5)
            .map(r => ({
                className: r.label,
                probability: r.probability
            }));

        if (keywords.length === 0 && results.length > 0) {
            return [{
                className: results[0].label,
                probability: results[0].probability
            }];
        }

        return keywords;
    } catch (error) {
        console.error('Error classifying image:', error);
        return [];
    }
}

// Deterministic K-means implementation for dominant colors
function getDominantColors(pixelData, pixelCount, k = 5, maxIterations = 10) {
    if (!pixelData || pixelCount <= 0 || pixelData.length < pixelCount * 3) return [];

    // Evenly spaced initial centroids for deterministic, reproducible palettes
    const centroids = [];
    const stride = Math.max(1, Math.floor(pixelCount / k));
    for (let i = 0; i < k; i++) {
        const idx = Math.min(pixelCount - 1, i * stride + Math.floor(stride / 2)) * 3;
        centroids.push([
            pixelData[idx] || 0,
            pixelData[idx + 1] || 0,
            pixelData[idx + 2] || 0
        ]);
    }

    const assignments = new Int8Array(pixelCount);

    for (let iter = 0; iter < maxIterations; iter++) {
        let changed = false;
        const sums = Array.from({ length: k }, () => [0, 0, 0]);
        const counts = new Int32Array(k);

        for (let i = 0; i < pixelCount; i++) {
            const idx = i * 3;
            const r = pixelData[idx];
            const g = pixelData[idx + 1];
            const b = pixelData[idx + 2];

            let minDist = Infinity;
            let closest = 0;

            for (let c = 0; c < k; c++) {
                const dr = r - centroids[c][0];
                const dg = g - centroids[c][1];
                const db = b - centroids[c][2];
                const dist = dr * dr + dg * dg + db * db;
                if (dist < minDist) {
                    minDist = dist;
                    closest = c;
                }
            }

            if (assignments[i] !== closest) {
                assignments[i] = closest;
                changed = true;
            }

            sums[closest][0] += r;
            sums[closest][1] += g;
            sums[closest][2] += b;
            counts[closest]++;
        }

        for (let c = 0; c < k; c++) {
            if (counts[c] > 0) {
                centroids[c][0] = sums[c][0] / counts[c];
                centroids[c][1] = sums[c][1] / counts[c];
                centroids[c][2] = sums[c][2] / counts[c];
            }
        }

        if (!changed) break;
    }

    const centroidCounts = centroids.map(c => ({
        color: [Math.round(c[0]), Math.round(c[1]), Math.round(c[2])],
        count: 0
    }));

    for (let i = 0; i < pixelCount; i++) {
        const a = assignments[i];
        if (a >= 0 && a < k) centroidCounts[a].count++;
    }

    return centroidCounts
        .filter(c => c.count > 0 && !Number.isNaN(c.color[0]))
        .sort((a, b) => b.count - a.count)
        .map(c => c.color);
}

// Predict aesthetic score using Aesthetic Predictor V2.5 (takes pre-decoded 384x384 buffer)
async function predictAestheticScore(raw384) {
    try {
        if (!aestheticSession || !raw384) {
            return null;
        }

        const imageTensor = buildAestheticTensor(raw384);
        const results = await aestheticSession.run({ input: imageTensor });
        const output = results.output || results.logits || Object.values(results)[0];
        const rawScore = output.data[0];

        if (!Number.isFinite(rawScore)) return null;
        return Math.max(0, Math.min(10, Number(rawScore)));
    } catch (error) {
        console.error('Error predicting aesthetic score:', error);
        return null;
    }
}

// Extract dominant color & palette from pre-decoded 50x50 raw buffer
function extractColorFromBuffer(data, info) {
    try {
        let rSum = 0, gSum = 0, bSum = 0;
        const total = info.width * info.height;
        for (let i = 0; i < total; i++) {
            const idx = i * 3;
            rSum += data[idx];
            gSum += data[idx + 1];
            bSum += data[idx + 2];
        }

        const avgColor = [
            Math.round(rSum / total),
            Math.round(gSum / total),
            Math.round(bSum / total)
        ];

        let palette = getDominantColors(data, total, 5);
        if (!palette || palette.length === 0) {
            palette = [avgColor];
        }

        return {
            color: avgColor,
            colorVector: [avgColor[0] / 255.0, avgColor[1] / 255.0, avgColor[2] / 255.0],
            palette
        };
    } catch (error) {
        console.error('Error extracting color:', error);
        return null;
    }
}

// Main feature extraction function
async function extractFeatures(imagePath) {
    let tempFrame = null;
    try {
        await loadModel();

        let sourceImage = imagePath;
        const ext = path.extname(imagePath).toLowerCase();
        const mediaType = ['.mp4', '.webm', '.gif'].includes(ext) ? 'video' : 'static';

        // If it's a video (not gif), extract first frame
        if (isVideo(imagePath)) {
            try {
                tempFrame = await extractVideoFrame(imagePath);
                sourceImage = tempFrame;
            } catch (videoErr) {
                console.warn(`Skipping corrupted/unsupported video ${path.basename(imagePath)}: ${videoErr.message}`);
                return {
                    features: null,
                    visualFeatures: null,
                    aestheticScore: null,
                    keywords: [{ className: mediaType, probability: 1.0 }, { className: 'unsupported', probability: 0.9 }],
                    color: [128, 128, 128],
                    colorVector: [0.5, 0.5, 0.5],
                    palette: [[128, 128, 128]]
                };
            }
        }

        // Decode image ONCE from disk into all required sizes + perceptual dHash + resolution
        const { raw224, raw50, raw50Info, raw384, dHash, width, height } = await decodeImageBuffers(sourceImage, !!aestheticSession);

        // Extract SigLIP semantic features once, then reuse them for zero-shot classification
        const features = await extractImageFeatures(raw224);
        const visualFeatures = await extractVisualFeatures(raw224);
        const aestheticScore = await predictAestheticScore(raw384);
        const keywords = await classifyImage(features);

        // Add media type as a searchable keyword (avoid duplicate if already present)
        if (!keywords.some(k => k.className.toLowerCase() === mediaType)) {
            keywords.unshift({
                className: mediaType,
                probability: 1.0
            });
        }

        const colorData = extractColorFromBuffer(raw50, raw50Info);

        if (tempFrame && fs.existsSync(tempFrame)) {
            try { fs.unlinkSync(tempFrame); } catch (_) {}
        }

        return {
            features,           // SigLIP embeddings (semantic)
            visualFeatures,     // DINOv2 embeddings (visual: color, texture, style)
            aestheticScore,     // Quality score (0-10)
            keywords,
            color: colorData ? colorData.color : null,
            colorVector: colorData ? colorData.colorVector : null,
            palette: colorData ? colorData.palette : null,
            dHash,
            width,
            height
        };
    } catch (error) {
        if (tempFrame && fs.existsSync(tempFrame)) {
            try { fs.unlinkSync(tempFrame); } catch (_) {}
        }
        console.error(`Error analyzing ${imagePath}:`, error);
        throw error;
    }
}

// Query embedding LRU cache for instant repeated semantic searches
const queryEmbeddingCache = new Map();
const MAX_QUERY_CACHE = 64;

// Lightweight loader for text-to-image search (loads ONLY SigLIP text encoder + tokenizer)
async function ensureTextModelLoaded(eventSender = null) {
    if (textSession && clipTokenizer) return;

    await downloadModel(MODEL_URLS.text, TEXT_MODEL_PATH, 'SigLIP Text', eventSender);
    if (!textSession) {
        const executionProviders = getExecutionProviders();
        textSession = await ort.InferenceSession.create(TEXT_MODEL_PATH, {
            executionProviders
        });
        console.log('SigLIP Text model ready for semantic search');
    }
    await loadTokenizer();
}

// Encode a free-form natural language prompt into a unit-normalized SigLIP text embedding
async function encodeTextQuery(query, eventSender = null) {
    const clean = String(query || '').trim();
    if (!clean) return null;

    const cacheKey = clean.toLowerCase();
    if (queryEmbeddingCache.has(cacheKey)) {
        const cached = queryEmbeddingCache.get(cacheKey);
        queryEmbeddingCache.delete(cacheKey);
        queryEmbeddingCache.set(cacheKey, cached);
        return cached;
    }

    await ensureTextModelLoaded(eventSender);
    const embedding = await extractTextFeatures(clean);

    if (queryEmbeddingCache.size >= MAX_QUERY_CACHE) {
        const oldest = queryEmbeddingCache.keys().next().value;
        queryEmbeddingCache.delete(oldest);
    }
    queryEmbeddingCache.set(cacheKey, embedding);
    return embedding;
}

function hasCachedModels() {
    return fs.existsSync(VISION_MODEL_PATH) && fs.existsSync(DINO_MODEL_PATH);
}

module.exports = {
    loadModel,
    extractFeatures,
    extractFastFingerprint,
    reloadLabels,
    encodeTextQuery,
    hasCachedModels,
    getHardwareProvider: () => hardwareProvider
};

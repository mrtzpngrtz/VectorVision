// som-worker.js - Web Worker for FastSOM clustering, Organic UMAP-style projection, and Near-Duplicate detection

// Deterministic PRNG for reproducible projections and clustering
function createRng(seed = 0x9e3779b9) {
    let a = seed >>> 0;
    return function () {
        a |= 0;
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// Normalize vector to unit length for fast dot-product cosine similarity
function normalizeFloat32(v) {
    const out = new Float32Array(v.length);
    let normSq = 0;
    for (let i = 0; i < v.length; i++) normSq += v[i] * v[i];
    const inv = normSq > 0 ? 1 / Math.sqrt(normSq) : 1;
    for (let i = 0; i < v.length; i++) out[i] = v[i] * inv;
    return out;
}

// Fast deterministic sparse Johnson-Lindenstrauss projection (e.g. 768 -> 64 dims)
// Preserves local semantic neighborhoods while speeding up SOM & UMAP by ~12x
function projectToCompactDim(rawData, targetDim = 64) {
    const n = rawData.length;
    if (n === 0 || !rawData[0]) return { samples: [], dim: 0 };

    const inDim = rawData[0].length;
    if (inDim <= targetDim) {
        const samples = new Array(n);
        for (let i = 0; i < n; i++) {
            const v = rawData[i];
            samples[i] = v instanceof Float32Array ? v : Float32Array.from(v);
        }
        return { samples, dim: inDim };
    }

    const rng = createRng(0x56454354); // 'VECT'
    const tapsPerOut = Math.min(inDim, 32);
    const totalTaps = targetDim * tapsPerOut;
    const tapIdx = new Int32Array(totalTaps);
    const tapSign = new Int8Array(totalTaps);

    for (let t = 0; t < totalTaps; t++) {
        tapIdx[t] = Math.floor(rng() * inDim);
        tapSign[t] = rng() < 0.5 ? 1 : -1;
    }

    const samples = new Array(n);
    for (let i = 0; i < n; i++) {
        const src = rawData[i];
        const out = new Float32Array(targetDim);
        let normSq = 0;

        for (let d = 0; d < targetDim; d++) {
            const base = d * tapsPerOut;
            let acc = 0;
            for (let t = 0; t < tapsPerOut; t++) {
                acc += tapSign[base + t] * src[tapIdx[base + t]];
            }
            out[d] = acc;
            normSq += acc * acc;
        }

        if (normSq > 0) {
            const inv = 1 / Math.sqrt(normSq);
            for (let d = 0; d < targetDim; d++) out[d] *= inv;
        }
        samples[i] = out;
    }

    return { samples, dim: targetDim };
}

class FastSOM {
    constructor(width, height, depth, inputDim, iterations = 1000) {
        this.width = Math.max(1, width);
        this.height = Math.max(1, height);
        this.depth = Math.max(1, depth);
        this.inputDim = inputDim;
        this.iterations = Math.max(1, iterations);
        this.learningRate = 0.5;
        this.size = this.width * this.height * this.depth;
        this.wh = this.width * this.height;
        this.weights = new Float32Array(this.size * inputDim);
    }

    initWeightsFromData(samples) {
        const count = samples.length;
        const dim = this.inputDim;
        const weights = this.weights;
        const rng = createRng(0x1337BEEF);

        for (let n = 0; n < this.size; n++) {
            const sample = samples[Math.floor(rng() * count)];
            const offset = n * dim;
            for (let k = 0; k < dim; k++) {
                weights[offset + k] = sample[k] + (rng() - 0.5) * 0.01;
            }
        }
    }

    findBMUIndex(input) {
        const dim = this.inputDim;
        const weights = this.weights;
        const size = this.size;
        let bestIdx = 0;
        let bestDistSq = Infinity;

        for (let n = 0; n < size; n++) {
            const offset = n * dim;
            let distSq = 0;
            for (let k = 0; k < dim; k++) {
                const diff = input[k] - weights[offset + k];
                distSq += diff * diff;
                if (distSq >= bestDistSq) break;
            }
            if (distSq < bestDistSq) {
                bestDistSq = distSq;
                bestIdx = n;
            }
        }
        return bestIdx;
    }

    train(samples, progressCallback) {
        const dim = this.inputDim;
        const count = samples.length;
        this.initWeightsFromData(samples);

        const rng = createRng(0xCAFEBABE);
        const maxRadius = Math.max(this.width, this.height, this.depth) / 2;
        const safeRadius = Math.max(maxRadius, 1.05);
        const timeConstant = this.iterations / Math.log(safeRadius);
        const weights = this.weights;
        const w = this.width;
        const h = this.height;
        const d = this.depth;
        const wh = this.wh;

        const progressStep = Math.max(10, Math.floor(this.iterations / 40));

        for (let iter = 0; iter < this.iterations; iter++) {
            const input = samples[Math.floor(rng() * count)];
            const bmuIdx = this.findBMUIndex(input);

            const bmuX = bmuIdx % w;
            const bmuY = Math.floor(bmuIdx / w) % h;
            const bmuZ = Math.floor(bmuIdx / wh);

            const currentRadius = Math.max(0.5, safeRadius * Math.exp(-iter / timeConstant));
            const radiusSq = currentRadius * currentRadius;
            const twoRadiusSq = 2 * radiusSq;
            const currentLr = this.learningRate * Math.exp(-iter / this.iterations);

            const rCeil = Math.ceil(currentRadius);
            const minX = Math.max(0, bmuX - rCeil);
            const maxX = Math.min(w - 1, bmuX + rCeil);
            const minY = Math.max(0, bmuY - rCeil);
            const maxY = Math.min(h - 1, bmuY + rCeil);
            const minZ = Math.max(0, bmuZ - rCeil);
            const maxZ = Math.min(d - 1, bmuZ + rCeil);

            for (let z = minZ; z <= maxZ; z++) {
                const dz = z - bmuZ;
                const dzSq = dz * dz;
                const zBase = z * wh;

                for (let y = minY; y <= maxY; y++) {
                    const dy = y - bmuY;
                    const dyzSq = dzSq + dy * dy;
                    if (dyzSq >= radiusSq) continue;
                    const yzBase = zBase + y * w;

                    for (let x = minX; x <= maxX; x++) {
                        const dx = x - bmuX;
                        const distSq = dyzSq + dx * dx;
                        if (distSq >= radiusSq) continue;

                        const influence = Math.exp(-distSq / twoRadiusSq) * currentLr;
                        const offset = (yzBase + x) * dim;
                        for (let k = 0; k < dim; k++) {
                            weights[offset + k] += influence * (input[k] - weights[offset + k]);
                        }
                    }
                }
            }

            if (progressCallback && iter % progressStep === 0) {
                progressCallback(iter, this.iterations);
            }
        }

        if (progressCallback) {
            progressCallback(this.iterations, this.iterations);
        }
    }

    mapVectors(samples, progressCallback) {
        const w = this.width;
        const h = this.height;
        const wh = this.wh;
        const total = samples.length;
        const positions = new Array(total);
        const progressStep = Math.max(25, Math.floor(total / 40));

        for (let i = 0; i < total; i++) {
            const idx = this.findBMUIndex(samples[i]);
            positions[i] = {
                x: idx % w,
                y: Math.floor(idx / w) % h,
                z: Math.floor(idx / wh)
            };

            if (progressCallback && (i % progressStep === 0 || i === total - 1)) {
                progressCallback(i + 1, total);
            }
        }
        return positions;
    }
}

// Organic UMAP-style force-directed projection (k-NN attraction + negative sampling repulsion)
function computeOrganicUMAP(rawData, is3D, nNeighbors = 12, epochs = 180, progressCallback) {
    const n = rawData.length;
    if (n === 0) return [];
    if (n === 1) return [{ x: 0, y: 0, z: 0 }];

    const { samples: projected, dim } = projectToCompactDim(rawData, 64);
    const norms = new Array(n);
    for (let i = 0; i < n; i++) {
        norms[i] = normalizeFloat32(projected[i]);
    }

    const k = Math.min(nNeighbors, n - 1);
    const knnIdx = new Int32Array(n * k);
    const knnSim = new Float32Array(n * k);

    // 1. Build k-NN graph (0% -> 45%)
    const knnStep = Math.max(20, Math.floor(n / 30));
    for (let i = 0; i < n; i++) {
        const vi = norms[i];
        const bestSims = new Float32Array(k).fill(-2);
        const bestIds = new Int32Array(k).fill(-1);

        for (let j = 0; j < n; j++) {
            if (i === j) continue;
            const vj = norms[j];
            let dot = 0;
            for (let d = 0; d < dim; d++) dot += vi[d] * vj[d];

            if (dot > bestSims[k - 1]) {
                let pos = k - 1;
                while (pos > 0 && dot > bestSims[pos - 1]) {
                    bestSims[pos] = bestSims[pos - 1];
                    bestIds[pos] = bestIds[pos - 1];
                    pos--;
                }
                bestSims[pos] = dot;
                bestIds[pos] = j;
            }
        }

        const base = i * k;
        for (let m = 0; m < k; m++) {
            knnIdx[base + m] = bestIds[m];
            knnSim[base + m] = Math.max(0.05, bestSims[m]);
        }

        if (progressCallback && (i % knnStep === 0 || i === n - 1)) {
            progressCallback(Math.round(((i + 1) / n) * 45), 100, 'NEIGHBORS', i + 1, n);
        }
    }

    // 2. Initialize low-dimensional embedding
    const rng = createRng(0x554D4150);
    const scaleInit = Math.sqrt(n) * 1.4;
    const posX = new Float32Array(n);
    const posY = new Float32Array(n);
    const posZ = new Float32Array(n);

    for (let i = 0; i < n; i++) {
        posX[i] = (rng() - 0.5) * scaleInit;
        posY[i] = (rng() - 0.5) * scaleInit;
        posZ[i] = is3D ? (rng() - 0.5) * scaleInit : 0;
    }

    // 3. Optimize layout via attractive k-NN edges + negative-sampled repulsion (45% -> 100%)
    const negSamples = 6;
    const a = 1.6;
    const b = 0.9;
    const epochStep = Math.max(1, Math.floor(epochs / 30));

    for (let epoch = 0; epoch < epochs; epoch++) {
        const alpha = 0.85 * (1 - epoch / epochs);

        for (let i = 0; i < n; i++) {
            const base = i * k;
            let xi = posX[i], yi = posY[i], zi = posZ[i];

            for (let m = 0; m < k; m++) {
                const j = knnIdx[base + m];
                if (j < 0) continue;

                const dx = xi - posX[j];
                const dy = yi - posY[j];
                const dz = is3D ? (zi - posZ[j]) : 0;
                const distSq = dx * dx + dy * dy + dz * dz + 1e-4;

                const gradCoeff = (-2 * a * b * Math.pow(distSq, b - 1)) / (1 + a * Math.pow(distSq, b));
                const w = knnSim[base + m] * alpha;

                const fx = Math.max(-4, Math.min(4, gradCoeff * dx)) * w;
                const fy = Math.max(-4, Math.min(4, gradCoeff * dy)) * w;
                const fz = is3D ? Math.max(-4, Math.min(4, gradCoeff * dz)) * w : 0;

                xi += fx;
                yi += fy;
                if (is3D) zi += fz;

                posX[j] -= fx * 0.5;
                posY[j] -= fy * 0.5;
                if (is3D) posZ[j] -= fz * 0.5;
            }

            for (let s = 0; s < negSamples; s++) {
                const j = Math.floor(rng() * n);
                if (j === i) continue;

                const dx = xi - posX[j];
                const dy = yi - posY[j];
                const dz = is3D ? (zi - posZ[j]) : 0;
                const distSq = dx * dx + dy * dy + dz * dz + 0.05;

                const repCoeff = (2 * b) / ((0.05 + distSq) * (1 + a * Math.pow(distSq, b)));
                const fx = Math.max(-4, Math.min(4, repCoeff * dx)) * alpha;
                const fy = Math.max(-4, Math.min(4, repCoeff * dy)) * alpha;
                const fz = is3D ? Math.max(-4, Math.min(4, repCoeff * dz)) * alpha : 0;

                xi += fx;
                yi += fy;
                if (is3D) zi += fz;
            }

            posX[i] = xi;
            posY[i] = yi;
            if (is3D) posZ[i] = zi;
        }

        if (progressCallback && (epoch % epochStep === 0 || epoch === epochs - 1)) {
            progressCallback(45 + Math.round(((epoch + 1) / epochs) * 55), 100, 'LAYOUT', epoch + 1, epochs);
        }
    }

    const out = new Array(n);
    for (let i = 0; i < n; i++) {
        out[i] = { x: posX[i], y: posY[i], z: posZ[i] };
    }
    return out;
}

// Find near-duplicate clusters using 2-stage (projected prefilter + exact full-dim cosine) + Union-Find
function findDuplicateClusters(rawData, threshold = 0.94, progressCallback) {
    const n = rawData.length;
    if (n < 2) return [];

    const dim = rawData[0].length;
    const norms = new Array(n);
    for (let i = 0; i < n; i++) {
        norms[i] = normalizeFloat32(rawData[i]);
    }

    const usePrefilter = dim > 64;
    let projNorms = null;
    let pDim = dim;
    if (usePrefilter) {
        const proj = projectToCompactDim(norms, 64);
        projNorms = proj.samples;
        pDim = proj.dim;
    }
    const coarseThreshold = Math.max(0.5, threshold - 0.16);

    const parent = new Int32Array(n);
    for (let i = 0; i < n; i++) parent[i] = i;

    function find(x) {
        while (parent[x] !== x) {
            parent[x] = parent[parent[x]];
            x = parent[x];
        }
        return x;
    }

    function union(a, b) {
        const ra = find(a);
        const rb = find(b);
        if (ra !== rb) parent[rb] = ra;
    }

    const maxPairSim = new Float32Array(n);
    const step = Math.max(1, Math.floor(n / 40));

    for (let i = 0; i < n; i++) {
        const vi = norms[i];
        const pi = usePrefilter ? projNorms[i] : null;
        for (let j = i + 1; j < n; j++) {
            if (usePrefilter) {
                const pj = projNorms[j];
                let pDot = 0;
                for (let d = 0; d < pDim; d++) pDot += pi[d] * pj[d];
                if (pDot < coarseThreshold) continue;
            }

            const vj = norms[j];
            let dot = 0;
            for (let d = 0; d < dim; d++) dot += vi[d] * vj[d];
            if (dot >= threshold) {
                union(i, j);
                if (dot > maxPairSim[i]) maxPairSim[i] = dot;
                if (dot > maxPairSim[j]) maxPairSim[j] = dot;
            }
        }
        if (progressCallback && (i % step === 0 || i === n - 1)) {
            progressCallback(i + 1, n);
        }
    }

    const groups = new Map();
    for (let i = 0; i < n; i++) {
        const root = find(i);
        if (!groups.has(root)) groups.set(root, []);
        groups.get(root).push({ index: i, similarity: maxPairSim[i] });
    }

    const clusters = [];
    for (const members of groups.values()) {
        if (members.length > 1) {
            clusters.push(members);
        }
    }
    clusters.sort((a, b) => b.length - a.length);
    return clusters;
}

self.onmessage = function (e) {
    try {
        const { type, data } = e.data || {};

        if (type === 'train') {
            const { width, height, depth, vectors, iterations } = data;
            if (!vectors || vectors.length === 0 || !vectors[0] || vectors[0].length === 0) {
                self.postMessage({ type: 'complete', data: { positions: [] } });
                return;
            }

            const { samples, dim } = projectToCompactDim(vectors, 64);
            const som = new FastSOM(width, height, depth, dim, iterations);

            // Phase 1: SOM Training (0% -> 60%)
            som.train(samples, (current, total) => {
                const pct = Math.min(60, Math.round((current / Math.max(1, total)) * 60));
                self.postMessage({
                    type: 'progress',
                    data: { current: pct, total: 100, phase: 'TRAINING', done: current, totalItems: total }
                });
            });

            // Phase 2: Vector Mapping to BMU Grid (60% -> 100%)
            const positions = som.mapVectors(samples, (current, total) => {
                const pct = 60 + Math.min(40, Math.round((current / Math.max(1, total)) * 40));
                self.postMessage({
                    type: 'progress',
                    data: { current: pct, total: 100, phase: 'MAPPING', done: current, totalItems: total }
                });
            });

            self.postMessage({ type: 'complete', data: { positions } });
        } else if (type === 'umap') {
            const { vectors, is3D, nNeighbors = 12, epochs = 180 } = data;
            if (!vectors || vectors.length === 0 || !vectors[0]) {
                self.postMessage({ type: 'complete', data: { positions: [] } });
                return;
            }

            const positions = computeOrganicUMAP(vectors, Boolean(is3D), nNeighbors, epochs, (current, total, phase, done, totalItems) => {
                self.postMessage({
                    type: 'progress',
                    data: { current, total, phase: phase || 'UMAP', done, totalItems }
                });
            });
            self.postMessage({ type: 'complete', data: { positions } });
        } else if (type === 'duplicates') {
            const { vectors, threshold = 0.94 } = data;
            if (!vectors || vectors.length < 2) {
                self.postMessage({ type: 'duplicates-complete', data: { clusters: [] } });
                return;
            }

            const clusters = findDuplicateClusters(vectors, threshold, (current, total) => {
                self.postMessage({ type: 'duplicates-progress', data: { current, total } });
            });
            self.postMessage({ type: 'duplicates-complete', data: { clusters } });
        }
    } catch (err) {
        self.postMessage({
            type: 'error',
            data: { message: err && err.message ? err.message : String(err) }
        });
    }
};

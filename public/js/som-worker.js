// som-worker.js - Web Worker for FastSOM clustering, Organic UMAP-style projection, and Near-Duplicate detection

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

        for (let n = 0; n < this.size; n++) {
            const sample = samples[Math.floor(Math.random() * count)];
            const offset = n * dim;
            for (let k = 0; k < dim; k++) {
                weights[offset + k] = sample[k] + (Math.random() - 0.5) * 0.01;
            }
        }
    }

    findBMUIndex(input) {
        const dim = this.inputDim;
        const weights = this.weights;
        let bestIdx = 0;
        let bestDistSq = Infinity;

        for (let n = 0; n < this.size; n++) {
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

    train(rawData, progressCallback) {
        const dim = this.inputDim;
        const samples = rawData.map(v => (v instanceof Float32Array ? v : Float32Array.from(v)));
        this.initWeightsFromData(samples);

        const maxRadius = Math.max(this.width, this.height, this.depth) / 2;
        const safeRadius = Math.max(maxRadius, 1.05);
        const timeConstant = this.iterations / Math.log(safeRadius);
        const weights = this.weights;
        const w = this.width;
        const h = this.height;
        const d = this.depth;
        const wh = this.wh;

        const progressStep = Math.max(10, Math.floor(this.iterations / 50));

        for (let iter = 0; iter < this.iterations; iter++) {
            const input = samples[Math.floor(Math.random() * samples.length)];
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

    mapVectors(rawData) {
        const w = this.width;
        const h = this.height;
        const wh = this.wh;
        const positions = new Array(rawData.length);

        for (let i = 0; i < rawData.length; i++) {
            const vec = rawData[i] instanceof Float32Array ? rawData[i] : Float32Array.from(rawData[i]);
            const idx = this.findBMUIndex(vec);
            positions[i] = {
                x: idx % w,
                y: Math.floor(idx / w) % h,
                z: Math.floor(idx / wh)
            };
        }
        return positions;
    }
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

// Organic UMAP-style force-directed projection (k-NN attraction + negative sampling repulsion)
function computeOrganicUMAP(rawData, is3D, nNeighbors = 12, epochs = 180, progressCallback) {
    const n = rawData.length;
    if (n === 0) return [];
    if (n === 1) return [{ x: 0, y: 0, z: 0 }];

    const dim = rawData[0].length;
    const norms = new Array(n);
    for (let i = 0; i < n; i++) {
        norms[i] = normalizeFloat32(rawData[i]);
    }

    const k = Math.min(nNeighbors, n - 1);
    const knnIdx = new Int32Array(n * k);
    const knnSim = new Float32Array(n * k);

    // 1. Build k-NN graph
    for (let i = 0; i < n; i++) {
        const vi = norms[i];
        // Maintain top-k list
        const bestSims = new Float32Array(k).fill(-2);
        const bestIds = new Int32Array(k).fill(-1);

        for (let j = 0; j < n; j++) {
            if (i === j) continue;
            const vj = norms[j];
            let dot = 0;
            for (let d = 0; d < dim; d++) dot += vi[d] * vj[d];

            // Insert if better than current worst in top-k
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

        if (progressCallback && i % Math.max(1, Math.floor(n / 20)) === 0) {
            progressCallback(Math.round((i / n) * 40), 100);
        }
    }

    // 2. Initialize low-dimensional embedding
    const scaleInit = Math.sqrt(n) * 1.4;
    const posX = new Float32Array(n);
    const posY = new Float32Array(n);
    const posZ = new Float32Array(n);

    for (let i = 0; i < n; i++) {
        posX[i] = (Math.random() - 0.5) * scaleInit;
        posY[i] = (Math.random() - 0.5) * scaleInit;
        posZ[i] = is3D ? (Math.random() - 0.5) * scaleInit : 0;
    }

    // 3. Optimize layout via attractive k-NN edges + negative-sampled repulsion
    const negSamples = 6;
    const a = 1.6;
    const b = 0.9;
    const epochStep = Math.max(1, Math.floor(epochs / 30));

    for (let epoch = 0; epoch < epochs; epoch++) {
        const alpha = 0.85 * (1 - epoch / epochs);

        for (let i = 0; i < n; i++) {
            const base = i * k;
            let xi = posX[i], yi = posY[i], zi = posZ[i];

            // Attraction to k-nearest semantic neighbors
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

            // Repulsion from random negative samples
            for (let s = 0; s < negSamples; s++) {
                const j = Math.floor(Math.random() * n);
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

        if (progressCallback && epoch % epochStep === 0) {
            progressCallback(40 + Math.round((epoch / epochs) * 60), 100);
        }
    }

    if (progressCallback) progressCallback(100, 100);

    const out = new Array(n);
    for (let i = 0; i < n; i++) {
        out[i] = { x: posX[i], y: posY[i], z: posZ[i] };
    }
    return out;
}

// Find near-duplicate clusters using cosine similarity + Union-Find
function findDuplicateClusters(rawData, threshold = 0.94, progressCallback) {
    const n = rawData.length;
    if (n < 2) return [];

    const dim = rawData[0].length;
    const norms = new Array(n);
    for (let i = 0; i < n; i++) {
        norms[i] = normalizeFloat32(rawData[i]);
    }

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
        for (let j = i + 1; j < n; j++) {
            const vj = norms[j];
            let dot = 0;
            for (let d = 0; d < dim; d++) dot += vi[d] * vj[d];
            if (dot >= threshold) {
                union(i, j);
                if (dot > maxPairSim[i]) maxPairSim[i] = dot;
                if (dot > maxPairSim[j]) maxPairSim[j] = dot;
            }
        }
        if (progressCallback && i % step === 0) {
            progressCallback(i, n);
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
    const { type, data } = e.data;

    if (type === 'train') {
        const { width, height, depth, vectors, iterations } = data;
        if (!vectors || vectors.length === 0 || !vectors[0] || vectors[0].length === 0) {
            self.postMessage({ type: 'complete', data: { positions: [] } });
            return;
        }

        const inputDim = vectors[0].length;
        const som = new FastSOM(width, height, depth, inputDim, iterations);

        som.train(vectors, (current, total) => {
            self.postMessage({ type: 'progress', data: { current, total } });
        });

        const positions = som.mapVectors(vectors);
        self.postMessage({ type: 'complete', data: { positions } });
    } else if (type === 'umap') {
        const { vectors, is3D, nNeighbors = 12, epochs = 180 } = data;
        if (!vectors || vectors.length === 0 || !vectors[0]) {
            self.postMessage({ type: 'complete', data: { positions: [] } });
            return;
        }

        const positions = computeOrganicUMAP(vectors, Boolean(is3D), nNeighbors, epochs, (current, total) => {
            self.postMessage({ type: 'progress', data: { current, total } });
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
};

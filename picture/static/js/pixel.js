(() => {
    const board = document.getElementById("board");
    const paletteEl = document.getElementById("palette");
    const colorEl = document.getElementById("color");
    const sheetEl = document.getElementById("paletteSheet");
    const closeSheetEl = document.getElementById("closeSheet");
    const selectedLabelEl = document.getElementById("selectedLabel");
    const selectedHintEl = document.getElementById("selectedHint");

    const ctx = board.getContext("2d", { willReadFrequently: false });
    ctx.imageSmoothingEnabled = false;

    let config = null;
    let ws = null;
    let zoom = 2;
    let viewCenter = { x: 0, y: 0 };
    let selection = null;
    let activeSwatch = null;

    const chunkCache = new Map();
    const loadingChunks = new Set();
    const pendingByChunk = new Map();

    const pointers = new Map();
    let lastPanPoint = null;
    let lastPinchDist = null;
    let tapCandidate = null;

    async function fetchJson(url) {
        const res = await fetch(url, { credentials: "include" });
        if (!res.ok) {
            const text = await res.text();
            throw new Error(`HTTP ${res.status}: ${text.slice(0, 80)}`);
        }
        return res.json();
    }

    function clamp(val, min, max) {
        if (val < min) return min;
        if (val > max) return max;
        return val;
    }

    function hexToRgb(hex) {
        const v = hex.replace("#", "");
        if (v.length !== 6) return null;
        const num = parseInt(v, 16);
        return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
    }

    function setActiveSwatch(el) {
        if (activeSwatch) activeSwatch.classList.remove("active");
        activeSwatch = el;
        if (activeSwatch) activeSwatch.classList.add("active");
    }

    function resizeBoard() {
        board.width = Math.max(1, Math.floor(window.innerWidth));
        board.height = Math.max(1, Math.floor(window.innerHeight - 36));
    }

    function viewRect() {
        const viewW = board.width / zoom;
        const viewH = board.height / zoom;
        const minX = clamp(viewCenter.x - viewW / 2, 0, config.width - viewW);
        const minY = clamp(viewCenter.y - viewH / 2, 0, config.height - viewH);
        return { minX, minY, viewW, viewH };
    }

    function chunkKey(cx, cy) {
        return `${cx}:${cy}`;
    }

    async function loadConfig() {
        config = await fetchJson("/api/config");
        config.width = Number(config.width);
        config.height = Number(config.height);
        config.chunkSize = Number(config.chunkSize);
        if (!Number.isFinite(config.width) || !Number.isFinite(config.height) || !Number.isFinite(config.chunkSize)) {
            throw new Error("Invalid config payload");
        }
        viewCenter.x = config.width / 2;
        viewCenter.y = config.height / 2;
        resizeBoard();
        window.addEventListener("resize", () => {
            resizeBoard();
            render();
        });
    }

    async function loadChunk(cx, cy) {
        if (!Number.isFinite(cx) || !Number.isFinite(cy)) return;
        const key = chunkKey(cx, cy);
        if (chunkCache.has(key) || loadingChunks.has(key)) return;
        loadingChunks.add(key);
        try {
            const data = await fetchJson(`/api/chunk?cx=${cx}&cy=${cy}`);
            if (!data.ok) return;
            const bytes = Uint8Array.from(atob(data.data), (c) => c.charCodeAt(0));
            const chunkCanvas = document.createElement("canvas");
            chunkCanvas.width = data.width;
            chunkCanvas.height = data.height;
            const chunkCtx = chunkCanvas.getContext("2d", { willReadFrequently: false });
            const imageData = chunkCtx.createImageData(data.width, data.height);
            const dest = imageData.data;
            for (let i = 0; i < data.width * data.height; i++) {
                const src = i * 3;
                const dst = i * 4;
                dest[dst] = bytes[src];
                dest[dst + 1] = bytes[src + 1];
                dest[dst + 2] = bytes[src + 2];
                dest[dst + 3] = 255;
            }
            chunkCtx.putImageData(imageData, 0, 0);
            const chunk = { cx, cy, width: data.width, height: data.height, imageData, canvas: chunkCanvas, ctx: chunkCtx };
            chunkCache.set(key, chunk);
            applyPendingPixels(key, chunk);
            render();
        } finally {
            loadingChunks.delete(key);
        }
    }

    function queuePendingPixel(key, x, y, color) {
        const list = pendingByChunk.get(key) || [];
        list.push({ x, y, color });
        pendingByChunk.set(key, list);
    }

    function applyPendingPixels(key, chunk) {
        const list = pendingByChunk.get(key);
        if (!list || list.length === 0) return;
        pendingByChunk.delete(key);
        list.forEach((item) => {
            const localX = item.x - chunk.cx * config.chunkSize;
            const localY = item.y - chunk.cy * config.chunkSize;
            if (localX < 0 || localY < 0 || localX >= chunk.width || localY >= chunk.height) return;
            const rgb = hexToRgb(item.color);
            if (!rgb) return;
            const idx = (localY * chunk.width + localX) * 4;
            chunk.imageData.data[idx] = rgb[0];
            chunk.imageData.data[idx + 1] = rgb[1];
            chunk.imageData.data[idx + 2] = rgb[2];
            chunk.imageData.data[idx + 3] = 255;
        });
        chunk.ctx.putImageData(chunk.imageData, 0, 0);
    }

    function updateChunkPixel(x, y, color) {
        const cx = Math.floor(x / config.chunkSize);
        const cy = Math.floor(y / config.chunkSize);
        const key = chunkKey(cx, cy);
        const chunk = chunkCache.get(key);
        if (!chunk) {
            queuePendingPixel(key, x, y, color);
            loadChunk(cx, cy);
            return;
        }
        const localX = x - cx * config.chunkSize;
        const localY = y - cy * config.chunkSize;
        if (localX < 0 || localY < 0 || localX >= chunk.width || localY >= chunk.height) return;
        const rgb = hexToRgb(color);
        if (!rgb) return;
        const idx = (localY * chunk.width + localX) * 4;
        chunk.imageData.data[idx] = rgb[0];
        chunk.imageData.data[idx + 1] = rgb[1];
        chunk.imageData.data[idx + 2] = rgb[2];
        chunk.imageData.data[idx + 3] = 255;
        chunk.ctx.putImageData(chunk.imageData, 0, 0);
    }

    function render() {
        if (!config) return;
        ctx.clearRect(0, 0, board.width, board.height);
        const { minX, minY, viewW, viewH } = viewRect();

        const startCx = Math.floor(minX / config.chunkSize);
        const endCx = Math.floor((minX + viewW - 1) / config.chunkSize);
        const startCy = Math.floor(minY / config.chunkSize);
        const endCy = Math.floor((minY + viewH - 1) / config.chunkSize);

        for (let cy = startCy; cy <= endCy; cy++) {
            for (let cx = startCx; cx <= endCx; cx++) {
                loadChunk(cx, cy);
                const key = chunkKey(cx, cy);
                const chunk = chunkCache.get(key);
                if (!chunk) continue;

                const chunkX = cx * config.chunkSize;
                const chunkY = cy * config.chunkSize;

                const srcX = Math.max(minX, chunkX) - chunkX;
                const srcY = Math.max(minY, chunkY) - chunkY;
                const srcW = Math.min(chunkX + chunk.width, minX + viewW) - (chunkX + srcX);
                const srcH = Math.min(chunkY + chunk.height, minY + viewH) - (chunkY + srcY);
                if (srcW <= 0 || srcH <= 0) continue;

                const dstX = (chunkX + srcX - minX) * zoom;
                const dstY = (chunkY + srcY - minY) * zoom;
                const dstW = srcW * zoom;
                const dstH = srcH * zoom;

                ctx.drawImage(chunk.canvas, srcX, srcY, srcW, srcH, dstX, dstY, dstW, dstH);
            }
        }

        if (selection) {
            const { x, y } = selection;
            if (x >= minX && x < minX + viewW && y >= minY && y < minY + viewH) {
                const sx = (x - minX) * zoom;
                const sy = (y - minY) * zoom;
                ctx.strokeStyle = "#1f2a24";
                ctx.lineWidth = Math.max(1, Math.floor(zoom / 2));
                ctx.strokeRect(sx, sy, zoom, zoom);
            }
        }
    }

    function screenToCanvas(clientX, clientY) {
        const rect = board.getBoundingClientRect();
        const { minX, minY, viewW, viewH } = viewRect();
        const x = minX + ((clientX - rect.left) / rect.width) * viewW;
        const y = minY + ((clientY - rect.top) / rect.height) * viewH;
        return { x: Math.floor(x), y: Math.floor(y) };
    }

    function showPalette() {
        if (!selection) return;
        selectedLabelEl.textContent = `Selected: ${selection.x}, ${selection.y}`;
        selectedHintEl.textContent = "Tap a color to paint";
        sheetEl.classList.remove("hidden");
    }

    function hidePalette() {
        sheetEl.classList.add("hidden");
    }

    async function paintSelected(color) {
        if (!selection) return;
        const res = await fetch("/api/pixel", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({ x: selection.x, y: selection.y, color }),
        });
        const data = await res.json();
        if (data.ok) {
            updateChunkPixel(selection.x, selection.y, color);
            render();
            hidePalette();
            selection = null;
            return;
        }
        if (data.error === "no_credits") {
            selectedHintEl.textContent = "No pixels left. Wait for refill.";
            return;
        }
        selectedHintEl.textContent = "Failed to paint.";
    }

    function connectWs() {
        const wsUrl = `ws://${location.host}/ws`;
        ws = new WebSocket(wsUrl);
        ws.onmessage = (event) => {
            let msg = null;
            try {
                msg = JSON.parse(event.data);
            } catch {
                return;
            }
            if (msg.type === "pixel") {
                updateChunkPixel(msg.x, msg.y, msg.color);
                render();
            }
        };
    }

    function updateZoom(delta, centerX, centerY) {
        const nextZoom = clamp(zoom + delta, 1, 8);
        if (nextZoom === zoom) return;
        zoom = nextZoom;
        viewCenter.x = clamp(centerX, 0, config.width);
        viewCenter.y = clamp(centerY, 0, config.height);
        render();
    }

    board.addEventListener("wheel", (e) => {
        e.preventDefault();
        if (!config) return;
        const { minX, minY, viewW, viewH } = viewRect();
        const cursorX = minX + (e.offsetX / board.width) * viewW;
        const cursorY = minY + (e.offsetY / board.height) * viewH;
        const delta = e.deltaY < 0 ? 1 : -1;
        updateZoom(delta, cursorX, cursorY);
    }, { passive: false });

    board.addEventListener("pointerdown", (e) => {
        board.setPointerCapture(e.pointerId);
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        tapCandidate = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
        if (pointers.size === 1) {
            lastPanPoint = { x: e.clientX, y: e.clientY };
        } else if (pointers.size === 2) {
            tapCandidate = null;
            const pts = Array.from(pointers.values());
            lastPinchDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        }
    });

    board.addEventListener("pointermove", (e) => {
        if (!pointers.has(e.pointerId)) return;
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (tapCandidate && tapCandidate.id === e.pointerId) {
            const dx = e.clientX - tapCandidate.x;
            const dy = e.clientY - tapCandidate.y;
            if (Math.hypot(dx, dy) > 6) {
                tapCandidate.moved = true;
            }
        }
        if (pointers.size === 1 && lastPanPoint) {
            const dx = e.clientX - lastPanPoint.x;
            const dy = e.clientY - lastPanPoint.y;
            viewCenter.x = clamp(viewCenter.x - dx / zoom, 0, config.width);
            viewCenter.y = clamp(viewCenter.y - dy / zoom, 0, config.height);
            lastPanPoint = { x: e.clientX, y: e.clientY };
            render();
        } else if (pointers.size === 2 && lastPinchDist) {
            const pts = Array.from(pointers.values());
            const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
            const delta = dist > lastPinchDist ? 1 : -1;
            const midX = (pts[0].x + pts[1].x) / 2;
            const midY = (pts[0].y + pts[1].y) / 2;
            const { minX, minY, viewW, viewH } = viewRect();
            const centerX = minX + (midX / board.width) * viewW;
            const centerY = minY + (midY / board.height) * viewH;
            updateZoom(delta, centerX, centerY);
            lastPinchDist = dist;
        }
    });

    board.addEventListener("pointerup", (e) => {
        pointers.delete(e.pointerId);
        if (pointers.size === 0) {
            lastPanPoint = null;
            lastPinchDist = null;
        }

        if (!tapCandidate || tapCandidate.id !== e.pointerId || tapCandidate.moved || pointers.size > 0) {
            tapCandidate = null;
            return;
        }
        tapCandidate = null;
        const pos = screenToCanvas(e.clientX, e.clientY);
        selection = { x: clamp(pos.x, 0, config.width - 1), y: clamp(pos.y, 0, config.height - 1) };
        render();
        showPalette();
    });

    board.addEventListener("pointercancel", () => {
        pointers.clear();
        lastPanPoint = null;
        lastPinchDist = null;
    });

    paletteEl.addEventListener("click", (e) => {
        const target = e.target;
        if (!target || !target.dataset) return;
        const color = target.dataset.color;
        if (!color) return;
        colorEl.value = color;
        setActiveSwatch(target);
        paintSelected(color);
    });

    colorEl.addEventListener("input", () => {
        const value = colorEl.value.toUpperCase();
        const swatches = paletteEl.querySelectorAll(".swatch");
        let matched = null;
        swatches.forEach((swatch) => {
            if (swatch.dataset.color === value) matched = swatch;
        });
        setActiveSwatch(matched);
        paintSelected(value);
    });

    closeSheetEl.addEventListener("click", () => {
        hidePalette();
        selection = null;
        render();
    });

    async function start() {
        try {
            await loadConfig();
        } catch (err) {
            return;
        }
        const defaultSwatch = paletteEl.querySelector(".swatch.active");
        if (defaultSwatch) {
            setActiveSwatch(defaultSwatch);
            colorEl.value = defaultSwatch.dataset.color;
        }
        connectWs();
        render();
    }

    start();
})();

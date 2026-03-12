(() => {
    const canvas = document.getElementById("historyCanvas");
    const labelEl = document.getElementById("historyLabel");
    const rangeEl = document.getElementById("historyRange");
    const modeEl = document.getElementById("mode");
    const goLiveEl = document.getElementById("goLive");

    const ctx = canvas.getContext("2d", { willReadFrequently: false });
    ctx.imageSmoothingEnabled = false;

    let historyItems = [];
    let overviewSize = { width: 0, height: 0 };

    function drawOverview(bytes) {
        const { width, height } = overviewSize;
        if (!width || !height) return;
        canvas.width = width;
        canvas.height = height;
        const imageData = ctx.createImageData(width, height);
        const dest = imageData.data;
        for (let i = 0; i < width * height; i++) {
            const src = i * 3;
            const dst = i * 4;
            dest[dst] = bytes[src];
            dest[dst + 1] = bytes[src + 1];
            dest[dst + 2] = bytes[src + 2];
            dest[dst + 3] = 255;
        }
        ctx.putImageData(imageData, 0, 0);
    }

    async function loadOverview() {
        const res = await fetch("/api/overview", { credentials: "include" });
        const data = await res.json();
        if (!data.ok) return;
        overviewSize = { width: data.width, height: data.height };
        const bytes = Uint8Array.from(atob(data.canvas), (c) => c.charCodeAt(0));
        drawOverview(bytes);
        labelEl.textContent = "Live";
        modeEl.textContent = "Live";
    }

    async function loadHistoryList() {
        const res = await fetch("/api/history/list", { credentials: "include" });
        const data = await res.json();
        if (!data.ok) return;
        historyItems = data.items || [];
        if (historyItems.length === 0) {
            historyItems = [{ key: "", label: "No snapshots yet" }];
        }
        rangeEl.min = 0;
        rangeEl.max = String(Math.max(0, historyItems.length - 1));
        rangeEl.value = rangeEl.max;
        updateLabel();
    }

    function updateLabel() {
        const idx = Number(rangeEl.value || 0);
        const item = historyItems[idx];
        labelEl.textContent = item ? (item.label || item.key) : "--";
    }

    async function loadHistory(idx) {
        const item = historyItems[idx];
        if (!item || !item.key) return;
        const res = await fetch(`/api/history/${item.key}`, { credentials: "include" });
        const data = await res.json();
        if (!data.ok) return;
        const bytes = Uint8Array.from(atob(data.canvas), (c) => c.charCodeAt(0));
        drawOverview(bytes);
        labelEl.textContent = item.label || item.key;
        modeEl.textContent = "History";
    }

    rangeEl.addEventListener("input", async () => {
        updateLabel();
        const idx = Number(rangeEl.value || 0);
        if (idx >= historyItems.length - 1) {
            await loadOverview();
            return;
        }
        await loadHistory(idx);
    });

    goLiveEl.addEventListener("click", async () => {
        rangeEl.value = rangeEl.max;
        await loadOverview();
    });

    async function start() {
        await loadHistoryList();
        await loadOverview();
        setInterval(loadHistoryList, 60000);
    }

    start();
})();

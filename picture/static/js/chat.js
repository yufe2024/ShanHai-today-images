(() => {
    const statusEl = document.getElementById("status");
    const messagesEl = document.getElementById("messages");
    const userEl = document.getElementById("user");
    const textEl = document.getElementById("text");
    const sendEl = document.getElementById("send");
    const onlineEl = document.getElementById("online");

    const wsUrl = `ws://${location.host}/ws`;
    let ws;

    function setStatus(text) {
        statusEl.textContent = text;
    }

    function appendMessage(meta, text) {
        const wrap = document.createElement("div");
        wrap.className = "msg";
        const m = document.createElement("div");
        m.className = "meta";
        m.textContent = meta;
        const t = document.createElement("div");
        t.textContent = text;
        wrap.appendChild(m);
        wrap.appendChild(t);
        messagesEl.appendChild(wrap);
        messagesEl.scrollTop = messagesEl.scrollHeight;
    }

    function connect() {
        ws = new WebSocket(wsUrl);
        setStatus("connecting...");
        sendEl.disabled = true;

        ws.onopen = () => {
            setStatus("connected");
            sendEl.disabled = false;
        };

        ws.onclose = () => {
            setStatus("disconnected, retrying in 2s...");
            sendEl.disabled = true;
            setTimeout(connect, 2000);
        };

        ws.onerror = () => {
            setStatus("connection error");
        };

        ws.onmessage = (event) => {
            let data;
            try {
                data = JSON.parse(event.data);
            } catch {
                appendMessage("server", event.data);
                return;
            }
            if (data.type === "online") {
                onlineEl.textContent = String(data.count ?? 0);
                return;
            }
            const who = data.user || "anon";
            const text = data.text || "";
            appendMessage(who, text);
        };
    }

    function send() {
        const user = userEl.value.trim() || "guest";
        const text = textEl.value.trim();
        if (!text || !ws || ws.readyState !== WebSocket.OPEN) return;
        const payload = JSON.stringify({ type: "chat", user, text });
        ws.send(payload);
        textEl.value = "";
        textEl.focus();
    }

    sendEl.addEventListener("click", send);
    textEl.addEventListener("keydown", (e) => {
        if (e.key === "Enter") send();
    });

    connect();
})();

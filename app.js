"use strict";

/* ============ Custom confirm dialog ============ */
function showConfirm({ icon = "⚠", title, message, okText = "O'chirish", onOk }) {
    document.getElementById("confirmIcon").textContent = icon;
    document.getElementById("confirmTitle").textContent = title;
    document.getElementById("confirmMsg").textContent = message;
    document.getElementById("confirmOk").textContent = okText;

    const overlay = document.getElementById("confirmOverlay");
    overlay.classList.add("show");

    const ok = document.getElementById("confirmOk");
    const cancel = document.getElementById("confirmCancel");

    function close() {
        overlay.classList.remove("show");
        ok.removeEventListener("click", onYes);
        cancel.removeEventListener("click", onNo);
        overlay.removeEventListener("click", onBg);
    }
    function onYes() { close(); onOk(); }
    function onNo() { close(); }
    function onBg(e) { if (e.target === overlay) close(); }

    ok.addEventListener("click", onYes);
    cancel.addEventListener("click", onNo);
    overlay.addEventListener("click", onBg);
}

/* ============ State ============ */
const HOUR = 3600000,
    MIN = 60000;
const STORE_KEY = "ps_klub_state_v1";

let store = {
    clubName: "PS Klub",
    hourlyRate: 20000,
    currency: "so'm",
    dailyRevenue: 0,
    revenueDate: today(),
    stations: [],
};

function today() {
    return new Date().toISOString().slice(0, 10);
}
function uid() {
    return (
        Date.now().toString(36) +
        Math.random().toString(36).slice(2, 6)
    );
}

function newStation(name) {
    return {
        id: uid(),
        name: name || "PS",
        status: "idle", // idle | running | paused | expired
        mode: "timed", // timed | open
        sessionStart: 0, // ms timestamp when current session began (for revenue start)
        lastResume: 0, // ms timestamp of last resume
        accumActive: 0, // ms of active play accumulated before current resume
        limitMs: 0, // for timed mode: total allowed ms
        alarmed: false,
    };
}

/* ============ Persistence ============ */
function save() {
    try {
        localStorage.setItem(STORE_KEY, JSON.stringify(store));
    } catch (e) {}
}
function load() {
    try {
        const raw = localStorage.getItem(STORE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            store = Object.assign(store, parsed);
        }
    } catch (e) {}
    // reset daily revenue on a new day
    if (store.revenueDate !== today()) {
        store.revenueDate = today();
        store.dailyRevenue = 0;
    }
    if (!store.stations || store.stations.length === 0) {
        store.stations = [1, 2, 3, 4].map((n) =>
            newStation("PS-" + n)
        );
    }
}

/* ============ Time helpers ============ */
function activeMs(st) {
    let a = st.accumActive;
    if (st.status === "running") a += Date.now() - st.lastResume;
    return a;
}
function remainingMs(st) {
    if (st.mode !== "timed") return 0;
    return st.limitMs - activeMs(st);
}
function costOf(st) {
    const ms =
        st.mode === "timed"
            ? Math.min(activeMs(st), st.limitMs)
            : activeMs(st);
    return (ms / HOUR) * store.hourlyRate;
}
function fmtMoney(v) {
    return (
        Math.round(v).toLocaleString("ru-RU") + " " + store.currency
    );
}
function fmtClock(ms) {
    if (ms < 0) ms = 0;
    const total = Math.floor(ms / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return h > 0
        ? `${h}:${pad(m)}:${pad(s)}`
        : `${pad(m)}:${pad(s)}`;
}

/* ============ Actions ============ */
function startTimed(st, ms) {
    st.mode = "timed";
    st.limitMs = ms;
    st.sessionStart = Date.now();
    st.lastResume = Date.now();
    st.accumActive = 0;
    st.status = "running";
    st.alarmed = false;
    save();
    render();
}
function startOpen(st) {
    st.mode = "open";
    st.limitMs = 0;
    st.sessionStart = Date.now();
    st.lastResume = Date.now();
    st.accumActive = 0;
    st.status = "running";
    st.alarmed = false;
    save();
    render();
}
function pause(st) {
    if (st.status !== "running") return;
    st.accumActive += Date.now() - st.lastResume;
    st.status = "paused";
    save();
    render();
}
function resume(st) {
    if (st.status !== "paused") return;
    st.lastResume = Date.now();
    st.status = "running";
    save();
    render();
}
function addTime(st, ms) {
    // extend allowance; revive an expired station
    if (st.mode !== "timed") return;
    st.limitMs += ms;
    if (st.status === "expired") {
        st.status = "running";
        st.lastResume = Date.now();
        st.alarmed = false;
        stopAlarmIfNoneExpired();
    }
    save();
    render();
}
function stop(st) {
    // bank revenue, reset to idle
    if (st.status !== "idle") {
        store.dailyRevenue += costOf(st);
    }
    const name = st.name;
    Object.assign(st, newStation(name), { id: st.id, name });
    stopAlarmIfNoneExpired();
    save();
    render();
}
function acknowledge(st) {
    st.alarmed = false;
    stopAlarmIfNoneExpired();
    render();
}
function addStation() {
    store.stations.push(
        newStation("PS-" + (store.stations.length + 1))
    );
    save();
    render();
}
function removeStation(st) {
    showConfirm({
        icon: st.status !== "idle" ? "⚠" : "🗑",
        title: "PlayStation o'chirish",
        message:
            st.status !== "idle"
                ? `${st.name} hozir ishlatilmoqda. Haqiqatan ham o'chirmoqchimisiz?`
                : `${st.name} ni o'chirmoqchimisiz?`,
        okText: "O'chirish",
        onOk: () => {
            store.stations = store.stations.filter((s) => s.id !== st.id);
            save();
            render();
        },
    });
}
function renameStation(st, name) {
    st.name = name.trim() || st.name;
    save();
}

/* ============ Alarm (Web Audio — offline) ============ */
let audioCtx = null,
    alarmTimer = null;
function beep(freq, dur) {
    try {
        if (!audioCtx)
            audioCtx = new (window.AudioContext ||
                window.webkitAudioContext)();
        if (audioCtx.state === "suspended") audioCtx.resume();
        const o = audioCtx.createOscillator(),
            g = audioCtx.createGain();
        o.type = "square";
        o.frequency.value = freq;
        g.gain.value = 0.12;
        o.connect(g);
        g.connect(audioCtx.destination);
        o.start();
        g.gain.setValueAtTime(0.12, audioCtx.currentTime);
        g.gain.exponentialRampToValueAtTime(
            0.0001,
            audioCtx.currentTime + dur
        );
        o.stop(audioCtx.currentTime + dur);
    } catch (e) {}
}
function startAlarm() {
    if (alarmTimer) return;
    const ring = () => {
        beep(880, 0.18);
        setTimeout(() => beep(660, 0.18), 220);
    };
    ring();
    alarmTimer = setInterval(ring, 1400);
}
function stopAlarm() {
    if (alarmTimer) {
        clearInterval(alarmTimer);
        alarmTimer = null;
    }
}
function stopAlarmIfNoneExpired() {
    const any = store.stations.some(
        (s) => s.status === "expired" && s.alarmed
    );
    if (!any) stopAlarm();
}

/* ============ Render ============ */
const grid = document.getElementById("grid");
function render() {
    // recompute statuses for timed stations
    store.stations.forEach((st) => {
        if (
            st.status === "running" &&
            st.mode === "timed" &&
            remainingMs(st) <= 0
        ) {
            st.accumActive = st.limitMs; // freeze at the limit
            st.status = "expired";
            st.alarmed = true;
        }
    });
    if (
        store.stations.some(
            (s) => s.status === "expired" && s.alarmed
        )
    )
        startAlarm();

    grid.innerHTML = "";
    store.stations.forEach((st) => grid.appendChild(cardEl(st)));

    const addBtn = document.createElement("div");
    addBtn.className = "add-card";
    addBtn.innerHTML =
        '<div class="plus">+</div><div>PlayStation qo\'shish</div>';
    addBtn.onclick = addStation;
    grid.appendChild(addBtn);

    // header stats
    document.getElementById("activeCount").textContent =
        store.stations.filter(
            (s) =>
                s.status === "running" ||
                s.status === "paused" ||
                s.status === "expired"
        ).length;
    document.getElementById("dailyTotal").textContent = fmtMoney(
        store.dailyRevenue
    );
    let live = 0;
    store.stations.forEach((s) => {
        if (s.status !== "idle") live += costOf(s);
    });
    document.getElementById("liveTotal").textContent =
        fmtMoney(live);
    document.getElementById("clubName").childNodes[0].textContent =
        store.clubName;
}

function cardEl(st) {
    const rem = remainingMs(st);
    const warning =
        st.status === "running" &&
        st.mode === "timed" &&
        rem <= 2 * MIN;
    let cls = st.status;
    if (warning) cls = "warning";

    const card = document.createElement("div");
    card.className = "card " + cls;

    // remove button
    const rm = document.createElement("button");
    rm.className = "remove-x";
    rm.textContent = "✕";
    rm.title = "O'chirish";
    rm.onclick = () => removeStation(st);
    card.appendChild(rm);

    // accent bar
    const accent = document.createElement("div");
    accent.className = "accent";
    card.appendChild(accent);

    // top: name + badge
    const top = document.createElement("div");
    top.className = "card-top";
    const nameIn = document.createElement("input");
    nameIn.className = "st-name";
    nameIn.value = st.name;
    nameIn.onchange = () => renameStation(st, nameIn.value);
    const badge = document.createElement("span");
    const bMap = {
        idle: ["badge", "Bo'sh"],
        running: ["badge running", "O'ynalmoqda"],
        paused: ["badge paused", "To'xtatilgan"],
        expired: ["badge expired", "Vaqt tugadi"],
    };
    const bInfo = warning
        ? ["badge warning", "Tugayapti"]
        : bMap[st.status];
    badge.className = bInfo[0];
    badge.textContent = bInfo[1];
    top.appendChild(nameIn);
    top.appendChild(badge);
    card.appendChild(top);

    // timer
    const timer = document.createElement("div");
    timer.className = "timer " + (warning ? "warning" : st.status);
    const big = document.createElement("div");
    big.className = "big mono";
    const sub = document.createElement("div");
    sub.className = "sub";

    if (st.status === "idle") {
        big.textContent = "--:--";
        sub.textContent = "Vaqtni tanlang";
    } else if (st.mode === "timed") {
        big.textContent = fmtClock(
            st.status === "expired" ? 0 : rem
        );
        sub.innerHTML =
            st.status === "expired"
                ? `Hisob: <span class="cost">${fmtMoney(
                      costOf(st)
                  )}</span>`
                : `Qolgan vaqt · <span class="cost">${fmtMoney(
                      costOf(st)
                  )}</span>`;
    } else {
        // open
        big.textContent = fmtClock(activeMs(st));
        sub.innerHTML = `Ochiq sessiya · <span class="cost">${fmtMoney(
            costOf(st)
        )}</span>`;
    }
    timer.appendChild(big);
    timer.appendChild(sub);
    card.appendChild(timer);

    // body controls
    if (st.status === "idle") {
        const presets = document.createElement("div");
        presets.className = "presets";
        [
            ["30 daq", 30 * MIN],
            ["1 soat", HOUR],
            ["1.5 s", 1.5 * HOUR],
            ["2 soat", 2 * HOUR],
        ].forEach(([lbl, ms]) => {
            const b = document.createElement("button");
            b.className = "preset";
            b.textContent = lbl;
            b.onclick = () => startTimed(st, ms);
            presets.appendChild(b);
        });
        const custom = document.createElement("button");
        custom.className = "preset";
        custom.style.gridColumn = "1/-1";
        custom.textContent = "Boshqa vaqt…";
        custom.onclick = () => {
            const v = prompt("Necha daqiqa?", "45");
            const m = parseInt(v, 10);
            if (m > 0) startTimed(st, m * MIN);
        };
        const open = document.createElement("button");
        open.className = "preset open-mode";
        open.textContent = "▶ Ochiq sessiya (vaqt yuqoriga)";
        open.onclick = () => startOpen(st);
        presets.appendChild(custom);
        presets.appendChild(open);
        card.appendChild(presets);
    } else {
        const controls = document.createElement("div");
        controls.className = "controls";

        if (st.status === "expired") {
            const ack = document.createElement("button");
            ack.className = "btn btn-ack";
            ack.textContent = "Signalni o'chirish";
            ack.onclick = () => acknowledge(st);
            controls.appendChild(ack);
        } else if (st.status === "running") {
            const p = document.createElement("button");
            p.className = "btn btn-ghost";
            p.textContent = "⏸ Pauza";
            p.onclick = () => pause(st);
            controls.appendChild(p);
        } else if (st.status === "paused") {
            const r = document.createElement("button");
            r.className = "btn btn-primary";
            r.textContent = "▶ Davom etish";
            r.onclick = () => resume(st);
            controls.appendChild(r);
        }
        const s = document.createElement("button");
        s.className = "btn btn-stop";
        s.textContent = "⏹ To'xtatish";
        s.onclick = () => stop(st);
        controls.appendChild(s);
        card.appendChild(controls);

        if (st.mode === "timed") {
            const add = document.createElement("div");
            add.className = "addtime";
            [
                ["+15 daq", 15 * MIN],
                ["+30 daq", 30 * MIN],
                ["+1 soat", HOUR],
            ].forEach(([lbl, ms]) => {
                const b = document.createElement("button");
                b.className = "btn btn-ghost";
                b.textContent = lbl;
                b.onclick = () => addTime(st, ms);
                add.appendChild(b);
            });
            card.appendChild(add);
        }
    }
    return card;
}

/* ============ Flash effect for expired cards ============ */
let flashOn = false;
setInterval(() => {
    flashOn = !flashOn;
    document.querySelectorAll(".card.expired").forEach((c) => {
        c.classList.toggle("flash", flashOn);
    });
}, 600);

/* ============ Tick ============ */
setInterval(() => {
    render();
}, 500);
// lightweight save every 5s so timestamps survive a refresh
setInterval(save, 5000);
window.addEventListener("beforeunload", save);

/* ============ Settings ============ */
const overlay = document.getElementById("overlay");
document.getElementById("settingsBtn").onclick = () => {
    document.getElementById("setName").value = store.clubName;
    document.getElementById("setRate").value = store.hourlyRate;
    document.getElementById("setCur").value = store.currency;
    document.getElementById("curLabel").textContent =
        store.currency;
    overlay.classList.add("show");
};
document.getElementById("closeSettings").onclick = () =>
    overlay.classList.remove("show");
overlay.onclick = (e) => {
    if (e.target === overlay) overlay.classList.remove("show");
};
document.getElementById("saveSettings").onclick = () => {
    store.clubName =
        document.getElementById("setName").value.trim() ||
        "PS Klub";
    const r = parseFloat(document.getElementById("setRate").value);
    store.hourlyRate = isNaN(r) ? store.hourlyRate : r;
    store.currency =
        document.getElementById("setCur").value.trim() || "so'm";
    document.title = store.clubName + " — Vaqt boshqaruvi";
    overlay.classList.remove("show");
    save();
    render();
};
document.getElementById("resetDay").onclick = () => {
    showConfirm({
        icon: "💸",
        title: "Tushumni nollashtirish",
        message: "Bugungi tushum nolga tushirilsinmi? Bu amalni qaytarib bo'lmaydi.",
        okText: "Nollashtirish",
        onOk: () => {
            store.dailyRevenue = 0;
            save();
            render();
            overlay.classList.remove("show");
        },
    });
};

/* ============ Logout ============ */
document.getElementById("logoutBtn").onclick = () => {
    showConfirm({
        icon: "⏻",
        title: "Chiqish",
        message: "Haqiqatan ham chiqmoqchimisiz?",
        okText: "Chiqish",
        onOk: () => {
            sessionStorage.removeItem("ps_auth");
            window.location.href = "login.html";
        },
    });
};

/* ============ Init ============ */
load();
document.title = store.clubName + " — Vaqt boshqaruvi";
render();

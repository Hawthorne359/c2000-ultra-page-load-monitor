const LUCI_AI_URL = "http://10.10.10.1/cgi-bin/luci/admin/services/c2000_ultra_ai";

function fmtMs(v) {
  if (v == null || Number.isNaN(v)) return "—";
  if (v < 1000) return Math.round(v) + " ms";
  return (v / 1000).toFixed(2) + " s";
}
function fmtTime(ts) {
  try { return new Date(ts).toLocaleTimeString("zh-CN", { hour12: false }); }
  catch { return ""; }
}
function fmtClock(iso) {
  if (!iso || typeof iso !== "string") return "";
  const m = iso.match(/(\d{2}:\d{2}:\d{2})/);
  return m ? m[1] : iso;
}
function esc(s) {
  return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function isLocalHost(h) {
  const host = String(h || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  return !host || host === "10.10.10.1" || host === "localhost" || host === "127.0.0.1" ||
    host.startsWith("10.10.10.") || host.startsWith("192.168.") || host.startsWith("127.") ||
    host.endsWith(".local") || host.endsWith(".lan");
}
function parseHttpUrl(u) {
  try {
    const url = new URL(u);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return { host: url.hostname, url: url.href };
  } catch { return null; }
}
function sendMsgWithTimeout(msg, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; resolve({ __timeout: true }); } }, timeoutMs);
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (chrome.runtime.lastError) { resolve({ __error: chrome.runtime.lastError.message || "runtime_error" }); return; }
        resolve(res || null);
      });
    } catch (e) {
      if (!done) { done = true; clearTimeout(timer); resolve({ __error: String(e) }); }
    }
  });
}
function setBadge(online, text) {
  const el = document.getElementById("routerBadge");
  if (!el) return;
  el.innerHTML = `<span class="dot ${online ? "on" : ""}"></span>${esc(text)}`;
}
function renderList(items) {
  const ul = document.getElementById("list");
  if (!ul) return;
  if (!items || !items.length) {
    ul.innerHTML = `<div class="empty">还没有页面记录，打开任意网页后会自动监测</div>`;
    return;
  }
  ul.innerHTML = items.slice(0, 15).map((r) => {
    const cls = (!r.ok || r.level === "anomaly") ? "bad" : (r.level === "watch" ? "watch" : "");
    const tagCls = cls || "ok";
    const tagTxt = !r.ok ? "加载失败" : (r.level === "anomaly" ? "偏慢已上报" : (r.level === "watch" ? "略慢" : "正常"));
    return `<li class="${cls}">
      <div class="row"><span class="host">${esc(r.host)}</span><span class="ms">${r.ok ? fmtMs(r.loadMs) : "失败"}</span></div>
      <div class="sub"><span>${fmtTime(r.ts)} · TTFB ${fmtMs(r.ttfbMs)}</span><span class="tag ${tagCls}">${tagTxt}</span></div>
    </li>`;
  }).join("");
}
function renderTicketBox(ticket, prefixLabel) {
  const box = document.getElementById("ticketBox");
  if (!box) return;
  if (!ticket) { box.className = "ticket-box"; box.innerHTML = ""; return; }
  const st = ticket.status || "queued";
  const boxCls = st === "done" ? "done" : (st === "ignored" ? "" : "proc");
  const pillCls = st === "done" ? "done" : (st === "processing" ? "proc" : "warn");
  let pillTxt = st === "done" ? "已完成" : (st === "processing" ? "AI 正在处理中…" : "排队等待中");
  if (st === "done" && ticket.duration_ms != null) {
    pillTxt += " · " + (ticket.duration_ms / 1000).toFixed(1) + "s";
  }
  const repClock = fmtClock(ticket.reported_iso);
  const timeRight = (prefixLabel ? (prefixLabel + " · ") : "") + (repClock ? ("上报于 " + repClock) : "");
  let nodeHtml = "";
  if (ticket.from_node && ticket.to_node && ticket.from_node !== ticket.to_node) {
    const bms = ticket.before_ms != null ? `(${Math.round(ticket.before_ms)}ms)` : "";
    const ams = ticket.after_ms != null ? `(${Math.round(ticket.after_ms)}ms)` : "";
    nodeHtml = `<div class="ticket-node">${esc(ticket.group || "")}：${esc(ticket.from_node)}${bms} → ${esc(ticket.to_node)}${ams}</div>`;
  } else if (ticket.from_node && st === "done") {
    const cms = ticket.before_ms != null ? ` (${Math.round(ticket.before_ms)}ms)` : "";
    nodeHtml = `<div class="ticket-node">${esc(ticket.group || "")}：保持 ${esc(ticket.from_node)}${cms}</div>`;
  }
  box.className = "ticket-box show " + boxCls;
  box.innerHTML = `
    <div class="ticket-top">
      <span class="pill ${pillCls}">${esc(pillTxt)}</span>
      <span class="ticket-time">${esc(timeRight)}</span>
    </div>
    ${nodeHtml}
    <div class="ticket-desc">${esc(ticket.action_summary || "已唤醒路由器 AI，正在实时测速对比候选节点…")}</div>
    <div class="ticket-foot"><a href="${LUCI_AI_URL}" target="_blank">查看完整记录 →</a></div>
  `;
}

let activeTabId = null;
let activeHost = "";
let activeUrl = "";
let pollTimer = null;

async function captureTabTiming(tabId) {
  if (!tabId || !chrome.scripting) return {};
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const nav = performance.getEntriesByType("navigation")[0];
        if (!nav) return {};
        const ttfbMs = nav.responseStart > 0 ? Math.round(nav.responseStart - nav.requestStart) : null;
        const loadMs = nav.loadEventEnd > 0 ? Math.round(nav.loadEventEnd - nav.startTime) : null;
        const domInteractiveMs = nav.domInteractive > 0 ? Math.round(nav.domInteractive - nav.startTime) : null;
        return { ttfbMs, loadMs, domInteractiveMs };
      }
    });
    return (res && res[0] && res[0].result) || {};
  } catch { return {}; }
}

async function detectActiveTab() {
  const hostEl = document.getElementById("curHost");
  const btn = document.getElementById("btnSlow");
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    activeTabId = tab ? tab.id : null;
    const parsed = tab && tab.url ? parseHttpUrl(tab.url) : null;
    if (!parsed) {
      if (hostEl) hostEl.textContent = "当前标签页不是普通网页";
      if (btn) btn.disabled = true;
      return;
    }
    activeHost = parsed.host;
    activeUrl = parsed.url;
    if (hostEl) hostEl.textContent = activeHost;
    if (isLocalHost(activeHost)) {
      if (btn) { btn.disabled = true; btn.textContent = "本地管理页无需外网排查"; }
    } else {
      if (btn) btn.disabled = false;
    }
  } catch {
    if (hostEl) hostEl.textContent = "无法读取当前标签页";
    if (btn) btn.disabled = true;
  }
}

async function loadRecentBanner() {
  const res = await sendMsgWithTimeout({ type: "getRecentTickets", limit: 5 }, 3500);
  if (!res || !res.ok || !Array.isArray(res.items) || !res.items.length) return;
  const nowSec = Math.floor(Date.now() / 1000);
  let pick = res.items.find((t) => activeHost && t.host === activeHost && (nowSec - (t.reported_at || 0)) <= 7200);
  if (!pick) {
    pick = res.items.find((t) => (nowSec - (t.reported_at || 0)) <= 1800);
  }
  if (pick) {
    renderTicketBox(pick, "最近上报 " + (pick.host || ""));
  }
}

function startPollingTicket(ticketId, initialTicket) {
  if (pollTimer) clearInterval(pollTimer);
  renderTicketBox(initialTicket, "本次上报");
  let attempts = 0;
  const maxAttempts = 40;
  pollTimer = setInterval(async () => {
    attempts++;
    const r = await sendMsgWithTimeout({ type: "getTicketStatus", ticket_id: ticketId }, 3000);
    if (r && r.ok && r.ticket) {
      renderTicketBox(r.ticket, "本次上报");
      if (r.ticket.status === "done" || r.ticket.status === "ignored") {
        clearInterval(pollTimer);
        pollTimer = null;
        const btn = document.getElementById("btnSlow");
        if (btn) { btn.disabled = false; btn.textContent = "我觉得慢 · 立即上报 AI 排查"; }
        return;
      }
    }
    if (attempts >= maxAttempts) {
      clearInterval(pollTimer);
      pollTimer = null;
      const btn = document.getElementById("btnSlow");
      if (btn) { btn.disabled = false; btn.textContent = "我觉得慢 · 立即上报 AI 排查"; }
    }
  }, 1200);
}

async function loadStateAndPing() {
  try {
    const local = await chrome.storage.local.get(["recent", "settings", "routerState"]);
    const toggle = document.getElementById("autoToggle");
    if (toggle) toggle.checked = (local.settings?.autoUpload !== false);
    renderList(local.recent || []);
    if (local.routerState && typeof local.routerState.online === "boolean") {
      setBadge(local.routerState.online, local.routerState.online ? "路由器在线" : "路由器离线");
    }
  } catch {}
  const ping = await sendMsgWithTimeout({ type: "pingRouter" }, 3000);
  if (ping && !ping.__timeout && !ping.__error) {
    setBadge(!!ping.online, ping.online ? "路由器在线" : "路由器离线");
    if (ping.online) loadRecentBanner();
  }
}

function initPopup() {
  detectActiveTab().then(() => loadStateAndPing());

  const btnSlow = document.getElementById("btnSlow");
  if (btnSlow) {
    btnSlow.addEventListener("click", async () => {
      const fb = document.getElementById("feedback");
      if (!activeHost) return;
      btnSlow.disabled = true;
      btnSlow.textContent = "正在上报并唤醒 AI 排查…";
      if (fb) { fb.className = "feedback"; fb.textContent = ""; }
      const timing = await captureTabTiming(activeTabId);
      const res = await sendMsgWithTimeout({
        type: "manualReportSlow", host: activeHost, url: activeUrl,
        ttfbMs: timing.ttfbMs ?? null, loadMs: timing.loadMs ?? null, domInteractiveMs: timing.domInteractiveMs ?? null
      }, 6000);
      if (!res || res.__timeout || res.__error || !res.ok) {
        btnSlow.disabled = false;
        btnSlow.textContent = "我觉得慢 · 立即上报 AI 排查";
        if (fb) {
          fb.className = "feedback err";
          fb.textContent = "上报失败：" + ((res && (res.error || res.__error || (res.__timeout ? "请求超时" : ""))) || "未收到响应");
        }
        return;
      }
      setBadge(true, "路由器在线");
      btnSlow.textContent = "AI 正在实时测速排查中…";
      if (res.ticket_id) {
        startPollingTicket(res.ticket_id, {
          ticket_id: res.ticket_id,
          host: res.host || activeHost,
          group: res.group || "Proxies",
          status: "processing",
          reported_iso: res.reported_iso || "",
          action_summary: "已收到上报，正在唤醒路由器 AI 实时测速对比候选节点…"
        });
      } else {
        btnSlow.disabled = false;
        btnSlow.textContent = "我觉得慢 · 立即上报 AI 排查";
      }
    });
  }

  const autoToggle = document.getElementById("autoToggle");
  if (autoToggle) {
    autoToggle.addEventListener("change", async (e) => {
      const enabled = !!e.target.checked;
      try {
        const d = await chrome.storage.local.get("settings");
        await chrome.storage.local.set({ settings: { ...(d.settings || {}), autoUpload: enabled } });
      } catch {}
      sendMsgWithTimeout({ type: "setAutoUpload", enabled }, 2000);
    });
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initPopup);
} else {
  initPopup();
}


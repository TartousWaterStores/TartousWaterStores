"use strict";
const API = "https://script.google.com/macros/s/AKfycbwcXQsPcDyOr-94Tw7HWGsnWinoT23Gv2-YJRY7-7xGVyZMpcH-_5WmTAoeoVb2M2AQPg/exec";
const PAGE = 50, IDLE_MS = 15 * 60 * 1000, PENDING_KEY = "wms_pending_ops";
const $ = id => document.getElementById(id);
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const debounce = (fn, ms = 150) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

function newUuid() {
  return (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : (Date.now() + "_" + Math.random().toString(36).slice(2) + "_" + Math.random().toString(36).slice(2));
}
function getClientId() {
  let cid = localStorage.getItem("wms_cid");
  if (!cid) { cid = newUuid(); localStorage.setItem("wms_cid", cid); }
  return cid;
}

/* ========== قائمة الانتظار المحلية (Offline Resilience) ========== */
function readPendingOps() {
  try { return JSON.parse(localStorage.getItem(PENDING_KEY) || "[]"); } catch (e) { return []; }
}
function writePendingOps(list) {
  try { localStorage.setItem(PENDING_KEY, JSON.stringify(list)); } catch (e) {}
  renderPendingBanner();
}
function enqueuePendingOp(item) {
  const list = readPendingOps();
  if (!list.some(x => x.clientUuid === item.clientUuid)) {
    list.push(item);
    writePendingOps(list);
  }
}
function removePendingOp(clientUuid) {
  const list = readPendingOps().filter(x => x.clientUuid !== clientUuid);
  writePendingOps(list);
}
function renderPendingBanner() {
  const box = $("pendingBanner");
  if (!box) return;
  const list = readPendingOps();
  if (!list.length) { box.hidden = true; return; }
  box.hidden = false;
  $("pendingCount").textContent = list.length;
}

const S = {
  token: sessionStorage.getItem("wms_t") || "", user: null,
  whs: [], currentWh: "",
  master: { cats: [], items: [], docs: [], ents: [] },
  data: { items: [], ops: [], truncated: false },
  users: [], editLog: [], backups: [], autoBackup: false,
  pg: {},
  sort: { movs: { col: 0, dir: -1 }, reports: { col: 0, dir: -1 }, avail: { col: 0, dir: 1 }, unavail: { col: 0, dir: 1 }, items: { col: 0, dir: 1 }, cats: { col: 0, dir: 1 }, docs: { col: 0, dir: 1 }, ents: { col: 0, dir: 1 } },
  filters: {
    movs: { type: "", status: "", item: "", doc: "", entity: "", user: "", dateFrom: "", dateTo: "", q: "" },
    reports: { type: "", status: "", item: "", doc: "", entity: "", user: "", dateFrom: "", dateTo: "", q: "" }
  },
  currentNav: "movs"
};

const TITLES = {
  cats: "التصنيفات", items: "المواد", docs: "المستندات", ents: "الجهات", whs: "المستودعات",
  movs: "جدول الحركات", roll: "تدوير الرصيد",
  reports: "تقرير الحركات", avail: "تقرير المواد المتوفرة", unavail: "تقرير المواد غير المتوفرة", log: "سجل العمليات",
  users: "المستخدمون", backup: "النسخ الاحتياطي"
};
const MAIN_GROUPS = {
  master: ["cats", "items", "docs", "ents", "whs"],
  ops: ["movs", "roll"],
  reports: ["reports", "avail", "unavail", "log"],
  settings: ["users", "backup"]
};
const ADMIN_NAV = ["roll", "users", "log", "whs", "backup"];
const NO_WH_PICKER = ["cats", "docs", "ents", "whs", "users", "backup"];

let idleT, toastT, pend = 0, syncing = false;

/* ========== اتصال ========== */
function busy(on) { pend = Math.max(0, pend + (on ? 1 : -1)); $("bar").hidden = pend <= 0; }
async function call(action, data) {
  busy(true);
  try {
    const r = await fetch(API, { method: "POST", credentials: "omit", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify(Object.assign({}, data, { action, token: S.token })) });
    const j = await r.json();
    if (j.code === "AUTH" && S.user) { doLogout(false); $("loginErr").textContent = j.message; }
    return j;
  } catch (e) {
    return { ok: false, networkError: true, message: "تعذّر الاتصال بالخادم." };
  }
  finally { busy(false); }
}

function toast(m, ok) { const t = $("toast"); t.textContent = m; t.className = "show " + (ok ? "ok" : "err"); clearTimeout(toastT); toastT = setTimeout(() => t.className = "", 4000); }
function confirm_(msg, title) {
  return new Promise(res => {
    $("cfTitle").textContent = title || "تأكيد";
    $("cfMsg").textContent = msg;
    $("confirmOverlay").hidden = false;
    const ok = () => { $("confirmOverlay").hidden = true; cleanup(); res(true); };
    const cancel = () => { $("confirmOverlay").hidden = true; cleanup(); res(false); };
    const cleanup = () => { $("cfOk").removeEventListener("click", ok); $("cfCancel").removeEventListener("click", cancel); };
    $("cfOk").addEventListener("click", ok);
    $("cfCancel").addEventListener("click", cancel);
  });
}

/* ========== تحديث الحالة محلياً من الاستجابة الخفيفة ========== */
function applyEntityDelta(entName, moveType, qtyDelta) {
  if (!entName || !qtyDelta) return;
  const e = S.master.ents.find(x => x[1] === entName);
  if (!e) return;
  if (moveType === "إدخال") e[2] = String(Math.max(0, (Number(e[2]) || 0) + qtyDelta));
  else if (moveType === "إخراج") e[3] = String(Math.max(0, (Number(e[3]) || 0) + qtyDelta));
}

function applyLightMoveResult(action, j, whId) {
  if (j.itemId && j.balance != null) {
    const it = S.data.items.find(x => x[0] === j.itemId);
    if (it) it[5] = String(j.balance);
  }
  if (j.oldItemId && j.oldBalance != null) {
    const oit = S.data.items.find(x => x[0] === j.oldItemId);
    if (oit) oit[5] = String(j.oldBalance);
  }
  const isAll = S.currentWh === "ALL";
  if (action === "addMove" && j.op) {
    const row = isAll ? [...j.op, (S.whs.find(w => String(w.id) === String(whId)) || {}).name || "", whId] : j.op;
    const exists = S.data.ops.some(x => String(x[0]) === String(j.realSerial) && (!isAll || String(x[13]) === String(whId)));
    if (!exists) {
      S.data.ops.push(row);
      applyEntityDelta(j.op[11], j.op[2], Number(j.op[5]) || 0);
    }
  } else if (action === "editMove" && j.op) {
    const idx = S.data.ops.findIndex(x => String(x[0]) === String(j.realSerial) && (!isAll || String(x[13]) === String(whId)));
    if (idx >= 0) {
      S.data.ops[idx] = isAll ? [...j.op, S.data.ops[idx][12] || "", whId] : j.op;
    }
    if (j.oldEntity) applyEntityDelta(j.oldEntity, j.oldType, -(Number(j.oldQty) || 0));
    applyEntityDelta(j.op[11], j.op[2], Number(j.op[5]) || 0);
  } else if (action === "delMove") {
    S.data.ops = S.data.ops.filter(x => !(String(x[0]) === String(j.realSerial) && (!isAll || String(x[13]) === String(whId))));
    if (j.delEntity) applyEntityDelta(j.delEntity, j.delType, -(Number(j.delQty) || 0));
  }
  if (S.currentNav === "movs") paintMovs();
  else if (S.currentNav === "items") paintItems();
  else if (S.currentNav === "ents") paintEnts();
  else if (S.currentNav === "reports") paintReports();
  else if (S.currentNav === "avail") paintAvail();
  else if (S.currentNav === "unavail") paintUnavail();
}

/* ========== المزامنة التلقائية للحركات المعلّقة ========== */
async function syncPendingOps(manual) {
  if (syncing || !S.token || !S.user || !navigator.onLine) return;
  const list = readPendingOps();
  if (!list.length) return;
  syncing = true;
  let synced = 0;
  try {
    for (const item of list) {
      const j = await call(item.action, item.payload);
      if (j.ok && j.status === "success") {
        removePendingOp(item.clientUuid);
        applyLightMoveResult(item.action, j, item.payload.whId);
        synced++;
      } else if (j.networkError) {
        break;
      } else {
        removePendingOp(item.clientUuid);
        toast("فشلت مزامنة حركة معلقة: " + (j.message || ""), false);
      }
    }
    if (synced > 0) toast(`تمت مزامنة ${synced} حركة محفوظة محلياً بنجاح.`, true);
    else if (manual && readPendingOps().length) toast("لا يزال الاتصال متعذراً، ستتم المحاولة تلقائياً عند توفر الإنترنت.", false);
  } finally {
    syncing = false;
    renderPendingBanner();
  }
}

window.addEventListener("online", () => { syncPendingOps(false); });

/* ========== إظهار/إخفاء كلمة المرور ========== */
function bindShowPassword(chkId, inputIds) {
  const chk = $(chkId);
  if (!chk) return;
  chk.addEventListener("change", () => {
    const t = chk.checked ? "text" : "password";
    inputIds.forEach(id => { const el = $(id); if (el) el.type = t; });
  });
}

/* ========== modal ========== */
let modalCleanup = null;
function openModal(title, bodyHtml, onSave, opts) {
  if (modalCleanup) modalCleanup();
  $("mdTitle").textContent = title;
  $("mdBody").innerHTML = bodyHtml;
  $("mdSave").hidden = !!(opts && opts.hideSave);
  $("mdSave").disabled = !!(opts && opts.disableSave);
  $("mdSave").textContent = (opts && opts.saveText) || "حفظ";
  $("modalOverlay").hidden = false;
  let saving = false;
  const close = () => { $("modalOverlay").hidden = true; cleanup(); };
  const save = async () => {
    if (saving) return;
    const btn = $("mdSave");
    saving = true;
    btn.disabled = true;
    try {
      const r = await onSave();
      if (r !== false) close();
    } finally {
      saving = false;
      if (!$("modalOverlay").hidden && !(opts && opts.keepDisabledCheck && opts.keepDisabledCheck())) btn.disabled = false;
    }
  };
  const cleanup = () => {
    $("mdClose").removeEventListener("click", close);
    $("mdCancel").removeEventListener("click", close);
    $("mdSave").removeEventListener("click", save);
    modalCleanup = null;
  };
  modalCleanup = cleanup;
  $("mdClose").addEventListener("click", close);
  $("mdCancel").addEventListener("click", close);
  $("mdSave").addEventListener("click", save);
  const first = $("mdBody").querySelector("input:not([readonly]):not([type=checkbox]),select");
  if (first) setTimeout(() => first.focus(), 100);
}

/* ========== الدخول ========== */
function showLogin() { $("appView").hidden = true; $("loginView").hidden = false; setTimeout(() => $("lgUser").focus(), 100); }
function resetIdle() { clearTimeout(idleT); if (S.user) idleT = setTimeout(() => { doLogout(true); $("loginErr").textContent = "خروج تلقائي لعدم النشاط."; }, IDLE_MS); }
let lastAct = 0;
["click", "keydown", "touchstart"].forEach(ev => document.addEventListener(ev, () => { const n = Date.now(); if (n - lastAct > 5000) { lastAct = n; resetIdle(); } }, { passive: true }));

bindShowPassword("lgShowPw", ["lgPass", "lgNewPass", "lgNewPass2"]);

$("loginForm").addEventListener("submit", async e => {
  e.preventDefault();
  const b = $("lgBtn"); b.disabled = true; $("loginErr").textContent = "";
  const data = { username: $("lgUser").value, password: $("lgPass").value, clientId: getClientId() };
  if ($("lgChangePw").checked) {
    const np = $("lgNewPass").value, np2 = $("lgNewPass2").value;
    if (!np || np.length < 8) { $("loginErr").textContent = "كلمة المرور الجديدة 8 أحرف على الأقل."; b.disabled = false; return; }
    if (np !== np2) { $("loginErr").textContent = "كلمتا المرور غير متطابقتين."; b.disabled = false; return; }
    data.newPassword = np;
  }
  const j = await call("login", data);
  b.disabled = false;
  if (!j.ok) { $("loginErr").textContent = j.message || "فشل الدخول."; return; }
  S.token = j.token; sessionStorage.setItem("wms_t", j.token);
  enterApp(j);
});
$("lgChangePw").addEventListener("change", () => {
  const box = $("pwExtraBox");
  if ($("lgChangePw").checked) { box.classList.add("show"); setTimeout(() => $("lgNewPass").focus(), 300); }
  else box.classList.remove("show");
});
$("btnLogout").addEventListener("click", () => doLogout(true));
$("btnChangePw").addEventListener("click", () => {
  openModal("تغيير كلمة المرور", `<div class="form-grid">
    <label>كلمة المرور الحالية<input id="mdOldPw" type="password" maxlength="100" autocomplete="current-password"></label>
    <label>كلمة المرور الجديدة (8+ أحرف)<input id="mdNewPw" type="password" maxlength="100" autocomplete="new-password"></label>
    <label>تأكيد كلمة المرور الجديدة<input id="mdNewPw2" type="password" maxlength="100" autocomplete="new-password"></label>
    <label class="chk-inline"><input type="checkbox" id="mdShowChgPw"> إظهار كلمة المرور</label>
  </div>`, async () => {
    const oldPassword = $("mdOldPw").value, newPassword = $("mdNewPw").value, newPassword2 = $("mdNewPw2").value;
    if (!oldPassword || newPassword.length < 8) { toast("أدخل كلمة المرور الحالية والجديدة (8+ أحرف).", false); return false; }
    if (newPassword !== newPassword2) { toast("كلمتا المرور الجديدتان غير متطابقتين.", false); return false; }
    const j = await call("changePassword", { oldPassword, newPassword });
    toast(j.message, j.ok);
    return j.ok;
  });
  bindShowPassword("mdShowChgPw", ["mdOldPw", "mdNewPw", "mdNewPw2"]);
});

function buildWhSelector() {
  let html = S.whs.map(w => `<option value="${esc(w.id)}">${esc(w.name)}</option>`).join("");
  if (S.user && S.user.isAdmin) html = `<option value="ALL">🌐 الكل (جميع المستودعات)</option>` + html;
  $("whSel").innerHTML = html;
  if (S.currentWh && [...$("whSel").options].some(o => o.value === S.currentWh)) $("whSel").value = S.currentWh;
  else {
    S.currentWh = (S.user && S.user.isAdmin) ? "ALL" : (S.whs[0] ? S.whs[0].id : "");
    $("whSel").value = S.currentWh;
  }
}

function clearSearchInputs() {
  ["mfQ", "rfQ", "catSearch", "itemSearch", "docSearch", "entSearch", "availSearch", "unavailSearch"].forEach(id => {
    const el = $(id);
    if (el) el.value = "";
  });
}

function enterApp(j) {
  S.user = j.user; S.whs = j.warehouses || [];
  $("loginView").hidden = true; $("appView").hidden = false;
  $("uName").textContent = S.user.fullName; $("uRole").textContent = S.user.role;
  document.querySelectorAll("[data-admin]").forEach(e => e.hidden = !S.user.isAdmin);
  document.querySelectorAll("[data-write]").forEach(e => e.hidden = !S.user.canWrite);
  S.currentWh = S.user.isAdmin ? "ALL" : (S.whs[0] ? S.whs[0].id : "");
  buildWhSelector();
  clearSearchInputs();
  if (j.first) applySnapshot(j.first); else if (S.currentWh) loadSnapshot();
  nav("movs");
  resetIdle();
  renderPendingBanner();
  syncPendingOps(false);
}

async function doLogout(callServer) {
  if (callServer && S.token) await call("logout", {});
  clearTimeout(idleT);
  S.token = ""; S.user = null; S.whs = []; S.currentWh = "";
  S.master = { cats: [], items: [], docs: [], ents: [] }; S.data = { items: [], ops: [], truncated: false };
  S.users = []; S.editLog = []; S.backups = []; S.pg = {};
  sessionStorage.removeItem("wms_t");
  document.querySelectorAll("tbody,.pager").forEach(e => e.innerHTML = "");
  ["lgPass", "lgNewPass", "lgNewPass2"].forEach(i => $(i).value = "");
  $("lgChangePw").checked = false; $("pwExtraBox").classList.remove("show");
  if ($("lgShowPw")) $("lgShowPw").checked = false;
  ["lgPass", "lgNewPass", "lgNewPass2"].forEach(i => $(i).type = "password");
  showLogin();
}

/* ========== Navigation ========== */
function findMainForNav(id) {
  for (const k in MAIN_GROUPS) if (MAIN_GROUPS[k].includes(id)) return k;
  return "ops";
}
function nav(id) {
  if (ADMIN_NAV.includes(id) && !(S.user && S.user.isAdmin)) return;
  S.currentNav = id;
  if (S.pg[id]) S.pg[id].page = 1;
  const mainTab = findMainForNav(id);
  document.querySelectorAll(".nav-group").forEach(g => g.classList.toggle("active", g.dataset.main === mainTab));
  document.querySelectorAll(".nav-submenu").forEach(m => m.classList.remove("open"));
  document.querySelectorAll(".nav-btn").forEach(b => b.classList.remove("open"));
  document.querySelectorAll(".sec").forEach(s => s.hidden = s.id !== "sec-" + id);
  document.querySelectorAll("[data-nav]").forEach(b => b.classList.toggle("active", b.dataset.nav === id));
  $("secTitle").textContent = TITLES[id] || "";
  $("whPickerBox").hidden = NO_WH_PICKER.includes(id);
  window.scrollTo({ top: 0, behavior: "instant" });
  document.querySelectorAll(".tbl-wrap").forEach(w => { w.scrollLeft = 0; });

  if (id === "movs") paintMovs();
  else if (id === "cats") paintCats();
  else if (id === "items") paintItems();
  else if (id === "docs") paintDocs();
  else if (id === "ents") paintEnts();
  else if (id === "whs") loadWhs();
  else if (id === "reports") { if ($("rfQ").value === "admin" && !S.filters.reports.q) $("rfQ").value = ""; paintReports(); }
  else if (id === "avail") paintAvail();
  else if (id === "unavail") paintUnavail();
  else if (id === "users") loadUsers();
  else if (id === "log") loadLog();
  else if (id === "roll") paintRoll();
  else if (id === "backup") loadBackups();
}

document.addEventListener("click", e => {
  if (!e.target.closest("#mdMvDD,#mdMvItem")) { const dd = $("mdMvDD"); if (dd) dd.hidden = true; }
  if (!e.target.closest(".ms-wrap")) document.querySelectorAll(".ms-wrap.open").forEach(w => w.classList.remove("open"));
  const msBtn = e.target.closest(".ms-btn");
  if (msBtn) { e.preventDefault(); msBtn.closest(".ms-wrap").classList.toggle("open"); return; }
  const navEl = e.target.closest("[data-nav]");
  if (navEl) { e.preventDefault(); nav(navEl.dataset.nav); return; }
  const sub = e.target.closest("[data-navsub]");
  if (sub) {
    e.preventDefault();
    const g = sub.closest(".nav-group"), m = g.querySelector(".nav-submenu"), b = g.querySelector(".nav-btn");
    const wasOpen = m && m.classList.contains("open");
    document.querySelectorAll(".nav-submenu").forEach(x => x.classList.remove("open"));
    document.querySelectorAll(".nav-btn").forEach(x => x.classList.remove("open"));
    if (!wasOpen && m) { m.classList.add("open"); b.classList.add("open"); }
    return;
  }
  const pg = e.target.closest("[data-pg]");
  if (pg) { S.pg[pg.dataset.pg].page += +pg.dataset.d; draw(pg.dataset.pg); return; }
  const pick = e.target.closest("[data-pick]");
  if (pick && window._pickMoveDD) { window._pickMoveDD(pick.dataset.pick); return; }
  const sortTh = e.target.closest("th[data-sort]");
  if (sortTh) {
    const s = sortTh.dataset.sort, col = +sortTh.dataset.col, st = S.sort[s];
    if (!st) return;
    if (st.col === col) st.dir = -st.dir; else { st.col = col; st.dir = 1; }
    if (s === "items") paintItems();
    else if (s === "cats") paintCats();
    else if (s === "docs") paintDocs();
    else if (s === "ents") paintEnts();
    else if (s === "movs") paintMovs();
    else if (s === "reports") paintReports();
    else if (s === "avail") paintAvail();
    else if (s === "unavail") paintUnavail();
    return;
  }
  const rowAct = e.target.closest("[data-rowact]");
  if (rowAct) { handleRowAct(rowAct.dataset.rowact, rowAct.dataset.id, rowAct.dataset.sub); return; }
  if (!e.target.closest(".nav-group")) {
    document.querySelectorAll(".nav-submenu").forEach(m => m.classList.remove("open"));
    document.querySelectorAll(".nav-btn").forEach(b => b.classList.remove("open"));
  }
});

$("whSel").addEventListener("change", () => {
  S.currentWh = $("whSel").value;
  if (S.currentNav === "log") { paintLog(); return; }
  if (S.currentNav === "roll") { paintRoll(); }
  loadSnapshot();
});

async function loadSnapshot() {
  if (!S.currentWh) return;
  const j = await call("snapshot", { whId: S.currentWh });
  if (!j.ok) return toast(j.message, false);
  applySnapshot(j);
}

function syncDropdownOptions() {
  const itemOpts = '<option value="">كل المواد</option>' + S.data.items.map(i => `<option value="${esc(i[0])}">${esc(i[0])} - ${esc(i[1])}</option>`).join("");
  const docFOpts = '<option value="">كل المستندات</option>' + S.master.docs.map(d => `<option value="${esc(d[1])}">${esc(d[1])}</option>`).join("");
  const entFOpts = '<option value="">كل الجهات</option>' + S.master.ents.map(e => `<option value="${esc(e[1])}">${esc(e[1])}</option>`).join("");
  const users = [...new Set(S.data.ops.map(o => o[8]).filter(Boolean))];
  const userFOpts = '<option value="">كل المستخدمين</option>' + users.map(u => `<option value="${esc(u)}">${esc(u)}</option>`).join("");

  ["mfItem", "rfItem"].forEach(id => { const el = $(id); if (el) { const v = el.value; el.innerHTML = itemOpts; el.value = v; } });
  ["mfDoc", "rfDoc"].forEach(id => { const el = $(id); if (el) { const v = el.value; el.innerHTML = docFOpts; el.value = v; } });
  ["mfEntity", "rfEntity"].forEach(id => { const el = $(id); if (el) { const v = el.value; el.innerHTML = entFOpts; el.value = v; } });
  ["mfUser", "rfUser"].forEach(id => { const el = $(id); if (el) { const v = el.value; el.innerHTML = userFOpts; el.value = v; } });

  const catOpts = '<option value="">كل التصنيفات</option>' + S.master.cats.map(c => `<option value="${esc(c[1])}">${esc(c[1])}</option>`).join("");
  ["itemFilterCat", "availFilterCat", "unavailFilterCat"].forEach(id => {
    const el = $(id); if (el) { const v = el.value; el.innerHTML = catOpts; el.value = v; }
  });
}

function applySnapshot(j) {
  S.master.cats = j.cats || [];
  S.master.docs = j.docs || [];
  S.master.ents = j.ents || [];
  S.data.items = j.items || [];
  S.data.ops = j.operations || [];
  S.data.truncated = !!j.truncated;
  syncDropdownOptions();
  if (S.currentNav === "movs") paintMovs();
  else if (S.currentNav === "items") paintItems();
  else if (S.currentNav === "reports") paintReports();
  else if (S.currentNav === "avail") paintAvail();
  else if (S.currentNav === "unavail") paintUnavail();
  else if (S.currentNav === "cats") paintCats();
  else if (S.currentNav === "docs") paintDocs();
  else if (S.currentNav === "ents") paintEnts();
  else if (S.currentNav === "whs") loadWhs();
}

/* ========== Sort & Pagination helpers ========== */
function sortRows(rows, sort, colMap) {
  if (!sort || sort.col == null) return rows;
  const idx = colMap ? colMap[sort.col] : sort.col;
  if (idx == null) return rows;
  return rows.slice().sort((a, b) => {
    const av = a[idx], bv = b[idx];
    if (/^-?\d+(\.\d+)?$/.test(String(av)) && /^-?\d+(\.\d+)?$/.test(String(bv))) return (parseFloat(av) - parseFloat(bv)) * sort.dir;
    return String(av == null ? "" : av).localeCompare(String(bv == null ? "" : bv), "ar") * sort.dir;
  });
}
function paint(key, rows, rowFn, cols) { const prev = S.pg[key] || {}; S.pg[key] = { rows, rowFn, cols, page: prev.page || 1 }; draw(key); }
function draw(key) {
  const p = S.pg[key]; if (!p) return;
  const n = Math.max(1, Math.ceil(p.rows.length / PAGE));
  p.page = Math.min(Math.max(1, p.page), n);
  const sl = p.rows.slice((p.page - 1) * PAGE, p.page * PAGE);
  const body = $(key + "Body"); if (!body) return;
  body.innerHTML = sl.length ? sl.map(p.rowFn).join("") : `<tr><td class="empty" colspan="${p.cols}">لا توجد بيانات</td></tr>`;
  const pg = $(key + "Pager");
  if (pg) pg.innerHTML = p.rows.length > PAGE ? `<button class="btn-sm" data-pg="${key}" data-d="-1" ${p.page <= 1 ? "disabled" : ""}>السابقة</button><span>صفحة ${p.page} من ${n} — ${p.rows.length} سجل</span><button class="btn-sm" data-pg="${key}" data-d="1" ${p.page >= n ? "disabled" : ""}>التالية</button>` : "";
}
function sortHeaders(arr, key) {
  return arr.map((c, i) => `<th data-sort="${key}" data-col="${i}">${c}${S.sort[key] && S.sort[key].col === i ? (S.sort[key].dir > 0 ? " ▲" : " ▼") : ""}</th>`).join("");
}
function actionsHtml(id, opts, sub) {
  let html = '<td class="actions">';
  const subAttr = sub ? ` data-sub="${esc(sub)}"` : "";
  if (opts.edit) html += `<button class="btn-icon" data-rowact="edit" data-id="${esc(id)}"${subAttr} title="تعديل">✎</button>`;
  if (opts.setOpening) html += `<button class="btn-icon" data-rowact="opening" data-id="${esc(id)}"${subAttr} title="تحديد رصيد أول المدة">⚖</button>`;
  if (opts.del) html += `<button class="btn-icon danger" data-rowact="del" data-id="${esc(id)}"${subAttr} title="حذف">🗑</button>`;
  if (opts.kick) html += `<button class="btn-sm danger" data-rowact="kick" data-id="${esc(id)}" title="فصل الجلسة">فصل</button>`;
  html += "</td>";
  return html;
}

/* ========== الحركات ========== */
const MOV_COLS = ["الرقم التسلسلي", "التاريخ", "النوع", "رقم المادة", "اسم المادة", "الكمية", "المستند", "الجهة", "ملاحظات", "اسم المستخدم", "تاريخ الإدخال", "الحالة"];
const MOV_COL_IDX = [0, 1, 2, 3, 4, 5, 6, 11, 7, 8, 9, 10];
const isRolledStatus = s => String(s || "") === "مُدوّر" || String(s || "").startsWith("مُدوّر ");

function filterMovList(sourceRows, scope) {
  let rows = sourceRows.slice();
  const f = S.filters[scope];
  if (f.type) rows = rows.filter(r => r[2] === f.type);
  if (f.status) {
    if (f.status === "مُدوّر") rows = rows.filter(r => isRolledStatus(r[10]));
    else rows = rows.filter(r => r[10] === f.status);
  }
  if (f.item) rows = rows.filter(r => r[3] === f.item);
  if (f.doc) rows = rows.filter(r => r[6] === f.doc);
  if (f.entity) rows = rows.filter(r => (r[11] || "") === f.entity);
  if (f.user) rows = rows.filter(r => r[8] === f.user);
  if (f.dateFrom) rows = rows.filter(r => r[1] >= f.dateFrom);
  if (f.dateTo) rows = rows.filter(r => r[1] <= f.dateTo);
  if (f.q) { const q = f.q.toLowerCase(); rows = rows.filter(r => r.slice(0, 13).join(" ").toLowerCase().includes(q)); }
  return sortRows(rows, S.sort[scope], MOV_COL_IDX);
}

function paintMovs() {
  const rows = filterMovList(S.data.ops, "movs"), isAll = S.currentWh === "ALL", canWrite = S.user && S.user.canWrite;
  if ($("btnMovNew")) $("btnMovNew").disabled = isAll;
  $("movsHead").innerHTML = sortHeaders(MOV_COLS, "movs") + (isAll ? "<th>المستودع</th>" : "") + (canWrite ? "<th>الإجراءات</th>" : "");
  const cols = (isAll ? 13 : 12) + (canWrite ? 1 : 0);
  const allIdxMap = isAll ? new Map(rows.map((row, idx) => [row, idx + 1])) : null;
  paint("movs", rows, r => {
    const canModify = canWrite && !isRolledStatus(r[10]);
    const rowWh = isAll ? (r[13] || "") : S.currentWh;
    const dispId = isAll ? allIdxMap.get(r) : r[0];
    return `<tr><td class="num">${esc(dispId)}</td><td>${esc(r[1])}</td><td><span class="tag ${r[2] === "إدخال" ? "in" : "out"}">${esc(r[2])}</span></td><td>${esc(r[3])}</td><td>${esc(r[4])}</td><td class="num">${esc(r[5])}</td><td>${esc(r[6])}</td><td>${esc(r[11] || "-")}</td><td>${esc(r[7])}</td><td>${esc(r[8])}</td><td>${esc(r[9])}</td><td><span class="tag ${r[10] === "فعال" ? "in" : ""}">${esc(r[10])}</span></td>${isAll ? `<td>${esc(r[12] || "")}</td>` : ""}${canWrite ? (canModify ? actionsHtml(r[0], { edit: true, del: true }, rowWh) : '<td class="actions"></td>') : ""}</tr>`;
  }, cols);
  $("movsNote").textContent = isAll ? "عرض مدمج — اختر مستودعاً محدداً لإضافة حركة جديدة." : (S.data.truncated ? "يُعرض آخر 600 حركة فقط — التصدير من التقارير يشمل الكل." : "");
}

const onMovFilter = debounce(() => {
  S.filters.movs = { type: $("mfType").value, status: $("mfStatus").value, item: $("mfItem").value, doc: $("mfDoc").value, entity: $("mfEntity").value, user: $("mfUser").value, dateFrom: $("mfDateFrom").value, dateTo: $("mfDateTo").value, q: $("mfQ").value };
  if (S.pg.movs) S.pg.movs.page = 1;
  paintMovs();
}, 120);
["mfType", "mfStatus", "mfItem", "mfDoc", "mfEntity", "mfUser", "mfDateFrom", "mfDateTo", "mfQ"].forEach(id => {
  const el = $(id); if (!el) return;
  el.addEventListener("input", onMovFilter);
  el.addEventListener("change", onMovFilter);
});
$("btnMovClear").addEventListener("click", () => {
  ["mfType", "mfStatus", "mfItem", "mfDoc", "mfEntity", "mfUser", "mfDateFrom", "mfDateTo", "mfQ"].forEach(id => { if ($(id)) $(id).value = ""; });
  S.filters.movs = { type: "", status: "", item: "", doc: "", entity: "", user: "", dateFrom: "", dateTo: "", q: "" };
  if (S.pg.movs) S.pg.movs.page = 1;
  paintMovs();
});

/* نافذة موحدة لإضافة وتعديل الحركة */
function openMoveModal(existingRow, whId) {
  const isEdit = !!existingRow;
  const targetWh = whId || S.currentWh;
  if (!targetWh || targetWh === "ALL") return toast("اختر مستودعاً محدداً.", false);
  if (isEdit && isRolledStatus(existingRow[10])) return toast("لا يمكن تعديل حركة مُدوّرة.", false);

  const clientUuid = isEdit ? "" : newUuid();
  const docOpts = '<option value="">اختر المستند</option>' + S.master.docs.map(d => `<option value="${esc(d[1])}" ${isEdit && d[1] === existingRow[6] ? "selected" : ""}>${esc(d[1])}</option>`).join("");
  const entOpts = '<option value="">اختر الجهة</option>' + S.master.ents.map(e => `<option value="${esc(e[1])}" ${isEdit && e[1] === (existingRow[11] || "") ? "selected" : ""}>${esc(e[1])}</option>`).join("");
  const initItemVal = isEdit ? (existingRow[3] + " - " + existingRow[4]) : "";
  const initDate = isEdit ? existingRow[1] : new Date().toISOString().slice(0, 10);

  const bodyHtml = `
    ${isEdit ? `<div class="hint" style="margin:0 0 8px">رقم الحركة: <b>#${esc(existingRow[0])}</b></div>` : ""}
    <div class="form-grid">
      <label style="position:relative;grid-column:1/-1">المادة (رقم أو اسم)
        <input id="mdMvItem" placeholder="ابدأ الكتابة للبحث…" autocomplete="off" value="${esc(initItemVal)}">
        <div id="mdMvDD" class="dd" hidden></div>
      </label>
      <label>النوع
        <select id="mdMvType">
          <option value="">اختر النوع</option>
          <option value="إدخال" ${isEdit && existingRow[2] === "إدخال" ? "selected" : ""}>إدخال</option>
          <option value="إخراج" ${isEdit && existingRow[2] === "إخراج" ? "selected" : ""}>إخراج</option>
        </select>
      </label>
      <label>الكمية
        <input id="mdMvQty" type="number" min="1" step="1" value="${isEdit ? esc(existingRow[5]) : ""}">
      </label>
      <label>التاريخ
        <input id="mdMvDate" type="date" value="${esc(initDate)}">
      </label>
      <label>المستند
        <select id="mdMvDoc">${docOpts}</select>
      </label>
      <label>الجهة
        <select id="mdMvEnt">${entOpts}</select>
      </label>
      <label style="grid-column:1/-1">ملاحظات (اختياري)
        <input id="mdMvNotes" maxlength="300" autocomplete="off" value="${isEdit ? esc(existingRow[7]) : ""}">
      </label>
    </div>
    <div class="hint" id="mdMvBal"></div>
    <div class="err" id="mdMvErr" style="margin-top:6px;text-align:right"></div>
  `;

  const pickMdItem = () => {
    const el = $("mdMvItem"); if (!el) return null;
    const m = /^\s*(\d+)/.exec(el.value);
    return m ? S.data.items.find(i => i[0] === m[1]) : null;
  };

  let isValidState = false;
  const validateMove = () => {
    const it = pickMdItem();
    const type = $("mdMvType").value;
    const qtyRaw = $("mdMvQty").value;
    const qty = Number(qtyRaw);
    const date = $("mdMvDate").value;
    const doc = $("mdMvDoc").value;
    const ent = $("mdMvEnt").value;
    const balEl = $("mdMvBal"), errEl = $("mdMvErr"), saveBtn = $("mdSave");

    let balMsg = "", errMsg = "", ok = true;
    const hasBal = it && it[6] === 1;
    const curBal = it ? (Number(it[5]) || 0) : 0;

    if (it) {
      balMsg = hasBal
        ? `الرصيد الحالي: <b>${esc(it[5])}</b> ${esc(it[2])}`
        : `<span class="warn">⚠ لم يُحدد رصيد أول المدة لهذه المادة بعد. حدده من صفحة المواد.</span>`;
    }

    if (!it || !hasBal || !type || !qtyRaw || !(qty >= 1) || qty % 1 !== 0 || !date || !doc || !ent) {
      ok = false;
    }

    if (it && hasBal && (type === "إدخال" || type === "إخراج") && qtyRaw && qty >= 1 && qty % 1 === 0) {
      if (!isEdit) {
        if (type === "إخراج" && qty > curBal) {
          errMsg = `الكمية المطلوبة (${qty}) أكبر من الرصيد الحالي (${curBal}) — لا يمكن أن يصبح المخزون سالباً.`;
          ok = false;
        }
      } else {
        const oldItemId = existingRow[3], oldType = existingRow[2], oldQty = Number(existingRow[5]) || 0;
        const oldIt = S.data.items.find(i => i[0] === oldItemId);
        const oldCurBal = oldIt ? (Number(oldIt[5]) || 0) : 0;
        const revertedOld = oldCurBal + (oldType === "إدخال" ? -oldQty : oldQty);
        if (revertedOld < 0) {
          errMsg = `لا يمكن تعديل هذه الحركة لأن عكسها يجعل رصيد المادة السابقة سالباً (${revertedOld}).`;
          ok = false;
        } else if (it[0] === oldItemId) {
          const newBal = revertedOld + (type === "إدخال" ? qty : -qty);
          if (newBal < 0) {
            errMsg = `الكمية المطلوبة (${qty}) أكبر من الرصيد المتاح بعد التعديل (${revertedOld}) — لا يمكن أن يصبح المخزون سالباً.`;
            ok = false;
          }
        } else if (type === "إخراج" && qty > curBal) {
          errMsg = `الكمية المطلوبة (${qty}) أكبر من الرصيد الحالي (${curBal}) — لا يمكن أن يصبح المخزون سالباً.`;
          ok = false;
        }
      }
    } else if (qtyRaw && (!(qty >= 1) || qty % 1 !== 0)) {
      errMsg = "الكمية يجب أن تكون عدداً صحيحاً موجباً (≥ 1).";
      ok = false;
    }

    balEl.innerHTML = balMsg;
    errEl.textContent = errMsg;
    isValidState = ok;
    saveBtn.disabled = !ok;
  };

  openModal(isEdit ? "تعديل حركة" : "حركة جديدة", bodyHtml, async () => {
    validateMove();
    if (!isValidState) return false;
    const it = pickMdItem();
    const payload = {
      whId: targetWh,
      itemId: it[0],
      moveType: $("mdMvType").value,
      qty: Number($("mdMvQty").value),
      date: $("mdMvDate").value,
      doc: $("mdMvDoc").value,
      entity: $("mdMvEnt").value,
      notes: $("mdMvNotes").value.trim()
    };
    if (isEdit) payload.id = existingRow[0];
    else payload.clientUuid = clientUuid;

    const confirmText = isEdit
      ? `حفظ التعديل على الحركة #${existingRow[0]}؟`
      : "هل تريد حفظ هذه الحركة الجديدة؟";
    if (!(await confirm_(confirmText, isEdit ? "تأكيد التعديل" : "تأكيد الحفظ"))) return false;

    const action = isEdit ? "editMove" : "addMove";
    if (!isEdit) enqueuePendingOp({ clientUuid, action, payload, createdAt: Date.now() });

    const j = await call(action, payload);
    if (j.ok && j.status === "success") {
      if (!isEdit) removePendingOp(clientUuid);
      toast(j.message, true);
      applyLightMoveResult(action, j, targetWh);
      return true;
    }
    if (j.networkError && !isEdit) {
      toast("انقطع الاتصال بالإنترنت — تم حفظ الحركة محلياً وسيتم إرسالها تلقائياً عند عودة الاتصال.", false);
      return true;
    }
    if (!isEdit) removePendingOp(clientUuid);
    toast(j.message || "فشل الحفظ.", false);
    return false;
  }, { disableSave: true, keepDisabledCheck: () => !isValidState });

  window._pickMoveDD = id => {
    const r = S.data.items.find(i => i[0] === id); if (!r) return;
    $("mdMvItem").value = r[0] + " - " + r[1];
    $("mdMvDD").hidden = true;
    validateMove();
    $("mdMvType").focus();
  };

  const showMdDD = () => {
    const q = $("mdMvItem").value.trim().toLowerCase(), dd = $("mdMvDD");
    if (!q || /^\d+\s*-/.test(q)) { dd.hidden = true; return; }
    const out = [];
    for (let i = 0; i < S.data.items.length && out.length < 15; i++) {
      const r = S.data.items[i];
      if (String(r[0]).startsWith(q) || String(r[1]).toLowerCase().includes(q)) out.push(r);
    }
    dd.innerHTML = out.map(r => `<div data-pick="${esc(r[0])}">${esc(r[0])} - ${esc(r[1])}</div>`).join("");
    dd.hidden = !out.length;
  };

  let ddT;
  $("mdMvItem").addEventListener("input", () => { clearTimeout(ddT); ddT = setTimeout(showMdDD, 120); validateMove(); });
  $("mdMvItem").addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); const f = $("mdMvDD").querySelector("[data-pick]"); if (f) window._pickMoveDD(f.dataset.pick); }
  });
  ["mdMvType", "mdMvQty", "mdMvDate", "mdMvDoc", "mdMvEnt"].forEach(id => {
    $(id).addEventListener("input", validateMove);
    $(id).addEventListener("change", validateMove);
  });
  validateMove();
}

$("btnMovNew").addEventListener("click", () => {
  if (S.currentWh === "ALL") return toast("اختر مستودعاً محدداً لإضافة حركة جديدة.", false);
  openMoveModal(null, S.currentWh);
});
$("btnSyncPending").addEventListener("click", () => syncPendingOps(true));

function editMovRow(id, whId) {
  if (S.currentWh === "ALL") return toast("اختر المستودع المحدد لتعديل الحركة.", false);
  const r = S.data.ops.find(x => String(x[0]) === String(id) && (!whId || !x[13] || String(x[13]) === String(whId)));
  if (!r) return;
  openMoveModal(r, whId || S.currentWh);
}

async function delMovRow(id, whId) {
  const targetWh = whId || S.currentWh;
  if (!targetWh || targetWh === "ALL") return toast("تعذّر تحديد المستودع لهذه الحركة.", false);
  if (!(await confirm_("حذف الحركة #" + id + "؟ سيتم عكس تأثيرها على الرصيد وتحويل حالتها إلى محذوفة في قاعدة البيانات.", "تأكيد الحذف"))) return;
  const j = await call("delMove", { whId: targetWh, id });
  toast(j.message, j.ok);
  if (j.ok && j.status === "success") applyLightMoveResult("delMove", j, targetWh);
}

/* ========== Row actions dispatch ========== */
function handleRowAct(act, id, sub) {
  if (act === "del") {
    if (S.currentNav === "movs") return delMovRow(id, sub);
    if (S.currentNav === "cats") return delCatRow(id);
    if (S.currentNav === "items") return delItemRow(id);
    if (S.currentNav === "docs") return delDocRow(id);
    if (S.currentNav === "ents") return delEntRow(id);
    if (S.currentNav === "whs") return delWhRow(id);
    if (S.currentNav === "users") return delUserRow(id);
  }
  if (act === "edit") {
    if (S.currentNav === "movs") return editMovRow(id, sub);
    if (S.currentNav === "cats") return editCatRow(id);
    if (S.currentNav === "items") return editItemRow(id);
    if (S.currentNav === "docs") return editDocRow(id);
    if (S.currentNav === "ents") return editEntRow(id);
    if (S.currentNav === "whs") return editWhRow(id);
    if (S.currentNav === "users") return editUserRow(id);
  }
  if (act === "opening") return setOpeningRow(id);
  if (act === "kick") return kickOnlineUser(id);
}

/* ========== التصنيفات ========== */
function getCatCounts() {
  const counts = {};
  S.data.items.forEach(i => { const c = i[3]; counts[c] = (counts[c] || 0) + 1; });
  return counts;
}
function paintCats() {
  const q = ($("catSearch").value || "").toLowerCase();
  const counts = getCatCounts();
  let rows = S.master.cats.map(c => [c[0], c[1], String(counts[c[1]] || 0)]);
  if (q) rows = rows.filter(c => (c[0] + " " + c[1]).toLowerCase().includes(q));
  rows = sortRows(rows, S.sort.cats);
  const canEdit = S.user && S.user.isAdmin;
  $("catsHead").innerHTML = sortHeaders(["الرقم التسلسلي", "اسم التصنيف", "عدد المواد"], "cats") + (canEdit ? "<th></th>" : "");
  paint("cats", rows, r => `<tr><td>${esc(r[0])}</td><td>${esc(r[1])}</td><td class="num"><span class="tag">${esc(r[2])}</span></td>${canEdit ? actionsHtml(r[0], { edit: true, del: true }) : ""}</tr>`, canEdit ? 4 : 3);
}
$("catSearch").addEventListener("input", debounce(() => { if (S.pg.cats) S.pg.cats.page = 1; paintCats(); }, 120));
$("btnCatClear").addEventListener("click", () => { $("catSearch").value = ""; if (S.pg.cats) S.pg.cats.page = 1; paintCats(); });
$("btnCatNew").addEventListener("click", () => {
  openModal("إضافة تصنيف", `<div class="form-grid"><label>اسم التصنيف<input id="mdCatName" maxlength="80" autocomplete="off"></label></div>`, async () => {
    const name = $("mdCatName").value.trim();
    if (!name) { toast("أدخل اسم التصنيف.", false); return false; }
    if (!(await confirm_("إضافة تصنيف «" + name + "»؟", "تأكيد الإضافة"))) return false;
    const j = await call("addCat", { name }); toast(j.message, j.ok);
    if (j.ok && j.row) { S.master.cats.push(j.row); syncDropdownOptions(); paintCats(); }
    return j.ok;
  });
});
function editCatRow(id) {
  const c = S.master.cats.find(x => x[0] === id); if (!c) return;
  openModal("تعديل تصنيف #" + id, `<div class="form-grid"><label>اسم التصنيف<input id="mdCatName" maxlength="80" autocomplete="off" value="${esc(c[1])}"></label></div>`, async () => {
    const name = $("mdCatName").value.trim();
    if (!name) { toast("أدخل اسم التصنيف.", false); return false; }
    if (!(await confirm_("تعديل التصنيف؟", "تأكيد التعديل"))) return false;
    const j = await call("editCat", { id, name }); toast(j.message, j.ok);
    if (j.ok) {
      c[1] = name;
      if (j.oldName && j.oldName !== name) S.data.items.forEach(i => { if (i[3] === j.oldName) i[3] = name; });
      syncDropdownOptions(); paintCats();
    }
    return j.ok;
  });
}
async function delCatRow(id) {
  const c = S.master.cats.find(x => x[0] === id); if (!c) return;
  if (!(await confirm_("حذف التصنيف «" + c[1] + "»؟", "تأكيد الحذف"))) return;
  const j = await call("delCat", { id }); toast(j.message, j.ok);
  if (j.ok) { S.master.cats = S.master.cats.filter(x => x[0] !== id); syncDropdownOptions(); paintCats(); }
}
$("btnCatExp").addEventListener("click", () => {
  const counts = getCatCounts();
  exportXls("التصنيفات", ["الرقم التسلسلي", "اسم التصنيف", "عدد المواد"], S.master.cats.map(c => [c[0], c[1], String(counts[c[1]] || 0)]));
});
$("btnCatPrint").addEventListener("click", () => window.print());

/* ========== المواد ========== */
function paintItems() {
  const q = ($("itemSearch").value || "").toLowerCase(), fc = $("itemFilterCat").value;
  let rows = S.data.items.slice();
  if (fc) rows = rows.filter(i => i[3] === fc);
  if (q) rows = rows.filter(i => (i[0] + " " + i[1] + " " + i[3]).toLowerCase().includes(q));
  rows = sortRows(rows, S.sort.items);
  const isAdmin = S.user && S.user.isAdmin, canWrite = S.user && S.user.canWrite;
  $("itemsHead").innerHTML = sortHeaders(["الرقم التسلسلي", "اسم المادة", "الوحدة", "التصنيف", "أول المدة", "الرصيد الحالي"], "items") + ((isAdmin || canWrite) ? "<th></th>" : "");
  const showActions = isAdmin || canWrite;
  paint("items", rows, r => {
    const hasOpen = r[6] === 1;
    const opening = !hasOpen ? '<span class="warn">غير محدد</span>' : esc(r[4]);
    const current = r[5] === "" ? "0" : esc(r[5]);
    const canSetOpen = isAdmin || (canWrite && !hasOpen);
    const opts = { edit: isAdmin, del: isAdmin, setOpening: canSetOpen };
    return `<tr><td>${esc(r[0])}</td><td>${esc(r[1])}</td><td>${esc(r[2])}</td><td>${esc(r[3])}</td><td class="num">${opening}</td><td class="num"><b>${current}</b></td>${showActions ? actionsHtml(r[0], opts) : ""}</tr>`;
  }, showActions ? 7 : 6);
}
const onItemFilter = debounce(() => { if (S.pg.items) S.pg.items.page = 1; paintItems(); }, 120);
$("itemSearch").addEventListener("input", onItemFilter);
$("itemFilterCat").addEventListener("change", onItemFilter);
$("btnItemClear").addEventListener("click", () => { $("itemSearch").value = ""; $("itemFilterCat").value = ""; if (S.pg.items) S.pg.items.page = 1; paintItems(); });
$("btnItemNew").addEventListener("click", () => {
  const catsOpts = S.master.cats.map(c => `<option value="${esc(c[1])}">${esc(c[1])}</option>`).join("");
  openModal("إضافة مادة جديدة", `<div class="form-grid"><label>اسم المادة<input id="mdName" maxlength="120" autocomplete="off"></label><label>الوحدة<input id="mdUnit" maxlength="30" autocomplete="off"></label><label>التصنيف<select id="mdCat">${catsOpts}</select></label></div>`, async () => {
    const name = $("mdName").value.trim(), unit = $("mdUnit").value.trim(), category = $("mdCat").value;
    if (!name || !category) { toast("أدخل اسم المادة والتصنيف.", false); return false; }
    if (!(await confirm_("إضافة المادة «" + name + "»؟", "تأكيد الإضافة"))) return false;
    const j = await call("addItem", { name, unit, category }); toast(j.message, j.ok);
    if (j.ok && j.row) { S.data.items.push(j.row); syncDropdownOptions(); paintItems(); }
    return j.ok;
  });
});
function editItemRow(id) {
  const it = S.data.items.find(x => x[0] === id); if (!it) return;
  const catsOpts = S.master.cats.map(c => `<option value="${esc(c[1])}" ${c[1] === it[3] ? "selected" : ""}>${esc(c[1])}</option>`).join("");
  openModal("تعديل مادة #" + id, `<div class="form-grid"><label>اسم المادة<input id="mdName" maxlength="120" autocomplete="off" value="${esc(it[1])}"></label><label>الوحدة<input id="mdUnit" maxlength="30" autocomplete="off" value="${esc(it[2])}"></label><label>التصنيف<select id="mdCat">${catsOpts}</select></label></div>`, async () => {
    const name = $("mdName").value.trim(), unit = $("mdUnit").value.trim(), category = $("mdCat").value;
    if (!name || !category) { toast("أدخل اسم المادة والتصنيف.", false); return false; }
    if (!(await confirm_("تعديل المادة؟", "تأكيد التعديل"))) return false;
    const j = await call("editItem", { id, name, unit, category }); toast(j.message, j.ok);
    if (j.ok) {
      it[1] = name; it[2] = unit; it[3] = category;
      S.data.ops.forEach(o => { if (o[3] === id) o[4] = name; });
      syncDropdownOptions(); paintItems();
    }
    return j.ok;
  });
}
async function delItemRow(id) {
  const it = S.data.items.find(x => x[0] === id); if (!it) return;
  if (!(await confirm_("حذف المادة «" + it[1] + "»؟ لا يمكن التراجع.", "تأكيد الحذف"))) return;
  const j = await call("delItem", { id }); toast(j.message, j.ok);
  if (j.ok) { S.data.items = S.data.items.filter(x => x[0] !== id); syncDropdownOptions(); paintItems(); }
}
function setOpeningRow(id) {
  if (S.currentWh === "ALL") return toast("اختر مستودعاً محدداً لتحديد رصيد أول المدة.", false);
  const it = S.data.items.find(x => x[0] === id); if (!it) return;
  const hasOpen = it[6] === 1;
  if (hasOpen && !(S.user && S.user.isAdmin)) return toast("رصيد أول المدة ثابت ولا يمكن تعديله إلا من قِبل مدير النظام أو عبر التدوير.", false);
  const cur = it[4] || "0";
  openModal("تحديد رصيد أول المدة #" + id + " — " + it[1], `<div class="form-grid"><label>رصيد أول المدة (عدد صحيح ≥ 0)<input id="mdOpening" type="number" min="0" step="1" value="${esc(cur)}"></label><p class="hint">سيتم حفظ هذا الرصيد للمستودع الحالي فقط. بعد الحفظ يصبح ثابتاً ولا يعدَّل إلا من قِبل مدير النظام أو عبر التدوير.</p></div>`, async () => {
    const opening = Number($("mdOpening").value);
    if (!isFinite(opening) || opening < 0 || opening % 1 !== 0) { toast("أدخل عدداً صحيحاً ≥ 0.", false); return false; }
    if (!(await confirm_("حفظ رصيد أول المدة = " + opening + "؟", "تأكيد الحفظ"))) return false;
    const j = await call("setOpening", { whId: S.currentWh, itemId: id, opening }); toast(j.message, j.ok);
    if (j.ok) { it[4] = String(opening); it[5] = String(j.balance); it[6] = 1; paintItems(); }
    return j.ok;
  });
}
$("btnItemExp").addEventListener("click", () => exportXls("المواد", ["الرقم التسلسلي", "اسم المادة", "الوحدة", "التصنيف", "رصيد أول المدة", "الرصيد الحالي"], S.data.items.map(r => [r[0], r[1], r[2], r[3], r[6] === 1 ? r[4] : "-", r[5] || "0"])));
$("btnItemPrint").addEventListener("click", () => window.print());

/* ========== المستندات ========== */
function paintDocs() {
  const q = ($("docSearch").value || "").toLowerCase();
  let rows = q ? S.master.docs.filter(d => (d[0] + " " + d[1]).toLowerCase().includes(q)) : S.master.docs.slice();
  rows = sortRows(rows, S.sort.docs);
  const canEdit = S.user && S.user.isAdmin;
  $("docsHead").innerHTML = sortHeaders(["الرقم التسلسلي", "اسم المستند"], "docs") + (canEdit ? "<th></th>" : "");
  paint("docs", rows, r => `<tr><td>${esc(r[0])}</td><td>${esc(r[1])}</td>${canEdit ? actionsHtml(r[0], { edit: true, del: true }) : ""}</tr>`, canEdit ? 3 : 2);
}
$("docSearch").addEventListener("input", debounce(() => { if (S.pg.docs) S.pg.docs.page = 1; paintDocs(); }, 120));
$("btnDocClear").addEventListener("click", () => { $("docSearch").value = ""; if (S.pg.docs) S.pg.docs.page = 1; paintDocs(); });
$("btnDocNew").addEventListener("click", () => {
  openModal("إضافة مستند", `<div class="form-grid"><label>اسم المستند<input id="mdDocName" maxlength="80" autocomplete="off"></label></div>`, async () => {
    const name = $("mdDocName").value.trim();
    if (!name) { toast("أدخل اسم المستند.", false); return false; }
    if (!(await confirm_("إضافة مستند «" + name + "»؟", "تأكيد الإضافة"))) return false;
    const j = await call("addDoc", { name }); toast(j.message, j.ok);
    if (j.ok && j.row) { S.master.docs.push(j.row); syncDropdownOptions(); paintDocs(); }
    return j.ok;
  });
});
function editDocRow(id) {
  const d = S.master.docs.find(x => x[0] === id); if (!d) return;
  openModal("تعديل مستند #" + id, `<div class="form-grid"><label>اسم المستند<input id="mdDocName" maxlength="80" autocomplete="off" value="${esc(d[1])}"></label></div>`, async () => {
    const name = $("mdDocName").value.trim();
    if (!name) { toast("أدخل اسم المستند.", false); return false; }
    if (!(await confirm_("تعديل المستند؟", "تأكيد التعديل"))) return false;
    const j = await call("editDoc", { id, name }); toast(j.message, j.ok);
    if (j.ok) {
      d[1] = name;
      if (j.oldName && j.oldName !== name) S.data.ops.forEach(o => { if (o[6] === j.oldName) o[6] = name; });
      syncDropdownOptions(); paintDocs();
    }
    return j.ok;
  });
}
async function delDocRow(id) {
  const d = S.master.docs.find(x => x[0] === id); if (!d) return;
  if (!(await confirm_("حذف المستند «" + d[1] + "»؟", "تأكيد الحذف"))) return;
  const j = await call("delDoc", { id }); toast(j.message, j.ok);
  if (j.ok) { S.master.docs = S.master.docs.filter(x => x[0] !== id); syncDropdownOptions(); paintDocs(); }
}
$("btnDocExp").addEventListener("click", () => exportXls("المستندات", ["الرقم التسلسلي", "اسم المستند"], S.master.docs));
$("btnDocPrint").addEventListener("click", () => window.print());

/* ========== الجهات ========== */
function paintEnts() {
  const q = ($("entSearch").value || "").toLowerCase();
  let rows = q ? S.master.ents.filter(e => (e[0] + " " + e[1]).toLowerCase().includes(q)) : S.master.ents.slice();
  rows = sortRows(rows, S.sort.ents);
  const canEdit = S.user && S.user.isAdmin;
  $("entsHead").innerHTML = sortHeaders(["الرقم التسلسلي", "اسم الجهة", "عدد المواد الموردة منها", "عدد المواد الموردة إليها"], "ents") + (canEdit ? "<th></th>" : "");
  paint("ents", rows, r => `<tr><td>${esc(r[0])}</td><td>${esc(r[1])}</td><td class="num"><span class="tag in">${esc(r[2] || "0")}</span></td><td class="num"><span class="tag out">${esc(r[3] || "0")}</span></td>${canEdit ? actionsHtml(r[0], { edit: true, del: true }) : ""}</tr>`, canEdit ? 5 : 4);
}
$("entSearch").addEventListener("input", debounce(() => { if (S.pg.ents) S.pg.ents.page = 1; paintEnts(); }, 120));
$("btnEntClear").addEventListener("click", () => { $("entSearch").value = ""; if (S.pg.ents) S.pg.ents.page = 1; paintEnts(); });
$("btnEntNew").addEventListener("click", () => {
  openModal("إضافة جهة", `<div class="form-grid"><label>اسم الجهة<input id="mdEntName" maxlength="100" autocomplete="off"></label></div>`, async () => {
    const name = $("mdEntName").value.trim();
    if (!name) { toast("أدخل اسم الجهة.", false); return false; }
    if (!(await confirm_("إضافة جهة «" + name + "»؟", "تأكيد الإضافة"))) return false;
    const j = await call("addEnt", { name }); toast(j.message, j.ok);
    if (j.ok && j.row) { S.master.ents.push(j.row); syncDropdownOptions(); paintEnts(); }
    return j.ok;
  });
});
function editEntRow(id) {
  const e = S.master.ents.find(x => x[0] === id); if (!e) return;
  openModal("تعديل جهة #" + id, `<div class="form-grid"><label>اسم الجهة<input id="mdEntName" maxlength="100" autocomplete="off" value="${esc(e[1])}"></label></div>`, async () => {
    const name = $("mdEntName").value.trim();
    if (!name) { toast("أدخل اسم الجهة.", false); return false; }
    if (!(await confirm_("تعديل اسم الجهة؟", "تأكيد التعديل"))) return false;
    const j = await call("editEnt", { id, name }); toast(j.message, j.ok);
    if (j.ok) {
      e[1] = name;
      if (j.oldName && j.oldName !== name) S.data.ops.forEach(o => { if (o[11] === j.oldName) o[11] = name; });
      syncDropdownOptions(); paintEnts();
    }
    return j.ok;
  });
}
async function delEntRow(id) {
  const e = S.master.ents.find(x => x[0] === id); if (!e) return;
  if (!(await confirm_("حذف الجهة «" + e[1] + "»؟", "تأكيد الحذف"))) return;
  const j = await call("delEnt", { id }); toast(j.message, j.ok);
  if (j.ok) { S.master.ents = S.master.ents.filter(x => x[0] !== id); syncDropdownOptions(); paintEnts(); }
}
$("btnEntExp").addEventListener("click", () => exportXls("الجهات", ["الرقم التسلسلي", "اسم الجهة", "عدد المواد الموردة منها", "عدد المواد الموردة إليها"], S.master.ents.map(r => [r[0], r[1], r[2] || "0", r[3] || "0"])));
$("btnEntPrint").addEventListener("click", () => window.print());

/* ========== المستودعات (للمدير فقط) ========== */
async function refreshWhList() {
  const init = await call("init", {});
  if (init.ok) { S.whs = init.warehouses || []; buildWhSelector(); }
}
async function loadWhs() {
  if (!(S.user && S.user.isAdmin)) return;
  const j = await call("listWh", {});
  if (!j.ok) return toast(j.message, false);
  S._whList = j.warehouses;
  $("whsHead").innerHTML = "<th>ID</th><th>اسم المستودع</th><th>الحالة</th><th>تاريخ الإنشاء</th><th></th>";
  paint("whs", j.warehouses, w => `<tr><td>${esc(w.id)}</td><td>${esc(w.name)}</td><td><span class="tag ${w.status === "نشط" ? "in" : "out"}">${esc(w.status)}</span></td><td>${esc(w.createdAt)}</td>${actionsHtml(w.id, { edit: true, del: true })}</tr>`, 5);
}
$("btnWhNew").addEventListener("click", () => {
  openModal("إنشاء مستودع جديد", `<div class="form-grid"><label>اسم المستودع<input id="mdWhName" maxlength="80" autocomplete="off"></label></div>`, async () => {
    const name = $("mdWhName").value.trim();
    if (!name) { toast("أدخل اسم المستودع.", false); return false; }
    if (!(await confirm_("سيتم إنشاء ملف Google Sheet جديد باسم «مستودع - " + name + "». متابعة؟", "تأكيد الإنشاء"))) return false;
    const j = await call("addWh", { name }); toast(j.message, j.ok);
    if (j.ok) { await refreshWhList(); await loadWhs(); }
    return j.ok;
  });
});
function editWhRow(id) {
  const w = (S._whList || []).find(x => x.id === id); if (!w) return;
  openModal("تعديل مستودع #" + id, `<div class="form-grid"><label>اسم المستودع<input id="mdWhName" maxlength="80" autocomplete="off" value="${esc(w.name)}"></label><label>الحالة<select id="mdWhStatus"><option ${w.status === "نشط" ? "selected" : ""}>نشط</option><option ${w.status === "متوقف" ? "selected" : ""}>متوقف</option></select></label></div>`, async () => {
    const name = $("mdWhName").value.trim(), status = $("mdWhStatus").value;
    if (!name) { toast("أدخل اسم المستودع.", false); return false; }
    if (!(await confirm_("تعديل المستودع؟", "تأكيد التعديل"))) return false;
    const j = await call("editWh", { id, name, status }); toast(j.message, j.ok);
    if (j.ok) { await refreshWhList(); await loadWhs(); }
    return j.ok;
  });
}
async function delWhRow(id) {
  const w = (S._whList || []).find(x => x.id === id); if (!w) return;
  if (!(await confirm_("سيتم حذف المستودع «" + w.name + "» من القائمة (لن يُحذف ملف Google Sheet). متابعة؟", "تأكيد الحذف"))) return;
  const j = await call("delWh", { id }); toast(j.message, j.ok);
  if (j.ok) { await refreshWhList(); await loadWhs(); }
}
$("btnWhExp").addEventListener("click", () => exportXls("المستودعات", ["ID", "اسم المستودع", "الحالة", "تاريخ الإنشاء"], (S._whList || []).map(w => [w.id, w.name, w.status, w.createdAt])));
$("btnWhPrint").addEventListener("click", () => window.print());

/* ========== التقارير ========== */
function paintReports() {
  const rows = filterMovList(S.data.ops, "reports"), isAll = S.currentWh === "ALL";
  let ai = 0, ao = 0;
  rows.forEach(r => { const q = Number(r[5]) || 0; if (r[2] === "إدخال") ai += q; else if (r[2] === "إخراج") ao += q; });
  $("rpSum").innerHTML = `عدد الحركات: <b>${rows.length}</b> | إجمالي الإدخال: <b>${ai}</b> | إجمالي الإخراج: <b>${ao}</b>`;
  $("reportsHead").innerHTML = sortHeaders(MOV_COLS, "reports") + (isAll ? "<th>المستودع</th>" : "");
  const allRepMap = isAll ? new Map(rows.map((row, idx) => [row, idx + 1])) : null;
  paint("reports", rows, r => `<tr><td class="num">${esc(isAll ? allRepMap.get(r) : r[0])}</td><td>${esc(r[1])}</td><td><span class="tag ${r[2] === "إدخال" ? "in" : "out"}">${esc(r[2])}</span></td><td>${esc(r[3])}</td><td>${esc(r[4])}</td><td class="num">${esc(r[5])}</td><td>${esc(r[6])}</td><td>${esc(r[11] || "-")}</td><td>${esc(r[7])}</td><td>${esc(r[8])}</td><td>${esc(r[9])}</td><td>${esc(r[10])}</td>${isAll ? `<td>${esc(r[12] || "")}</td>` : ""}</tr>`, isAll ? 13 : 12);
}
const onRepFilter = debounce(() => {
  S.filters.reports = { type: $("rfType").value, status: $("rfStatus").value, item: $("rfItem").value, doc: $("rfDoc").value, entity: $("rfEntity").value, user: $("rfUser").value, dateFrom: $("rfDateFrom").value, dateTo: $("rfDateTo").value, q: $("rfQ").value };
  if (S.pg.reports) S.pg.reports.page = 1;
  paintReports();
}, 120);
["rfType", "rfStatus", "rfItem", "rfDoc", "rfEntity", "rfUser", "rfDateFrom", "rfDateTo", "rfQ"].forEach(id => {
  const el = $(id); if (!el) return;
  el.addEventListener("input", onRepFilter);
  el.addEventListener("change", onRepFilter);
});
$("btnRepClear").addEventListener("click", () => {
  ["rfType", "rfStatus", "rfItem", "rfDoc", "rfEntity", "rfUser", "rfDateFrom", "rfDateTo", "rfQ"].forEach(id => { if ($(id)) $(id).value = ""; });
  S.filters.reports = { type: "", status: "", item: "", doc: "", entity: "", user: "", dateFrom: "", dateTo: "", q: "" };
  if (S.pg.reports) S.pg.reports.page = 1;
  paintReports();
});
$("btnRepPrint").addEventListener("click", () => window.print());
$("btnRepExp").addEventListener("click", async () => {
  let source = S.data.ops;
  if (S.data.truncated && S.currentWh) {
    const j = await call("snapshot", { whId: S.currentWh, all: true });
    if (j.ok && j.operations) source = j.operations;
  }
  const isAll = S.currentWh === "ALL";
  const rows = filterMovList(source, "reports").map((r, idx) => {
    const rowOut = [isAll ? String(idx + 1) : r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[11] || "", r[7], r[8], r[9], r[10]];
    if (isAll) rowOut.push(r[12] || "");
    return rowOut;
  });
  const head = [...MOV_COLS]; if (isAll) head.push("المستودع");
  exportXls("تقرير_الحركات", head, rows);
});

/* ========== تقرير المتوفر وتقرير غير المتوفر ========== */
function getAvailRows() {
  const q = ($("availSearch").value || "").toLowerCase(), fc = $("availFilterCat").value;
  let rows = S.data.items.filter(r => (Number(r[5]) || 0) > 0);
  if (fc) rows = rows.filter(r => r[3] === fc);
  if (q) rows = rows.filter(r => (r[0] + " " + r[1] + " " + r[3]).toLowerCase().includes(q));
  return sortRows(rows, S.sort.avail);
}
function paintAvail() {
  const rows = getAvailRows(), isAll = S.currentWh === "ALL";
  const totalQty = rows.reduce((acc, r) => acc + (Number(r[5]) || 0), 0);
  $("availSum").innerHTML = `${isAll ? "إجمالي المواد المتوفرة في جميع المستودعات" : "المواد المتوفرة في المستودع المحدد"}: <b>${rows.length}</b> مادة | إجمالي الكميات: <b>${totalQty}</b>`;
  $("availHead").innerHTML = sortHeaders(["الرقم التسلسلي", "اسم المادة", "الوحدة", "التصنيف", "أول المدة", isAll ? "العدد الكلي المتوفر" : "الكمية المتوفرة"], "avail");
  paint("avail", rows, r => `<tr><td class="num">${esc(r[0])}</td><td>${esc(r[1])}</td><td>${esc(r[2])}</td><td>${esc(r[3])}</td><td class="num">${r[6] === 1 ? esc(r[4]) : "-"}</td><td class="num"><span class="tag in"><b>${esc(r[5])}</b></span></td></tr>`, 6);
}
const onAvailFilter = debounce(() => { if (S.pg.avail) S.pg.avail.page = 1; paintAvail(); }, 120);
$("availSearch").addEventListener("input", onAvailFilter);
$("availFilterCat").addEventListener("change", onAvailFilter);
$("btnAvailClear").addEventListener("click", () => { $("availSearch").value = ""; $("availFilterCat").value = ""; if (S.pg.avail) S.pg.avail.page = 1; paintAvail(); });
$("btnAvailPrint").addEventListener("click", () => window.print());
$("btnAvailExp").addEventListener("click", () => {
  const isAll = S.currentWh === "ALL";
  const rows = getAvailRows().map(r => [r[0], r[1], r[2], r[3], r[6] === 1 ? r[4] : "-", r[5] || "0"]);
  exportXls("تقرير_المتوفر", ["الرقم التسلسلي", "اسم المادة", "الوحدة", "التصنيف", "رصيد أول المدة", isAll ? "العدد الكلي المتوفر" : "الكمية المتوفرة"], rows);
});

function getUnavailRows() {
  const q = ($("unavailSearch").value || "").toLowerCase(), fc = $("unavailFilterCat").value;
  let rows = S.data.items.filter(r => (Number(r[5]) || 0) <= 0);
  if (fc) rows = rows.filter(r => r[3] === fc);
  if (q) rows = rows.filter(r => (r[0] + " " + r[1] + " " + r[3]).toLowerCase().includes(q));
  return sortRows(rows, S.sort.unavail);
}
function paintUnavail() {
  const rows = getUnavailRows(), isAll = S.currentWh === "ALL";
  $("unavailSum").innerHTML = `${isAll ? "المواد غير المتوفرة أبداً في كل المستودعات" : "المواد غير المتوفرة في المستودع المحدد"}: <b>${rows.length}</b> مادة`;
  $("unavailHead").innerHTML = sortHeaders(["الرقم التسلسلي", "اسم المادة", "الوحدة", "التصنيف", "أول المدة", "الرصيد الحالي"], "unavail");
  paint("unavail", rows, r => `<tr><td class="num">${esc(r[0])}</td><td>${esc(r[1])}</td><td>${esc(r[2])}</td><td>${esc(r[3])}</td><td class="num">${r[6] === 1 ? esc(r[4]) : '<span class="warn">غير محدد</span>'}</td><td class="num"><span class="tag out">0</span></td></tr>`, 6);
}
const onUnavailFilter = debounce(() => { if (S.pg.unavail) S.pg.unavail.page = 1; paintUnavail(); }, 120);
$("unavailSearch").addEventListener("input", onUnavailFilter);
$("unavailFilterCat").addEventListener("change", onUnavailFilter);
$("btnUnavailClear").addEventListener("click", () => { $("unavailSearch").value = ""; $("unavailFilterCat").value = ""; if (S.pg.unavail) S.pg.unavail.page = 1; paintUnavail(); });
$("btnUnavailPrint").addEventListener("click", () => window.print());
$("btnUnavailExp").addEventListener("click", () => {
  const rows = getUnavailRows().map(r => [r[0], r[1], r[2], r[3], r[6] === 1 ? r[4] : "غير محدد", r[5] || "0"]);
  exportXls("تقرير_غير_المتوفر", ["الرقم التسلسلي", "اسم المادة", "الوحدة", "التصنيف", "رصيد أول المدة", "الرصيد الحالي"], rows);
});

/* ========== المستخدمون (بدون بريد إلكتروني + إظهار كلمة المرور + منع autofill) ========== */
function buildWhDropdownHtml(selectedIds) {
  const sel = new Set((selectedIds || []).map(String));
  const label = sel.size ? S.whs.filter(w => sel.has(String(w.id))).map(w => w.name).join("، ") : "اختر المستودعات…";
  const opts = S.whs.map(w => `<label class="ms-item"><input type="checkbox" value="${esc(w.id)}" ${sel.has(String(w.id)) ? "checked" : ""}><span>${esc(w.name)}</span></label>`).join("");
  return `<div class="ms-wrap" id="mdUsWhWrap"><button type="button" class="ms-btn" id="mdUsWhBtn">${esc(label || "اختر المستودعات…")}</button><div class="ms-menu">${opts || '<div class="hint" style="padding:8px">لا توجد مستودعات</div>'}</div></div>`;
}
function bindUserRoleAndWh() {
  const roleEl = $("mdUsRole"), boxEl = $("mdUsWhBox"), wrapEl = $("mdUsWhWrap"), btnEl = $("mdUsWhBtn");
  const syncRole = () => { if (boxEl) boxEl.hidden = roleEl.value === "مدير"; };
  roleEl.addEventListener("change", syncRole);
  syncRole();
  if (wrapEl && btnEl) {
    wrapEl.addEventListener("change", () => {
      const checked = [...wrapEl.querySelectorAll("input[type=checkbox]:checked")].map(c => c.nextElementSibling.textContent);
      btnEl.textContent = checked.length ? checked.join("، ") : "اختر المستودعات…";
    });
  }
}
async function loadUsers() {
  const j = await call("listUsers", {}); if (!j.ok) return toast(j.message, false);
  S.users = j.users;
  $("usersHead").innerHTML = "<th>المعرف</th><th>اسم المستخدم</th><th>الاسم الكامل</th><th>الصلاحية</th><th>المستودعات</th><th>حالة الاتصال</th><th></th>";
  paint("users", S.users, u => {
    const whNames = u.role === "مدير" ? "الكل" : u.warehouses.map(wid => { const f = S.whs.find(w => String(w.id) === String(wid)); return f ? f.name : wid; }).join("، ");
    const statusHtml = u.online
      ? `<span class="tag in">متصل حالياً</span>${u.isSelf ? "" : ` <button class="btn-sm danger" data-rowact="kick" data-id="${esc(u.username)}" title="فصل المستخدم">فصل</button>`}`
      : `<span class="tag">غير متصل</span>`;
    return `<tr><td>${esc(u.id)}</td><td>${esc(u.username)}</td><td>${esc(u.fullName)}</td><td>${esc(u.role)}</td><td>${esc(whNames)}</td><td>${statusHtml}</td>${actionsHtml(u.id, { edit: true, del: true })}</tr>`;
  }, 7);
}
async function kickOnlineUser(username) {
  if (!(await confirm_("فصل جلسة المستخدم «" + username + "»؟ سيُطلب منه تسجيل الدخول مجدداً.", "تأكيد الفصل"))) return;
  const j = await call("kickUser", { username });
  toast(j.message, j.ok);
  if (j.ok) await loadUsers();
}
$("btnUserRef").addEventListener("click", loadUsers);
$("btnUserNew").addEventListener("click", () => {
  openModal("إضافة مستخدم", `<div class="form-grid">
    <label>اسم المستخدم<input id="mdUsName" maxlength="40" autocomplete="off"></label>
    <label>الاسم الكامل<input id="mdUsFull" maxlength="80" autocomplete="off"></label>
    <label>كلمة المرور (8+)<input id="mdUsPass" type="password" maxlength="100" autocomplete="new-password"></label>
    <label class="chk-inline"><input type="checkbox" id="mdShowUsPw"> إظهار كلمة المرور</label>
    <label>الصلاحية<select id="mdUsRole"><option>أمين مستودع</option><option>مشاهد</option><option>مدير</option></select></label>
    <label id="mdUsWhBox">المستودعات المسموحة${buildWhDropdownHtml([])}</label>
  </div>`, async () => {
    const data = {
      username: $("mdUsName").value.trim(), fullName: $("mdUsFull").value.trim(),
      password: $("mdUsPass").value, role: $("mdUsRole").value,
      warehouses: [...$("mdUsWhWrap").querySelectorAll("input[type=checkbox]:checked")].map(c => c.value)
    };
    if (!data.username || data.password.length < 8) { toast("تحقق من اسم المستخدم وكلمة المرور (8+ أحرف).", false); return false; }
    if (!(await confirm_("حفظ بيانات المستخدم؟", "تأكيد الحفظ"))) return false;
    const j = await call("saveUser", data); toast(j.message, j.ok);
    if (j.ok) await loadUsers();
    return j.ok;
  });
  bindUserRoleAndWh();
  bindShowPassword("mdShowUsPw", ["mdUsPass"]);
});
function editUserRow(id) {
  const u = S.users.find(x => x.id === id); if (!u) return;
  openModal("تعديل مستخدم #" + id, `<div class="form-grid">
    <label>اسم المستخدم<input id="mdUsName" maxlength="40" autocomplete="off" value="${esc(u.username)}"></label>
    <label>الاسم الكامل<input id="mdUsFull" maxlength="80" autocomplete="off" value="${esc(u.fullName)}"></label>
    <label>كلمة المرور الجديدة (اتركها فارغة لعدم التغيير)<input id="mdUsPass" type="password" maxlength="100" autocomplete="new-password"></label>
    <label class="chk-inline"><input type="checkbox" id="mdShowUsPw"> إظهار كلمة المرور</label>
    <label>الصلاحية<select id="mdUsRole"><option ${u.role === "أمين مستودع" ? "selected" : ""}>أمين مستودع</option><option ${u.role === "مشاهد" ? "selected" : ""}>مشاهد</option><option ${u.role === "مدير" ? "selected" : ""}>مدير</option></select></label>
    <label id="mdUsWhBox">المستودعات المسموحة${buildWhDropdownHtml(u.warehouses)}</label>
  </div>`, async () => {
    const data = {
      id, username: $("mdUsName").value.trim(), fullName: $("mdUsFull").value.trim(),
      password: $("mdUsPass").value, role: $("mdUsRole").value,
      warehouses: [...$("mdUsWhWrap").querySelectorAll("input[type=checkbox]:checked")].map(c => c.value)
    };
    if (!data.username) { toast("أدخل اسم المستخدم.", false); return false; }
    if (!(await confirm_("تعديل بيانات المستخدم؟", "تأكيد التعديل"))) return false;
    const j = await call("saveUser", data); toast(j.message, j.ok);
    if (j.ok) await loadUsers();
    return j.ok;
  });
  bindUserRoleAndWh();
  bindShowPassword("mdShowUsPw", ["mdUsPass"]);
}
async function delUserRow(id) {
  const u = S.users.find(x => x.id === id); if (!u) return;
  if (!(await confirm_("حذف المستخدم «" + u.username + "»؟", "تأكيد الحذف"))) return;
  const j = await call("delUser", { id }); toast(j.message, j.ok);
  if (j.ok) await loadUsers();
}
$("btnUserExp").addEventListener("click", () => exportXls("المستخدمون", ["المعرف", "اسم المستخدم", "الاسم الكامل", "الصلاحية", "المستودعات", "الحالة"], S.users.map(u => [u.id, u.username, u.fullName, u.role, u.role === "مدير" ? "الكل" : u.warehouses.join("، "), u.online ? "متصل حالياً" : "غير متصل"])));
$("btnUserPrint").addEventListener("click", () => window.print());

/* ========== سجل العمليات ========== */
function filteredLogRows() {
  if (S.currentWh === "ALL") return S.editLog;
  const wh = S.whs.find(w => String(w.id) === String(S.currentWh));
  if (!wh) return S.editLog;
  return S.editLog.filter(r => r[2] === wh.name);
}
function paintLog() {
  $("logHead").innerHTML = "<th>الوقت</th><th>المستخدم</th><th>المستودع</th><th>الجدول</th><th>العملية</th><th>رقم السجل</th><th>التفاصيل</th>";
  paint("log", filteredLogRows(), r => `<tr><td>${esc(r[0])}</td><td>${esc(r[1])}</td><td>${esc(r[2])}</td><td>${esc(r[3])}</td><td>${esc(r[4])}</td><td>${esc(r[5])}</td><td>${esc(r[6])}</td></tr>`, 7);
}
async function loadLog() {
  const j = await call("getLog", { limit: 1000 }); if (!j.ok) return toast(j.message, false);
  S.editLog = j.rows || [];
  paintLog();
}
$("btnLogExp").addEventListener("click", () => exportXls("سجل_العمليات", ["الوقت", "المستخدم", "المستودع", "الجدول", "العملية", "رقم السجل", "التفاصيل"], filteredLogRows()));
$("btnLogPrint").addEventListener("click", () => window.print());

/* ========== التدوير (سنة مفتوحة) ========== */
function paintRoll() {
  $("rollWhName").textContent = S.currentWh === "ALL" ? "— (اختر مستودعاً محدداً)" : ($("whSel").selectedOptions[0] || {}).text || "";
  const inp = $("rollYear");
  if (inp && !inp.value) inp.value = String(new Date().getFullYear());
}
$("btnRoll").addEventListener("click", async () => {
  if (S.currentWh === "ALL") return toast("اختر مستودعاً محدداً للتدوير.", false);
  const whName = ($("whSel").selectedOptions[0] || {}).text || "";
  const year = String($("rollYear").value || "").trim();
  if (!/^\d{4}$/.test(year)) return toast("أدخل سنة تدوير صحيحة من 4 أرقام (مثلاً 2026).", false);
  if (!(await confirm_("سيتم ترحيل رصيد المستودع «" + whName + "» لسنة " + year + " ووسم الحركات الفعالة بـ «مُدوّر " + year + "». متابعة؟", "تأكيد التدوير"))) return;
  const j = await call("rollover", { whId: S.currentWh, year });
  toast(j.message, j.ok);
  if (j.ok) await loadSnapshot();
});

/* ========== النسخ الاحتياطي (Drive + ZIP للشيتات محلياً) ========== */
function paintBackups() {
  $("backupHead").innerHTML = "<th>الرقم</th><th>التاريخ والوقت</th><th>المنفذ</th><th>عدد الملفات</th><th>اسم المجلد</th><th>النوع</th><th>الرابط</th>";
  paint("backup", S.backups, r => `<tr><td class="num">${esc(r[0])}</td><td>${esc(r[1])}</td><td>${esc(r[2])}</td><td class="num">${esc(r[3])}</td><td>${esc(r[4])}</td><td><span class="tag">${esc(r[6] || "يدوي")}</span></td><td>${r[5] ? `<a href="${esc(r[5])}" target="_blank" rel="noopener">فتح في Drive</a>` : "-"}</td></tr>`, 7);
  const autoBtn = $("btnBackupAuto");
  if (autoBtn) {
    autoBtn.textContent = S.autoBackup ? "⏸ إيقاف النسخ الاحتياطي التلقائي اليومي" : "⏰ تفعيل النسخ الاحتياطي التلقائي اليومي";
    autoBtn.className = S.autoBackup ? "danger" : "sub";
  }
  const stEl = $("backupStatus");
  if (stEl) stEl.textContent = S.autoBackup ? "النسخ الاحتياطي التلقائي اليومي مفعّل (الساعة 2:00 صباحاً)." : "النسخ الاحتياطي التلقائي اليومي غير مفعّل.";
}
async function loadBackups() {
  if (!(S.user && S.user.isAdmin)) return;
  const j = await call("listBackups", {});
  if (!j.ok) return toast(j.message, false);
  S.backups = j.rows || [];
  S.autoBackup = !!j.autoBackup;
  paintBackups();
}
$("btnBackupDrive").addEventListener("click", async () => {
  if (!(await confirm_("سيتم نسخ الملف المركزي وجميع ملفات المستودعات إلى مجلد النسخ الاحتياطية في Google Drive. متابعة؟", "تأكيد النسخ الاحتياطي"))) return;
  const j = await call("createBackup", {});
  toast(j.message, j.ok);
  if (j.ok) await loadBackups();
});
$("btnBackupZip").addEventListener("click", async () => {
  const j = await call("exportBackupZip", {});
  if (!j.ok) return toast(j.message, false);
  const bin = atob(j.zipBase64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const blob = new Blob([bytes], { type: "application/zip" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = j.filename || ("WMS_Sheets_Backup_" + new Date().toISOString().slice(0, 10) + ".zip");
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  toast(`تم تنزيل ملف النسخة الاحتياطية (${j.count} ملفات) بصيغة ZIP بنجاح.`, true);
});
$("btnBackupAuto").addEventListener("click", async () => {
  const nextState = !S.autoBackup;
  const msg = nextState ? "تفعيل النسخ الاحتياطي التلقائي اليومي إلى Google Drive الساعة 2:00 صباحاً؟" : "إيقاف النسخ الاحتياطي التلقائي اليومي؟";
  if (!(await confirm_(msg, "النسخ التلقائي"))) return;
  const j = await call("toggleAutoBackup", { enable: nextState });
  toast(j.message, j.ok);
  if (j.ok) { S.autoBackup = !!j.autoBackup; paintBackups(); }
});

/* ========== تصدير Excel حقيقي بصيغة .xlsx (OOXML بدون أي رسالة تحذير) ========== */
const CRC_TBL = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TBL[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function buildZipBlob(entries) {
  const enc = new TextEncoder();
  const locals = [], centrals = [];
  let offset = 0;
  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const data = typeof e.data === "string" ? enc.encode(e.data) : e.data;
    const crc = crc32(data);
    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);
    locals.push(lh, data);

    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);
    centrals.push(ch);

    offset += lh.length + data.length;
  }
  const centralSize = centrals.reduce((s, b) => s + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  return new Blob([...locals, ...centrals, eocd], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
}
function xmlEsc(s) {
  return String(s == null ? "" : s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]));
}
function colLetter(idx) {
  let s = "", n = idx + 1;
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}
function exportXls(name, head, rows) {
  const makeRow = (arr, rNum, isHead) => {
    const cells = arr.map((v, cIdx) => {
      const ref = colLetter(cIdx) + rNum;
      let s = String(v == null ? "" : v);
      if (!isHead && /^[=+\-@]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s;
      const isNum = !isHead && /^-?\d+(\.\d+)?$/.test(s);
      if (isNum) return `<c r="${ref}" s="1"><v>${s}</v></c>`;
      return `<c r="${ref}" s="${isHead ? 2 : 1}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(s)}</t></is></c>`;
    }).join("");
    return `<row r="${rNum}">${cells}</row>`;
  };
  const sheetRows = [makeRow(head, 1, true), ...rows.map((r, i) => makeRow(r, i + 2, false))].join("");
  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView rightToLeft="1" workbookViewId="0"/></sheetViews><sheetData>${sheetRows}</sheetData></worksheet>`;
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Arial"/></font><font><b/><sz val="11"/><color rgb="FF0369A1"/><name val="Arial"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFD9EEF9"/></patternFill></fill></fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FFCBD5E1"/></left><right style="thin"><color rgb="FFCBD5E1"/></right><top style="thin"><color rgb="FFCBD5E1"/></top><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/></cellXfs></styleSheet>`;
  const wbXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="تقرير" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
  const ctXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`;

  const blob = buildZipBlob([
    { name: "[Content_Types].xml", data: ctXml },
    { name: "_rels/.rels", data: rootRels },
    { name: "xl/workbook.xml", data: wbXml },
    { name: "xl/_rels/workbook.xml.rels", data: wbRels },
    { name: "xl/styles.xml", data: stylesXml },
    { name: "xl/worksheets/sheet1.xml", data: sheetXml }
  ]);
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name + "_" + new Date().toISOString().slice(0, 10) + ".xlsx";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

/* ========== Enter: نقل للحقل التالي ========== */
document.addEventListener("keydown", e => {
  if (e.key !== "Enter" || e.shiftKey || e.ctrlKey) return;
  if (e.target.closest("#loginForm")) return;
  const el = e.target;
  if (!el || !["INPUT", "SELECT"].includes(el.tagName)) return;
  if (el.id === "mdMvItem") return;
  e.preventDefault();
  const container = el.closest(".form-row") || el.closest(".form-grid") || el.closest(".card");
  if (!container) return;
  const fields = [...container.querySelectorAll("input:not([readonly]):not([type=checkbox]),select")].filter(x => x.offsetParent !== null);
  const idx = fields.indexOf(el);
  if (idx >= 0 && idx < fields.length - 1) fields[idx + 1].focus();
  else if (el.id === "mdMvNotes" && !$("mdSave").disabled) $("mdSave").focus();
});

/* ========== SW + boot ========== */
if ("serviceWorker" in navigator) window.addEventListener("load", () => navigator.serviceWorker.register("./sw.js").catch(() => {}));
(async function boot() {
  if (!S.token) return showLogin();
  const j = await call("init", {});
  if (j.ok) enterApp(j);
  else if (j.code === "AUTH") { S.token = ""; sessionStorage.removeItem("wms_t"); showLogin(); $("loginErr").textContent = j.message || ""; }
  else { showLogin(); $("loginErr").textContent = j.message || "تعذّر الاتصال بالخادم."; }
})();

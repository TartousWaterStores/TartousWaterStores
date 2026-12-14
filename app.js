"use strict";
/* حماية من التضمين داخل إطار (Clickjacking): CSP عبر meta لا يدعم frame-ancestors */
if (window.top !== window.self) { document.documentElement.innerHTML = ""; throw new Error("framed"); }
const API = "https://script.google.com/macros/s/AKfycbwJPd74iVawG4P-w2bOmFEfTuVugP2cYA4VhBSkz0K5EHNFo7l1Wqx2FcesgvCH6I4uyw/exec";
const PAGE = 50, IDLE_MS = 15 * 60 * 1000, PENDING_KEY = "wms_pending_ops";
const $ = id => document.getElementById(id);
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
/* تاريخ محلي بصيغة yyyy-mm-dd (toISOString يعطي توقيت UTC ويُنتج تاريخ الأمس بين 00:00 و03:00 بتوقيت دمشق) */
function localDate(d) { d = d || new Date(); const p = n => String(n).padStart(2, "0"); return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()); }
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
/* الحركات المعلّقة تخص المستخدم الذي أنشأها فقط (منع إرسالها باسم مستخدم آخر على نفس المتصفح) */
const isMine = x => !x.owner || (S.user && x.owner === S.user.username);
function enqueuePendingOp(item) {
  const list = readPendingOps().filter(x => x.clientUuid !== item.clientUuid);
  list.push(item);
  writePendingOps(list);
}
function removePendingOp(clientUuid) {
  const list = readPendingOps().filter(x => x.clientUuid !== clientUuid);
  writePendingOps(list);
}
function renderPendingBanner() {
  const box = $("pendingBanner");
  if (!box) return;
  const list = readPendingOps().filter(isMine);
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
  sort: {
    movs: { col: 1, dir: -1 }, reports: { col: 1, dir: -1 },
    avail: { col: 1, dir: 1 }, unavail: { col: 1, dir: 1 }, stagnant: { col: 1, dir: 1 },
    items: { col: 1, dir: 1 }, cats: { col: 1, dir: 1 }, docs: { col: 1, dir: 1 }, ents: { col: 1, dir: 1 }
  },
  filters: {
    movs: { type: [], status: [], item: [], doc: [], docNo: [], entity: [], user: [], dateFrom: "", dateTo: "", q: "" },
    reports: { type: [], status: [], item: [], doc: [], docNo: [], entity: [], user: [], dateFrom: "", dateTo: "", q: "" },
    cats: { status: [], q: "" },
    items: { cat: [], status: [], q: "" },
    docs: { status: [], q: "" },
    ents: { status: [], q: "" },
    avail: { cat: [], q: "" },
    unavail: { cat: [], q: "" },
    stagnant: { cat: [], q: "" }
  },
  currentNav: "movs"
};

const TITLES = {
  cats: "التصنيفات", items: "المواد", docs: "المستندات", ents: "الجهات", whs: "المستودعات",
  movs: "جدول الحركات", roll: "تدوير الرصيد",
  reports: "تقرير الحركات", avail: "المواد المتوفرة", unavail: "المواد غير المتوفرة", stagnant: "تقرير المواد الراكدة", log: "سجل العمليات",
  users: "المستخدمون", backup: "النسخ الاحتياطي"
};
const MAIN_GROUPS = {
  master: ["cats", "items", "docs", "ents", "whs"],
  ops: ["movs", "roll"],
  reports: ["reports", "avail", "unavail", "stagnant", "log"],
  settings: ["users", "backup"]
};
const ADMIN_NAV = ["roll", "users", "log", "whs", "backup"];
const NO_WH_PICKER = ["cats", "docs", "ents", "whs", "users", "backup"];

let idleT, toastT, pend = 0, syncing = false;

/* ========== مكون التصفية متعدد الخيارات مع بحث داخلي ========== */
const MF_INSTANCES = {};
function initMultiFilter(wrapId, defaultLabel, options, onChange) {
  const wrap = $(wrapId);
  if (!wrap) return;
  const prevSel = MF_INSTANCES[wrapId] ? new Set(MF_INSTANCES[wrapId].getValues()) : new Set();
  const normAr = s => String(s || "").toLowerCase().replace(/[أإآ]/g, "ا").replace(/ة/g, "ه").replace(/ى/g, "ي");
  const optsHtml = options.map(o => {
    const val = typeof o === "string" ? o : o.value;
    const lbl = typeof o === "string" ? o : o.label;
    return `<label class="ms-item" data-lbl="${esc(normAr(lbl))}"><input type="checkbox" value="${esc(val)}" ${prevSel.has(val) ? "checked" : ""}><span>${esc(lbl)}</span></label>`;
  }).join("");

  wrap.innerHTML = `<button type="button" class="ms-btn"></button><div class="ms-menu"><input type="search" class="ms-search" autocomplete="off" placeholder="بحث ضمن القائمة…"><div class="ms-list">${optsHtml || '<div class="hint" style="padding:6px">لا توجد خيارات</div>'}</div></div>`;

  const btn = wrap.querySelector(".ms-btn");
  const searchEl = wrap.querySelector(".ms-search");
  const listEl = wrap.querySelector(".ms-list");

  const getValues = () => [...listEl.querySelectorAll("input[type=checkbox]:checked")].map(c => c.value);
  const updateLabel = () => {
    const checked = [...listEl.querySelectorAll("input[type=checkbox]:checked")];
    if (!checked.length) {
      btn.textContent = defaultLabel;
      btn.classList.remove("has-val");
    } else if (checked.length <= 2) {
      btn.textContent = checked.map(c => c.nextElementSibling.textContent).join("، ");
      btn.classList.add("has-val");
    } else {
      btn.textContent = `${defaultLabel} (${checked.length})`;
      btn.classList.add("has-val");
    }
  };
  const clear = () => {
    listEl.querySelectorAll("input[type=checkbox]").forEach(c => c.checked = false);
    searchEl.value = "";
    listEl.querySelectorAll(".ms-item").forEach(it => it.hidden = false);
    updateLabel();
  };

  searchEl.addEventListener("input", () => {
    const q = normAr(searchEl.value.trim());
    listEl.querySelectorAll(".ms-item").forEach(it => {
      it.hidden = q ? !it.dataset.lbl.includes(q) : false;
    });
  });
  searchEl.addEventListener("click", e => e.stopPropagation());

  listEl.addEventListener("change", () => {
    updateLabel();
    if (onChange) onChange(getValues());
  });

  updateLabel();
  MF_INSTANCES[wrapId] = { getValues, clear, updateLabel };
}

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
    $("cfOk").disabled = false;
    $("confirmOverlay").hidden = false;
    const ok = () => { $("cfOk").disabled = true; $("confirmOverlay").hidden = true; cleanup(); res(true); };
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
    const nextGlobal = isAll ? String(S.data.ops.reduce((mx, x) => Math.max(mx, Number(x[17] || x[0]) || 0), 0) + 1) : "";
    const row = isAll ? [...j.op, (S.whs.find(w => String(w.id) === String(whId)) || {}).name || "", whId, nextGlobal] : j.op;
    const exists = S.data.ops.some(x => String(x[0]) === String(j.realSerial) && (!isAll || String(x[16]) === String(whId)));
    if (!exists) {
      S.data.ops.push(row);
      applyEntityDelta(j.op[11], j.op[2], Number(j.op[5]) || 0);
    }
  } else if (action === "editMove" && j.op) {
    const idx = S.data.ops.findIndex(x => String(x[0]) === String(j.realSerial) && (!isAll || String(x[16]) === String(whId)));
    if (idx >= 0) {
      S.data.ops[idx] = isAll ? [...j.op, S.data.ops[idx][15] || "", whId, S.data.ops[idx][17] || ""] : j.op;
    }
    if (j.oldEntity) applyEntityDelta(j.oldEntity, j.oldType, -(Number(j.oldQty) || 0));
    applyEntityDelta(j.op[11], j.op[2], Number(j.op[5]) || 0);
  } else if (action === "delMove") {
    const idx = S.data.ops.findIndex(x => String(x[0]) === String(j.realSerial) && (!isAll || String(x[16]) === String(whId)));
    if (idx >= 0) S.data.ops[idx][10] = "محذوفة";
    if (j.delEntity) applyEntityDelta(j.delEntity, j.delType, -(Number(j.delQty) || 0));
  } else if (action === "restoreMove" && j.op) {
    const idx = S.data.ops.findIndex(x => String(x[0]) === String(j.realSerial) && (!isAll || String(x[16]) === String(whId)));
    if (idx >= 0) {
      S.data.ops[idx] = isAll ? [...j.op, S.data.ops[idx][15] || "", whId, S.data.ops[idx][17] || ""] : j.op;
    }
    applyEntityDelta(j.op[11], j.op[2], Number(j.op[5]) || 0);
  }
  syncDropdownOptions();
  if (S.currentNav === "movs") paintMovs();
  else if (S.currentNav === "items") paintItems();
  else if (S.currentNav === "ents") paintEnts();
  else if (S.currentNav === "reports") paintReports();
  else if (S.currentNav === "avail") paintAvail();
  else if (S.currentNav === "unavail") paintUnavail();
  else if (S.currentNav === "stagnant") paintStagnant();
  else if (S.currentNav === "log") paintLog();
}

/* ========== المزامنة التلقائية للحركات المعلّقة ========== */
async function syncPendingOps(manual) {
  if (syncing || !S.token || !S.user || !navigator.onLine) return;
  const list = readPendingOps().filter(isMine);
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
    else if (manual && readPendingOps().filter(isMine).length) toast("لا يزال الاتصال متعذراً، ستتم المحاولة تلقائياً عند توفر الإنترنت.", false);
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
  $("modalBox").className = "modal" + (opts && opts.wide ? " wide" : "");
  $("mdSave").hidden = !!(opts && opts.hideSave);
  $("mdSave").disabled = !!(opts && opts.disableSave);
  $("mdSave").textContent = (opts && opts.saveText) || "حفظ";
  $("mdCancel").textContent = (opts && opts.cancelText) || "إلغاء";
  $("modalOverlay").hidden = false;
  let saving = false;
  const close = () => { $("modalOverlay").hidden = true; cleanup(); };
  const save = async () => {
    if (saving) return;
    const btn = $("mdSave");
    const origText = (opts && opts.saveText) || "حفظ";
    saving = true;
    btn.disabled = true;
    btn.textContent = "جاري الحفظ…";
    try {
      const r = await onSave();
      if (r !== false) close();
    } finally {
      saving = false;
      btn.textContent = origText;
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
  ["mfQ", "rfQ", "catSearch", "itemSearch", "docSearch", "entSearch", "whSearch", "availSearch", "unavailSearch", "stagSearch", "userSearch", "logSearch"].forEach(id => {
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

  const defaultWh = S.user.isAdmin ? "ALL" : (S.whs[0] ? S.whs[0].id : "");
  const savedWh = sessionStorage.getItem("wms_wh");
  const validSavedWh = savedWh && ((savedWh === "ALL" && S.user.isAdmin) || S.whs.some(w => String(w.id) === String(savedWh)));
  S.currentWh = validSavedWh ? savedWh : defaultWh;
  sessionStorage.setItem("wms_wh", S.currentWh);
  buildWhSelector();
  clearSearchInputs();

  const hashNav = location.hash ? location.hash.slice(1) : "";
  const savedNav = sessionStorage.getItem("wms_nav") || "";
  let targetNav = (hashNav && TITLES[hashNav]) ? hashNav : ((savedNav && TITLES[savedNav]) ? savedNav : "movs");
  if (ADMIN_NAV.includes(targetNav) && !S.user.isAdmin) targetNav = "movs";
  try { history.replaceState({ nav: targetNav, wh: S.currentWh }, "", "#" + targetNav); } catch (e) {}

  const firstWhId = S.whs[0] ? String(S.whs[0].id) : "";
  if (j.first && String(S.currentWh) === firstWhId) applySnapshot(j.first);
  else if (S.currentWh) loadSnapshot();

  nav(targetNav, { fromPop: true });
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
  sessionStorage.removeItem("wms_nav");
  sessionStorage.removeItem("wms_wh");
  try { history.replaceState(null, "", location.pathname + location.search); } catch (e) {}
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
function nav(id, opts) {
  if (!TITLES[id]) id = "movs";
  if (ADMIN_NAV.includes(id) && !(S.user && S.user.isAdmin)) return;
  const fromPop = opts && opts.fromPop;
  S.currentNav = id;
  sessionStorage.setItem("wms_nav", id);
  if (!fromPop) {
    const st = { nav: id, wh: S.currentWh };
    try {
      if (history.state && history.state.nav === id) history.replaceState(st, "", "#" + id);
      else history.pushState(st, "", "#" + id);
    } catch (e) {}
  }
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
  fitTables();
  document.querySelectorAll(".tbl-wrap").forEach(w => { w.scrollLeft = 0; });

  if (id === "movs") paintMovs();
  else if (id === "cats") paintCats();
  else if (id === "items") paintItems();
  else if (id === "docs") paintDocs();
  else if (id === "ents") paintEnts();
  else if (id === "whs") loadWhs();
  else if (id === "reports") paintReports();
  else if (id === "avail") paintAvail();
  else if (id === "unavail") paintUnavail();
  else if (id === "stagnant") paintStagnant();
  else if (id === "users") loadUsers();
  else if (id === "log") loadLog();
  else if (id === "roll") paintRoll();
  else if (id === "backup") loadBackups();
}

window.addEventListener("popstate", e => {
  if (!S.user) return;
  if (!$("confirmOverlay").hidden) $("cfCancel").click();
  if (!$("modalOverlay").hidden) $("mdClose").click();
  let target = (e.state && e.state.nav) || (location.hash ? location.hash.slice(1) : "") || "movs";
  if (!TITLES[target] || (ADMIN_NAV.includes(target) && !S.user.isAdmin)) target = "movs";
  if (e.state && e.state.wh && String(e.state.wh) !== String(S.currentWh)) {
    const validWh = (e.state.wh === "ALL" && S.user.isAdmin) || S.whs.some(w => String(w.id) === String(e.state.wh));
    if (validWh) {
      S.currentWh = e.state.wh;
      sessionStorage.setItem("wms_wh", S.currentWh);
      $("whSel").value = S.currentWh;
      loadSnapshot();
    }
  }
  nav(target, { fromPop: true });
});

document.addEventListener("click", e => {
  if (!e.target.closest("#mdMvDD,#mdMvItem")) { const dd = $("mdMvDD"); if (dd) dd.hidden = true; }
  if (!e.target.closest(".ms-wrap")) document.querySelectorAll(".ms-wrap.open").forEach(w => w.classList.remove("open"));
  const msBtn = e.target.closest(".ms-btn");
  if (msBtn) {
    e.preventDefault();
    const wrap = msBtn.closest(".ms-wrap");
    const wasOpen = wrap.classList.contains("open");
    document.querySelectorAll(".ms-wrap.open").forEach(w => w.classList.remove("open"));
    if (!wasOpen) {
      wrap.classList.add("open");
      const s = wrap.querySelector(".ms-search");
      if (s) setTimeout(() => s.focus(), 50);
    }
    return;
  }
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
    else if (s === "stagnant") paintStagnant();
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
  sessionStorage.setItem("wms_wh", S.currentWh);
  try { history.replaceState({ nav: S.currentNav, wh: S.currentWh }, "", "#" + S.currentNav); } catch (e) {}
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
  const itemOpts = S.data.items.map(i => ({ value: i[0], label: `${i[0]} - ${i[1]}` }));
  const docOpts = S.master.docs.map(d => ({ value: d[1], label: d[1] }));
  const docNoVals = [...new Set(S.data.ops.map(o => o[12]).filter(Boolean))];
  const entOpts = S.master.ents.map(e => ({ value: e[1], label: e[1] }));
  const users = [...new Set(S.data.ops.map(o => o[8]).filter(Boolean))];
  const catOpts = S.master.cats.map(c => ({ value: c[1], label: c[1] }));
  const movTypeOpts = ["إدخال", "إخراج"];
  const movStatusOpts = ["فعال", "مُدوّر", "محذوفة"];
  const basicStatusOpts = ["فعال", "محذوفة"];

  initMultiFilter("mfTypeWrap", "كل الأنواع", movTypeOpts, v => { S.filters.movs.type = v; if (S.pg.movs) S.pg.movs.page = 1; paintMovs(); });
  initMultiFilter("mfStatusWrap", "كل الحالات", movStatusOpts, v => { S.filters.movs.status = v; if (S.pg.movs) S.pg.movs.page = 1; paintMovs(); });
  initMultiFilter("mfItemWrap", "كل المواد", itemOpts, v => { S.filters.movs.item = v; if (S.pg.movs) S.pg.movs.page = 1; paintMovs(); });
  initMultiFilter("mfDocWrap", "كل المستندات", docOpts, v => { S.filters.movs.doc = v; if (S.pg.movs) S.pg.movs.page = 1; paintMovs(); });
  initMultiFilter("mfDocNoWrap", "كل أرقام المستندات", docNoVals, v => { S.filters.movs.docNo = v; if (S.pg.movs) S.pg.movs.page = 1; paintMovs(); });
  initMultiFilter("mfEntityWrap", "كل الجهات", entOpts, v => { S.filters.movs.entity = v; if (S.pg.movs) S.pg.movs.page = 1; paintMovs(); });
  initMultiFilter("mfUserWrap", "كل المستخدمين", users, v => { S.filters.movs.user = v; if (S.pg.movs) S.pg.movs.page = 1; paintMovs(); });

  initMultiFilter("rfTypeWrap", "كل الأنواع", movTypeOpts, v => { S.filters.reports.type = v; if (S.pg.reports) S.pg.reports.page = 1; paintReports(); });
  initMultiFilter("rfStatusWrap", "كل الحالات", ["فعال", "مُدوّر"], v => { S.filters.reports.status = v; if (S.pg.reports) S.pg.reports.page = 1; paintReports(); });
  initMultiFilter("rfItemWrap", "كل المواد", itemOpts, v => { S.filters.reports.item = v; if (S.pg.reports) S.pg.reports.page = 1; paintReports(); });
  initMultiFilter("rfDocWrap", "كل المستندات", docOpts, v => { S.filters.reports.doc = v; if (S.pg.reports) S.pg.reports.page = 1; paintReports(); });
  initMultiFilter("rfDocNoWrap", "كل أرقام المستندات", docNoVals, v => { S.filters.reports.docNo = v; if (S.pg.reports) S.pg.reports.page = 1; paintReports(); });
  initMultiFilter("rfEntityWrap", "كل الجهات", entOpts, v => { S.filters.reports.entity = v; if (S.pg.reports) S.pg.reports.page = 1; paintReports(); });
  initMultiFilter("rfUserWrap", "كل المستخدمين", users, v => { S.filters.reports.user = v; if (S.pg.reports) S.pg.reports.page = 1; paintReports(); });

  initMultiFilter("catStatusWrap", "كل الحالات", basicStatusOpts, v => { S.filters.cats.status = v; if (S.pg.cats) S.pg.cats.page = 1; paintCats(); });
  initMultiFilter("itemFilterCatWrap", "كل التصنيفات", catOpts, v => { S.filters.items.cat = v; if (S.pg.items) S.pg.items.page = 1; paintItems(); });
  initMultiFilter("itemStatusWrap", "كل الحالات", basicStatusOpts, v => { S.filters.items.status = v; if (S.pg.items) S.pg.items.page = 1; paintItems(); });
  initMultiFilter("docStatusWrap", "كل الحالات", basicStatusOpts, v => { S.filters.docs.status = v; if (S.pg.docs) S.pg.docs.page = 1; paintDocs(); });
  initMultiFilter("entStatusWrap", "كل الحالات", basicStatusOpts, v => { S.filters.ents.status = v; if (S.pg.ents) S.pg.ents.page = 1; paintEnts(); });
  initMultiFilter("availFilterCatWrap", "كل التصنيفات", catOpts, v => { S.filters.avail.cat = v; if (S.pg.avail) S.pg.avail.page = 1; paintAvail(); });
  initMultiFilter("unavailFilterCatWrap", "كل التصنيفات", catOpts, v => { S.filters.unavail.cat = v; if (S.pg.unavail) S.pg.unavail.page = 1; paintUnavail(); });
  initMultiFilter("stagFilterCatWrap", "كل التصنيفات", catOpts, v => { S.filters.stagnant.cat = v; if (S.pg.stagnant) S.pg.stagnant.page = 1; paintStagnant(); });
}

function applySnapshot(j) {
  S.master.cats = j.cats || [];
  S.master.docs = j.docs || [];
  S.master.ents = j.ents || [];
  S.data.items = j.items || [];
  S.data.ops = j.operations || [];
  S.data.truncated = !!j.truncated;
  if (j.failedWhs && j.failedWhs.length) toast("تعذّر تحميل بيانات: " + j.failedWhs.join("، ") + " — الأرصدة المعروضة غير مكتملة.", false);
  syncDropdownOptions();
  if (S.currentNav === "movs") paintMovs();
  else if (S.currentNav === "items") paintItems();
  else if (S.currentNav === "reports") paintReports();
  else if (S.currentNav === "avail") paintAvail();
  else if (S.currentNav === "unavail") paintUnavail();
  else if (S.currentNav === "stagnant") paintStagnant();
  else if (S.currentNav === "cats") paintCats();
  else if (S.currentNav === "docs") paintDocs();
  else if (S.currentNav === "ents") paintEnts();
  else if (S.currentNav === "whs") loadWhs();
}

/* ========== Sort & Pagination helpers ========== */
function sortRows(rows, sort, colMap) {
  if (!sort || sort.col == null) return rows;
  const idx = colMap ? colMap[sort.col] : sort.col;
  if (idx == null || idx < 0) return rows;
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
  const startIdx = (p.page - 1) * PAGE;
  const sl = p.rows.slice(startIdx, startIdx + PAGE);
  const body = $(key + "Body"); if (!body) return;
  body.innerHTML = sl.length ? sl.map((r, i) => p.rowFn(r, startIdx + i + 1)).join("") : `<tr><td class="empty" colspan="${p.cols}">لا توجد بيانات</td></tr>`;
  const wrap = body.closest(".tbl-wrap");
  if (wrap) wrap.scrollTop = 0;
  const pg = $(key + "Pager");
  if (pg) {
    pg.innerHTML = p.rows.length > 0
      ? `<button class="btn-sm" data-pg="${key}" data-d="-1" ${p.page <= 1 ? "disabled" : ""}>السابق</button><span>صفحة <b>${p.page}</b> من <b>${n}</b> — إجمالي السجلات: <b>${p.rows.length}</b></span><button class="btn-sm" data-pg="${key}" data-d="1" ${p.page >= n ? "disabled" : ""}>التالي</button>`
      : "";
  }
  fitTables();
}

let _fitRaf = 0;
function fitTables() {
  if (_fitRaf) cancelAnimationFrame(_fitRaf);
  _fitRaf = requestAnimationFrame(() => {
    _fitRaf = 0;
    document.querySelectorAll(".tbl-wrap").forEach(wrap => {
      if (wrap.offsetParent === null || wrap.closest(".modal")) return;
      const sec = wrap.closest(".sec") || wrap.parentElement;
      let belowH = 0;
      if (sec) {
        let el = wrap.nextElementSibling;
        while (el) {
          if (el.offsetParent !== null) belowH += el.offsetHeight + 10;
          el = el.nextElementSibling;
        }
      }
      const rect = wrap.getBoundingClientRect();
      const avail = Math.floor(window.innerHeight - rect.top - belowH - 20);
      wrap.style.maxHeight = Math.max(200, avail) + "px";
    });
  });
}
window.addEventListener("resize", fitTables);
function sortHeaders(arr, key) {
  return arr.map((c, i) => {
    if (c === "م") return `<th class="col-m">م</th>`;
    return `<th data-sort="${key}" data-col="${i}">${c}${S.sort[key] && S.sort[key].col === i ? (S.sort[key].dir > 0 ? " ▲" : " ▼") : ""}</th>`;
  }).join("");
}
function actionsHtml(id, opts, sub) {
  let html = '<td class="actions">';
  const subAttr = sub ? ` data-sub="${esc(sub)}"` : "";
  if (opts.restore) {
    html += `<button class="btn-icon restore" data-rowact="restore" data-id="${esc(id)}"${subAttr} title="استعادة">↺</button>`;
  } else {
    if (opts.edit) html += `<button class="btn-icon" data-rowact="edit" data-id="${esc(id)}"${subAttr} title="تعديل">✎</button>`;
    if (opts.setOpening) html += `<button class="btn-icon" data-rowact="opening" data-id="${esc(id)}"${subAttr} title="تحديد رصيد أول المدة">⚖</button>`;
    if (opts.del) html += `<button class="btn-icon danger" data-rowact="del" data-id="${esc(id)}"${subAttr} title="حذف">🗑</button>`;
  }
  if (opts.kick) html += `<button class="btn-sm danger" data-rowact="kick" data-id="${esc(id)}" title="فصل الجلسة">فصل</button>`;
  html += "</td>";
  return html;
}
function statusBadge(st) {
  if (st === "محذوفة") return `<span class="tag del">محذوفة</span>`;
  if (st === "فعال" || st === "نشط") return `<span class="tag in">${esc(st)}</span>`;
  if (st === "متوقف") return `<span class="tag out">${esc(st)}</span>`;
  return `<span class="tag">${esc(st)}</span>`;
}
function countSummaryText(label, total, deleted) {
  return `${label}: ${total} (منها ${deleted} محذوفة)`;
}

/* ========== الحركات (رقم الفاتورة + تاريخ الفاتورة + رقم المستند + عمود م) ========== */
const MOV_COLS = ["م", "رقم الحركة", "التاريخ", "النوع", "رقم البطاقة", "اسم المادة", "الكمية", "المستند", "رقم المستند", "الجهة", "رقم الفاتورة", "تاريخ الفاتورة", "ملاحظات", "اسم المستخدم", "تاريخ الإدخال", "الحالة"];
const MOV_COL_IDX = [-1, 0, 1, 2, 3, 4, 5, 6, 12, 11, 13, 14, 7, 8, 9, 10];
const isRolledStatus = s => String(s || "") === "مُدوّر" || String(s || "").startsWith("مُدوّر ");
const isDeletedStatus = s => String(s || "") === "محذوفة";

function filterMovList(sourceRows, scope, excludeDeleted) {
  let rows = excludeDeleted ? sourceRows.filter(r => !isDeletedStatus(r[10])) : sourceRows.slice();
  const f = S.filters[scope];
  if (f.type && f.type.length) rows = rows.filter(r => f.type.includes(r[2]));
  if (f.status && f.status.length) {
    rows = rows.filter(r => {
      if (f.status.includes("مُدوّر") && isRolledStatus(r[10])) return true;
      return f.status.includes(r[10]);
    });
  }
  if (f.item && f.item.length) rows = rows.filter(r => f.item.includes(r[3]));
  if (f.doc && f.doc.length) rows = rows.filter(r => f.doc.includes(r[6]));
  if (f.docNo && f.docNo.length) rows = rows.filter(r => f.docNo.includes(r[12] || ""));
  if (f.entity && f.entity.length) rows = rows.filter(r => f.entity.includes(r[11] || ""));
  if (f.user && f.user.length) rows = rows.filter(r => f.user.includes(r[8]));
  if (f.dateFrom) rows = rows.filter(r => r[1] >= f.dateFrom);
  if (f.dateTo) rows = rows.filter(r => r[1] <= f.dateTo);
  if (f.q) {
    const q = f.q.toLowerCase();
    rows = rows.filter(r => [r[0], r[17], r[1], r[2], r[3], r[4], r[5], r[6], r[12], r[11], r[13], r[14], r[7], r[8], r[10], r[15]].join(" ").toLowerCase().includes(q));
  }
  const colMap = (S.currentWh === "ALL") ? [-1, 17, 1, 2, 3, 4, 5, 6, 12, 11, 13, 14, 7, 8, 9, 10] : MOV_COL_IDX;
  return sortRows(rows, S.sort[scope], colMap);
}

function paintMovs() {
  const rows = filterMovList(S.data.ops, "movs", false);
  const isAll = S.currentWh === "ALL", canWrite = S.user && S.user.canWrite, isAdmin = S.user && S.user.isAdmin;
  if ($("btnMovNew")) $("btnMovNew").disabled = isAll;
  $("movsHead").innerHTML = sortHeaders(MOV_COLS, "movs") + (isAll ? "<th>المستودع</th>" : "") + ((canWrite || isAdmin) ? "<th>الإجراءات</th>" : "");
  const cols = (isAll ? 17 : 16) + ((canWrite || isAdmin) ? 1 : 0);
  paint("movs", rows, (r, seq) => {
    const del = isDeletedStatus(r[10]);
    const rolled = isRolledStatus(r[10]);
    const rowWh = isAll ? (r[16] || "") : S.currentWh;
    let actTd = "";
    if (canWrite || isAdmin) {
      if (del) actTd = isAdmin ? actionsHtml(r[0], { restore: true }, rowWh) : '<td class="actions"></td>';
      else if (rolled) actTd = '<td class="actions"></td>';
      else actTd = canWrite ? actionsHtml(r[0], { edit: true, del: true }, rowWh) : '<td class="actions"></td>';
    }
    const dispId = isAll ? (r[17] || r[0]) : r[0];
    return `<tr class="${del ? "row-deleted" : ""}"><td class="col-m">${seq}</td><td class="num"><b>${esc(dispId)}</b></td><td>${esc(r[1])}</td><td><span class="tag ${r[2] === "إدخال" ? "in" : "out"}">${esc(r[2])}</span></td><td>${esc(r[3])}</td><td>${esc(r[4])}</td><td class="num">${esc(r[5])}</td><td>${esc(r[6])}</td><td>${esc(r[12] || "-")}</td><td>${esc(r[11] || "-")}</td><td>${esc(r[13] || "-")}</td><td>${esc(r[14] || "-")}</td><td>${esc(r[7])}</td><td>${esc(r[8])}</td><td>${esc(r[9])}</td><td>${statusBadge(r[10])}</td>${isAll ? `<td>${esc(r[15] || "")}</td>` : ""}${actTd}</tr>`;
  }, cols);
  $("movsNote").textContent = isAll ? "عرض مدمج — اختر مستودعاً محدداً لإضافة حركة جديدة." : (S.data.truncated ? "يُعرض آخر 600 حركة فقط — التصدير من التقارير يشمل الكل." : "");
}

const onMovFilter = debounce(() => {
  S.filters.movs.dateFrom = $("mfDateFrom").value;
  S.filters.movs.dateTo = $("mfDateTo").value;
  S.filters.movs.q = $("mfQ").value;
  if (S.pg.movs) S.pg.movs.page = 1;
  paintMovs();
}, 120);
["mfDateFrom", "mfDateTo", "mfQ"].forEach(id => {
  const el = $(id); if (!el) return;
  el.addEventListener("input", onMovFilter);
  el.addEventListener("change", onMovFilter);
});
$("btnMovClear").addEventListener("click", () => {
  ["mfDateFrom", "mfDateTo", "mfQ"].forEach(id => { if ($(id)) $(id).value = ""; });
  ["mfTypeWrap", "mfStatusWrap", "mfItemWrap", "mfDocWrap", "mfDocNoWrap", "mfEntityWrap", "mfUserWrap"].forEach(w => MF_INSTANCES[w] && MF_INSTANCES[w].clear());
  S.filters.movs = { type: [], status: [], item: [], doc: [], docNo: [], entity: [], user: [], dateFrom: "", dateTo: "", q: "" };
  if (S.pg.movs) S.pg.movs.page = 1;
  paintMovs();
});

/* ========== نافذة موحدة لإضافة وتعديل الحركة (تبقى مفتوحة مع البيانات بعد الحفظ حتى الإغلاق) ========== */
function openMoveModal(existingRow, whId) {
  const isEdit = !!existingRow;
  const targetWh = whId || S.currentWh;
  if (!targetWh || targetWh === "ALL") return toast("اختر مستودعاً محدداً.", false);
  if (isEdit && isRolledStatus(existingRow[10])) return toast("لا يمكن تعديل حركة مُدوّرة.", false);
  if (isEdit && isDeletedStatus(existingRow[10])) return toast("لا يمكن تعديل حركة محذوفة.", false);

  let clientUuid = isEdit ? "" : newUuid();
  const activeDocs = S.master.docs.filter(d => !isDeletedStatus(d[2]));
  const activeEnts = S.master.ents.filter(e => !isDeletedStatus(e[4]));
  const docOpts = '<option value="">اختر المستند</option>' + activeDocs.map(d => `<option value="${esc(d[1])}" ${isEdit && d[1] === existingRow[6] ? "selected" : ""}>${esc(d[1])}</option>`).join("");
  const entOpts = '<option value="">اختر الجهة</option>' + activeEnts.map(e => `<option value="${esc(e[1])}" ${isEdit && e[1] === (existingRow[11] || "") ? "selected" : ""}>${esc(e[1])}</option>`).join("");
  const initItemVal = isEdit ? (existingRow[3] + " - " + existingRow[4]) : "";
  const todayStr = localDate();
  const initDate = isEdit ? existingRow[1] : todayStr;
  const initInvDate = isEdit ? (existingRow[14] || todayStr) : todayStr;

  const bodyHtml = `
    ${isEdit ? `<div class="hint" style="margin:0 0 8px">رقم الحركة: <b>#${esc(existingRow[0])}</b></div>` : ""}
    <div class="form-grid">
      <label style="position:relative;grid-column:1/-1">المادة (رقم البطاقة أو الاسم)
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
      <label>رقم المستند
        <input id="mdMvDocNo" type="text" maxlength="60" autocomplete="off" value="${isEdit ? esc(existingRow[12] || "") : ""}">
      </label>
      <label><span id="mdMvEntLbl">الجهة</span>
        <select id="mdMvEnt">${entOpts}</select>
      </label>
      <label>رقم الفاتورة
        <input id="mdMvInvNo" type="text" maxlength="60" autocomplete="off" value="${isEdit ? esc(existingRow[13] || "") : ""}">
      </label>
      <label>تاريخ الفاتورة
        <input id="mdMvInvDate" type="date" value="${esc(initInvDate)}">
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
    const raw = el.value.trim();
    const key = raw.includes(" - ") ? raw.split(" - ")[0].trim() : raw;
    return S.data.items.find(i => !isDeletedStatus(i[7]) && String(i[0]) === key) || null;
  };

  let isValidState = false, isSavingMove = false;
  const syncEntityLabel = () => {
    const t = $("mdMvType").value, lbl = $("mdMvEntLbl");
    if (!lbl) return;
    if (t === "إدخال") lbl.textContent = "الجهة المورد منها";
    else if (t === "إخراج") lbl.textContent = "الجهة المورد إليها";
    else lbl.textContent = "الجهة";
  };

  const validateMove = () => {
    syncEntityLabel();
    const it = pickMdItem();
    const type = $("mdMvType").value;
    const qtyRaw = $("mdMvQty").value;
    const qty = Number(qtyRaw);
    const date = $("mdMvDate").value;
    const doc = $("mdMvDoc").value;
    const docNo = $("mdMvDocNo").value.trim();
    const ent = $("mdMvEnt").value;
    const invNo = $("mdMvInvNo").value.trim();
    const invDate = $("mdMvInvDate").value;
    const balEl = $("mdMvBal"), errEl = $("mdMvErr"), saveBtn = $("mdSave");

    let balMsg = "", errMsg = "", ok = true;
    const hasBal = it && it[6] === 1;
    const curBal = it ? (Number(it[5]) || 0) : 0;

    if (it) {
      balMsg = hasBal
        ? `الرصيد الحالي: <b>${esc(it[5])}</b> ${esc(it[2])}`
        : `<span class="warn">⚠ لم يُحدد رصيد أول المدة لهذه المادة بعد. حدده من صفحة المواد.</span>`;
    }

    if (!it || !hasBal || !type || !qtyRaw || !(qty >= 1) || qty % 1 !== 0 || !date || !doc || !docNo || !ent || !invNo || !invDate) {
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
    saveBtn.disabled = isSavingMove || !ok;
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
      docNo: $("mdMvDocNo").value.trim(),
      entity: $("mdMvEnt").value,
      invNo: $("mdMvInvNo").value.trim(),
      invDate: $("mdMvInvDate").value,
      notes: $("mdMvNotes").value.trim()
    };
    if (isEdit) payload.id = existingRow[0];
    else payload.clientUuid = clientUuid;

    const confirmText = isEdit
      ? `حفظ التعديل على الحركة #${existingRow[0]}؟`
      : "هل تريد حفظ هذه الحركة الجديدة؟";
    if (!(await confirm_(confirmText, isEdit ? "تأكيد التعديل" : "تأكيد الحفظ"))) return false;

    const action = isEdit ? "editMove" : "addMove";
    if (!isEdit) enqueuePendingOp({ clientUuid, action, payload, owner: S.user ? S.user.username : "", createdAt: Date.now() });

    isSavingMove = true;
    $("mdSave").disabled = true;
    try {
      const j = await call(action, payload);
      if (j.ok && j.status === "success") {
        if (!isEdit) {
          removePendingOp(clientUuid);
          clientUuid = newUuid(); // توليد معرف جديد للحركة التالية مع إبقاء البيانات معروضة
        } else if (j.op) {
          existingRow = j.op;
        }
        toast(j.message, true);
        applyLightMoveResult(action, j, targetWh);
        return false; // إبقاء النافذة مفتوحة مع البيانات حتى يضغط المستخدم زر الإغلاق
      }
      if (j.networkError && !isEdit) {
        toast("انقطع الاتصال بالإنترنت — تم حفظ الحركة محلياً وسيتم إرسالها تلقائياً عند عودة الاتصال.", false);
        return false;
      }
      if (!isEdit) removePendingOp(clientUuid);
      toast(j.message || "فشل الحفظ.", false);
      return false;
    } finally {
      isSavingMove = false;
      validateMove();
    }
  }, { disableSave: true, cancelText: "إغلاق", keepDisabledCheck: () => isSavingMove || !isValidState });

  window._pickMoveDD = id => {
    const r = S.data.items.find(i => i[0] === id && !isDeletedStatus(i[7])); if (!r) return;
    $("mdMvItem").value = r[0] + " - " + r[1];
    $("mdMvDD").hidden = true;
    validateMove();
    $("mdMvType").focus();
  };

  const showMdDD = () => {
    const q = $("mdMvItem").value.trim().toLowerCase(), dd = $("mdMvDD");
    if (!q || /^\S+\s+-/.test(q)) { dd.hidden = true; return; }
    const out = [];
    for (let i = 0; i < S.data.items.length && out.length < 15; i++) {
      const r = S.data.items[i];
      if (isDeletedStatus(r[7])) continue;
      if (String(r[0]).toLowerCase().startsWith(q) || String(r[1]).toLowerCase().includes(q)) out.push(r);
    }
    dd.innerHTML = out.map(r => `<div data-pick="${esc(r[0])}">${esc(r[0])} - ${esc(r[1])}</div>`).join("");
    dd.hidden = !out.length;
  };

  let ddT;
  $("mdMvItem").addEventListener("input", () => { clearTimeout(ddT); ddT = setTimeout(showMdDD, 120); validateMove(); });
  $("mdMvItem").addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); const f = $("mdMvDD").querySelector("[data-pick]"); if (f) window._pickMoveDD(f.dataset.pick); }
  });
  ["mdMvType", "mdMvQty", "mdMvDate", "mdMvDoc", "mdMvDocNo", "mdMvEnt", "mdMvInvNo", "mdMvInvDate"].forEach(id => {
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
  const r = S.data.ops.find(x => String(x[0]) === String(id) && (!whId || !x[16] || String(x[16]) === String(whId)));
  if (!r) return;
  openMoveModal(r, whId || S.currentWh);
}

async function delMovRow(id, whId) {
  const targetWh = whId || S.currentWh;
  if (!targetWh || targetWh === "ALL") return toast("تعذّر تحديد المستودع لهذه الحركة.", false);
  if (!(await confirm_("حذف الحركة #" + id + "؟ سيتم عكس تأثيرها على الرصيد وتحويل حالتها إلى محذوفة.", "تأكيد الحذف"))) return;
  const j = await call("delMove", { whId: targetWh, id });
  toast(j.message, j.ok);
  if (j.ok && j.status === "success") applyLightMoveResult("delMove", j, targetWh);
}

async function restoreMovRow(id, whId) {
  const targetWh = whId || S.currentWh;
  if (!targetWh || targetWh === "ALL") return toast("اختر المستودع المحدد لاستعادة الحركة.", false);
  if (!(await confirm_("هل تريد استعادة الحركة المحذوفة #" + id + " وتفعيل تأثيرها على الرصيد؟", "تأكيد الاستعادة"))) return;
  const j = await call("restoreMove", { whId: targetWh, id });
  toast(j.message, j.ok);
  if (j.ok && j.status === "success") applyLightMoveResult("restoreMove", j, targetWh);
}

/* ========== نوافذ تفاصيل المادة (توزيع المستودعات + حركات المادة) ========== */
function showWhBreakdownModal(itemId) {
  const it = S.data.items.find(x => x[0] === itemId);
  if (!it) return;
  const list = Array.isArray(it[8]) ? it[8] : [];
  const rowsHtml = list.length
    ? list.map((w, i) => `<tr><td class="col-m">${i + 1}</td><td>${esc(w.whName)}</td><td class="num"><b>${esc(w.qty)}</b> ${esc(it[2])}</td></tr>`).join("")
    : `<tr><td class="empty" colspan="3">لا توجد أرصدة مسجلة لهذه المادة في المستودعات</td></tr>`;
  const total = list.reduce((a, w) => a + (Number(w.qty) || 0), 0);
  openModal(`توزيع رصيد: ${it[1]} (#${it[0]})`, `
    <div class="sum" style="margin-top:0">إجمالي الرصيد في جميع المستودعات: <b>${total}</b> ${esc(it[2])}</div>
    <div class="tbl-wrap"><table><thead><tr><th class="col-m">م</th><th>المستودع</th><th>الكمية</th></tr></thead><tbody>${rowsHtml}</tbody></table></div>
  `, () => true, { hideSave: true, cancelText: "إغلاق" });
}

async function showItemMovesModal(itemId) {
  const it = S.data.items.find(x => x[0] === itemId);
  if (!it) return;
  let sourceOps = S.data.ops;
  if (S.data.truncated && S.currentWh) {
    const j = await call("snapshot", { whId: S.currentWh, all: true });
    if (j.ok && j.operations) sourceOps = j.operations;
  }
  const isAll = S.currentWh === "ALL";
  const ops = sourceOps.filter(r => r[3] === itemId && !isDeletedStatus(r[10]));
  let totalIn = 0, totalOut = 0;
  ops.forEach(r => { const q = Number(r[5]) || 0; if (r[2] === "إدخال") totalIn += q; else if (r[2] === "إخراج") totalOut += q; });
  const rowsHtml = ops.length
    ? ops.map((r, i) => `<tr><td class="col-m">${i + 1}</td><td class="num">${esc(r[0])}</td><td>${esc(r[1])}</td><td><span class="tag ${r[2] === "إدخال" ? "in" : "out"}">${esc(r[2])}</span></td><td class="num"><b>${esc(r[5])}</b></td><td>${esc(r[6])}</td><td>${esc(r[12] || "-")}</td><td>${esc(r[11] || "-")}</td><td>${esc(r[13] || "-")}</td><td>${esc(r[14] || "-")}</td><td>${esc(r[7])}</td><td>${statusBadge(r[10])}</td>${isAll ? `<td>${esc(r[15] || "")}</td>` : ""}</tr>`).join("")
    : `<tr><td class="empty" colspan="${isAll ? 13 : 12}">لا توجد حركات مسجلة لهذه المادة</td></tr>`;
  openModal(`حركات المادة: ${it[1]} (بطاقة #${it[0]})`, `
    <div class="sum" style="margin-top:0">عدد الحركات: <b>${ops.length}</b> | إجمالي الإدخال: <b>${totalIn}</b> | إجمالي الإخراج: <b>${totalOut}</b> | الرصيد الحالي: <b>${esc(it[5] || "0")}</b> ${esc(it[2])}</div>
    <div class="tbl-wrap"><table><thead><tr><th class="col-m">م</th><th>رقم الحركة</th><th>التاريخ</th><th>النوع</th><th>الكمية</th><th>المستند</th><th>رقم المستند</th><th>الجهة</th><th>رقم الفاتورة</th><th>تاريخ الفاتورة</th><th>ملاحظات</th><th>الحالة</th>${isAll ? "<th>المستودع</th>" : ""}</tr></thead><tbody>${rowsHtml}</tbody></table></div>
  `, () => true, { hideSave: true, cancelText: "إغلاق", wide: true });
}

/* ========== Row actions dispatch ========== */
function handleRowAct(act, id, sub) {
  if (act === "whBreak") return showWhBreakdownModal(id);
  if (act === "itemMoves") return showItemMovesModal(id);
  if (act === "restoreLogMove") return restoreMovRow(id, sub);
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
  if (act === "restore") {
    if (S.currentNav === "movs") return restoreMovRow(id, sub);
    if (S.currentNav === "cats") return restoreCatRow(id);
    if (S.currentNav === "items") return restoreItemRow(id);
    if (S.currentNav === "docs") return restoreDocRow(id);
    if (S.currentNav === "ents") return restoreEntRow(id);
    if (S.currentNav === "whs") return restoreWhRow(id);
    if (S.currentNav === "users") return restoreUserRow(id);
  }
  if (act === "opening") return setOpeningRow(id);
  if (act === "kick") return kickOnlineUser(id);
}

/* ========== التصنيفات ========== */
function getCatCounts() {
  const counts = {};
  S.data.items.forEach(i => { if (!isDeletedStatus(i[7])) { const c = i[3]; counts[c] = (counts[c] || 0) + 1; } });
  return counts;
}
function paintCats() {
  const q = ($("catSearch").value || "").toLowerCase(), fs = S.filters.cats.status;
  const counts = getCatCounts();
  const total = S.master.cats.length, deleted = S.master.cats.filter(c => isDeletedStatus(c[2])).length;
  $("catsCount").textContent = countSummaryText("عدد التصنيفات", total, deleted);
  let rows = S.master.cats.map(c => [c[0], c[1], String(counts[c[1]] || 0), c[2] || "فعال"]);
  if (fs && fs.length) rows = rows.filter(r => fs.includes(r[3]));
  if (q) rows = rows.filter(c => (c[0] + " " + c[1]).toLowerCase().includes(q));
  rows = sortRows(rows, S.sort.cats, [-1, 0, 1, 2, 3]);
  const canEdit = S.user && S.user.isAdmin;
  $("catsHead").innerHTML = sortHeaders(["م", "الرقم", "اسم التصنيف", "عدد المواد", "الحالة"], "cats") + (canEdit ? "<th></th>" : "");
  paint("cats", rows, (r, seq) => {
    const del = isDeletedStatus(r[3]);
    return `<tr class="${del ? "row-deleted" : ""}"><td class="col-m">${seq}</td><td>${esc(r[0])}</td><td>${esc(r[1])}</td><td class="num"><span class="tag">${esc(r[2])}</span></td><td>${statusBadge(r[3])}</td>${canEdit ? actionsHtml(r[0], del ? { restore: true } : { edit: true, del: true }) : ""}</tr>`;
  }, canEdit ? 6 : 5);
}
$("catSearch").addEventListener("input", debounce(() => { if (S.pg.cats) S.pg.cats.page = 1; paintCats(); }, 120));
$("btnCatClear").addEventListener("click", () => {
  $("catSearch").value = "";
  if (MF_INSTANCES.catStatusWrap) MF_INSTANCES.catStatusWrap.clear();
  S.filters.cats = { status: [], q: "" };
  if (S.pg.cats) S.pg.cats.page = 1;
  paintCats();
});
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
  const c = S.master.cats.find(x => x[0] === id); if (!c || isDeletedStatus(c[2])) return;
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
  if (j.ok) { c[2] = "محذوفة"; syncDropdownOptions(); paintCats(); }
}
async function restoreCatRow(id) {
  const c = S.master.cats.find(x => x[0] === id); if (!c) return;
  if (!(await confirm_("استعادة التصنيف «" + c[1] + "»؟", "تأكيد الاستعادة"))) return;
  const j = await call("restoreCat", { id }); toast(j.message, j.ok);
  if (j.ok) { c[2] = "فعال"; syncDropdownOptions(); paintCats(); }
}
$("btnCatExp").addEventListener("click", () => {
  const counts = getCatCounts();
  exportXls("التصنيفات", ["م", "الرقم", "اسم التصنيف", "عدد المواد", "الحالة"], S.master.cats.map((c, idx) => [String(idx + 1), c[0], c[1], String(counts[c[1]] || 0), c[2] || "فعال"]));
});

/* ========== المواد (رقم البطاقة اليدوي + الضغط على اسم المادة والرصيد في الكل) ========== */
function paintItems() {
  const q = ($("itemSearch").value || "").toLowerCase(), fc = S.filters.items.cat, fs = S.filters.items.status, isAll = S.currentWh === "ALL";
  const total = S.data.items.length, deleted = S.data.items.filter(i => isDeletedStatus(i[7])).length;
  $("itemsCount").textContent = countSummaryText("عدد المواد", total, deleted);
  let rows = S.data.items.slice();
  if (fc && fc.length) rows = rows.filter(i => fc.includes(i[3]));
  if (fs && fs.length) rows = rows.filter(i => fs.includes(i[7] || "فعال"));
  if (q) rows = rows.filter(i => (i[0] + " " + i[1] + " " + i[3]).toLowerCase().includes(q));
  rows = sortRows(rows, S.sort.items, [-1, 0, 1, 2, 3, 4, 5, 7]);
  const isAdmin = S.user && S.user.isAdmin, canWrite = S.user && S.user.canWrite;
  $("itemsHead").innerHTML = sortHeaders(["م", "رقم البطاقة", "اسم المادة", "الوحدة", "التصنيف", "أول المدة", "الرصيد الحالي", "الحالة"], "items") + ((isAdmin || canWrite) ? "<th></th>" : "");
  const showActions = isAdmin || canWrite;
  paint("items", rows, (r, seq) => {
    const del = isDeletedStatus(r[7]), hasOpen = r[6] === 1;
    const opening = !hasOpen ? '<span class="warn">غير محدد</span>' : esc(r[4]);
    const currentVal = r[5] === "" ? "0" : r[5];
    const currentHtml = isAll ? `<button type="button" class="btn-link num" data-rowact="whBreak" data-id="${esc(r[0])}" title="عرض توزيع المستودعات">${esc(currentVal)}</button>` : `<b>${esc(currentVal)}</b>`;
    const nameHtml = `<button type="button" class="btn-link" data-rowact="itemMoves" data-id="${esc(r[0])}" title="عرض حركات المادة">${esc(r[1])}</button>`;
    let actTd = "";
    if (showActions) {
      if (del) actTd = isAdmin ? actionsHtml(r[0], { restore: true }) : '<td class="actions"></td>';
      else actTd = actionsHtml(r[0], { edit: isAdmin, del: isAdmin, setOpening: isAdmin || (canWrite && !hasOpen) });
    }
    return `<tr class="${del ? "row-deleted" : ""}"><td class="col-m">${seq}</td><td>${esc(r[0])}</td><td>${nameHtml}</td><td>${esc(r[2])}</td><td>${esc(r[3])}</td><td class="num">${opening}</td><td class="num">${currentHtml}</td><td>${statusBadge(r[7] || "فعال")}</td>${actTd}</tr>`;
  }, showActions ? 9 : 8);
}
$("itemSearch").addEventListener("input", debounce(() => { if (S.pg.items) S.pg.items.page = 1; paintItems(); }, 120));
$("btnItemClear").addEventListener("click", () => {
  $("itemSearch").value = "";
  ["itemFilterCatWrap", "itemStatusWrap"].forEach(w => MF_INSTANCES[w] && MF_INSTANCES[w].clear());
  S.filters.items = { cat: [], status: [], q: "" };
  if (S.pg.items) S.pg.items.page = 1;
  paintItems();
});
$("btnItemNew").addEventListener("click", () => {
  const activeCats = S.master.cats.filter(c => !isDeletedStatus(c[2]));
  const catsOpts = activeCats.map(c => `<option value="${esc(c[1])}">${esc(c[1])}</option>`).join("");
  openModal("إضافة مادة جديدة", `<div class="form-grid"><label>رقم البطاقة<input id="mdCardNo" maxlength="40" autocomplete="off"></label><label>اسم المادة<input id="mdName" maxlength="120" autocomplete="off"></label><label>الوحدة<input id="mdUnit" maxlength="30" autocomplete="off"></label><label>التصنيف<select id="mdCat">${catsOpts}</select></label></div>`, async () => {
    const cardNo = $("mdCardNo").value.trim(), name = $("mdName").value.trim(), unit = $("mdUnit").value.trim(), category = $("mdCat").value;
    if (!cardNo || !name || !category) { toast("أدخل رقم البطاقة واسم المادة والتصنيف.", false); return false; }
    if (!(await confirm_("إضافة المادة «" + name + "» برقم بطاقة " + cardNo + "؟", "تأكيد الإضافة"))) return false;
    const j = await call("addItem", { cardNo, name, unit, category }); toast(j.message, j.ok);
    if (j.ok && j.row) { S.data.items.push(j.row); syncDropdownOptions(); paintItems(); }
    return j.ok;
  });
});
function editItemRow(id) {
  const it = S.data.items.find(x => x[0] === id); if (!it || isDeletedStatus(it[7])) return;
  const activeCats = S.master.cats.filter(c => !isDeletedStatus(c[2]) || c[1] === it[3]);
  const catsOpts = activeCats.map(c => `<option value="${esc(c[1])}" ${c[1] === it[3] ? "selected" : ""}>${esc(c[1])}</option>`).join("");
  openModal("تعديل مادة #" + id, `<div class="form-grid"><label>رقم البطاقة<input id="mdCardNo" maxlength="40" autocomplete="off" value="${esc(it[0])}"></label><label>اسم المادة<input id="mdName" maxlength="120" autocomplete="off" value="${esc(it[1])}"></label><label>الوحدة<input id="mdUnit" maxlength="30" autocomplete="off" value="${esc(it[2])}"></label><label>التصنيف<select id="mdCat">${catsOpts}</select></label></div>`, async () => {
    const cardNo = $("mdCardNo").value.trim(), name = $("mdName").value.trim(), unit = $("mdUnit").value.trim(), category = $("mdCat").value;
    if (!cardNo || !name || !category) { toast("أدخل رقم البطاقة واسم المادة والتصنيف.", false); return false; }
    if (!(await confirm_("تعديل المادة؟", "تأكيد التعديل"))) return false;
    const j = await call("editItem", { id, cardNo, name, unit, category }); toast(j.message, j.ok);
    if (j.ok) {
      it[0] = cardNo; it[1] = name; it[2] = unit; it[3] = category;
      S.data.ops.forEach(o => { if (o[3] === id) { o[3] = cardNo; o[4] = name; } });
      syncDropdownOptions(); paintItems();
    }
    return j.ok;
  });
}
async function delItemRow(id) {
  const it = S.data.items.find(x => x[0] === id); if (!it) return;
  if (!(await confirm_("حذف المادة «" + it[1] + "»؟ سيتم تحويل حالتها إلى محذوفة.", "تأكيد الحذف"))) return;
  const j = await call("delItem", { id }); toast(j.message, j.ok);
  if (j.ok) { it[7] = "محذوفة"; syncDropdownOptions(); paintItems(); }
}
async function restoreItemRow(id) {
  const it = S.data.items.find(x => x[0] === id); if (!it) return;
  if (!(await confirm_("استعادة المادة «" + it[1] + "»؟", "تأكيد الاستعادة"))) return;
  const j = await call("restoreItem", { id }); toast(j.message, j.ok);
  if (j.ok) { it[7] = "فعال"; syncDropdownOptions(); paintItems(); }
}
function setOpeningRow(id) {
  if (S.currentWh === "ALL") return toast("اختر مستودعاً محدداً لتحديد رصيد أول المدة.", false);
  const it = S.data.items.find(x => x[0] === id); if (!it || isDeletedStatus(it[7])) return;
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
$("btnItemExp").addEventListener("click", () => exportXls("المواد", ["م", "رقم البطاقة", "اسم المادة", "الوحدة", "التصنيف", "رصيد أول المدة", "الرصيد الحالي", "الحالة"], S.data.items.map((r, idx) => [String(idx + 1), r[0], r[1], r[2], r[3], r[6] === 1 ? r[4] : "-", r[5] || "0", r[7] || "فعال"])));

/* ========== المستندات ========== */
function paintDocs() {
  const q = ($("docSearch").value || "").toLowerCase(), fs = S.filters.docs.status;
  const total = S.master.docs.length, deleted = S.master.docs.filter(d => isDeletedStatus(d[2])).length;
  $("docsCount").textContent = countSummaryText("عدد المستندات", total, deleted);
  let rows = S.master.docs.map(d => [d[0], d[1], d[2] || "فعال"]);
  if (fs && fs.length) rows = rows.filter(r => fs.includes(r[2]));
  if (q) rows = rows.filter(d => (d[0] + " " + d[1]).toLowerCase().includes(q));
  rows = sortRows(rows, S.sort.docs, [-1, 0, 1, 2]);
  const canEdit = S.user && S.user.isAdmin;
  $("docsHead").innerHTML = sortHeaders(["م", "الرقم", "اسم المستند", "الحالة"], "docs") + (canEdit ? "<th></th>" : "");
  paint("docs", rows, (r, seq) => {
    const del = isDeletedStatus(r[2]);
    return `<tr class="${del ? "row-deleted" : ""}"><td class="col-m">${seq}</td><td>${esc(r[0])}</td><td>${esc(r[1])}</td><td>${statusBadge(r[2])}</td>${canEdit ? actionsHtml(r[0], del ? { restore: true } : { edit: true, del: true }) : ""}</tr>`;
  }, canEdit ? 5 : 4);
}
$("docSearch").addEventListener("input", debounce(() => { if (S.pg.docs) S.pg.docs.page = 1; paintDocs(); }, 120));
$("btnDocClear").addEventListener("click", () => {
  $("docSearch").value = "";
  if (MF_INSTANCES.docStatusWrap) MF_INSTANCES.docStatusWrap.clear();
  S.filters.docs = { status: [], q: "" };
  if (S.pg.docs) S.pg.docs.page = 1;
  paintDocs();
});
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
  const d = S.master.docs.find(x => x[0] === id); if (!d || isDeletedStatus(d[2])) return;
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
  if (j.ok) { d[2] = "محذوفة"; syncDropdownOptions(); paintDocs(); }
}
async function restoreDocRow(id) {
  const d = S.master.docs.find(x => x[0] === id); if (!d) return;
  if (!(await confirm_("استعادة المستند «" + d[1] + "»؟", "تأكيد الاستعادة"))) return;
  const j = await call("restoreDoc", { id }); toast(j.message, j.ok);
  if (j.ok) { d[2] = "فعال"; syncDropdownOptions(); paintDocs(); }
}
$("btnDocExp").addEventListener("click", () => exportXls("المستندات", ["م", "الرقم", "اسم المستند", "الحالة"], S.master.docs.map((d, idx) => [String(idx + 1), d[0], d[1], d[2] || "فعال"])));

/* ========== الجهات ========== */
function paintEnts() {
  const q = ($("entSearch").value || "").toLowerCase(), fs = S.filters.ents.status;
  const total = S.master.ents.length, deleted = S.master.ents.filter(e => isDeletedStatus(e[4])).length;
  $("entsCount").textContent = countSummaryText("عدد الجهات", total, deleted);
  let rows = S.master.ents.map(e => [e[0], e[1], e[2] || "0", e[3] || "0", e[4] || "فعال"]);
  if (fs && fs.length) rows = rows.filter(r => fs.includes(r[4]));
  if (q) rows = rows.filter(e => (e[0] + " " + e[1]).toLowerCase().includes(q));
  rows = sortRows(rows, S.sort.ents, [-1, 0, 1, 2, 3, 4]);
  const canEdit = S.user && S.user.isAdmin;
  $("entsHead").innerHTML = sortHeaders(["م", "الرقم", "اسم الجهة", "عدد المواد الموردة منها", "عدد المواد الموردة إليها", "الحالة"], "ents") + (canEdit ? "<th></th>" : "");
  paint("ents", rows, (r, seq) => {
    const del = isDeletedStatus(r[4]);
    return `<tr class="${del ? "row-deleted" : ""}"><td class="col-m">${seq}</td><td>${esc(r[0])}</td><td>${esc(r[1])}</td><td class="num"><span class="tag in">${esc(r[2])}</span></td><td class="num"><span class="tag out">${esc(r[3])}</span></td><td>${statusBadge(r[4])}</td>${canEdit ? actionsHtml(r[0], del ? { restore: true } : { edit: true, del: true }) : ""}</tr>`;
  }, canEdit ? 7 : 6);
}
$("entSearch").addEventListener("input", debounce(() => { if (S.pg.ents) S.pg.ents.page = 1; paintEnts(); }, 120));
$("btnEntClear").addEventListener("click", () => {
  $("entSearch").value = "";
  if (MF_INSTANCES.entStatusWrap) MF_INSTANCES.entStatusWrap.clear();
  S.filters.ents = { status: [], q: "" };
  if (S.pg.ents) S.pg.ents.page = 1;
  paintEnts();
});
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
  const e = S.master.ents.find(x => x[0] === id); if (!e || isDeletedStatus(e[4])) return;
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
  if (j.ok) { e[4] = "محذوفة"; syncDropdownOptions(); paintEnts(); }
}
async function restoreEntRow(id) {
  const e = S.master.ents.find(x => x[0] === id); if (!e) return;
  if (!(await confirm_("استعادة الجهة «" + e[1] + "»؟", "تأكيد الاستعادة"))) return;
  const j = await call("restoreEnt", { id }); toast(j.message, j.ok);
  if (j.ok) { e[4] = "فعال"; syncDropdownOptions(); paintEnts(); }
}
$("btnEntExp").addEventListener("click", () => exportXls("الجهات", ["م", "الرقم", "اسم الجهة", "عدد المواد الموردة منها", "عدد المواد الموردة إليها", "الحالة"], S.master.ents.map((r, idx) => [String(idx + 1), r[0], r[1], r[2] || "0", r[3] || "0", r[4] || "فعال"])));

/* ========== المستودعات (للمدير فقط) ========== */
async function refreshWhList() {
  const init = await call("init", {});
  if (init.ok) { S.whs = init.warehouses || []; buildWhSelector(); }
}
function paintWhs() {
  const q = ($("whSearch").value || "").toLowerCase(), list = S._whList || [];
  const total = list.length, deleted = list.filter(w => isDeletedStatus(w.status)).length;
  $("whsCount").textContent = countSummaryText("عدد المستودعات", total, deleted);
  let rows = q ? list.filter(w => (w.id + " " + w.name).toLowerCase().includes(q)) : list.slice();
  $("whsHead").innerHTML = `<th class="col-m">م</th><th>ID</th><th>اسم المستودع</th><th>الحالة</th><th>تاريخ الإنشاء</th><th></th>`;
  paint("whs", rows, (w, seq) => {
    const del = isDeletedStatus(w.status);
    return `<tr class="${del ? "row-deleted" : ""}"><td class="col-m">${seq}</td><td>${esc(w.id)}</td><td>${esc(w.name)}</td><td>${statusBadge(w.status)}</td><td>${esc(w.createdAt)}</td>${actionsHtml(w.id, del ? { restore: true } : { edit: true, del: true })}</tr>`;
  }, 6);
}
async function loadWhs() {
  if (!(S.user && S.user.isAdmin)) return;
  const j = await call("listWh", {});
  if (!j.ok) return toast(j.message, false);
  S._whList = j.warehouses;
  paintWhs();
}
$("whSearch").addEventListener("input", debounce(() => { if (S.pg.whs) S.pg.whs.page = 1; paintWhs(); }, 120));
$("btnWhClear").addEventListener("click", () => { $("whSearch").value = ""; if (S.pg.whs) S.pg.whs.page = 1; paintWhs(); });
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
  const w = (S._whList || []).find(x => x.id === id); if (!w || isDeletedStatus(w.status)) return;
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
  if (!(await confirm_("تحويل المستودع «" + w.name + "» إلى محذوفة؟", "تأكيد الحذف"))) return;
  const j = await call("delWh", { id }); toast(j.message, j.ok);
  if (j.ok) { await refreshWhList(); await loadWhs(); }
}
async function restoreWhRow(id) {
  const w = (S._whList || []).find(x => x.id === id); if (!w) return;
  if (!(await confirm_("استعادة المستودع «" + w.name + "»؟", "تأكيد الاستعادة"))) return;
  const j = await call("restoreWh", { id }); toast(j.message, j.ok);
  if (j.ok) { await refreshWhList(); await loadWhs(); }
}
$("btnWhExp").addEventListener("click", () => exportXls("المستودعات", ["م", "ID", "اسم المستودع", "الحالة", "تاريخ الإنشاء"], (S._whList || []).map((w, idx) => [String(idx + 1), w.id, w.name, w.status, w.createdAt])));

/* ========== التقارير ========== */
function paintReports() {
  const rows = filterMovList(S.data.ops, "reports", true), isAll = S.currentWh === "ALL";
  let ai = 0, ao = 0;
  rows.forEach(r => { const q = Number(r[5]) || 0; if (r[2] === "إدخال") ai += q; else if (r[2] === "إخراج") ao += q; });
  $("rpSum").innerHTML = `عدد الحركات: <b>${rows.length}</b> | إجمالي الإدخال: <b>${ai}</b> | إجمالي الإخراج: <b>${ao}</b>`;
  $("reportsHead").innerHTML = sortHeaders(MOV_COLS, "reports") + (isAll ? "<th>المستودع</th>" : "");
  paint("reports", rows, (r, seq) => `<tr><td class="col-m">${seq}</td><td class="num"><b>${esc(isAll ? (r[17] || r[0]) : r[0])}</b></td><td>${esc(r[1])}</td><td><span class="tag ${r[2] === "إدخال" ? "in" : "out"}">${esc(r[2])}</span></td><td>${esc(r[3])}</td><td>${esc(r[4])}</td><td class="num">${esc(r[5])}</td><td>${esc(r[6])}</td><td>${esc(r[12] || "-")}</td><td>${esc(r[11] || "-")}</td><td>${esc(r[13] || "-")}</td><td>${esc(r[14] || "-")}</td><td>${esc(r[7])}</td><td>${esc(r[8])}</td><td>${esc(r[9])}</td><td>${esc(r[10])}</td>${isAll ? `<td>${esc(r[15] || "")}</td>` : ""}</tr>`, isAll ? 17 : 16);
}
const onRepFilter = debounce(() => {
  S.filters.reports.dateFrom = $("rfDateFrom").value;
  S.filters.reports.dateTo = $("rfDateTo").value;
  S.filters.reports.q = $("rfQ").value;
  if (S.pg.reports) S.pg.reports.page = 1;
  paintReports();
}, 120);
["rfDateFrom", "rfDateTo", "rfQ"].forEach(id => {
  const el = $(id); if (!el) return;
  el.addEventListener("input", onRepFilter);
  el.addEventListener("change", onRepFilter);
});
$("btnRepClear").addEventListener("click", () => {
  ["rfDateFrom", "rfDateTo", "rfQ"].forEach(id => { if ($(id)) $(id).value = ""; });
  ["rfTypeWrap", "rfStatusWrap", "rfItemWrap", "rfDocWrap", "rfDocNoWrap", "rfEntityWrap", "rfUserWrap"].forEach(w => MF_INSTANCES[w] && MF_INSTANCES[w].clear());
  S.filters.reports = { type: [], status: [], item: [], doc: [], docNo: [], entity: [], user: [], dateFrom: "", dateTo: "", q: "" };
  if (S.pg.reports) S.pg.reports.page = 1;
  paintReports();
});
$("btnRepExp").addEventListener("click", async () => {
  let source = S.data.ops;
  if (S.data.truncated && S.currentWh) {
    const j = await call("snapshot", { whId: S.currentWh, all: true });
    if (j.ok && j.operations) source = j.operations;
  }
  const isAll = S.currentWh === "ALL";
  const rows = filterMovList(source, "reports", true).map((r, idx) => {
    const rowOut = [String(idx + 1), isAll ? (r[17] || r[0]) : r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[12] || "", r[11] || "", r[13] || "", r[14] || "", r[7], r[8], r[9], r[10]];
    if (isAll) rowOut.push(r[15] || "");
    return rowOut;
  });
  const head = [...MOV_COLS]; if (isAll) head.push("المستودع");
  exportXls("تقرير_الحركات", head, rows);
});

/* ========== تقرير المواد المتوفرة وغير المتوفرة ========== */
function getAvailRows() {
  const q = ($("availSearch").value || "").toLowerCase(), fc = S.filters.avail.cat;
  let rows = S.data.items.filter(r => !isDeletedStatus(r[7]) && (Number(r[5]) || 0) > 0);
  if (fc && fc.length) rows = rows.filter(r => fc.includes(r[3]));
  if (q) rows = rows.filter(r => (r[0] + " " + r[1] + " " + r[3]).toLowerCase().includes(q));
  return sortRows(rows, S.sort.avail, [-1, 0, 1, 2, 3, 4, 5]);
}
function paintAvail() {
  const rows = getAvailRows(), isAll = S.currentWh === "ALL";
  const totalQty = rows.reduce((acc, r) => acc + (Number(r[5]) || 0), 0);
  $("availSum").innerHTML = `${isAll ? "إجمالي المواد المتوفرة في جميع المستودعات" : "المواد المتوفرة في المستودع المحدد"}: <b>${rows.length}</b> مادة | إجمالي الكميات: <b>${totalQty}</b>`;
  $("availHead").innerHTML = sortHeaders(["م", "رقم البطاقة", "اسم المادة", "الوحدة", "التصنيف", "أول المدة", isAll ? "العدد الكلي المتوفر" : "الكمية المتوفرة"], "avail");
  paint("avail", rows, (r, seq) => {
    const qtyHtml = isAll
      ? `<button type="button" class="btn-link num" data-rowact="whBreak" data-id="${esc(r[0])}" title="عرض توزيع المستودعات"><span class="tag in"><b>${esc(r[5])}</b></span></button>`
      : `<span class="tag in"><b>${esc(r[5])}</b></span>`;
    return `<tr><td class="col-m">${seq}</td><td class="num">${esc(r[0])}</td><td>${esc(r[1])}</td><td>${esc(r[2])}</td><td>${esc(r[3])}</td><td class="num">${r[6] === 1 ? esc(r[4]) : "-"}</td><td class="num">${qtyHtml}</td></tr>`;
  }, 7);
}
$("availSearch").addEventListener("input", debounce(() => { if (S.pg.avail) S.pg.avail.page = 1; paintAvail(); }, 120));
$("btnAvailClear").addEventListener("click", () => {
  $("availSearch").value = "";
  if (MF_INSTANCES.availFilterCatWrap) MF_INSTANCES.availFilterCatWrap.clear();
  S.filters.avail = { cat: [], q: "" };
  if (S.pg.avail) S.pg.avail.page = 1;
  paintAvail();
});
$("btnAvailExp").addEventListener("click", () => {
  const isAll = S.currentWh === "ALL";
  const rows = getAvailRows().map((r, idx) => [String(idx + 1), r[0], r[1], r[2], r[3], r[6] === 1 ? r[4] : "-", r[5] || "0"]);
  exportXls("تقرير_المواد_المتوفرة", ["م", "رقم البطاقة", "اسم المادة", "الوحدة", "التصنيف", "رصيد أول المدة", isAll ? "العدد الكلي المتوفر" : "الكمية المتوفرة"], rows);
});

function getUnavailRows() {
  const q = ($("unavailSearch").value || "").toLowerCase(), fc = S.filters.unavail.cat;
  let rows = S.data.items.filter(r => !isDeletedStatus(r[7]) && (Number(r[5]) || 0) <= 0);
  if (fc && fc.length) rows = rows.filter(r => fc.includes(r[3]));
  if (q) rows = rows.filter(r => (r[0] + " " + r[1] + " " + r[3]).toLowerCase().includes(q));
  return sortRows(rows, S.sort.unavail, [-1, 0, 1, 2, 3, 4, 5]);
}
function paintUnavail() {
  const rows = getUnavailRows(), isAll = S.currentWh === "ALL";
  $("unavailSum").innerHTML = `${isAll ? "المواد غير المتوفرة أبداً في كل المستودعات" : "المواد غير المتوفرة في المستودع المحدد"}: <b>${rows.length}</b> مادة`;
  $("unavailHead").innerHTML = sortHeaders(["م", "رقم البطاقة", "اسم المادة", "الوحدة", "التصنيف", "أول المدة", "الرصيد الحالي"], "unavail");
  paint("unavail", rows, (r, seq) => `<tr><td class="col-m">${seq}</td><td class="num">${esc(r[0])}</td><td>${esc(r[1])}</td><td>${esc(r[2])}</td><td>${esc(r[3])}</td><td class="num">${r[6] === 1 ? esc(r[4]) : '<span class="warn">غير محدد</span>'}</td><td class="num"><span class="tag out">0</span></td></tr>`, 7);
}
$("unavailSearch").addEventListener("input", debounce(() => { if (S.pg.unavail) S.pg.unavail.page = 1; paintUnavail(); }, 120));
$("btnUnavailClear").addEventListener("click", () => {
  $("unavailSearch").value = "";
  if (MF_INSTANCES.unavailFilterCatWrap) MF_INSTANCES.unavailFilterCatWrap.clear();
  S.filters.unavail = { cat: [], q: "" };
  if (S.pg.unavail) S.pg.unavail.page = 1;
  paintUnavail();
});
$("btnUnavailExp").addEventListener("click", () => {
  const rows = getUnavailRows().map((r, idx) => [String(idx + 1), r[0], r[1], r[2], r[3], r[6] === 1 ? r[4] : "غير محدد", r[5] || "0"]);
  exportXls("تقرير_المواد_غير_المتوفرة", ["م", "رقم البطاقة", "اسم المادة", "الوحدة", "التصنيف", "رصيد أول المدة", "الرصيد الحالي"], rows);
});

/* ========== تقرير المواد الراكدة ========== */
function defaultStagDate() {
  const d = new Date();
  d.setMonth(d.getMonth() - 6);
  return localDate(d);
}
function getStagnantRows() {
  if (!$("stagDate").value) $("stagDate").value = defaultStagDate();
  const sinceDate = $("stagDate").value;
  const q = ($("stagSearch").value || "").toLowerCase(), fc = S.filters.stagnant.cat;
  const lastMoveByItem = {};
  S.data.ops.forEach(o => {
    if (isDeletedStatus(o[10])) return;
    const iid = o[3], dt = o[1] || "";
    if (!lastMoveByItem[iid] || dt > lastMoveByItem[iid]) lastMoveByItem[iid] = dt;
  });
  let rows = S.data.items.filter(r => {
    if (isDeletedStatus(r[7])) return false;
    const lm = lastMoveByItem[r[0]] || "";
    return !lm || lm < sinceDate;
  }).map(r => [r[0], r[1], r[3], r[5] || "0", lastMoveByItem[r[0]] || "لا توجد حركات", "مادة راكدة"]);
  if (fc && fc.length) rows = rows.filter(r => fc.includes(r[2]));
  if (q) rows = rows.filter(r => (r[0] + " " + r[1] + " " + r[2]).toLowerCase().includes(q));
  return sortRows(rows, S.sort.stagnant, [-1, 0, 1, 2, 3, 4, 5]);
}
function paintStagnant() {
  const rows = getStagnantRows();
  $("stagSum").innerHTML = `المواد الراكدة (بدون حركة منذ <b>${esc($("stagDate").value)}</b> وحتى اليوم): <b>${rows.length}</b> مادة`;
  $("stagnantHead").innerHTML = sortHeaders(["م", "رقم البطاقة", "اسم المادة", "التصنيف", "الرصيد الحالي", "آخر حركة", "الحالة"], "stagnant");
  paint("stagnant", rows, (r, seq) => `<tr><td class="col-m">${seq}</td><td class="num">${esc(r[0])}</td><td>${esc(r[1])}</td><td>${esc(r[2])}</td><td class="num"><b>${esc(r[3])}</b></td><td>${esc(r[4])}</td><td><span class="tag out">${esc(r[5])}</span></td></tr>`, 7);
}
$("stagDate").addEventListener("change", () => { if (S.pg.stagnant) S.pg.stagnant.page = 1; paintStagnant(); });
$("stagSearch").addEventListener("input", debounce(() => { if (S.pg.stagnant) S.pg.stagnant.page = 1; paintStagnant(); }, 120));
$("btnStagClear").addEventListener("click", () => {
  $("stagSearch").value = "";
  $("stagDate").value = defaultStagDate();
  if (MF_INSTANCES.stagFilterCatWrap) MF_INSTANCES.stagFilterCatWrap.clear();
  S.filters.stagnant = { cat: [], q: "" };
  if (S.pg.stagnant) S.pg.stagnant.page = 1;
  paintStagnant();
});
$("btnStagExp").addEventListener("click", () => {
  const rows = getStagnantRows().map((r, idx) => [String(idx + 1), r[0], r[1], r[2], r[3], r[4], r[5]]);
  exportXls("تقرير_المواد_الراكدة", ["م", "رقم البطاقة", "اسم المادة", "التصنيف", "الرصيد الحالي", "آخر حركة", "الحالة"], rows);
});

/* ========== المستخدمون ========== */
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
function paintUsers() {
  const q = ($("userSearch").value || "").toLowerCase();
  const total = S.users.length, deleted = S.users.filter(u => isDeletedStatus(u.status)).length;
  $("usersCount").textContent = countSummaryText("عدد المستخدمين", total, deleted);
  let rows = q ? S.users.filter(u => (u.id + " " + u.username + " " + u.fullName).toLowerCase().includes(q)) : S.users;
  $("usersHead").innerHTML = `<th class="col-m">م</th><th>المعرف</th><th>اسم المستخدم</th><th>الاسم الكامل</th><th>الصلاحية</th><th>المستودعات</th><th>حالة الحساب</th><th>حالة الاتصال</th><th></th>`;
  paint("users", rows, (u, seq) => {
    const del = isDeletedStatus(u.status);
    const whNames = u.role === "مدير" ? "الكل" : u.warehouses.map(wid => { const f = S.whs.find(w => String(w.id) === String(wid)); return f ? f.name : wid; }).join("، ");
    const statusHtml = u.online && !del
      ? `<span class="tag in">متصل حالياً</span>${u.isSelf ? "" : ` <button class="btn-sm danger" data-rowact="kick" data-id="${esc(u.username)}" title="فصل المستخدم">فصل</button>`}`
      : `<span class="tag">غير متصل</span>`;
    return `<tr class="${del ? "row-deleted" : ""}"><td class="col-m">${seq}</td><td>${esc(u.id)}</td><td>${esc(u.username)}</td><td>${esc(u.fullName)}</td><td>${esc(u.role)}</td><td>${esc(whNames)}</td><td>${statusBadge(u.status || "فعال")}</td><td>${statusHtml}</td>${actionsHtml(u.id, del ? { restore: true } : { edit: true, del: true })}</tr>`;
  }, 9);
}
async function loadUsers() {
  const j = await call("listUsers", {}); if (!j.ok) return toast(j.message, false);
  S.users = j.users;
  paintUsers();
}
$("userSearch").addEventListener("input", debounce(() => { if (S.pg.users) S.pg.users.page = 1; paintUsers(); }, 120));
$("btnUserClear").addEventListener("click", () => { $("userSearch").value = ""; if (S.pg.users) S.pg.users.page = 1; paintUsers(); });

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
  const u = S.users.find(x => x.id === id); if (!u || isDeletedStatus(u.status)) return;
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
  if (!(await confirm_("تحويل المستخدم «" + u.username + "» إلى محذوفة؟", "تأكيد الحذف"))) return;
  const j = await call("delUser", { id }); toast(j.message, j.ok);
  if (j.ok) await loadUsers();
}
async function restoreUserRow(id) {
  const u = S.users.find(x => x.id === id); if (!u) return;
  if (!(await confirm_("استعادة المستخدم «" + u.username + "»؟", "تأكيد الاستعادة"))) return;
  const j = await call("restoreUser", { id }); toast(j.message, j.ok);
  if (j.ok) await loadUsers();
}
$("btnUserExp").addEventListener("click", () => exportXls("المستخدمون", ["م", "المعرف", "اسم المستخدم", "الاسم الكامل", "الصلاحية", "المستودعات", "حالة الحساب", "حالة الاتصال"], S.users.map((u, idx) => [String(idx + 1), u.id, u.username, u.fullName, u.role, u.role === "مدير" ? "الكل" : u.warehouses.join("، "), u.status || "فعال", u.online ? "متصل حالياً" : "غير متصل"])));

/* ========== سجل العمليات (مع زر استعادة للحركات المحذوفة للآدمن) ========== */
function filteredLogRows() {
  let rows = S.editLog;
  if (S.currentWh !== "ALL") {
    const wh = S.whs.find(w => String(w.id) === String(S.currentWh));
    if (wh) rows = rows.filter(r => r[2] === wh.name);
  }
  const q = ($("logSearch").value || "").toLowerCase();
  if (q) rows = rows.filter(r => r.join(" ").toLowerCase().includes(q));
  return rows;
}
function isLogMoveStillDeleted(whName, movId) {
  const wh = S.whs.find(w => w.name === whName);
  if (!wh) return null;
  if (S.currentWh === "ALL") {
    const found = S.data.ops.find(o => String(o[0]) === String(movId) && String(o[16]) === String(wh.id));
    return found ? (isDeletedStatus(found[10]) ? wh.id : null) : wh.id;
  }
  if (String(S.currentWh) === String(wh.id)) {
    const found = S.data.ops.find(o => String(o[0]) === String(movId));
    return found ? (isDeletedStatus(found[10]) ? wh.id : null) : wh.id;
  }
  return wh.id;
}
function paintLog() {
  const isAdmin = S.user && S.user.isAdmin;
  $("logHead").innerHTML = `<th class="col-m">م</th><th>الوقت</th><th>المستخدم</th><th>المستودع</th><th>الجدول</th><th>العملية</th><th>رقم السجل</th><th>التفاصيل</th>${isAdmin ? "<th>الإجراءات</th>" : ""}`;
  paint("log", filteredLogRows(), (r, seq) => {
    let actTd = isAdmin ? '<td class="actions"></td>' : "";
    if (isAdmin && r[3] === "الحركات" && r[4] === "حذف") {
      const whId = isLogMoveStillDeleted(r[2], r[5]);
      if (whId) {
        actTd = `<td class="actions"><button class="btn-icon restore" data-rowact="restoreLogMove" data-id="${esc(r[5])}" data-sub="${esc(whId)}" title="استعادة الحركة">↺</button></td>`;
      }
    }
    return `<tr><td class="col-m">${seq}</td><td>${esc(r[0])}</td><td>${esc(r[1])}</td><td>${esc(r[2])}</td><td>${esc(r[3])}</td><td>${esc(r[4])}</td><td>${esc(r[5])}</td><td>${esc(r[6])}</td>${actTd}</tr>`;
  }, isAdmin ? 9 : 8);
}
async function loadLog() {
  const j = await call("getLog", { limit: 1000 }); if (!j.ok) return toast(j.message, false);
  S.editLog = j.rows || [];
  paintLog();
}
$("logSearch").addEventListener("input", debounce(() => { if (S.pg.log) S.pg.log.page = 1; paintLog(); }, 120));
$("btnLogClear").addEventListener("click", () => { $("logSearch").value = ""; if (S.pg.log) S.pg.log.page = 1; paintLog(); });
$("btnLogExp").addEventListener("click", () => exportXls("سجل_العمليات", ["م", "الوقت", "المستخدم", "المستودع", "الجدول", "العملية", "رقم السجل", "التفاصيل"], filteredLogRows().map((r, idx) => [String(idx + 1), ...r])));

/* ========== التدوير (شهر التحويل + سنة التحويل) ========== */
const AR_MONTHS = ["كانون الثاني", "شباط", "آذار", "نيسان", "أيار", "حزيران", "تموز", "آب", "أيلول", "تشرين الأول", "تشرين الثاني", "كانون الأول"];
function paintRoll() {
  $("rollWhName").textContent = S.currentWh === "ALL" ? "— (اختر مستودعاً محدداً)" : ($("whSel").selectedOptions[0] || {}).text || "";
  const mSel = $("rollMonth");
  if (mSel && !mSel.dataset.init) {
    mSel.selectedIndex = new Date().getMonth();
    mSel.dataset.init = "1";
  }
  const inp = $("rollYear");
  if (inp && !inp.value) inp.value = String(new Date().getFullYear());
}
$("btnRoll").addEventListener("click", async () => {
  if (S.currentWh === "ALL") return toast("اختر مستودعاً محدداً للتدوير.", false);
  const whName = ($("whSel").selectedOptions[0] || {}).text || "";
  const month = $("rollMonth").value;
  const year = String($("rollYear").value || "").trim();
  if (!month) return toast("اختر شهر التحويل.", false);
  if (!/^\d{4}$/.test(year)) return toast("أدخل سنة تحويل صحيحة من 4 أرقام (مثلاً 2026).", false);
  if (!(await confirm_(`سيتم ترحيل رصيد المستودع «${whName}» لشهر ${month} سنة ${year} ووسم الحركات الفعالة بـ «مُدوّر ${month} ${year}». متابعة؟`, "تأكيد التدوير"))) return;
  const btn = $("btnRoll"); btn.disabled = true;
  try {
    const j = await call("rollover", { whId: S.currentWh, month, year });
    toast(j.message, j.ok);
    if (j.ok) await loadSnapshot();
  } finally { btn.disabled = false; }
});

/* ========== النسخ الاحتياطي (Drive + ZIP للشيتات محلياً) ========== */
function paintBackups() {
  $("backupHead").innerHTML = `<th class="col-m">م</th><th>الرقم</th><th>التاريخ والوقت</th><th>المنفذ</th><th>عدد الملفات</th><th>اسم المجلد</th><th>النوع</th><th>الرابط</th>`;
  paint("backup", S.backups, (r, seq) => `<tr><td class="col-m">${seq}</td><td class="num">${esc(r[0])}</td><td>${esc(r[1])}</td><td>${esc(r[2])}</td><td class="num">${esc(r[3])}</td><td>${esc(r[4])}</td><td><span class="tag">${esc(r[6] || "يدوي")}</span></td><td>${/^https:\/\/(drive|docs)\.google\.com\//.test(r[5] || "") ? `<a href="${esc(r[5])}" target="_blank" rel="noopener noreferrer">فتح في Drive</a>` : "-"}</td></tr>`, 8);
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
  const btn = $("btnBackupDrive"); btn.disabled = true;
  try {
    const j = await call("createBackup", {});
    toast(j.message, j.ok);
    if (j.ok) await loadBackups();
  } finally { btn.disabled = false; }
});
$("btnBackupZip").addEventListener("click", async () => {
  const btn = $("btnBackupZip"); btn.disabled = true;
  try {
    const j = await call("exportBackupZip", {});
    if (!j.ok) return toast(j.message, false);
    const bin = atob(j.zipBase64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const blob = new Blob([bytes], { type: "application/zip" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = j.filename || ("WMS_Sheets_Backup_" + localDate() + ".zip");
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
    toast(`تم تنزيل ملف النسخة الاحتياطية (${j.count} ملفات) بصيغة ZIP بنجاح.`, true);
  } finally { btn.disabled = false; }
});
$("btnBackupAuto").addEventListener("click", async () => {
  const nextState = !S.autoBackup;
  const msg = nextState ? "تفعيل النسخ الاحتياطي التلقائي اليومي إلى Google Drive الساعة 2:00 صباحاً؟" : "إيقاف النسخ الاحتياطي التلقائي اليومي؟";
  if (!(await confirm_(msg, "النسخ التلقائي"))) return;
  const btn = $("btnBackupAuto"); btn.disabled = true;
  try {
    const j = await call("toggleAutoBackup", { enable: nextState });
    toast(j.message, j.ok);
    if (j.ok) { S.autoBackup = !!j.autoBackup; paintBackups(); }
  } finally { btn.disabled = false; }
});

/* ========== تصدير Excel حقيقي بصيغة .xlsx ========== */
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
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0x5421, true);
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
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5421, true);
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
  return String(s == null ? "" : s)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
    .replace(/[\uD800-\uDFFF]/g, ch => {
      const code = ch.charCodeAt(0);
      return (code >= 0xD800 && code <= 0xDFFF) ? "" : ch;
    })
    .replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]));
}
function xmlEscSafe(s) {
  let clean = "";
  const str = String(s == null ? "" : s);
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c === 0x09 || c === 0x0A || c === 0x0D || (c >= 0x20 && c <= 0xD7FF) || (c >= 0xE000 && c <= 0xFFFD)) {
      clean += str[i];
    } else if (c >= 0xD800 && c <= 0xDBFF && i + 1 < str.length) {
      const c2 = str.charCodeAt(i + 1);
      if (c2 >= 0xDC00 && c2 <= 0xDFFF) { clean += str[i] + str[i + 1]; i++; }
    }
  }
  return clean.replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[ch]));
}
function colLetter(idx) {
  let s = "", n = idx + 1;
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}
function exportXls(name, head, rows) {
  const widths = head.map(h => Math.min(42, Math.max(12, String(h || "").length + 4)));
  rows.forEach(r => r.forEach((v, i) => {
    if (i < widths.length) widths[i] = Math.min(42, Math.max(widths[i], String(v == null ? "" : v).length + 3));
  }));
  const colsXml = `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("")}</cols>`;
  const lastCol = colLetter(Math.max(0, head.length - 1));
  const lastRow = rows.length + 1;

  const ssMap = new Map();
  const ssList = [];
  const addSS = str => {
    const clean = xmlEscSafe(str);
    if (ssMap.has(clean)) return ssMap.get(clean);
    const idx = ssList.length;
    ssMap.set(clean, idx);
    ssList.push({ xml: clean, preserve: /^\s|\s$/.test(str) });
    return idx;
  };

  const makeRow = (arr, rNum, isHead) => {
    const cells = arr.map((v, cIdx) => {
      const ref = colLetter(cIdx) + rNum;
      const s = String(v == null ? "" : v).trim();
      /* رقم حقيقي فقط إن لم يبدأ بأصفار ولم يتجاوز 15 خانة؛ وإلا يبقى نصاً (أرقام البطاقات/المستندات/الفواتير) */
      const isNum = !isHead && /^-?(0|[1-9]\d{0,14})(\.\d{1,6})?$/.test(s);
      if (isNum) return `<c r="${ref}" s="1" t="n"><v>${s}</v></c>`;
      let raw = String(v == null ? "" : v);
      if (!isHead && /^[=+\-@\t\r]/.test(raw)) raw = "'" + raw;
      const sIdx = addSS(raw);
      return `<c r="${ref}" s="${isHead ? 2 : 1}" t="s"><v>${sIdx}</v></c>`;
    }).join("");
    return `<row r="${rNum}">${cells}</row>`;
  };

  const sheetRows = [makeRow(head, 1, true), ...rows.map((r, i) => makeRow(r, i + 2, false))].join("");
  const sstXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${ssList.length}" uniqueCount="${ssList.length}">${ssList.map(it => `<si><t${it.preserve ? ' xml:space="preserve"' : ""}>${it.xml}</t></si>`).join("")}</sst>`;
  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:${lastCol}${lastRow}"/><sheetViews><sheetView rightToLeft="1" tabSelected="1" workbookViewId="0"/></sheetViews><sheetFormatPr defaultRowHeight="18"/>${colsXml}<sheetData>${sheetRows}</sheetData></worksheet>`;
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Arial"/></font><font><b/><sz val="11"/><color rgb="FF0369A1"/><name val="Arial"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFD9EEF9"/></patternFill></fill></fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FFCBD5E1"/></left><right style="thin"><color rgb="FFCBD5E1"/></right><top style="thin"><color rgb="FFCBD5E1"/></top><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
  const wbXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView xWindow="0" yWindow="0" windowWidth="20000" windowHeight="12000"/></bookViews><sheets><sheet name="تقرير" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`;
  const coreXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>Tartous WMS</dc:creator></cp:coreProperties>`;
  const appXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Microsoft Excel</Application></Properties>`;
  const ctXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>`;

  const blob = buildZipBlob([
    { name: "[Content_Types].xml", data: ctXml },
    { name: "_rels/.rels", data: rootRels },
    { name: "docProps/core.xml", data: coreXml },
    { name: "docProps/app.xml", data: appXml },
    { name: "xl/workbook.xml", data: wbXml },
    { name: "xl/_rels/workbook.xml.rels", data: wbRels },
    { name: "xl/styles.xml", data: stylesXml },
    { name: "xl/sharedStrings.xml", data: sstXml },
    { name: "xl/worksheets/sheet1.xml", data: sheetXml }
  ]);
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name + "_" + localDate() + ".xlsx";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

/* ========== Enter: نقل للحقل التالي ========== */
document.addEventListener("keydown", e => {
  if (e.key !== "Enter" || e.shiftKey || e.ctrlKey) return;
  if (e.target.closest("#loginForm")) return;
  const el = e.target;
  if (!el || !["INPUT", "SELECT"].includes(el.tagName)) return;
  if (el.id === "mdMvItem" || el.classList.contains("ms-search")) return;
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

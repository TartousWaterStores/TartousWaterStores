"use strict";
const API = "https://script.google.com/macros/s/AKfycbzM4CZcFUqhg5v6iqoqZvBJSdb8YLuSewXN_reXweoCIBUk1mqCOBCQ_fshbmIB8RNK/exec";
const PAGE = 50, IDLE_MS = 15 * 60 * 1000;
const $ = id => document.getElementById(id);
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const debounce = (fn, ms = 150) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
function localDate(d = new Date()) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }

function getClientId() {
  let cid = localStorage.getItem("wms_cid");
  if (!cid) {
    cid = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : (Date.now() + "_" + Math.random().toString(36).slice(2));
    localStorage.setItem("wms_cid", cid);
  }
  return cid;
}

const S = {
  token: sessionStorage.getItem("wms_t") || "", user: null,
  whs: [], currentWh: "",
  master: { cats: [], items: [], docs: [] }, data: { items: [], ops: [], truncated: false },
  users: [], editLog: [],
  pg: {},
  sort: { movs: { col: 0, dir: -1 }, reports: { col: 0, dir: -1 }, items: { col: 0, dir: 1 }, cats: { col: 0, dir: 1 }, docs: { col: 0, dir: 1 } },
  filters: {
    movs: { type: "", status: "", item: "", doc: "", user: "", dateFrom: "", dateTo: "", q: "" },
    reports: { type: "", status: "", item: "", doc: "", user: "", dateFrom: "", dateTo: "", q: "" }
  },
  currentNav: "movs"
};

const TITLES = {
  cats: "التصنيفات", items: "المواد", docs: "المستندات", whs: "المستودعات",
  movs: "جدول الحركات", roll: "تدوير الرصيد",
  reports: "تقرير الحركات", log: "سجل العمليات",
  users: "المستخدمون"
};
const MAIN_GROUPS = {
  master: ["cats", "items", "docs", "whs"],
  ops: ["movs", "roll"],
  reports: ["reports", "log"],
  settings: ["users"]
};
const ADMIN_NAV = ["roll", "users", "log", "whs"];
const NO_WH_PICKER = ["cats", "docs", "whs", "users"];

let idleT, pingT, toastT, pend = 0;

/* ========== اتصال ========== */
function busy(on) { pend = Math.max(0, pend + (on ? 1 : -1)); $("bar").hidden = pend <= 0; }
async function call(action, data) {
  busy(true);
  try {
    const r = await fetch(API, { method: "POST", credentials: "omit", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify(Object.assign({}, data, { action, token: S.token })) });
    const j = await r.json();
    if (j.code === "AUTH" && S.user) { doLogout(false); $("loginErr").textContent = j.message; }
    return j;
  } catch (e) { return { ok: false, message: "تعذّر الاتصال بالخادم." }; }
  finally { busy(false); }
}
async function sendPing() {
  if (!S.token || !S.user) return;
  try {
    const r = await fetch(API, { method: "POST", credentials: "omit", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ action: "ping", token: S.token }) });
    const j = await r.json();
    if (j.code === "AUTH" && S.user) { doLogout(false); $("loginErr").textContent = j.message; }
  } catch (e) {}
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

/* ========== modal ========== */
let modalCleanup = null;
function openModal(title, bodyHtml, onSave) {
  if (modalCleanup) modalCleanup();
  $("mdTitle").textContent = title;
  $("mdBody").innerHTML = bodyHtml;
  const saveBtn = $("mdSave");
  saveBtn.disabled = false;
  saveBtn.textContent = "حفظ";
  $("modalOverlay").hidden = false;
  let saving = false;
  const close = () => {
    if (saving) return;
    $("modalOverlay").hidden = true;
    cleanup();
  };
  const save = async () => {
    if (saving) return;
    saving = true;
    saveBtn.disabled = true;
    saveBtn.textContent = "جاري الحفظ…";
    try {
      const r = await onSave();
      if (r !== false) { saving = false; close(); }
    } finally {
      saving = false;
      saveBtn.disabled = false;
      saveBtn.textContent = "حفظ";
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
  const first = $("mdBody").querySelector("input:not([readonly]),select");
  if (first) setTimeout(() => first.focus(), 100);
}

/* ========== الدخول ========== */
function showLogin() { $("appView").hidden = true; $("loginView").hidden = false; setTimeout(() => $("lgUser").focus(), 100); }
function resetIdle() { clearTimeout(idleT); if (S.user) idleT = setTimeout(() => { doLogout(true); $("loginErr").textContent = "خروج تلقائي لعدم النشاط."; }, IDLE_MS); }
let lastAct = 0;
["click", "keydown", "touchstart"].forEach(ev => document.addEventListener(ev, () => { const n = Date.now(); if (n - lastAct > 5000) { lastAct = n; resetIdle(); } }, { passive: true }));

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

  $("opDate").value = localDate();

  const hashNav = location.hash ? location.hash.slice(1) : "";
  const savedNav = sessionStorage.getItem("wms_nav") || "";
  let targetNav = (hashNav && TITLES[hashNav]) ? hashNav : ((savedNav && TITLES[savedNav]) ? savedNav : "movs");
  if (ADMIN_NAV.includes(targetNav) && !S.user.isAdmin) targetNav = "movs";
  history.replaceState({ nav: targetNav, wh: S.currentWh }, "", "#" + targetNav);

  if (j.first && String(S.currentWh) === String(defaultWh)) applySnapshot(j.first);
  else if (S.currentWh) loadSnapshot();

  nav(targetNav, { fromPop: true });
  resetIdle();
  clearInterval(pingT);
  pingT = setInterval(sendPing, 20000);
}

async function doLogout(callServer) {
  if (callServer && S.token) await call("logout", {});
  clearTimeout(idleT); clearInterval(pingT);
  S.token = ""; S.user = null; S.whs = []; S.currentWh = "";
  S.master = { cats: [], items: [], docs: [] }; S.data = { items: [], ops: [], truncated: false };
  S.users = []; S.editLog = []; S.pg = {};
  sessionStorage.removeItem("wms_t");
  sessionStorage.removeItem("wms_nav");
  sessionStorage.removeItem("wms_wh");
  try { history.replaceState(null, "", location.pathname + location.search); } catch (e) {}
  document.querySelectorAll("tbody,.pager").forEach(e => e.innerHTML = "");
  ["lgPass", "lgNewPass", "lgNewPass2"].forEach(i => $(i).value = "");
  $("lgChangePw").checked = false; $("pwExtraBox").classList.remove("show");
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
    if (history.state && history.state.nav === id) history.replaceState(st, "", "#" + id);
    else history.pushState(st, "", "#" + id);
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
  document.querySelectorAll(".tbl-wrap").forEach(w => { w.scrollLeft = 0; });

  if (id === "movs") paintMovs();
  else if (id === "cats") paintCats();
  else if (id === "items") paintItems();
  else if (id === "docs") paintDocs();
  else if (id === "whs") loadWhs();
  else if (id === "reports") paintReports();
  else if (id === "users") loadUsers();
  else if (id === "log") loadLog();
  else if (id === "roll") paintRoll();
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
  if (!e.target.closest("#opDD,#opItem")) $("opDD").hidden = true;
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
  if (pick) { pickDD(pick.dataset.pick); return; }
  const sortTh = e.target.closest("th[data-sort]");
  if (sortTh) {
    const s = sortTh.dataset.sort, col = +sortTh.dataset.col, st = S.sort[s];
    if (!st) return;
    if (st.col === col) st.dir = -st.dir; else { st.col = col; st.dir = 1; }
    if (s === "items") paintItems(); else if (s === "cats") paintCats(); else if (s === "docs") paintDocs(); else if (s === "movs") paintMovs(); else if (s === "reports") paintReports();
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
  /* الحفاظ على قيمة المستند المختارة عند التبديل بين المستودعات */
  const prevDoc = $("opDoc").value;
  $("opDoc").innerHTML = '<option value="">اختر المستند</option>' + S.master.docs.map(d => `<option value="${esc(d[1])}">${esc(d[1])}</option>`).join("");
  if (prevDoc && S.master.docs.some(d => d[1] === prevDoc)) $("opDoc").value = prevDoc;

  const itemOpts = '<option value="">كل المواد</option>' + S.data.items.map(i => `<option value="${esc(i[0])}">${esc(i[0])} - ${esc(i[1])}</option>`).join("");
  const docFOpts = '<option value="">كل المستندات</option>' + S.master.docs.map(d => `<option value="${esc(d[1])}">${esc(d[1])}</option>`).join("");
  const users = [...new Set(S.data.ops.map(o => o[8]).filter(Boolean))];
  const userFOpts = '<option value="">كل المستخدمين</option>' + users.map(u => `<option value="${esc(u)}">${esc(u)}</option>`).join("");

  ["mfItem", "rfItem"].forEach(id => { const el = $(id); if (el) { const v = el.value; el.innerHTML = itemOpts; el.value = v; } });
  ["mfDoc", "rfDoc"].forEach(id => { const el = $(id); if (el) { const v = el.value; el.innerHTML = docFOpts; el.value = v; } });
  ["mfUser", "rfUser"].forEach(id => { const el = $(id); if (el) { const v = el.value; el.innerHTML = userFOpts; el.value = v; } });

  const cf = $("itemFilterCat");
  if (cf) { const v = cf.value; cf.innerHTML = '<option value="">كل التصنيفات</option>' + S.master.cats.map(c => `<option value="${esc(c[1])}">${esc(c[1])}</option>`).join(""); cf.value = v; }
}

function applySnapshot(j) {
  S.master.cats = j.cats || []; S.master.docs = j.docs || [];
  S.data.items = j.items || []; S.data.ops = j.operations || []; S.data.truncated = !!j.truncated;
  syncDropdownOptions();
  checkOp();
  if (S.currentNav === "movs") paintMovs();
  else if (S.currentNav === "items") paintItems();
  else if (S.currentNav === "reports") paintReports();
  else if (S.currentNav === "cats") paintCats();
  else if (S.currentNav === "docs") paintDocs();
  else if (S.currentNav === "whs") loadWhs();
}

/* ========== Sort & Pagination helpers ========== */
function sortRows(rows, sort) {
  if (!sort || sort.col == null) return rows;
  return rows.slice().sort((a, b) => {
    const av = a[sort.col], bv = b[sort.col];
    if (/^-?\d+(\.\d+)?$/.test(String(av)) && /^-?\d+(\.\d+)?$/.test(String(bv))) return (parseFloat(av) - parseFloat(bv)) * sort.dir;
    return String(av).localeCompare(String(bv), "ar") * sort.dir;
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
const MOV_COLS = ["الرقم التسلسلي", "التاريخ", "النوع", "رقم المادة", "اسم المادة", "الكمية", "المستند", "ملاحظات", "اسم المستخدم", "تاريخ الإدخال", "الحالة"];
function filterMovList(sourceRows, scope) {
  let rows = sourceRows.slice();
  const f = S.filters[scope];
  if (f.type) rows = rows.filter(r => r[2] === f.type);
  if (f.status) rows = rows.filter(r => r[10] === f.status);
  if (f.item) rows = rows.filter(r => r[3] === f.item);
  if (f.doc) rows = rows.filter(r => r[6] === f.doc);
  if (f.user) rows = rows.filter(r => r[8] === f.user);
  if (f.dateFrom) rows = rows.filter(r => r[1] >= f.dateFrom);
  if (f.dateTo) rows = rows.filter(r => r[1] <= f.dateTo);
  if (f.q) { const q = f.q.toLowerCase(); rows = rows.filter(r => r.slice(0, 12).join(" ").toLowerCase().includes(q)); }
  return sortRows(rows, S.sort[scope]);
}
function paintMovs() {
  const rows = filterMovList(S.data.ops, "movs"), isAll = S.currentWh === "ALL", canWrite = S.user && S.user.canWrite;
  $("movsHead").innerHTML = sortHeaders(MOV_COLS, "movs") + (isAll ? "<th>المستودع</th>" : "") + (canWrite ? "<th>الإجراءات</th>" : "");
  const cols = (isAll ? 12 : 11) + (canWrite ? 1 : 0);
  const allIdxMap = isAll ? new Map(rows.map((row, idx) => [row, idx + 1])) : null;
  paint("movs", rows, r => {
    const canModify = canWrite && r[10] !== "مُدوّر";
    const rowWh = isAll ? (r[12] || "") : S.currentWh;
    const dispId = isAll ? allIdxMap.get(r) : r[0];
    return `<tr><td class="num">${esc(dispId)}</td><td>${esc(r[1])}</td><td><span class="tag ${r[2] === "إدخال" ? "in" : "out"}">${esc(r[2])}</span></td><td>${esc(r[3])}</td><td>${esc(r[4])}</td><td class="num">${esc(r[5])}</td><td>${esc(r[6])}</td><td>${esc(r[7])}</td><td>${esc(r[8])}</td><td>${esc(r[9])}</td><td><span class="tag ${r[10] === "فعال" ? "in" : ""}">${esc(r[10])}</span></td>${isAll ? `<td>${esc(r[11] || "")}</td>` : ""}${canWrite ? (canModify ? actionsHtml(r[0], { edit: true, del: true }, rowWh) : '<td class="actions"></td>') : ""}</tr>`;
  }, cols);
  $("movsNote").textContent = isAll ? "عرض مدمج — لا يمكن الإضافة في وضع الكل." : (S.data.truncated ? "يُعرض آخر 600 حركة فقط — التصدير من التقارير يشمل الكل." : "");
}
const onMovFilter = debounce(() => {
  S.filters.movs = { type: $("mfType").value, status: $("mfStatus").value, item: $("mfItem").value, doc: $("mfDoc").value, user: $("mfUser").value, dateFrom: $("mfDateFrom").value, dateTo: $("mfDateTo").value, q: $("mfQ").value };
  if (S.pg.movs) S.pg.movs.page = 1;
  paintMovs();
}, 120);
["mfType", "mfStatus", "mfItem", "mfDoc", "mfUser", "mfDateFrom", "mfDateTo", "mfQ"].forEach(id => {
  const el = $(id); if (!el) return;
  el.addEventListener("input", onMovFilter);
  el.addEventListener("change", onMovFilter);
});
$("btnMovClear").addEventListener("click", () => {
  ["mfType", "mfStatus", "mfItem", "mfDoc", "mfUser", "mfDateFrom", "mfDateTo", "mfQ"].forEach(id => { if ($(id)) $(id).value = ""; });
  S.filters.movs = { type: "", status: "", item: "", doc: "", user: "", dateFrom: "", dateTo: "", q: "" };
  if (S.pg.movs) S.pg.movs.page = 1;
  paintMovs();
});

function editMovRow(id, whId) {
  const targetWh = whId || S.currentWh;
  if (!targetWh || targetWh === "ALL") return toast("تعذّر تحديد المستودع لهذه الحركة.", false);
  const r = S.data.ops.find(x => String(x[0]) === String(id) && (!whId || !x[12] || String(x[12]) === String(whId)));
  if (!r) return;
  if (r[10] === "مُدوّر") return toast("لا يمكن تعديل حركة مُدوّرة.", false);
  const itemOpts = S.data.items.filter(i => i[6] === 1 || i[0] === r[3]).map(i => `<option value="${esc(i[0])}" ${i[0] === r[3] ? "selected" : ""}>${esc(i[0])} - ${esc(i[1])}</option>`).join("");
  const docOpts = S.master.docs.map(d => `<option value="${esc(d[1])}" ${d[1] === r[6] ? "selected" : ""}>${esc(d[1])}</option>`).join("");
  openModal("تعديل حركة #" + id, `<div class="form-grid">
    <label>المادة<select id="mdMvItem">${itemOpts}</select></label>
    <label>النوع<select id="mdMvType"><option ${r[2] === "إدخال" ? "selected" : ""}>إدخال</option><option ${r[2] === "إخراج" ? "selected" : ""}>إخراج</option></select></label>
    <label>الكمية<input id="mdMvQty" type="number" min="1" step="1" value="${esc(r[5])}"></label>
    <label>التاريخ<input id="mdMvDate" type="date" value="${esc(r[1])}"></label>
    <label>المستند<select id="mdMvDoc">${docOpts}</select></label>
    <label>ملاحظات<input id="mdMvNotes" maxlength="300" value="${esc(r[7])}"></label>
  </div>`, async () => {
    const payload = { whId: targetWh, id, itemId: $("mdMvItem").value, moveType: $("mdMvType").value, qty: Number($("mdMvQty").value), date: $("mdMvDate").value, doc: $("mdMvDoc").value, notes: $("mdMvNotes").value };
    if (!payload.itemId || !(payload.qty >= 1) || payload.qty % 1 !== 0 || !payload.doc) { toast("تحقق من المدخلات.", false); return false; }
    if (!(await confirm_("حفظ التعديل على الحركة #" + id + "؟", "تأكيد التعديل"))) return false;
    const j = await call("editMove", payload);
    toast(j.message, j.ok);
    if (j.ok) {
      if (S.currentWh === "ALL") await loadSnapshot();
      else {
        const idx = S.data.ops.findIndex(x => String(x[0]) === String(id));
        if (idx >= 0 && j.op) S.data.ops[idx] = j.op;
        const it = S.data.items.find(x => x[0] === j.itemId);
        if (it && j.balance != null) it[5] = String(j.balance);
        if (j.oldItemId && j.oldBalance != null) { const oit = S.data.items.find(x => x[0] === j.oldItemId); if (oit) oit[5] = String(j.oldBalance); }
        paintMovs(); checkOp();
      }
    }
    return j.ok;
  });
}

async function delMovRow(id, whId) {
  const targetWh = whId || S.currentWh;
  if (!targetWh || targetWh === "ALL") return toast("تعذّر تحديد المستودع لهذه الحركة.", false);
  if (!(await confirm_("حذف الحركة #" + id + "؟ سيتم عكس تأثيرها على الرصيد.", "تأكيد الحذف"))) return;
  const j = await call("delMove", { whId: targetWh, id });
  toast(j.message, j.ok);
  if (j.ok) {
    if (S.currentWh === "ALL") await loadSnapshot();
    else {
      S.data.ops = S.data.ops.filter(x => String(x[0]) !== String(id));
      const it = S.data.items.find(x => x[0] === j.itemId);
      if (it && j.balance != null) it[5] = String(j.balance);
      paintMovs(); checkOp();
    }
  }
}

/* item picker */
function pickItem() { const m = /^\s*(\d+)/.exec($("opItem").value); return m ? S.data.items.find(i => i[0] === m[1]) : null; }
let ddT;
function showDD() {
  const q = $("opItem").value.trim().toLowerCase(), dd = $("opDD");
  if (!q || /^\d+\s*-/.test(q)) { dd.hidden = true; return; }
  const out = [];
  for (let i = 0; i < S.data.items.length && out.length < 15; i++) { const r = S.data.items[i]; if (String(r[0]).startsWith(q) || String(r[1]).toLowerCase().includes(q)) out.push(r); }
  dd.innerHTML = out.map(r => `<div data-pick="${esc(r[0])}">${esc(r[0])} - ${esc(r[1])}</div>`).join("");
  dd.hidden = !out.length;
}
function pickDD(id) { const r = S.data.items.find(i => i[0] === id); if (!r) return; $("opItem").value = r[0] + " - " + r[1]; $("opDD").hidden = true; checkOp(); $("opQty").focus(); }
$("opItem").addEventListener("input", () => { clearTimeout(ddT); ddT = setTimeout(showDD, 120); });
$("opItem").addEventListener("keydown", e => {
  if (e.key === "Enter") { e.preventDefault(); const f = $("opDD").querySelector("[data-pick]"); if (f) pickDD(f.dataset.pick); }
});
let isSavingMove = false;
function checkOp() {
  const it = pickItem(), q = Number($("opQty").value), t = $("opType").value, d = $("opDoc").value;
  const hasBal = it && it[6] === 1;
  $("opBal").innerHTML = it ? (hasBal ? `الرصيد الحالي: <b>${esc(it[5])}</b> ${esc(it[2])}` : `<span class="warn">⚠ لم يُحدد رصيد أول المدة لهذه المادة بعد. حدده من صفحة المواد.</span>`) : "";
  $("btnMoveSave").disabled = isSavingMove || !(it && hasBal && (t === "إدخال" || t === "إخراج") && q > 0 && q % 1 === 0 && d && S.currentWh !== "ALL");
}
["opItem", "opType", "opQty", "opDoc"].forEach(i => $(i).addEventListener("input", checkOp));
["opType", "opDoc"].forEach(i => $(i).addEventListener("change", checkOp));
$("btnMoveSave").addEventListener("click", async () => {
  if (isSavingMove) return;
  const it = pickItem(); if (!it) return;
  const btn = $("btnMoveSave");
  isSavingMove = true;
  btn.disabled = true;
  try {
    if (!(await confirm_("هل تريد حفظ هذه الحركة؟", "تأكيد الحفظ"))) return;
    btn.textContent = "جاري الحفظ…";
    const j = await call("addMove", { whId: S.currentWh, itemId: it[0], moveType: $("opType").value, qty: Number($("opQty").value), date: $("opDate").value, doc: $("opDoc").value, notes: $("opNotes").value });
    toast(j.message, j.ok);
    if (j.ok) {
      ["opItem", "opQty", "opNotes"].forEach(i => $(i).value = ""); $("opType").value = ""; $("opDoc").value = "";
      if (j.op) S.data.ops.push(j.op);
      if (j.balance != null) it[5] = String(j.balance);
      paintMovs();
      $("opItem").focus();
    }
  } finally {
    isSavingMove = false;
    btn.textContent = "حفظ الحركة";
    checkOp();
  }
});

/* ========== Row actions dispatch ========== */
function handleRowAct(act, id, sub) {
  if (act === "del") {
    if (S.currentNav === "movs") return delMovRow(id, sub);
    if (S.currentNav === "cats") return delCatRow(id);
    if (S.currentNav === "items") return delItemRow(id);
    if (S.currentNav === "docs") return delDocRow(id);
    if (S.currentNav === "whs") return delWhRow(id);
    if (S.currentNav === "users") return delUserRow(id);
  }
  if (act === "edit") {
    if (S.currentNav === "movs") return editMovRow(id, sub);
    if (S.currentNav === "cats") return editCatRow(id);
    if (S.currentNav === "items") return editItemRow(id);
    if (S.currentNav === "docs") return editDocRow(id);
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
  openModal("إضافة تصنيف", `<div class="form-grid"><label>اسم التصنيف<input id="mdCatName" maxlength="80"></label></div>`, async () => {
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
  openModal("تعديل تصنيف #" + id, `<div class="form-grid"><label>اسم التصنيف<input id="mdCatName" maxlength="80" value="${esc(c[1])}"></label></div>`, async () => {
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
  openModal("إضافة مادة جديدة", `<div class="form-grid"><label>اسم المادة<input id="mdName" maxlength="120"></label><label>الوحدة<input id="mdUnit" maxlength="30"></label><label>التصنيف<select id="mdCat">${catsOpts}</select></label></div>`, async () => {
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
  openModal("تعديل مادة #" + id, `<div class="form-grid"><label>اسم المادة<input id="mdName" maxlength="120" value="${esc(it[1])}"></label><label>الوحدة<input id="mdUnit" maxlength="30" value="${esc(it[2])}"></label><label>التصنيف<select id="mdCat">${catsOpts}</select></label></div>`, async () => {
    const name = $("mdName").value.trim(), unit = $("mdUnit").value.trim(), category = $("mdCat").value;
    if (!name || !category) { toast("أدخل اسم المادة والتصنيف.", false); return false; }
    if (!(await confirm_("تعديل المادة؟", "تأكيد التعديل"))) return false;
    const j = await call("editItem", { id, name, unit, category }); toast(j.message, j.ok);
    if (j.ok) { it[1] = name; it[2] = unit; it[3] = category; syncDropdownOptions(); paintItems(); }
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
    if (j.ok) { it[4] = String(opening); it[5] = String(j.balance); it[6] = 1; paintItems(); checkOp(); }
    return j.ok;
  });
}
$("btnItemExp").addEventListener("click", () => exportXls("المواد", ["الرقم التسلسلي", "اسم المادة", "الوحدة", "التصنيف", "رصيد أول المدة", "الرصيد الحالي"], S.data.items.map(r => [r[0], r[1], r[2], r[3], r[6] === 1 ? r[4] : "-", r[5] || "0"])));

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
  openModal("إضافة مستند", `<div class="form-grid"><label>اسم المستند<input id="mdDocName" maxlength="80"></label></div>`, async () => {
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
  openModal("تعديل مستند #" + id, `<div class="form-grid"><label>اسم المستند<input id="mdDocName" maxlength="80" value="${esc(d[1])}"></label></div>`, async () => {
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
  openModal("إنشاء مستودع جديد", `<div class="form-grid"><label>اسم المستودع<input id="mdWhName" maxlength="80"></label></div>`, async () => {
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
  openModal("تعديل مستودع #" + id, `<div class="form-grid"><label>اسم المستودع<input id="mdWhName" maxlength="80" value="${esc(w.name)}"></label><label>الحالة<select id="mdWhStatus"><option ${w.status === "نشط" ? "selected" : ""}>نشط</option><option ${w.status === "متوقف" ? "selected" : ""}>متوقف</option></select></label></div>`, async () => {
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

/* ========== التقارير ========== */
function paintReports() {
  const rows = filterMovList(S.data.ops, "reports"), isAll = S.currentWh === "ALL";
  let ai = 0, ao = 0;
  rows.forEach(r => { const q = Number(r[5]) || 0; if (r[2] === "إدخال") ai += q; else if (r[2] === "إخراج") ao += q; });
  $("rpSum").innerHTML = `عدد الحركات: <b>${rows.length}</b> | إجمالي الإدخال: <b>${ai}</b> | إجمالي الإخراج: <b>${ao}</b>`;
  $("reportsHead").innerHTML = sortHeaders(MOV_COLS, "reports") + (isAll ? "<th>المستودع</th>" : "");
  const allRepMap = isAll ? new Map(rows.map((row, idx) => [row, idx + 1])) : null;
  paint("reports", rows, r => `<tr><td class="num">${esc(isAll ? allRepMap.get(r) : r[0])}</td><td>${esc(r[1])}</td><td><span class="tag ${r[2] === "إدخال" ? "in" : "out"}">${esc(r[2])}</span></td><td>${esc(r[3])}</td><td>${esc(r[4])}</td><td class="num">${esc(r[5])}</td><td>${esc(r[6])}</td><td>${esc(r[7])}</td><td>${esc(r[8])}</td><td>${esc(r[9])}</td><td>${esc(r[10])}</td>${isAll ? `<td>${esc(r[11] || "")}</td>` : ""}</tr>`, isAll ? 12 : 11);
}
const onRepFilter = debounce(() => {
  S.filters.reports = { type: $("rfType").value, status: $("rfStatus").value, item: $("rfItem").value, doc: $("rfDoc").value, user: $("rfUser").value, dateFrom: $("rfDateFrom").value, dateTo: $("rfDateTo").value, q: $("rfQ").value };
  if (S.pg.reports) S.pg.reports.page = 1;
  paintReports();
}, 120);
["rfType", "rfStatus", "rfItem", "rfDoc", "rfUser", "rfDateFrom", "rfDateTo", "rfQ"].forEach(id => {
  const el = $(id); if (!el) return;
  el.addEventListener("input", onRepFilter);
  el.addEventListener("change", onRepFilter);
});
$("btnRepClear").addEventListener("click", () => {
  ["rfType", "rfStatus", "rfItem", "rfDoc", "rfUser", "rfDateFrom", "rfDateTo", "rfQ"].forEach(id => { if ($(id)) $(id).value = ""; });
  S.filters.reports = { type: "", status: "", item: "", doc: "", user: "", dateFrom: "", dateTo: "", q: "" };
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
  const rows = filterMovList(source, "reports").map((r, idx) => { const c = r.slice(0, isAll ? 12 : 11); if (isAll) c[0] = String(idx + 1); return c; });
  const head = [...MOV_COLS]; if (isAll) head.push("المستودع");
  exportXls("تقرير_الحركات", head, rows);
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
async function loadUsers() {
  const j = await call("listUsers", {}); if (!j.ok) return toast(j.message, false);
  S.users = j.users;
  $("usersHead").innerHTML = "<th>المعرف</th><th>اسم المستخدم</th><th>الاسم الكامل</th><th>البريد</th><th>الصلاحية</th><th>المستودعات</th><th>حالة الاتصال</th><th></th>";
  paint("users", S.users, u => {
    const whNames = u.role === "مدير" ? "الكل" : u.warehouses.map(wid => { const f = S.whs.find(w => String(w.id) === String(wid)); return f ? f.name : wid; }).join("، ");
    const statusHtml = u.online
      ? `<span class="tag in">متصل حالياً</span>${u.isSelf ? "" : ` <button class="btn-sm danger" data-rowact="kick" data-id="${esc(u.username)}" title="فصل المستخدم">فصل</button>`}`
      : `<span class="tag">غير متصل</span>`;
    return `<tr><td>${esc(u.id)}</td><td>${esc(u.username)}</td><td>${esc(u.fullName)}</td><td>${esc(u.email)}</td><td>${esc(u.role)}</td><td>${esc(whNames)}</td><td>${statusHtml}</td>${actionsHtml(u.id, { edit: true, del: true })}</tr>`;
  }, 8);
}
async function kickOnlineUser(username) {
  if (!(await confirm_("فصل جلسة المستخدم «" + username + "»؟ سيُطلب منه تسجيل الدخول مجدداً.", "تأكيد الفصل"))) return;
  const j = await call("kickUser", { username });
  toast(j.message, j.ok);
  if (j.ok) await loadUsers();
}
$("btnUserRef").addEventListener("click", loadUsers);
$("btnUserNew").addEventListener("click", () => {
  openModal("إضافة مستخدم", `<div class="form-grid"><label>اسم المستخدم<input id="mdUsName" maxlength="40"></label><label>الاسم الكامل<input id="mdUsFull" maxlength="80"></label><label>البريد الإلكتروني<input id="mdUsMail" type="email" maxlength="100"></label><label>كلمة المرور (8+)<input id="mdUsPass" type="password" maxlength="100"></label><label>الصلاحية<select id="mdUsRole"><option>أمين مستودع</option><option>مشاهد</option><option>مدير</option></select></label><label id="mdUsWhBox">المستودعات المسموحة${buildWhDropdownHtml([])}</label></div>`, async () => {
    const data = {
      username: $("mdUsName").value.trim(), fullName: $("mdUsFull").value.trim(), email: $("mdUsMail").value.trim(),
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
});
function editUserRow(id) {
  const u = S.users.find(x => x.id === id); if (!u) return;
  openModal("تعديل مستخدم #" + id, `<div class="form-grid"><label>اسم المستخدم<input id="mdUsName" maxlength="40" value="${esc(u.username)}"></label><label>الاسم الكامل<input id="mdUsFull" maxlength="80" value="${esc(u.fullName)}"></label><label>البريد الإلكتروني<input id="mdUsMail" type="email" maxlength="100" value="${esc(u.email)}"></label><label>كلمة المرور الجديدة (اتركها فارغة لعدم التغيير)<input id="mdUsPass" type="password" maxlength="100"></label><label>الصلاحية<select id="mdUsRole"><option ${u.role === "أمين مستودع" ? "selected" : ""}>أمين مستودع</option><option ${u.role === "مشاهد" ? "selected" : ""}>مشاهد</option><option ${u.role === "مدير" ? "selected" : ""}>مدير</option></select></label><label id="mdUsWhBox">المستودعات المسموحة${buildWhDropdownHtml(u.warehouses)}</label></div>`, async () => {
    const data = {
      id, username: $("mdUsName").value.trim(), fullName: $("mdUsFull").value.trim(), email: $("mdUsMail").value.trim(),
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
}
async function delUserRow(id) {
  const u = S.users.find(x => x.id === id); if (!u) return;
  if (!(await confirm_("حذف المستخدم «" + u.username + "»؟", "تأكيد الحذف"))) return;
  const j = await call("delUser", { id }); toast(j.message, j.ok);
  if (j.ok) await loadUsers();
}
$("btnUserExp").addEventListener("click", () => exportXls("المستخدمون", ["المعرف", "اسم المستخدم", "الاسم الكامل", "البريد", "الصلاحية", "المستودعات", "الحالة"], S.users.map(u => [u.id, u.username, u.fullName, u.email, u.role, u.role === "مدير" ? "الكل" : u.warehouses.join("، "), u.online ? "متصل حالياً" : "غير متصل"])));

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

/* ========== التدوير ========== */
function paintRoll() {
  $("rollWhName").textContent = S.currentWh === "ALL" ? "— (اختر مستودعاً محدداً)" : ($("whSel").selectedOptions[0] || {}).text || "";
}
$("btnRoll").addEventListener("click", async () => {
  if (S.currentWh === "ALL") return toast("اختر مستودعاً محدداً للتدوير.", false);
  const whName = ($("whSel").selectedOptions[0] || {}).text || "";
  if (!(await confirm_("سيتم ترحيل رصيد المستودع «" + whName + "». متابعة؟", "تأكيد التدوير"))) return;
  const j = await call("rollover", { whId: S.currentWh });
  toast(j.message, j.ok);
  if (j.ok) await loadSnapshot();
});

/* ========== تصدير Excel (.xlsx حقيقي) ========== */
const CRC_TBL = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();
function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC_TBL[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function makeZip(files) {
  const enc = new TextEncoder(), locals = [], centrals = [];
  let offset = 0;
  for (const f of files) {
    const nameB = enc.encode(f.name), dataB = typeof f.data === "string" ? enc.encode(f.data) : f.data;
    const crc = crc32(dataB);
    const lh = new Uint8Array(30 + nameB.length), lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0x5421, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, dataB.length, true);
    lv.setUint32(22, dataB.length, true);
    lv.setUint16(26, nameB.length, true);
    lv.setUint16(28, 0, true);
    lh.set(nameB, 30);
    locals.push(lh, dataB);

    const ch = new Uint8Array(46 + nameB.length), cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5421, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, dataB.length, true);
    cv.setUint32(24, dataB.length, true);
    cv.setUint16(28, nameB.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    ch.set(nameB, 46);
    centrals.push(ch);
    offset += lh.length + dataB.length;
  }
  const cSize = centrals.reduce((a, b) => a + b.length, 0);
  const eocd = new Uint8Array(22), ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);
  return new Blob([...locals, ...centrals, eocd], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
}
function xmlClean(s) {
  return String(s == null ? "" : s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "");
}
function colRef(idx) {
  let s = "", n = idx + 1;
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}
function exportXls(name, head, rows) {
  const widths = head.map(h => Math.min(42, Math.max(12, String(h || "").length + 4)));
  rows.forEach(r => r.forEach((v, i) => {
    if (i < widths.length) widths[i] = Math.min(42, Math.max(widths[i], String(v == null ? "" : v).length + 3));
  }));
  const colsXml = "<cols>" + widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("") + "</cols>";

  const headerXml = '<row r="1">' + head.map((h, ci) => {
    const t = esc(xmlClean(h));
    return `<c r="${colRef(ci)}1" s="1" t="inlineStr"><is><t xml:space="preserve">${t}</t></is></c>`;
  }).join("") + "</row>";

  const rowsXml = rows.map((r, ri) => {
    const rn = ri + 2;
    return `<row r="${rn}">` + r.map((v, ci) => {
      const ref = colRef(ci) + rn;
      let s = xmlClean(v).trim();
      if (/^-?(0|[1-9]\d{0,14})(\.\d{1,6})?$/.test(s)) {
        return `<c r="${ref}" t="n"><v>${s}</v></c>`;
      }
      let raw = xmlClean(v);
      if (/^[=+\-@\t\r]/.test(raw)) raw = "'" + raw;
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${esc(raw)}</t></is></c>`;
    }).join("") + "</row>";
  }).join("");

  const sheetXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<sheetViews><sheetView rightToLeft="1" tabSelected="1" workbookViewId="0"/></sheetViews>'
    + '<sheetFormatPr defaultRowHeight="20"/>'
    + colsXml
    + '<sheetData>' + headerXml + rowsXml + '</sheetData>'
    + '</worksheet>';

  const stylesXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FF0369A1"/><name val="Calibri"/></font></fonts>'
    + '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFD9EEF9"/></patternFill></fill></fills>'
    + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs>'
    + '</styleSheet>';

  const wbXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + '<sheets><sheet name="تقرير" sheetId="1" r:id="rId1"/></sheets></workbook>';

  const wbRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
    + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    + '</Relationships>';

  const rootRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    + '</Relationships>';

  const ctXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
    + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    + '</Types>';

  const blob = makeZip([
    { name: "[Content_Types].xml", data: ctXml },
    { name: "_rels/.rels", data: rootRels },
    { name: "xl/workbook.xml", data: wbXml },
    { name: "xl/_rels/workbook.xml.rels", data: wbRels },
    { name: "xl/styles.xml", data: stylesXml },
    { name: "xl/worksheets/sheet1.xml", data: sheetXml }
  ]);
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name + "_" + localDate() + ".xlsx";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

/* ========== Enter: نقل للحقل التالي ومن الملاحظات لزر الحفظ ========== */
document.addEventListener("keydown", e => {
  if (e.key !== "Enter" || e.shiftKey || e.ctrlKey) return;
  if (e.target.closest("#loginForm")) return;
  const el = e.target;
  if (!el || !["INPUT", "SELECT"].includes(el.tagName)) return;
  if (el.closest("#modalOverlay")) return;
  e.preventDefault();
  if (el.id === "opNotes") {
    const saveBtn = $("btnMoveSave");
    if (saveBtn) saveBtn.focus();
    return;
  }
  const container = el.closest(".form-row") || el.closest(".form-grid") || el.closest(".card");
  if (!container) return;
  const fields = [...container.querySelectorAll("input:not([readonly]):not([type=checkbox]),select")].filter(x => x.offsetParent !== null);
  const idx = fields.indexOf(el);
  if (idx >= 0 && idx < fields.length - 1) fields[idx + 1].focus();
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

/* OMR Aden Foo Group portal — static site (GitHub Pages) + Supabase (login, database, files). */
"use strict";

const SITE = "OMR Aden Foo Group";
// Interface language for agents (中文 / English); admin pages stay in Chinese.
let lang = "zh";
try { lang = localStorage.getItem("omr_lang") === "en" ? "en" : "zh"; } catch {}
const T = (zh, en) => (lang === "en" ? en : zh);
const PROJECT_FIELDS = ["area", "developer", "tenure", "category", "status", "location_url",
  "info_md", "package_md", "info_md_en", "package_md_en", "blast_template"];
// English copies that go stale when their Chinese original changes.
const EN_OF = { info_md: "info_md_en", package_md: "package_md_en" };

// An update is plain Chinese text, or {"zh": ..., "en": ...} when Claude wrote both.
function splitUpdate(v) {
  try { const o = JSON.parse(v); if (o && typeof o === "object" && "zh" in o) return { zh: o.zh || "", en: o.en || "" }; } catch {}
  return { zh: v || "", en: "" };
}
const STATUS_LABEL = { selling: "Selling", upcoming: "Upcoming", on_hold: "On hold", sold_out: "Sold out" };
const DOC_TYPES = ["sales_kit", "price_list", "availability", "brochure", "floor_plan", "other"];
const ALLOWED = [".pdf", ".png", ".jpg", ".jpeg", ".webp", ".xlsx", ".xlsm", ".zip", ".txt", ".md", ".csv"];

const cfg = window.OMR_CONFIG || {};
const sb = cfg.supabaseUrl ? supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey) : null;
let me = null; // { user, profile }

// ---------- helpers ----------
const $ = (sel, root = document) => root.querySelector(sel);
const e = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const md = s => s ? DOMPurify.sanitize(marked.parse(String(s), { breaks: true })) : "";
const rm = v => v == null || v === "" ? "–" : (+v >= 1e6 ? `RM ${(+v / 1e6).toFixed(2)} mil` : `RM ${Math.round(+v).toLocaleString("en-MY")}`);
const num = v => v == null || v === "" ? "–" : Math.round(+v).toLocaleString("en-MY");
const psf = (price, area) => price && area ? +price / +area : null;
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2)).replace(/-/g, "");
const ext = name => (name.match(/\.[^.]+$/) || [""])[0].toLowerCase();
const isAdmin = () => me?.profile?.role === "admin" && me?.profile?.status === "approved";
const PHOTO = "photo";
const PLAN = "floor_plan";
// "Type B（Courtyard）" and "type b" both mean Type B; used to match layouts to price rows.
const baseType = name => String(name || "").replace(/[（(].*$/, "").trim().toLowerCase();
// Price comparison & sub-sale records are switched off for now; set true to bring them back.
const SHOW_COMPARE = false;

// Private files need signed URLs; reuse them for the session so the browser can cache the images.
async function signUrls(paths) {
  let cache = {};
  try { cache = JSON.parse(sessionStorage.getItem("omr_signed") || "{}"); } catch {}
  const now = Date.now(), ttl = 6 * 3600;
  const need = [...new Set(paths)].filter(p => !(cache[p] && cache[p].exp > now + 600000));
  if (need.length) {
    const { data } = await sb.storage.from("docs").createSignedUrls(need, ttl);
    (data || []).forEach((s, i) => { if (s.signedUrl) cache[need[i]] = { url: s.signedUrl, exp: now + ttl * 1000 }; });
    try { sessionStorage.setItem("omr_signed", JSON.stringify(cache)); } catch {}
  }
  return Object.fromEntries(paths.map(p => [p, cache[p]?.url]));
}

// Coordinates from a Google Maps link, or typed as "3.0412, 101.4523".
function parseLatLng(s) {
  s = String(s || "");
  const m = s.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/) || s.match(/\/(?:search|place|dir\/[^/]*)\/(-?\d+\.\d+),\+?\s*(-?\d+\.\d+)/)
    || s.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/)
    || s.match(/[?&](?:q|query|ll|destination)=(-?\d+\.\d+)(?:,|%2C)\s*(-?\d+\.\d+)/i)
    || s.match(/^\s*(-?\d{1,2}\.\d+)\s*,\s*(-?\d{2,3}\.\d+)\s*$/);
  return m ? { lat: +m[1], lng: +m[2] } : null;
}

const hasGeo = p => p.lat != null && p.lng != null;

// Coordinates for a pasted Google Maps link; short links (maps.app.goo.gl) are opened by the resolve-map function.
async function locate(link) {
  const direct = parseLatLng(link);
  if (direct || !/^https:\/\/(maps\.app\.goo\.gl|goo\.gl\/maps|g\.co\/kgs)\//.test(link || "")) return direct;
  const { data } = await sb.functions.invoke("resolve-map", { body: { url: link } });
  return data?.url ? parseLatLng(data.url) : null;
}
// The admin's own Google Maps link wins; coordinates are only a fallback.
const mapsLink = p => p.location_url || (hasGeo(p) ? `https://www.google.com/maps/search/?api=1&query=${p.lat},${p.lng}` : "");

// Price and size ranges across a project's unit types, for cards and the spec grid.
function unitSummary(units) {
  const vals = k => units.map(u => +u[k]).filter(Boolean);
  const range = k => { const v = vals(k); if (!v.length) return ""; const lo = Math.min(...v), hi = Math.max(...v);
    return lo === hi ? num(lo) : `${num(lo)} – ${num(hi)}`; };
  const prices = units.map(u => +(u.nett_price || u.spa_price)).filter(Boolean);
  return { from_price: prices.length ? Math.min(...prices) : null, land_range: range("land_sf"), bu_range: range("bu_sf") };
}

// The one info_md line the power and floor loading filters read, e.g. "- **电 / 承重:** 电 200 – 400A；承重 3 吨/m²".
// "60 + 60A" counts as 120A; kN/m² and kPa are converted to tons so every project filters on the same scale.
function parseSpecs(info) {
  const line = String(info || "").match(/\*\*电 \/ 承重:\*\*\s*(.+)/)?.[1] || "";
  const part = word => line.match(new RegExp(`${word} ([^；]*)`))?.[1]?.trim() || "";
  const nums = t => (t.match(/\d[\d,]*(?:\.\d+)?(?:\s*\+\s*\d+)?/g) || []).map(n => n.split("+").reduce((a, b) => a + +b.replace(/,/g, ""), 0));
  const power = part("电"), load = part("承重");
  const k = /kn|kpa/i.test(load) ? 1 / 9.81 : 1;
  return { power, load, amps: nums(power), tons: nums(load).map(n => Math.round(n * k * 10) / 10) };
}
// "10 kN/m²" also shows its rough tons, because customers usually ask in tons.
function loadLabel(s) {
  if (!s.load) return "";
  const text = T(s.load, s.load.replace(/吨/g, s.tons.every(t => t === 1) ? "ton" : "tons"));
  if (!/kn|kpa/i.test(s.load)) return text;
  const lo = Math.min(...s.tons), hi = Math.max(...s.tons), t = lo === hi ? `${lo}` : `${lo} – ${hi}`;
  return `${text}${T(`（约 ${t} 吨）`, ` (approx. ${t} tons)`)}`;
}

// The width x length line in info_md, e.g. "- **尺寸:** Type A 32' x 87'；Type B 35' x 87'".
const sizeLine = p => T(p.info_md, p.info_md_en || p.info_md)?.match(/\*\*(?:尺寸|Size \(W x L\)):\*\*\s*(.+)/)?.[1] || "";

const SIZE_LINE = /^.*\*\*(?:尺寸|Size \(W x L\)):\*\*.*\n?/m;
// Splits the 尺寸 line by unit type. "（建筑）" means built-up, otherwise land; one size with no type name fits every row.
function unitSizes(p, units) {
  const line = String(p.info_md || "").match(/\*\*尺寸:\*\*\s*(.+)/)?.[1] || "";
  const segs = line.split("；").filter(Boolean).map(s => {
    const at = s.search(/\d[\d.,]*['’]/);
    return { label: s.slice(0, at).trim(), dims: s.slice(at).replace("（建筑）", "").trim(), bu: s.includes("（建筑）"), raw: s };
  });
  const used = new Set();
  const found = {};
  units.forEach(u => {
    const seg = segs.length === 1 && !segs[0].label ? segs[0]
      : segs.find(g => g.label === u.name) || segs.find(g => g.label && baseType(g.label) === baseType(u.name) && !units.some(v => v.name === g.label));
    if (seg) { found[u.name] = seg; used.add(seg); }
  });
  return { of: u => found[u.name], rest: segs.filter(g => !used.has(g)).map(g => g.raw.replace("其他 ", "").replace("（建筑）", T("（建筑）", " (built-up)")).replace("角头", T("角头", "corner"))) };
}

// The monthly maintenance line in info_md, e.g. "- **管理费 / 月:** Type A RM584 / month, RM642 / month (with sinking fund)；Type B RM805 / month";
// labels must equal unit type names.
const MAINT_LINE = /^.*\*\*管理费 \/ 月:\*\*.*\n?/m;
const unitMaint = p => Object.fromEntries((String(p.info_md || "").match(/\*\*管理费 \/ 月:\*\*\s*(.+)/)?.[1] || "")
  .split("；").map(s => s.trim().match(/^(.+?)\s+(RM\d.*)$/)).filter(Boolean).map(m => [m[1], m[2]]));

// Projects picked for the Compare tab; kept per browser so agents can pick while browsing.
const MAX_COMPARE = 4;
function compareList() {
  try { return JSON.parse(localStorage.getItem("omr_compare") || "[]").slice(0, MAX_COMPARE); } catch { return []; }
}
function saveCompare(list) {
  try { localStorage.setItem("omr_compare", JSON.stringify(list.slice(0, MAX_COMPARE))); } catch {}
  renderNav();
}
// Adds or removes a project; false when the list is already full.
function toggleCompare(slug) {
  const list = compareList();
  if (list.includes(slug)) { saveCompare(list.filter(s => s !== slug)); return true; }
  if (list.length >= MAX_COMPARE) return false;
  saveCompare([...list, slug]);
  return true;
}
const compareLabel = on => on ? T("✓ 已加入对比", "✓ In compare") : T("+ 对比", "+ Compare");

// 011-391 93190 style, as agents write it in WhatsApp.
function fmtPhone(ph) {
  const d = String(ph || "").replace(/\D/g, "").replace(/^60/, "0");
  // 11 digits (011-xxxx xxxx) split 3-4-4, 10 digits 3-3-4
  return d.length === 11 ? `${d.slice(0, 3)}-${d.slice(3, 7)} ${d.slice(7)}` : d.length >= 10 ? `${d.slice(0, 3)}-${d.slice(3, 6)} ${d.slice(6)}` : String(ph || "");
}

// The stored template ends at the ✅ lines; add the map link and the sending agent's own contact.
function composeBlast(p) {
  if (!p.blast_template) return "";
  const map = p.location_url && !parseLatLng(p.location_url) ? p.location_url
    : hasGeo(p) && !p.geo_approx ? mapsLink(p) : "";
  const sign = [me?.profile?.name, fmtPhone(me?.profile?.phone)].filter(Boolean).join("\n");
  return [p.blast_template.trim(), map && `Location Map :\n${map}`, sign].filter(Boolean).join("\n\n");
}

function tenureChip(tenure) {
  if (!tenure) return "";
  return `<span class="chip ${/free/i.test(tenure) ? "" : "lease"}">${e(tenure.length > 18 ? tenure.slice(0, 18) + "…" : tenure)}</span>`;
}

function lightbox(urls, i) {
  const box = document.createElement("div");
  box.className = "lightbox";
  const show = () => { box.innerHTML = `<img src="${e(urls[i])}" alt=""><button class="x" aria-label="${T("关闭", "Close")}">×</button>
    ${urls.length > 1 ? `<button class="prev" aria-label="${T("上一张", "Previous")}">‹</button><button class="next" aria-label="${T("下一张", "Next")}">›</button>` : ""}
    <div class="n">${i + 1} / ${urls.length}</div>`; };
  const go = d => { i = (i + d + urls.length) % urls.length; show(); };
  const close = () => { box.remove(); document.removeEventListener("keydown", key); };
  const key = ev => { if (ev.key === "Escape") close(); else if (ev.key === "ArrowLeft") go(-1); else if (ev.key === "ArrowRight") go(1); };
  box.onclick = ev => { const c = ev.target.className; if (c === "prev") go(-1); else if (c === "next") go(1); else if (c === "x" || ev.target === box) close(); };
  document.addEventListener("keydown", key);
  show();
  document.body.appendChild(box);
}

// Shrink photos before upload (max 1600 px JPEG) so pages load fast and storage lasts.
async function shrinkImage(file, max = 1600) {
  try {
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise(r => c.toBlob(r, "image/jpeg", 0.82));
    return blob ? { blob, ext: ".jpg" } : { blob: file, ext: ext(file.name) };
  } catch { return { blob: file, ext: ext(file.name) }; }
}

function toFloat(v) {
  v = String(v ?? "").replace(/,/g, "").replace(/rm/i, "").trim().toLowerCase();
  if (!v) return null;
  let mult = 1;
  if (v.endsWith("mil")) { v = v.slice(0, -3); mult = 1e6; } else if (v.endsWith("k")) { v = v.slice(0, -1); mult = 1e3; }
  const n = parseFloat(v);
  return isNaN(n) ? null : n * mult;
}

function slugify(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || uuid().slice(0, 8);
}

async function uniqueSlug(name) {
  const base = slugify(name);
  const { data } = await sb.from("projects").select("slug").like("slug", base + "%");
  const taken = new Set((data || []).map(r => r.slug));
  let slug = base, n = 2;
  while (taken.has(slug)) slug = `${base}-${n++}`;
  return slug;
}

function flash(msg, keep) {
  $("#flash").innerHTML = msg ? `<div class="flash">${e(msg)}</div>` : "";
  if (msg && !keep) window.scrollTo(0, 0);
}

function check({ error }, what) {
  if (error) throw new Error(`${what || "操作"}失败：${error.message}`);
}

function badge(status) {
  return `<span class="badge ${e(status)}">${e(STATUS_LABEL[status] || status)}</span>`;
}

function setHero(html) { $("#hero").innerHTML = html || ""; }

function render(html) { $("#view").innerHTML = html; }

// ---------- auth state ----------
async function loadMe() {
  const { data: { session } } = await sb.auth.getSession();
  if (!session) { me = null; return; }
  const { data: profile } = await sb.from("profiles").select("*").eq("id", session.user.id).single();
  me = { user: session.user, profile: profile || { status: "pending", role: "agent", name: "" } };
}

// Left menu (Aden, 2/1/2027): open or folded away. A computer remembers the choice; a phone starts folded.
const phoneMenu = matchMedia("(max-width: 900px)");
let menuOpen = !phoneMenu.matches;
try { if (!phoneMenu.matches) menuOpen = localStorage.getItem("menu") !== "closed"; } catch { /* storage blocked */ }
function setMenu(open) {
  menuOpen = open;
  try { if (!phoneMenu.matches) localStorage.setItem("menu", open ? "open" : "closed"); } catch { /* storage blocked */ }
  showMenu();
  dispatchEvent(new Event("resize"));   // maps and the project list measure the page again
}
function showMenu() {
  const on = me?.profile?.status === "approved";
  document.body.classList.toggle("has-menu", on);
  document.body.classList.toggle("menu-open", on && menuOpen);
  let btn = $("#menu-btn");
  if (!btn) {
    $("header.top .wrap").insertAdjacentHTML("afterbegin", `<button id="menu-btn" aria-controls="nav"></button>`);
    document.body.insertAdjacentHTML("beforeend", `<div id="menu-shade"></div>`);
    btn = $("#menu-btn");
    btn.onclick = () => setMenu(!menuOpen);
    $("#menu-shade").onclick = () => setMenu(false);
    document.addEventListener("keydown", ev => { if (ev.key === "Escape" && phoneMenu.matches && menuOpen) setMenu(false); });
    phoneMenu.addEventListener("change", () => setMenu(!phoneMenu.matches));
    $("#nav").addEventListener("click", ev => { if (phoneMenu.matches && ev.target.closest("a:not(.lang)")) setMenu(false); });
  }
  btn.setAttribute("aria-expanded", String(menuOpen));
  btn.textContent = menuOpen ? T("« 收起", "« Hide") : T("☰ 菜单", "☰ Menu");
}

function renderNav() {
  const r = location.hash;
  const link = (href, label) => `<a href="${href}" class="${r.startsWith(href) ? "active" : ""}">${label}</a>`;
  let html = "";
  if (me && me.profile.status === "approved") {
    html += link("#/projects", "Projects") + link("#/map", T("地段地图", "Map")) + link("#/land", "Land Deal") + link("#/blast", T("WhatsApp 群发", "WhatsApp blast")) + (SHOW_COMPARE ? link("#/compare", "价格对比") : "");
    if (isAdmin()) html += `<b class="menu-head">${T("管理员", "Admin")}</b>` + link("#/admin/upload", "上传资料") + link("#/admin/users", "Agents") + (SHOW_COMPARE ? link("#/admin/comparables", "成交记录") : "");
    html += `<b class="menu-head">${T("账号", "Account")}</b>` + link("#/me", T("我的资料", "My profile")) + `<a href="#/logout">${T("登出", "Log out")}</a>`;
  } else if (me) {
    html += `<a href="#/logout">${T("登出", "Log out")}</a>`;
  } else {
    html += `<a href="#/login">${T("登录", "Log in")}</a>`;
  }
  html += `<a href="#" id="lang" class="lang">${lang === "en" ? "中文" : "EN"}</a>`;
  $("#nav").innerHTML = html;
  showMenu();
}

// ---------- 地段 lookup (Aden, 18/12/2026): click the map → JUPEM MyLot lot + PLANMalaysia iPlan zoning ----------
// Both are public services that answer browsers from any site; the token is MyLot's own public visitor pass.
const ML = { token: "o9mKeWLY9y",
  hosts: { "10": "sgr", "11": "trg", "14": "kul", "15": "lbn", "01": "jhr", "02": "kdh", "03": "ktn", "04": "mlk", "05": "nsn", "06": "phg", "07": "png", "08": "prk", "09": "pls" },
  grid: { "10": "3380", "14": "3380", "11": "3381", "15": "3376", "01": "3377", "02": "3383", "09": "3383", "03": "3385", "04": "3378", "05": "3378", "06": "3379", "07": "3382", "08": "3384" },
  proj: {
    "3377": "+proj=cass +lat_0=2.0425561000 +lon_0=103.5610659167 +x_0=0 +y_0=0 +ellps=GRS80 +units=m +no_defs",
    "3378": "+proj=cass +lat_0=2.7121205083 +lon_0=101.9397026917 +x_0=0 +y_0=0 +ellps=GRS80 +units=m +no_defs",
    "3379": "+proj=cass +lat_0=3.7107479528 +lon_0=102.4346132556 +x_0=0 +y_0=0 +ellps=GRS80 +units=m +no_defs",
    "3380": "+proj=cass +lat_0=3.6801049389 +lon_0=101.506801613 +x_0=0 +y_0=0 +ellps=GRS80 +units=m +no_defs",
    "3381": "+proj=cass +lat_0=4.9458255111 +lon_0=102.8936124889 +x_0=0 +y_0=0 +ellps=GRS80 +units=m +no_defs",
    "3382": "+proj=cass +lat_0=5.4208900917 +lon_0=100.3446556222 +x_0=0 +y_0=0 +ellps=GRS80 +units=m +no_defs",
    "3383": "+proj=cass +lat_0=5.9646726528 +lon_0=100.6363718333 +x_0=0 +y_0=0 +ellps=GRS80 +units=m +no_defs",
    "3384": "+proj=cass +lat_0=4.8590680222 +lon_0=100.8154084389 +x_0=0 +y_0=0 +ellps=GRS80 +units=m +no_defs",
    "3385": "+proj=cass +lat_0=5.8936332639 +lon_0=102.1756236917 +x_0=0 +y_0=0 +ellps=GRS80 +units=m +no_defs",
    "3376": "+proj=omerc +lat_0=4 +lonc=115 +alpha=53.31580995 +k=0.99984 +x_0=0 +y_0=0 +no_uoff +gamma=53.13010236111111 +ellps=GRS80 +units=m +no_defs" },
  states: { "01": "Johor", "02": "Kedah", "03": "Kelantan", "04": "Melaka", "05": "Negeri Sembilan", "06": "Pahang", "07": "Pulau Pinang",
    "08": "Perak", "09": "Perlis", "10": "Selangor", "11": "Terengganu", "14": "W.P. Kuala Lumpur", "15": "W.P. Labuan" } };
async function mlGet(url, ms = 12000) {
  // MyLot sends the query Base64-encoded (the KL server rejects a plain one)
  url = url.replace(/\/(data|mdata-sql)\/(.+)$/, (_, p, q) => `/${p}/?${btoa(q)}`);
  const ac = new AbortController(), tm = setTimeout(() => ac.abort(), ms);
  try { const r = await fetch(url, { headers: { token: ML.token }, signal: ac.signal, credentials: "omit" }); if (!r.ok) throw new Error(r.status); return await r.json(); }
  finally { clearTimeout(tm); }
}
// Older lots not re-surveyed yet (purple on MyLot) are only on JUPEM's newer server.
// shortcut: the other two layers stay on the older server, because the newer one has no Melaka and KL times out (30/12/2026); move them when it does
const mlC3 = async (st, cols, where) => (await mlGet(`https://j2u.${ML.hosts[st]}.jupem.gov.my/mdata-sql/select/ekadas/CSRS.V_LOT_CCL_C3:${cols}?$geometryFormat=geojson&&${where}`))["CSRS.V_LOT_CCL_C3"] || [];
const loadProj4 = () => window.proj4 ? Promise.resolve() : new Promise((ok, no) => document.head.append(Object.assign(document.createElement("script"),
  { src: "https://cdnjs.cloudflare.com/ajax/libs/proj4js/2.11.0/proj4.js", onload: ok, onerror: no })));
// Lot sides from the JUPEM boundary (metres on the state grid): survey points along a straight side are merged into one side
const ftLen = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.3048;
const ringArea = c => Math.abs(c.reduce((t, a, i) => { const b = c[(i + 1) % c.length]; return t + a[0] * b[1] - b[0] * a[1]; }, 0)) / 2;
function lotSides(ring) {
  const p = ring.slice(0, -1);   // GeoJSON repeats the first point at the end
  const at = i => p[(i + p.length) % p.length];
  const area = ringArea(p);
  const off = i => { const [a, b, q] = [at(i - 1), at(i + 1), at(i)], d = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const h = d ? Math.abs((b[0] - a[0]) * (a[1] - q[1]) - (a[0] - q[0]) * (b[1] - a[1])) / d : 0;
    return h / Math.max(Math.sqrt(area) * 0.01, d * 0.015); };   // under 1 = as good as straight
  while (p.length > 3) {
    const o = p.map((_, i) => off(i)), m = Math.min(...o);
    if (m > 1) break;
    p.splice(o.indexOf(m), 1);
  }
  return p.map((a, i) => [a, at(i + 1)]);
}
// Length x width in ft: four sides → average of the opposite sides; other shapes → the smallest rectangle around the lot
function lotSize(sides) {
  const f = sides.map(([a, b]) => ftLen(a, b));
  let w, l;
  if (f.length === 4) [w, l] = [(f[0] + f[2]) / 2, (f[1] + f[3]) / 2];
  else for (const [a, b] of sides) {
    const t = Math.atan2(b[1] - a[1], b[0] - a[0]), c = Math.cos(t), s = Math.sin(t);
    const span = g => { const v = sides.map(x => g(x[0])); return (Math.max(...v) - Math.min(...v)) / 0.3048; };
    const x = span(q => q[0] * c + q[1] * s), y = span(q => q[1] * c - q[0] * s);
    if (!w || x * y < w * l) [w, l] = [x, y];
  }
  return { l: Math.max(w, l), w: Math.min(w, l), box: f.length !== 4 };
}
const ftTxt = n => `${Math.round(n).toLocaleString()} ft`;
async function lotLookup(lat, lng) {
  await loadProj4();
  const st = String((await mlGet(`https://kom.kul.jupem.gov.my/jupemapi/GetNegeri?lng=${lng}&lat=${lat}`, 8000)).KodNegeri || "");
  const r = { lat, lng, st, negeri: st ? `${st} - ${ML.states[st] || ""}` : "" };
  const def = ML.proj[ML.grid[st]], host = ML.hosts[st];
  const lot = (async () => {
    if (!def || !host) return;   // Sabah / Sarawak are not in MyLot
    const [x, y] = proj4("EPSG:4326", def, [lng, lat]), d = 0.3;
    const box = `UDB.MAKE_ENVELOPE(${(x - d).toFixed(3)},${(y - d).toFixed(3)},${(x + d).toFixed(3)},${(y + d).toFixed(3)})`, cols = "DAERAH,MUKIM,SEKSYEN,LOT,UPI,PA,GEOLOC";
    const old = async tb => (await mlGet(`https://kom.${host}.jupem.gov.my/data/select/ekadas/${tb}:${cols}?$geometryFormat=geojson&&SDO_RELATE(GEOLOC,${box},'MASK=ANYINTERACT')='TRUE'`))[tb] || [];
    for (const [label, get] of [["NDCDB Lot", () => old("CSRS.NDCDBLOT")], ["Relative NDCDB Lot", () => old("CSRS.RELATIVE_NDCDBLOT")],
      ["C3 Lot", () => mlC3(st, cols, `$geomFunc(GEOLOC,'STIntersects(${box})=1')`)]]) {
      const row = (await get())[0];
      if (!row) continue;
      Object.assign(r, { layer: label, daerah: row.DAERAH, mukim: row.MUKIM, seksyen: row.SEKSYEN, lot: row.LOT, upi: row.UPI, pa: row.PA });
      try { const g = row.GEOLOC.GeoJSON, c = g.type === "Polygon" ? g.coordinates[0] : g.coordinates[0][0];
        r.ring = c.map(p => proj4(def, "EPSG:4326", p).reverse());
        const sides = lotSides(c);
        r.size = { ...lotSize(sides), sf: ringArea(c) / 0.3048 ** 2 };
        r.sides = sides.map(([a, b]) => ({ ft: ftLen(a, b), a: proj4(def, "EPSG:4326", a).reverse(), b: proj4(def, "EPSG:4326", b).reverse() })); } catch {}
      return;
    }
  })().catch(() => { r.lotErr = true; });
  const plan = (async () => {
    if (!st) return;
    const L = [`gunatanah_zoning_${st}`, `gunatanah_semasa_${st}`].map(x => "iplan:" + x).join(","), d = 0.00005;
    const res = await fetch(`https://iplan.planmalaysia.gov.my/geopro/iplan/wms?service=WMS&version=1.1.1&request=GetFeatureInfo&layers=${L}&query_layers=${L}`
      + `&styles=&srs=EPSG:4326&bbox=${[lng - d, lat - d, lng + d, lat + d]}&width=101&height=101&x=50&y=50&info_format=application/json&feature_count=10`);
    const body = await res.text();
    if (!res.ok || /ServiceException/.test(body)) { r.planErr = true; return; }
    const fs = JSON.parse(body).features || [];
    const of = k => fs.filter(f => String(f.id).startsWith(k)).map(f => f.properties).sort((a, b) => (b.tahun_data || 0) - (a.tahun_data || 0))[0];
    const z = of("gunatanah_zoning_"), u = of("gunatanah_semasa_"), v = x => x && x !== "N/A" ? String(x).trim() : "";
    const g = o => [v(o?.gunatanah_1), v(o?.gunatanah_2), v(o?.gunatanah_3)].filter(Boolean).join(" · ");
    const a = z || u;
    Object.assign(r, { zoning: g(z), rt: v(z?.nama_rancangan_tempatan), semasa: g(u), pbt: v(a?.nama_pbt),
      dName: v(a?.nama_daerah), mName: v(a?.nama_mukim), sName: v(a?.nama_seksyen), ha: +(z?.luas_hektar || u?.luas_hektar) || 0 });
  })().catch(() => { r.planErr = true; });
  await Promise.all([lot, plan]);
  return r;
}
function lotHtml(r) {
  const row = (k, x) => x ? `<tr><th>${k}</th><td>${e(x)}</td></tr>` : "", nm = (c, n) => c ? (n ? `${c} - ${n}` : c) : "";
  const ll = `${r.lat.toFixed(6)},${r.lng.toFixed(6)}`;
  return `<div class="lotpop"><b>${T("位置", "Location")} (${ll})</b>
    ${r.lot ? `<div class="lot-h">${e(r.layer)} · MyLot</div><table>${row(T("州", "Negeri"), r.negeri)}${row(T("县", "Daerah"), nm(r.daerah, r.dName))}
      ${row("Mukim", nm(r.mukim, r.mName))}${row(T("区", "Seksyen"), nm(r.seksyen, r.sName))}<tr><th>No. Lot</th><td class="lot-no">${e(r.lot)}</td></tr>
      ${r.size ? `<tr><th>${T("长 x 宽", "L x W")}</th><td class="lot-no">${ftTxt(r.size.l)} x ${ftTxt(r.size.w)}${r.size.box ? ` <span class="small muted">${T("（不规则，最长 x 最宽）", "(irregular, longest x widest)")}</span>` : ""}</td></tr>
        <tr><th>${T("地段面积", "Lot area")}</th><td class="lot-no">${Math.round(r.size.sf).toLocaleString()} sf (${(r.size.sf / 43560).toFixed(3)} ac)</td></tr>` : ""}
      ${row("UPI", r.upi)}${row("PA", r.pa)}</table>`
      : `<p class="small muted">${r.lotErr ? T("JUPEM MyLot 暂时连不上。", "JUPEM MyLot is not answering right now.") : T("这里找不到地段（只有半岛和纳闽）。", "No lot found here (MyLot covers the Peninsula and Labuan only).")}</p>`}
    ${r.zoning || r.semasa ? `<div class="lot-h">iPlan · PLANMalaysia</div><table>${r.zoning ? `<tr><th>Zoning</th><td class="lot-z">${e(r.zoning)}</td></tr>` : ""}
      ${row("RT", r.rt)}${row(T("现用途", "Current use"), r.semasa)}${row("PBT", r.pbt)}${r.ha ? row(T("规划区面积", "Zone area"), `${r.ha} ha (${Math.round(r.ha * 107639).toLocaleString()} sf)`) : ""}</table>`
      : r.planErr ? `<p class="small muted">${T("iPlan 暂时连不上。", "iPlan is not answering right now.")}</p>` : ""}
    <div class="small"><a href="https://www.google.com/maps?q=${ll}" target="_blank" rel="noopener">Google Maps</a> ·
      <a href="https://iplan.planmalaysia.gov.my/public/geoportal" target="_blank" rel="noopener">iPlan</a> ·
      <a href="https://mylot.jupem.gov.my/" target="_blank" rel="noopener">MyLot</a></div>
    <p class="small muted">${T("资料来自 JUPEM 和 PLANMalaysia，只供参考，请以地契和规划准证为准。", "From JUPEM and PLANMalaysia, for reference only; the land title and planning permission prevail.")}</p></div>`;
}
// Past sales (Aden, 02/01/2027): every lot looked up in JPPH / chdatabase. files/txns.json comes from tools/txns.json;
// the newest sale with names carries sl / by (seller / buyer, Aden 02/01/2027); every approved agent can read it.
let txnLots = null;
async function loadTxns() {
  if (txnLots) return txnLots;
  const res = await sb.storage.from("docs").download("files/txns.json");
  if (res.error) return [];   // the map still works without it
  return txnLots = JSON.parse(await res.data.text()).lots;
}
const NEAR_KM = 3;
const km = (a, b) => Math.hypot(a[0] - b[0], (a[1] - b[1]) * Math.cos(a[0] * Math.PI / 180)) * 111.2;
const txnPsf = s => s.psf ? `RM ${+s.psf.toFixed(1)} psf` : T("几张地契的总价", "price covers several titles");
const txnTag = l => l.sales ? `${l.sales[0].psf ? `RM${Math.round(l.sales[0].psf)} psf` : rm(l.sales[0].rm)} · ${l.sales[0].d.slice(0, 4)}` : T("没有成交记录", "No sale found");
function txnHtml(r, lots) {
  const own = lots.find(l => l.box   // box [S, W, N, E]: a lot JUPEM does not have, e.g. Lot 6547 Kapar
    ? r.lat >= l.box[0] && r.lng >= l.box[1] && r.lat <= l.box[2] && r.lng <= l.box[3] : l.upi === r.upi), here = [r.lat, r.lng];
  const near = lots.filter(l => l !== own && l.sales).map(l => ({ l, d: km(here, l.pos) })).filter(x => x.d <= NEAR_KM).sort((a, b) => a.d - b.d).slice(0, 8);
    const row = (k, v) => v ? `<tr><th>${k}</th><td>${e(v)}</td></tr>` : "";
  return [own ? `<div class="lot-h">${T("这块地的成交记录", "Past sales of this lot")} · JPPH</div>
    <table>${own.box ? row("No. Lot", own.lot) : ""}${row("Title No.", own.title)}${row(T("地契", "Tenure"), own.tenure)}${row(T("类别", "Category"), own.use)}${row(T("地址", "Address"), own.place)}</table>
    ${own.sales ? `<table><tr><th>${T("日期", "Date")}</th><th>${T("成交价", "Price")}</th><th>psf</th></tr>${own.sales.map(s => `<tr><td>${e(s.d)}</td>
      <td><b>${rm(s.rm)}</b>${s.share ? ` <span class="small muted">(${T("股份", "share")} ${e(s.share)})</span>` : ""}</td><td>${txnPsf(s)}</td></tr>${s.by ? `<tr><td colspan="3" class="small">${T("卖家", "Seller")}: <b>${e(s.sl)}</b><br>${T("买家", "Buyer")}: <b>${e(s.by)}</b></td></tr>` : ""}`).join("")}</table>` : ""}
    ${own.note ? `<p class="small muted">${e(own.note)}</p>` : ""}` : "",
  near.length ? `<div class="lotpop"><div class="lot-h">${T(`附近 ${NEAR_KM} km 查过的成交`, `Sales found within ${NEAR_KM} km`)}</div>${near.map(({ l, d }) => `<button type="button" class="land-c" data-txn="${e(l.upi)}">
      <b>Lot ${e(l.lot)}</b> <span class="small">${d.toFixed(1)} km${l.use ? ` · ${e(l.use)}` : ""}</span><span class="land-p">${rm(l.sales[0].rm)} · ${txnPsf(l.sales[0])}</span>
      <span class="small">${e(l.sales[0].d)} · ${(l.sf / 43560).toFixed(2)} ac${l.place ? ` · ${e(l.place)}` : ""}</span></button>`).join("")}
    <p class="small muted">${T("psf 以地的面积算；有建筑物的地会偏高。卖股份的已换算成整块地。", "psf is on land area, so lots with buildings look higher. Part-share sales are scaled to the whole lot.")}</p></div>` : ""];
}
// Purple pins: one per lot in txns.json
async function txnPins(map, show) {
  const lots = await loadTxns();
  if (map !== listMap || !lots.length) return;
  const g = L.markerClusterGroup ? L.markerClusterGroup({ maxClusterRadius: 50, showCoverageOnHover: false, disableClusteringAtZoom: 16,
    iconCreateFunction: c => L.divIcon({ html: `<div><span>${c.getChildCount()}</span></div>`, className: "marker-cluster marker-cluster-small txn-cluster", iconSize: L.point(40, 40) }) }) : L.layerGroup();
  lots.forEach(l => g.addLayer(L.marker(l.pos, { title: `Lot ${l.lot}`, icon: L.divIcon({ className: "", iconSize: [0, 0], html: `<span class="land-pin txn-pin">${txnTag(l)}</span>` }) })
    .on("click", () => show(L.latLng(l.pos)))));
  map.layerBox.addOverlay(g.addTo(map), T("成交记录", "Past sales"));
}
function lotOnClick(map, side, sales) {   // side: the panel next to the map that shows the lot's info; sales: add past sales (Land Deal only)
  let shape = null, sides = [], asked = 0;
  const tags = L.layerGroup().addTo(map);
  const drawTags = () => {   // ft on every side; a side too short on screen gets its label after zooming in
    tags.clearLayers();
    for (const s of sides) {
      const a = map.latLngToLayerPoint(s.a), b = map.latLngToLayerPoint(s.b);
      if (a.distanceTo(b) > 24) L.tooltip({ permanent: true, direction: "center", className: "lot-ft" })
        .setLatLng(map.layerPointToLatLng(a.add(b).divideBy(2))).setContent(ftTxt(s.ft)).addTo(tags);
    }
  };
  map.on("zoomend", drawTags);
  const show = async latlng => {
    const { lat, lng } = latlng;
    const n = ++asked;
    side.innerHTML = `<div class="lotpop">${T("查询地段中…", "Looking up the lot…")}</div>`;
    shape?.remove(); sides = []; drawTags();
    shape = L.layerGroup([L.circleMarker(latlng, { radius: 5, color: "#fff", weight: 2, fillColor: "#c0392b", fillOpacity: 1, interactive: false })]).addTo(map);
    let r;
    try { r = await lotLookup(lat, lng); } catch { r = { lat, lng, lotErr: true }; }
    if (n !== asked || map !== listMap) return;   // another spot was clicked, or the page was left
    side.innerHTML = lotHtml(r);
    side.scrollTop = 0;
    if (sales) loadTxns().then(lots => {
      if (n !== asked || map !== listMap) return;
      const [own, near] = txnHtml(r, lots);
      if (r.upi) side.querySelector(".lotpop table")?.insertAdjacentHTML("afterend", own);   // right under the lot number
      else (side.querySelector(".lot-h") || side.lastElementChild).insertAdjacentHTML("beforebegin", own);
      side.insertAdjacentHTML("beforeend", near);
      side.querySelectorAll("[data-txn]").forEach(b => b.onclick = () => { const l = lots.find(x => x.upi === b.dataset.txn); map.setView(l.pos, 17, { animate: false }); show(L.latLng(l.pos)); });
    });
    if (r.ring) L.polygon(r.ring, { color: "#c0392b", weight: 2, fillOpacity: 0.12, interactive: false }).addTo(shape);
    sides = r.sides || []; drawTags();
  };
  map.on("click", ev => show(ev.latlng));
  return show;
}
// Map page search: "3.01, 101.59" → that spot; a lot number ("1506", "Lot 1506") → that lot in the district at the
// map centre (one row per mukim); anything else → an address search (OpenStreetMap, Malaysia only)
async function lotSearch(text, map) {
  const t = text.trim(), c = t.match(/^(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)$/);
  if (c) return [{ label: t, lat: +c[1], lng: +c[2] }];
  const n = t.match(/^(?:lot|pt|no\.?\s*lot)?\s*(\d+)$/i)?.[1];
  if (!n) {
    const j = await (await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&countrycodes=my&limit=6&accept-language=en&q=${encodeURIComponent(t)}`)).json();
    return j.map(x => ({ label: x.display_name, lat: +x.lat, lng: +x.lon }));
  }
  await loadProj4();
  const { lat, lng } = map.getCenter();
  const st = String((await mlGet(`https://kom.kul.jupem.gov.my/jupemapi/GetNegeri?lng=${lng}&lat=${lat}`, 8000)).KodNegeri || "");
  const def = ML.proj[ML.grid[st]], host = ML.hosts[st] && `https://kom.${ML.hosts[st]}.jupem.gov.my`;
  if (!def || !host) throw new Error("state");
  const [x, y] = proj4("EPSG:4326", def, [lng, lat]);
  let dae = "";
  for (const d of [300, 3000]) {   // the district: from any lot near the map centre
    const w = `SDO_RELATE(GEOLOC,UDB.MAKE_ENVELOPE(${(x - d).toFixed(3)},${(y - d).toFixed(3)},${(x + d).toFixed(3)},${(y + d).toFixed(3)}),'MASK=ANYINTERACT')='TRUE'`;
    dae = ((await mlGet(`${host}/data/select/ekadas/CSRS.NDCDBLOT:DAERAH?${w}`))["CSRS.NDCDBLOT"] || [])[0]?.DAERAH || "";
    if (dae) break;
  }
  if (!dae) throw new Error("district");
  const [rows, c3, names] = await Promise.all([
    mlGet(`${host}/data/select/ekadas/CSRS.NDCDBLOT:MUKIM,SEKSYEN,LOT,GEOLOC?$geometryFormat=geojson&&NEGERI='${st}'&&DAERAH='${dae}'&&LOT='${n}'`).then(j => j["CSRS.NDCDBLOT"] || []),
    mlC3(st, "MUKIM,SEKSYEN,LOT,GEOLOC", `NEGERI='${st}'&&DAERAH='${dae}'&&LOT='${n}'`).catch(() => []),
    // this column order on purpose: JUPEM's cache serves the other order as a body browsers can't decode
    mlGet(`${host}/data/select/ekadas/CSRS.T_MUKIM:KETERANGAN,KODMUKIM?KODNEGERI='${st}'&&KODDAERAH='${dae}'`).then(j => Object.fromEntries((j["CSRS.T_MUKIM"] || []).map(m => [m.KODMUKIM, m.KETERANGAN]))).catch(() => ({})) ]);
  return [...rows, ...c3].map(r => {
    const g = r.GEOLOC?.GeoJSON, ring = g ? (g.type === "Polygon" ? g.coordinates[0] : g.coordinates[0][0]) : [];
    const pts = ring.map(p => proj4(def, "EPSG:4326", p));
    const [lo, la] = pts.reduce((a, p) => [a[0] + p[0] / pts.length, a[1] + p[1] / pts.length], [0, 0]);
    return { label: `Lot ${r.LOT} · Mukim ${names[r.MUKIM] || r.MUKIM}${r.SEKSYEN && r.SEKSYEN !== "000" ? ` · Seksyen ${r.SEKSYEN}` : ""}`, lat: la, lng: lo };
  }).filter(r => r.lat).sort((a, b) => a.label.localeCompare(b.label));
}

// Map page (Aden, 18/12/2026): a big satellite map; click anywhere → lot + zoning in the panel beside it
function viewLotMap() {
  document.body.classList.add("proj");
  render(`<div class="lot-wrap"><div class="lotmap"><div id="lotmap"></div>
    <form class="lot-search" id="lsf"><input id="lsq" placeholder="${T("地址、地方，或 Lot 号码（先把地图移到那个县）", "Address, place, or lot number (move the map to that district first)")}">
      <button class="btn">${T("搜索", "Search")}</button><div id="lsr" class="lot-res"></div></form>
    </div><aside class="lot-side" id="lside">
    <p class="muted">📍 ${T("点地图任何地方，查地段（MyLot）和规划（iPlan）", "Click anywhere on the map to check the lot (MyLot) and zoning (iPlan)")}</p></aside></div>`);
  if (!window.L) return;
  listMap = L.map("lotmap", { scrollWheelZoom: true }).setView([3.05, 101.55], 11);   // listMap: route() removes it on leaving
  satLayers(listMap);
  const show = lotOnClick(listMap, $("#lside")), box = $("#lsr");
  $("#lsf").onsubmit = async ev => {
    ev.preventDefault();
    const map = listMap, q = $("#lsq").value;
    if (!q.trim()) return;
    box.innerHTML = `<p>${T("搜索中…", "Searching…")}</p>`;
    let res;
    try { res = await lotSearch(q, map); }
    catch { box.innerHTML = `<p>${T("搜索失败，请把地图移到那块地的县再试。", "Search failed. Move the map to the land's district and try again.")}</p>`; return; }
    if (!res.length) { box.innerHTML = `<p>${T("找不到。Lot 号码只在地图中间的县里找。", "Nothing found. Lot numbers are searched in the district at the map centre.")}</p>`; return; }
    const go = r => { box.innerHTML = ""; map.setView([r.lat, r.lng], 18); show(L.latLng(r.lat, r.lng)); };
    if (res.length === 1) return go(res[0]);
    box.innerHTML = res.map((r, i) => `<button type="button" data-i="${i}">${e(r.label)}</button>`).join("");
    box.querySelectorAll("[data-i]").forEach(b => b.onclick = () => go(res[+b.dataset.i]));
  };
}
// Land Deal page (Aden, 28/12/2026): the "Land for sell" sheet on the map. files/lands.json is built by tools/lands_build.mjs;
// it never holds the owners' names or phones, because every approved agent can read it.
const CONV = { yes: ["已 convert", "Converted", "#1b7f3a"], part: ["部分 / 还没完成", "Partly / in progress", "#1f6fb2"],
  no: ["还没 convert", "Not converted", "#d9730d"], "": ["Convert 待确认", "Conversion to confirm", "#6b7280"] };
const convTxt = l => T(CONV[l.converted][0], CONV[l.converted][1]);
const span = (a, f) => a[0] === a[1] ? f(a[0]) : `${f(a[0])} – ${f(a[1])}`;
const landPsf = l => l.psf ? `${{ max: "< ", min: "≥ " }[l.q] || ""}RM ${span(l.psf, v => String(+v.toFixed(1)))} psf` : "";
const landTotal = l => l.total ? `${{ max: "< ", min: "≥ " }[l.q] || ""}${/mil/i.test(l.price) ? "" : T("约 ", "approx. ")}${span(l.total, rm)}` : "";
const landAsk = l => l.price || T("价钱待问", "Price on request");
async function viewLand() {
  const res = await sb.storage.from("docs").download("files/lands.json");
  check(res, "读取 Land Deal ");
  const { updated, lands } = JSON.parse(await res.data.text());
  document.body.classList.add("proj");
  const opt = (v, t) => `<option value="${v}">${t}</option>`;
  render(`<div class="lot-wrap land"><div class="lotmap"><div id="lotmap"></div></div><aside class="lot-side" id="lside">
    <div id="lfind"><b>Land Deal</b> <span class="small muted" id="lcount"></span>
      <input id="lq" aria-label="${T("搜索", "Search")}" placeholder="${T("地区或 Lot 号码", "Area or lot number")}">
      <div class="land-f"><select id="lconv" aria-label="Convert">${opt("all", T("Convert：全部", "Conversion: all"))}${Object.keys(CONV).map(k => opt(k, T(CONV[k][0], CONV[k][1]))).join("")}</select>
      <select id="lten" aria-label="Tenure">${opt("", T("地契：全部", "Tenure: all"))}${opt("free", "Freehold")}${opt("lease", "Leasehold")}</select></div>
      <p class="small muted">${T("资料更新", "Updated")}: ${e(updated)}</p><div id="llist"></div></div>
    <div id="lone" hidden><button class="btn ghost sm" id="lback">← ${T("全部地", "All land")}</button><div id="ldeal"></div><div id="llot"></div></div></aside></div>`);
  const map = listMap = window.L ? L.map("lotmap", { scrollWheelZoom: true }).setView([3.05, 101.55], 10) : null, marks = {};
  const one = on => { $("#lone").hidden = !on; $("#lfind").hidden = on; $("#lside").scrollTop = 0; if (on) scrollTo(0, 0); };
  let show, group;
  const open = l => {
    const row = (k, v) => v ? `<tr><th>${k}</th><td>${v}</td></tr>` : "", ask = T("待确认", "To confirm");
    $("#ldeal").innerHTML = `<h2>${e(l.area)}</h2>${l.check ? `<p class="land-w">${T("Sheet 里标了粉红色，请先确认还卖不卖。", "Marked pink in the sheet: check that it is still for sale.")}</p>` : ""}
      <table>${row(T("价钱", "Asking price"), `<b>${e(landAsk(l))}</b>`)}${row(T("总价", "Total"), landTotal(l))}${row("Per sqft", landPsf(l))}
      ${row(T("面积", "Size"), e(l.size) + (l.ac ? ` <span class="muted">(${Math.round(l.ac * 43560).toLocaleString()} sf)</span>` : ""))}
      ${row("No. Lot", l.lot ? e(l.lot) : ask)}${row(T("地契", "Tenure"), l.tenure ? e(l.tenure) : ask)}
      ${row("Convert", `<b style="color:${CONV[l.converted][2]}">${convTxt(l)}</b>`)}${row(T("现在的地", "Land now"), l.agri ? "Agriculture" : "")}${row("Zoning", e(l.zoning))}</table>
      ${l.pdf ? `<p id="lpdf" data-id="${l.id}"></p>` : ""}
      ${l.info.length ? `<div class="lot-h">Additional info</div><ul>${l.info.map(x => `<li>${e(x)}</li>`).join("")}</ul>` : ""}
      ${l.mylotAc ? `<p class="small muted">${T(`地图标出的 lot 共 ${l.mylotAc} ac，sheet 写 ${e(l.size)}，请核对。`, `The lots outlined total ${l.mylotAc} ac; the sheet says ${e(l.size)}. Please check.`)}</p>` : ""}
      ${l.pos ? `<iframe class="land-g" title="Google Maps" loading="lazy" src="https://maps.google.com/maps?q=${l.pos}&t=k&z=16&output=embed"></iframe>
        <p>${l.url ? `<a class="btn ghost sm" href="${e(l.url)}" target="_blank" rel="noopener">📍 Google Maps</a> ` : ""}<a class="btn ghost sm" href="https://waze.com/ul?ll=${l.pos}&navigate=yes" target="_blank" rel="noopener">Waze</a></p>`
        : `<p class="muted">${T("Sheet 里没有位置链接。", "The sheet has no location link.")}</p>`}`;
    $("#llot").innerHTML = "";
    one(true);
    if (l.pdf) signUrls([l.pdf]).then(u => { const p = $("#lpdf"); if (p?.dataset.id === String(l.id) && u[l.pdf]) p.innerHTML = `<a class="btn sm" href="${e(u[l.pdf])}" target="_blank" rel="noopener">📄 Proposal PDF</a>`; });
    if (!map || !l.pos) return;
    if (l.shapes.length) map.fitBounds(l.shapes.flatMap(s => s.ring), { maxZoom: 18, padding: [40, 40], animate: false }); else map.setView(l.pos, 17, { animate: false });
    show(L.latLng(l.pos));
  };
  $("#lback").onclick = () => one(false);
  if (map) {
    satLayers(map);
    show = lotOnClick(map, $("#llot"), true);
    txnPins(map, ll => { $("#ldeal").innerHTML = ""; one(true); show(ll); });
    map.on("click", () => { $("#ldeal").innerHTML = ""; one(true); });   // any other spot: only its MyLot / iPlan info
    group = L.markerClusterGroup ? L.markerClusterGroup({ maxClusterRadius: 45, showCoverageOnHover: false, disableClusteringAtZoom: 15 }) : L.layerGroup();
    map.addLayer(group);
    lands.filter(l => l.pos).forEach(l => {
      const color = CONV[l.converted][2];
      const pin = L.marker(l.pos, { title: `${l.area} ${l.lot}`, icon: L.divIcon({ className: "", iconSize: [0, 0],
        html: `<span class="land-pin" style="background:${color}">${e(landPsf(l) || landTotal(l) || T("价钱待问", "Ask price"))}</span>` }) }).on("click", () => open(l));
      marks[l.id] = { pin, lots: L.layerGroup(l.shapes.map(s => L.polygon(s.ring, { color: "#ffe600", weight: 3, fillColor: color, fillOpacity: 0.35, bubblingMouseEvents: false }).on("click", () => open(l)))) };
    });
  }
  const draw = fit => {
    const q = $("#lq").value.trim().toLowerCase(), c = $("#lconv").value, t = $("#lten").value;
    const rows = lands.filter(l => (!q || `${l.area} ${l.lot}`.toLowerCase().includes(q)) && (c === "all" || l.converted === c) && (!t || l.tenure.toLowerCase().startsWith(t)));
    $("#lcount").textContent = T(`${rows.length} 块地`, `${rows.length} plots`);
    $("#llist").innerHTML = rows.map(l => `<button type="button" class="land-c" data-id="${l.id}"><b>${e(l.area)}</b>${l.lot ? ` <span class="small">Lot ${e(l.lot)}</span>` : ""}
      <span class="land-p">${e(landAsk(l))}${landTotal(l) && !/mil/i.test(l.price) ? ` <span class="small muted">${landTotal(l)}</span>` : ""}</span>
      <span class="small">${e(l.size)} · ${l.tenure ? e(l.tenure) : T("地契待确认", "Tenure to confirm")} · <span style="color:${CONV[l.converted][2]}">${convTxt(l)}</span></span></button>`).join("")
      || `<p class="muted">${T("找不到。", "Nothing found.")}</p>`;
    document.querySelectorAll(".land-c").forEach(b => b.onclick = () => open(lands.find(l => l.id === +b.dataset.id)));
    if (!map) return;
    group.clearLayers();
    Object.values(marks).forEach(m => m.lots.remove());
    const on = rows.filter(l => marks[l.id]);
    on.forEach(l => { group.addLayer(marks[l.id].pin); marks[l.id].lots.addTo(map); });
    if (fit && on.length) map.fitBounds(on.map(l => l.pos), { padding: [40, 40], maxZoom: 15, animate: false });   // Leaflet drops a move asked for during a zoom animation
  };
  ["lq", "lconv", "lten"].forEach(id => $("#" + id).addEventListener("input", () => draw(true)));
  draw(true);
}
// Satellite (Esri, with road and place names) by default, street map as the other choice
function satLayers(map) {
  const esri = "https://server.arcgisonline.com/ArcGIS/rest/services/";
  const sat = L.layerGroup([L.tileLayer(esri + "World_Imagery/MapServer/tile/{z}/{y}/{x}", { maxZoom: 19, attribution: "&copy; Esri" }),
    L.tileLayer(esri + "Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}", { maxZoom: 19 }),
    L.tileLayer(esri + "Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", { maxZoom: 19 })]).addTo(map);
  const osm = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' });
  // Zoning colours (Aden, 30/12/2026): PLANMalaysia iPlan's own map over the satellite, all Peninsula states
  const zone = L.tileLayer.wms("https://iplan.planmalaysia.gov.my/geopro/iplan/wms", { version: "1.1.1", format: "image/png", transparent: true,
    layers: ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "14", "16"].map(s => "iplan:gunatanah_zoning_" + s).join(","),
    minZoom: 13, maxZoom: 19, tileSize: 512, opacity: 0.55, zIndex: 5, attribution: "iPlan · PLANMalaysia" });   // iPlan needs 10-20 s per picture when zoomed out further
  const key = L.control({ position: "bottomleft" });
  key.onAdd = () => {
    const d = L.DomUtil.create("div", "zone-key");
    d.innerHTML = `<p>${T("放大地图才会显示颜色", "Zoom in to see the colours")}</p>` + ZONES.map(([c, zh, en]) => `<span><i style="background:${c}"></i>${T(zh, en)}</span>`).join("");
    L.DomEvent.disableClickPropagation(d);
    return d;
  };
  const hint = () => key.getContainer()?.classList.toggle("far", map.getZoom() < zone.options.minZoom);
  zone.on("add", () => { key.addTo(map); hint(); }).on("remove", () => key.remove());
  map.on("zoomend", hint);
  const box = L.control.layers({ Satellite: sat, Map: osm }, { [T("Zoning 颜色", "Zoning colours")]: zone }, { collapsed: false, position: "topright" });
  box._checkDisabledLayers = () => {};   // Leaflet greys the box out when zoomed out; the key says "zoom in" instead
  map.layerBox = box.addTo(map);
}
// iPlan's official colours for the main land uses
const ZONES = [["#B57EDC", "工业", "Industrial"], ["#1F75FF", "商业", "Commercial"], ["#FFA17A", "住宅", "Residential"], ["#8A496B", "混合发展", "Mixed development"],
  ["#93C572", "农业", "Agriculture"], ["#808000", "空地", "Vacant land"], ["#FF878C", "学校 / 政府设施", "Institution / community"], ["#ADFF2F", "休闲绿地", "Open space"],
  ["#FFFF00", "道路 / 交通", "Road / transport"], ["#FFFFFF", "水电设施", "Utilities"], ["#00FFFF", "河 / 湖", "Water"], ["#228B22", "森林", "Forest"]];

// ---------- router ----------
const routes = [
  [/^#?\/?$/, viewHome, "public"],
  [/^#\/login$/, viewLogin, "public"],
  [/^#\/register$/, viewRegister, "public"],
  [/^#\/logout$/, viewLogout, "public"],
  [/^#\/pending$/, viewPending, "user"],
  [/^#\/me$/, viewMe, "approved"],
  [/^#\/projects$/, viewProjects, "approved"],
  [/^#\/p\/([^/?]+)$/, viewProject, "approved"],
  [/^#\/proposal\/([^/?]+)$/, viewProposal, "approved"],
  [/^#\/map$/, viewLotMap, "approved"],
  [/^#\/land$/, viewLand, "approved"],
  ...(SHOW_COMPARE ? [[/^#\/compare(?:\/([^/?]+))?$/, viewCompare, "approved"]] : []),
  [/^#\/admin\/upload$/, viewUpload, "admin"],
  [/^#\/admin\/review\/(\d+)$/, viewReview, "admin"],
  [/^#\/admin\/users$/, viewUsers, "admin"],
  [/^#\/blast(?:\/([^/?]+))?$/, viewBlast, "approved"],
  ...(SHOW_COMPARE ? [[/^#\/admin\/comparables$/, viewComparables, "admin"]] : []),
  [/^#\/admin\/edit\/([^/?]+)$/, viewEdit, "admin"],
  [/^#\/admin\/new$/, () => viewEdit(null), "admin"],
];

async function route() {
  if (!sb) {
    setHero("");
    render(`<div class="card"><h1>还没连接数据库</h1><p>请在 <code>config.js</code> 填入 Supabase 的 URL 和 anon key。</p></div>`);
    return;
  }
  const hash = location.hash || "#/";
  flash("");
  setHero("");
  document.body.classList.remove("wide", "proj", "proposal");
  if (listMap) { listMap.remove(); listMap = null; }
  if (!me) await loadMe();
  if (me && /^#\/(login|register)$/.test(hash)) {
    location.hash = me.profile.status === "approved" ? "#/projects" : "#/pending";
    return;
  }
  for (const [re, view, access] of routes) {
    const m = hash.match(re);
    if (!m) continue;
    if (access !== "public" && !me) { location.hash = "#/login"; return; }
    if ((access === "approved" || access === "admin") && me.profile.status !== "approved") { location.hash = "#/pending"; return; }
    if (access === "admin" && !isAdmin()) { render(`<div class="card"><h1>${T("没有权限", "No access")}</h1></div>`); return; }
    renderNav();
    render(`<div class="loading">${T("载入中…", "Loading…")}</div>`);
    try {
      await view(...m.slice(1).map(x => x && decodeURIComponent(x)));
    } catch (err) {
      console.error(err);
      render(`<div class="card"><h1>${T("出错了", "Something went wrong")}</h1><p>${e(err.message)}</p></div>`);
    }
    return;
  }
  render(`<div class="card"><h1>${T("找不到这个页面", "Page not found")}</h1><p><a href="#/">${T("回首页", "Back to home")}</a></p></div>`);
}

// ---------- public views ----------
function viewHome() {
  if (me && me.profile.status === "approved") { location.hash = "#/projects"; return; }
  setHero(`<section class="hero"><div class="wrap">
    <h1>${SITE}</h1>
    <p>${T("工厂、工业地与店铺 project 资料中心：项目资料、最新价格与 package、available unit、地图位置和 sales kit 下载，都在这里。", "Your hub for factory, industrial land and shoplot projects: project details, latest prices and packages, available units, locations and sales kit downloads, all in one place.")}</p>
    <p style="margin-top:24px">
      <a class="btn" style="background:var(--accent);border-color:var(--accent);color:#18202b" href="#/login">${T("Agent 登录", "Agent login")}</a>
      <a class="btn ghost" style="color:#fff;border-color:#fff;margin-left:8px" href="#/register">${T("申请账号", "Request access")}</a>
    </p></div></section>`);
  render(`<div class="grid">
    <div class="card"><h2>📍 ${T("项目资料", "Project details")}</h2><p class="muted">${T("地点、规格、地契、完工日期等完整资料。", "Location, specs, tenure, completion date and more.")}</p></div>
    <div class="card"><h2>💰 ${T("价格与 Package", "Prices & packages")}</h2><p class="muted">${T("最新 SPA / nett 价格、rebate，还有一键复制的 blasting template。", "Latest SPA / nett prices, rebates and a one-tap blasting template.")}</p></div>
    <div class="card"><h2>📄 ${T("Sales Kit 下载", "Sales kit downloads")}</h2><p class="muted">${T("Brochure、price list、availability chart。", "Brochures, price lists and availability charts.")}</p></div>
    <div class="card"><h2>🗺 ${T("地图找 Project", "Projects on the map")}</h2><p class="muted">${T("在地图上看所有 project 的位置，一键 Google Maps / Waze 导航。", "See every project on the map and navigate with Google Maps or Waze in one tap.")}</p></div>
  </div><p class="muted small">${T("账号需要经过管理员批准才能查看资料。", "Accounts need admin approval before project details can be viewed.")}</p>`);
}

function viewLogin() {
  render(`<div class="card auth"><h1>${T("Agent 登录", "Agent login")}</h1>
    <form id="f"><label>Email</label><input name="email" type="email" required autofocus>
    <label>${T("密码", "Password")}</label><input name="password" type="password" required>
    <p><button class="btn" type="submit">${T("登录", "Log in")}</button></p></form>
    <p class="small muted">${T("还没有账号？", "No account yet? ")}<a href="#/register">${T("申请账号", "Request access")}</a></p></div>`);
  $("#f").onsubmit = async ev => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    const { error } = await sb.auth.signInWithPassword({ email: f.get("email").trim(), password: f.get("password") });
    if (error) { flash(T("Email 或密码不正确。", "Wrong email or password.")); return; }
    await loadMe();
    location.hash = me.profile.status === "approved" ? "#/projects" : "#/pending";
  };
}

function viewRegister() {
  render(`<div class="card auth"><h1>${T("申请账号", "Request access")}</h1>
    <p class="muted small">${T("提交后需要等管理员批准，才能查看 project 资料。", "After you submit, an admin needs to approve your account before you can see project details.")}</p>
    <form id="f"><label>${T("名字", "Name")}</label><input name="name" required>
    <label>Email</label><input name="email" type="email" required>
    <label>${T("电话（WhatsApp）", "Phone (WhatsApp)")}</label><input name="phone">
    <label>${T("密码（最少 8 个字符）", "Password (at least 8 characters)")}</label><input name="password" type="password" minlength="8" required>
    <p><button class="btn" type="submit">${T("提交申请", "Submit")}</button></p></form>
    <p class="small muted">${T("已经有账号？", "Already have an account? ")}<a href="#/login">${T("登录", "Log in")}</a></p></div>`);
  $("#f").onsubmit = async ev => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    const { data, error } = await sb.auth.signUp({
      email: f.get("email").trim(), password: f.get("password"),
      options: { data: { name: f.get("name").trim(), phone: f.get("phone").trim() } },
    });
    if (error) { flash(T("申请失败：", "Could not submit: ") + error.message); return; }
    if (!data.session) {
      render(`<div class="card auth"><h1>${T("请查看 email", "Check your email")}</h1><p>${T(`我们发了一封确认信到 ${e(f.get("email"))}，按里面的链接确认后再登录。`, `We sent a confirmation link to ${e(f.get("email"))}. Click it, then log in.`)}</p></div>`);
      return;
    }
    await loadMe();
    location.hash = "#/pending";
  };
}

function viewMe() {
  const p = me.profile;
  render(`<div class="card auth"><h1>${T("我的资料", "My profile")}</h1>
    <p class="muted small">${T("这里的名字和电话会自动加在复制的 blasting 后面。", "Your name and phone are added to the end of every blast you copy.")}</p>
    <form id="f"><label>${T("名字", "Name")}</label><input name="name" value="${e(p.name)}" maxlength="80" required>
    <label>${T("电话（WhatsApp）", "Phone (WhatsApp)")}</label><input name="phone" value="${e(p.phone)}" maxlength="30">
    <label>Email</label><input value="${e(p.email || me.user.email)}" disabled>
    <p><button class="btn" type="submit">${T("保存", "Save")}</button></p></form></div>`);
  $("#f").onsubmit = async ev => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    const { error } = await sb.rpc("update_my_profile", { p_name: f.get("name"), p_phone: f.get("phone") });
    if (error) { flash(T("保存失败：", "Could not save: ") + error.message); return; }
    await loadMe();
    flash(T("已保存。", "Saved."));
  };
}

async function viewLogout() {
  await sb.auth.signOut();
  me = null;
  location.hash = "#/";
}

function viewPending() {
  if (me.profile.status === "approved") { location.hash = "#/projects"; return; }
  render(me.profile.status === "rejected"
    ? `<div class="card auth"><h1>${T("申请未通过", "Request not approved")}</h1><p class="muted">${T("如有疑问，请联系 Aden Foo。", "Please contact Aden Foo if you have questions.")}</p></div>`
    : `<div class="card auth"><h1>${T("等待批准", "Waiting for approval")}</h1><p>${T(`你好 ${e(me.profile.name)}，你的账号已经提交，等管理员批准后就可以查看资料。`, `Hi ${e(me.profile.name)}, your request has been sent. You can see project details once an admin approves it.`)}</p>
       <p><button class="btn ghost sm" onclick="location.reload()">${T("重新检查", "Check again")}</button></p></div>`);
}

// ---------- agent views ----------
let listMap = null;

function fitListing() {
  const l = $(".listing");
  if (!l) return;
  l.style.height = innerWidth > 900 ? `${innerHeight - l.getBoundingClientRect().top - scrollY}px` : "";
  if (listMap) listMap.invalidateSize();
}
window.addEventListener("resize", fitListing);


const pinIcon = (hl, approx) => L.divIcon({ className: "", html: `<div class="pin${hl ? " hl" : ""}${approx ? " approx" : ""}"></div>`,
  iconSize: [30, 30], iconAnchor: [15, 30], popupAnchor: [0, -28] });

// Projects page filters (Aden, 18/12/2026): property type, and the client's budget (a project matches if any unit price falls in it)
const PTYPES = {
  link: ["排屋工厂 Link / Terrace", "Link / Terrace factory", /link|terrace|teres/i],
  semid: ["半独立工厂 Semi-D", "Semi-D factory", /semi[- ]?d|cluster/i],
  detached: ["独立工厂 Detached", "Detached factory", /(^|[^-i])detached|bungalow|banglo/i],
  land: ["工业地 Land", "Industrial land", /industrial land|vacant land|\bland only|land for sale|工业地/i],
  shop: ["店铺 Shoplot / Shop Office", "Shoplot / Shop office", /shop|commercial lot|kedai|店/i],
};
// Area filter: nearby places grouped under the main city they belong to (first match wins; anything new shows under its own name)
const AREAS = [
  ["Klang", /klang|meru|kapar|bbr|bukit raja|bukit tinggi/i],
  ["Puncak Alam", /puncak alam/i],
  ["Shah Alam", /shah alam|elmina|kemuning/i],
  ["Banting", /banting|jenjarom|panglima garang/i],
  ["Petaling Jaya", /\bpj\b|petaling jaya|damansara/i],
  ["Sungai Buloh", /sungai buloh|coalfields/i],
  ["Subang Jaya", /subang/i],
  ["Puchong", /puchong/i],
  ["Kajang", /kajang|cheras|balakong|serdang/i],
  ["Rawang", /rawang|serendah/i],
  ["Sepang", /sepang/i],
  ["Seremban", /seremban|nilai/i],
  ["Port Dickson", /port dickson/i],
  ["Tanjung Malim", /tanjung malim/i],
];
const areaGroup = a => AREAS.find(x => x[1].test(a || ""))?.[0] || a || "";
const PRICES = [[0, 1e6], [1e6, 2e6], [2e6, 3e6], [3e6, 4e6], [4e6, 5e6], [5e6, Infinity]];
const priceLabel = (lo, hi) => !lo ? T("RM 100 万以下", "Below RM 1 mil") : hi === Infinity ? T(`RM ${lo / 1e4} 万以上`, `RM ${lo / 1e6} mil and above`)
  : T(`RM ${lo / 1e4} – ${hi / 1e4} 万`, `RM ${lo / 1e6} – ${hi / 1e6} mil`);
async function viewProjects() {
  const [res, ph] = await Promise.all([
    sb.from("projects").select("id, slug, name, area, category, tenure, developer, status, lat, lng, geo_approx, info_md, info_md_en, unit_types(name, spa_price, nett_price, land_sf, bu_sf)").order("updated_at", { ascending: false, nullsFirst: false }).order("id", { ascending: false }),
    sb.from("files").select("project_id, storage_path").eq("doc_type", PHOTO).not("storage_path", "is", null).order("sort_order").order("id"),
  ]);
  check(res, "读取 projects ");
  const photos = {};
  (ph.data || []).forEach(f => (photos[f.project_id] ||= []).push(f.storage_path));
  const urls = await signUrls(Object.values(photos).map(a => a[0]));
  const projects = res.data.map(p => ({ ...p, ...unitSummary(p.unit_types), specs: parseSpecs(p.info_md),
    cover: photos[p.id] ? urls[photos[p.id][0]] : null, nphotos: (photos[p.id] || []).length }));
  // Projects agents can still sell come first; on hold, then sold out, go to the bottom.
  const LAST = { on_hold: 1, sold_out: 2 };
  projects.sort((a, b) => (LAST[a.status] || 0) - (LAST[b.status] || 0));
  // Type: many projects have no category, so also read the name, unit names and the start of the info
  projects.forEach(p => { const t = [p.category, p.name, ...p.unit_types.map(u => u.name), String(p.info_md_en || p.info_md || "").slice(0, 600)].join(" | ");
    p.types = Object.keys(PTYPES).filter(k => PTYPES[k][2].test(t));
    p.prices = p.unit_types.map(u => +(u.nett_price || u.spa_price)).filter(Boolean); p.town = areaGroup(p.area); });
  const towns = [...new Set(AREAS.map(g => g[0]).concat(projects.map(p => p.town)))].filter(t => t && projects.some(p => p.town === t));
  let saved = {};
  try { saved = JSON.parse(sessionStorage.getItem("omr_filters") || "{}"); } catch {}
  document.body.classList.add("wide");
  render(`<div class="list-bar">
      <input id="q" placeholder="${T("搜索名字、地区、发展商、类型…", "Search name, area, developer, type…")}" value="${e(saved.q || "")}">
      <select id="area"><option value="">${T("全部地区", "All areas")}</option>${towns.map(t => `<option ${t === saved.area ? "selected" : ""}>${e(t)}</option>`).join("")}</select>
      <select id="cat"><option value="">${T("全部类型", "All types")}</option>${Object.entries(PTYPES).map(([k, [zh, en]]) => `<option value="${k}" ${k === saved.cat ? "selected" : ""}>${T(zh, en)}</option>`).join("")}</select>
      <select id="price"><option value="">${T("全部价钱", "Any price")}</option>${PRICES.map(([lo, hi], i) => `<option value="${i}" ${String(i) === saved.price ? "selected" : ""}>${priceLabel(lo, hi)}</option>`).join("")}</select>
      ${isAdmin() ? `<a class="btn ghost" href="#/admin/new">+ 新增 project</a>` : ""}
    </div>
    <div class="listing">
      <div class="results"><h1>${T("工厂、工业地与店铺 Projects", "Factories, Industrial Land & Shoplots")}</h1><div class="muted small" id="count"></div><div class="cards" id="list"></div></div>
      <div class="mapbox"><div id="map"></div>
        <label class="map-opt"><input type="checkbox" id="inview" ${saved.inview ? "checked" : ""}> ${T("只显示地图范围内的 project", "Only show projects in map area")}</label></div>
    </div>
    <button class="btn view-toggle" id="toggle">🗺 ${T("地图", "Map")}</button>`);
  fitListing();

  const byId = Object.fromEntries(projects.map(p => [p.id, p]));
  const markers = {};
  let cluster = null;
  if (window.L) {
    listMap = L.map("map", { scrollWheelZoom: true }).setView([3.05, 101.55], 10);
    satLayers(listMap);
    cluster = L.markerClusterGroup ? L.markerClusterGroup({ maxClusterRadius: 40, showCoverageOnHover: false }) : L.layerGroup();
    listMap.addLayer(cluster);
    projects.filter(hasGeo).forEach(p => {
      const m = L.marker([p.lat, p.lng], { icon: pinIcon(false, p.geo_approx), title: p.name });
      m.bindPopup(`<a class="mpop" href="#/p/${encodeURIComponent(p.slug)}" style="display:block;color:inherit;text-decoration:none">
        ${p.cover ? `<img src="${e(p.cover)}" alt="">` : ""}<b>${e(p.name)}</b>
        <span class="small muted">${e([p.category, p.area].filter(Boolean).join(" · "))}</span>
        ${p.from_price ? `<div style="font-weight:700;margin-top:2px">${T(`由 ${rm(p.from_price)} 起`, `From ${rm(p.from_price)}`)}</div>` : ""}</a>`);
      markers[p.id] = m;
    });
  }
  const pts = projects.filter(hasGeo).map(p => [p.lat, p.lng]);
  const fitAll = () => { if (listMap && pts.length) listMap.fitBounds(pts, { padding: [30, 30], maxZoom: 13 }); };
  fitAll();

  const draw = () => {
    const q = $("#q").value.trim().toLowerCase(), area = $("#area").value, cat = $("#cat").value, price = $("#price").value;
    const inview = $("#inview").checked;
    try { sessionStorage.setItem("omr_filters", JSON.stringify({ q, area, cat, price, inview })); } catch {}
    const [lo, hi] = price ? PRICES[price] : [];
    const matches = projects.filter(p => (!q || [p.name, p.area, p.category, p.developer].join(" ").toLowerCase().includes(q))
      && (!area || p.town === area) && (!cat || p.types.includes(cat)) && (!price || p.prices.some(v => v >= lo && v < hi)));
    if (cluster) {
      cluster.clearLayers();
      matches.forEach(p => markers[p.id] && cluster.addLayer(markers[p.id]));
    }
    // On phones the map is hidden behind a toggle; only filter by it while it is on screen.
    const bounds = listMap && inview && $("#map").offsetWidth ? listMap.getBounds() : null;
    const rows = bounds ? matches.filter(p => hasGeo(p) && bounds.contains([p.lat, p.lng])) : matches;
    $("#count").textContent = T(`找到 ${rows.length} 个 project${bounds ? "（地图范围内）" : ""}`, `${rows.length} projects found${bounds ? " (in map area)" : ""}`);
    $("#list").innerHTML = rows.map(p => `<a class="lcard" data-id="${p.id}" href="#/p/${encodeURIComponent(p.slug)}">
        <div class="ph">${p.cover ? `<img src="${e(p.cover)}" alt="" loading="lazy">` : `<div class="noimg">${e(p.name)}</div>`}
          <span class="tag ${e(p.status)}">${e(STATUS_LABEL[p.status] || p.status)}</span>
          ${tenureChip(p.tenure)}
          ${p.nphotos > 1 ? `<span class="cnt">📷 ${p.nphotos}</span>` : ""}</div>
        <div class="bd"><div class="kicker">${e(p.category || "Project")}</div>
          <h3>${e(p.name)}</h3>
          <div class="loc">📍 ${e(p.area || "—")}</div>
          <div class="price-row"><div class="price">${p.from_price ? T(`<small>由</small> ${rm(p.from_price)} <small>起</small>`, `<small>From</small> ${rm(p.from_price)}`) : `<small>${T("价格待更新", "Price to be updated")}</small>`}</div></div>
          ${p.land_range || p.bu_range ? `<div class="sizes">${p.bu_range ? `<span>${T("建筑", "Built-up")} <b>${p.bu_range}</b> sf</span>` : ""}${p.land_range ? `<span>${T("土地", "Land")} <b>${p.land_range}</b> sf</span>` : ""}</div>` : ""}
          ${p.specs.power || p.specs.load ? `<div class="specline">${p.specs.power ? `<span>⚡ <b>${e(p.specs.power)}</b></span>` : ""}${p.specs.load ? `<span>🏋 <b>${e(loadLabel(p.specs))}</b></span>` : ""}</div>` : ""}
        </div></a>`).join("") || `<p class="muted">${T("找不到符合的 project。", "No matching projects. ")}${bounds ? T("试试把地图拉远，或取消「只显示地图范围内」。", "Try zooming the map out, or untick “Only show projects in map area”.") : ""}</p>`;
    document.querySelectorAll(".lcard").forEach(c => {
      const p = byId[c.dataset.id], m = markers[p.id];
      if (!m) return;
      c.onmouseenter = () => { m.setIcon(pinIcon(true, p.geo_approx)); m.setZIndexOffset(1000); };
      c.onmouseleave = () => { m.setIcon(pinIcon(false, p.geo_approx)); m.setZIndexOffset(0); };
    });
  };
  ["q", "area", "cat", "price", "inview"].forEach(id => $("#" + id)?.addEventListener("input", draw));
  if (listMap) listMap.on("moveend", () => { if ($("#inview")?.checked) draw(); });
  let mapShown = innerWidth > 900;
  $("#toggle").onclick = () => {
    const on = $(".listing").classList.toggle("show-map");
    $("#toggle").textContent = on ? `☰ ${T("列表", "List")}` : `🗺 ${T("地图", "Map")}`;
    if (listMap) { listMap.invalidateSize(); if (on && !mapShown) { mapShown = true; fitAll(); } }
    draw();
  };
  draw();
}

const alertFull = () => flash(T(`最多对比 ${MAX_COMPARE} 个 project，请先到「项目对比」移除一个。`, `You can compare up to ${MAX_COMPARE} projects. Remove one under Compare first.`));

// Side-by-side sheet for sales meetings: pick project A, B, C… and read every key fact on one row.
async function viewVersus() {
  document.body.classList.add("wide");
  const allRes = await sb.from("projects").select("slug, name").order("name");
  check(allRes, "读取 projects ");
  const all = allRes.data;
  const known = new Set(all.map(p => p.slug));
  const picked = compareList().filter(s => known.has(s));
  const rowsRes = picked.length ? await sb.from("projects").select("*, unit_types(*)").in("slug", picked) : { data: [] };
  check(rowsRes, "读取 project ");
  const list = picked.map(s => rowsRes.data.find(p => p.slug === s)).filter(Boolean);
  const ph = list.length ? (await sb.from("files").select("project_id, storage_path").eq("doc_type", PHOTO).not("storage_path", "is", null)
    .in("project_id", list.map(p => p.id)).order("sort_order").order("id")).data || [] : [];
  const cover = {};
  ph.forEach(f => cover[f.project_id] ||= f.storage_path);
  const urls = await signUrls(Object.values(cover));
  const facts = list.map(p => {
    const units = p.unit_types.sort((a, b) => a.id - b.id);
    const psfs = units.map(u => psf(u.nett_price || u.spa_price, u.bu_sf)).filter(Boolean);
    return { ...unitSummary(units), units, specs: parseSpecs(p.info_md), psf: psfs.length ? Math.min(...psfs) : null };
  });
  const lowest = key => { const v = facts.map(f => f[key]).filter(Boolean); return v.length > 1 ? Math.min(...v) : null; };
  const lowPrice = lowest("from_price"), lowPsf = lowest("psf");
  const slots = Array.from({ length: Math.min(MAX_COMPARE, picked.length + 1) }, (_, i) => picked[i] || "");
  const letter = i => "ABCD"[i];
  const row = (label, cell) => `<tr><th scope="row">${label}</th>${list.map((p, i) => `<td>${cell(p, facts[i]) || "–"}</td>`).join("")}</tr>`;
  render(`<div class="vs">
    <h1>${T("项目对比", "Compare projects")}</h1>
    <p class="muted small">${T(`选 2 – ${MAX_COMPARE} 个 project，也可以在 Projects 页按「+ 对比」。价钱是每个户型最便宜的可售单位，优先用净价。`, `Pick 2 – ${MAX_COMPARE} projects, or tap “+ Compare” on the Projects page. Prices are the cheapest available unit per type, nett where known.`)}</p>
    <div class="vs-pick">
      ${slots.map((s, i) => `<label>${T("Project", "Project")} ${letter(i)}<select data-slot="${i}"><option value="">${T("选择 project…", "Choose a project…")}</option>
        ${all.map(p => `<option value="${e(p.slug)}" ${p.slug === s ? "selected" : ""} ${p.slug !== s && picked.includes(p.slug) ? "disabled" : ""}>${e(p.name)}</option>`).join("")}</select></label>`).join("")}
      ${picked.length ? `<button class="btn ghost" id="vs-clear">${T("全部清除", "Clear all")}</button>` : ""}
    </div>
    ${list.length ? `<div class="table-scroll"><table class="vs-table">
      <thead><tr><th></th>${list.map(p => `<th>
        ${cover[p.id] && urls[cover[p.id]] ? `<img src="${e(urls[cover[p.id]])}" alt="" loading="lazy">` : ""}
        <a href="#/p/${encodeURIComponent(p.slug)}">${e(p.name)}</a>
        <button type="button" class="link-x" data-rm="${e(p.slug)}">${T("移除", "Remove")}</button></th>`).join("")}</tr></thead>
      <tbody>
        ${row(T("地区", "Area"), p => e(p.area))}
        ${row(T("发展商", "Developer"), p => e(p.developer))}
        ${row(T("地契", "Tenure"), p => e(p.tenure))}
        ${row(T("类型", "Type"), p => e(p.category))}
        ${row(T("状态", "Status"), p => e(STATUS_LABEL[p.status] || p.status))}
        ${row(T("最低价", "Lowest price"), (p, f) => f.from_price ? `<b class="${f.from_price === lowPrice ? "vs-best" : ""}">${rm(f.from_price)}</b>` : "")}
        ${row(T("最低 RM psf（建筑）", "Lowest RM psf (built-up)"), (p, f) => f.psf ? `<b class="${f.psf === lowPsf ? "vs-best" : ""}">${num(f.psf)}</b>` : "")}
        ${row(T("建筑面积（sf）", "Built-up (sf)"), (p, f) => f.bu_range)}
        ${row(T("土地面积（sf）", "Land (sf)"), (p, f) => f.land_range)}
        ${row(T("尺寸（阔 x 长）", "Size (W x L)"), p => e(sizeLine(p)))}
        ${row(T("电力", "Power supply"), (p, f) => e(f.specs.power))}
        ${row(T("楼面承重", "Floor loading"), (p, f) => e(loadLabel(f.specs)))}
        ${row(T("户型与价钱", "Types & prices"), (p, f) => f.units.map(u => `<div class="vs-unit"><b>${e(u.name)}</b>${u.bu_sf ? ` · ${num(u.bu_sf)} sf` : ""}<br>${rm(u.nett_price || u.spa_price)}${u.available ? ` · ${e(u.available)}` : ""}</div>`).join(""))}
        ${row("Package", p => `<div class="md">${md(T(p.package_md, p.package_md_en || p.package_md))}</div>`)}
        ${row(T("地图", "Map"), p => mapsLink(p) ? `<a href="${e(mapsLink(p))}" target="_blank" rel="noopener">📍 Google Maps</a>` : "")}
      </tbody></table></div>` : `<div class="card muted">${T("还没选 project。在上面选择，就会并排显示。", "No projects yet. Choose above to see them side by side.")}</div>`}
  </div>`);
  document.querySelectorAll("[data-slot]").forEach(sel => sel.onchange = () => {
    const next = [...picked];
    next[+sel.dataset.slot] = sel.value;
    saveCompare(next.filter(Boolean));
    viewVersus();
  });
  document.querySelectorAll("[data-rm]").forEach(b => b.onclick = () => { saveCompare(picked.filter(s => s !== b.dataset.rm)); viewVersus(); });
  if ($("#vs-clear")) $("#vs-clear").onclick = () => { saveCompare([]); viewVersus(); };
}

async function nearbyComparables(area) {
  const words = String(area || "").split(/[,/&]/).map(w => w.trim().toLowerCase()).filter(w => w.length > 2);
  if (!words.length) return [];
  const { data } = await sb.from("comparables").select("*").order("txn_date", { ascending: false });
  return (data || []).filter(c => words.some(w => c.area.toLowerCase().includes(w)));
}

async function viewProject(slug) {
  document.body.classList.add("proj");
  const res = await sb.from("projects").select("*, unit_types(*), files(*), updates(*)").eq("slug", slug).maybeSingle();
  check(res, "读取 project ");
  const p = res.data;
  if (!p) { render(`<div class="card"><h1>${T("找不到这个 project", "Project not found")}</h1></div>`); return; }
  const units = p.unit_types.sort((a, b) => a.id - b.id);
  const photos = p.files.filter(f => f.doc_type === PHOTO && f.storage_path).sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  const plans = p.files.filter(f => f.doc_type === PLAN && f.storage_path && f.unit_type).sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  const files = p.files.filter(f => !photos.includes(f) && !plans.includes(f))
    .sort((a, b) => (b.uploaded_at || "").localeCompare(a.uploaded_at || "") || a.filename.localeCompare(b.filename));
  const updates = p.updates.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id);
  const comps = SHOW_COMPARE ? await nearbyComparables(p.area) : [];
  const signed = await signUrls(p.files.filter(f => f.storage_path).map(f => f.storage_path));
  const photoUrls = photos.map(f => signed[f.storage_path]).filter(Boolean);
  const plansOf = name => plans.filter(f => baseType(f.unit_type) === baseType(name)).map(f => signed[f.storage_path]).filter(Boolean);
  const planGroups = [...new Set(plans.map(f => f.unit_type))].map(t => ({ type: t, urls: plansOf(t) })).filter(g => g.urls.length);
  const hasPlans = units.some(u => plansOf(u.name).length);
  const sum = unitSummary(units);
  const net = u => u.nett_price || u.spa_price;
  // Only show price-table columns that have data for this project.
  const sizes = unitSizes(p, units);
  const maint = unitMaint(p);
  const withDims = (value, u, bu) => { const g = sizes.of(u); return value + (g && g.bu === bu ? `<div class="cell-dim">${e(g.dims)}</div>` : ""); };
  const cols = [
    ["Land sf", u => withDims(num(u.land_sf), u, false), units.some(u => u.land_sf || (sizes.of(u) && !sizes.of(u).bu))],
    ["BU sf", u => withDims(num(u.bu_sf), u, true), units.some(u => u.bu_sf || sizes.of(u)?.bu)],
    ["SPA", u => rm(u.spa_price), units.some(u => u.spa_price)],
    ["Nett", u => rm(u.nett_price), units.some(u => u.nett_price)],
    ["RM psf (BU)", u => num(psf(net(u), u.bu_sf)), units.some(u => net(u) && u.bu_sf)],
    ["RM psf (land)", u => num(psf(net(u), u.land_sf)), units.some(u => net(u) && u.land_sf)],
    [T("管理费 / 月", "Maint. / mth"), u => e(maint[u.name] || "").replace(", ", "<br>"), units.some(u => maint[u.name])],
  ].filter(c => c[2]);
  const hasAvail = units.some(u => u.available);
  const none = `<p class="muted">${T("暂无资料", "No details yet")}</p>`;
  const spec = (label, value) => value ? `<div><span>${label}</span><b>${e(value)}</b></div>` : "";
  const shown = photoUrls.slice(0, 5);
  const gallery = shown.length
    ? `<div class="gallery n${shown.length}">${shown.map((u, i) => `<div data-photo="${i}"><img src="${e(u)}" alt="" ${i ? `loading="lazy"` : ""}></div>`).join("")}
        <button class="btn sm all" data-photo="0">📷 ${T(`查看全部 ${photoUrls.length} 张照片`, `View all ${photoUrls.length} photos`)}</button></div>`
    : `<div class="gallery empty"><div><h2 style="margin:0 0 6px">${e(p.name)}</h2>
        <div class="small">${T("还没有照片", "No photos yet")}${isAdmin() ? `，按「编辑」上传` : ""}</div></div></div>`;
  const geo = hasGeo(p);
  const blast = composeBlast(p);

  render(`<div class="crumbs"><a href="#/projects">Projects</a>${p.area ? ` › ${e(p.area)}` : ""} › ${e(p.name)}</div>
  ${gallery}
  <div class="pgrid"><div>
    <div class="kicker">${e([p.category, p.developer].filter(Boolean).join(" · ") || "Project")}</div>
    <h1>${e(p.name)}</h1>
    <div class="loc">📍 ${e(p.area || "—")}</div>
    <div class="bigprice">${sum.from_price ? T(`<span class="small muted" style="font-weight:400">由</span> ${rm(sum.from_price)} <span class="small muted" style="font-weight:400">起</span>`, `<span class="small muted" style="font-weight:400">From</span> ${rm(sum.from_price)}`) : `<span class="muted" style="font-size:18px">${T("价格待更新", "Price to be updated")}</span>`}</div>
    <div>${badge(p.status)}</div>
    ${p.status === "on_hold" ? `<div class="flash" style="margin-top:12px">${T("发展商目前暂停推出这个 project，暂时不要向客户推。", "The developer has paused this launch. Please don’t promote it to customers for now.")}</div>` : ""}
    <div class="specs">
      ${spec(T("地契", "Tenure"), p.tenure)}${spec(T("类型", "Type"), p.category)}${spec(T("发展商", "Developer"), p.developer)}
      ${spec(T("建筑面积", "Built-up"), sum.bu_range && sum.bu_range + " sf")}${spec(T("土地面积", "Land area"), sum.land_range && sum.land_range + " sf")}
      ${spec(T("Unit 类型", "Unit types"), units.length ? units.length + T(" 种", "") : "")}${spec(T("最后更新", "Last updated"), (p.updated_at || "").slice(0, 10))}
    </div>

    <div class="section"><h2>${T("位置", "Location")}</h2>
      ${geo ? `<iframe class="gmap" loading="lazy" referrerpolicy="no-referrer-when-downgrade"
          src="https://maps.google.com/maps?q=${p.lat},${p.lng}&z=${p.geo_approx ? 13 : 15}&output=embed"></iframe>
        <p style="margin-top:10px"><a class="btn ghost sm" href="https://www.google.com/maps/dir/?api=1&destination=${p.lat},${p.lng}" target="_blank" rel="noopener">${T("Google Maps 导航", "Google Maps directions")}</a>
          <a class="btn ghost sm" href="https://waze.com/ul?ll=${p.lat},${p.lng}&navigate=yes" target="_blank" rel="noopener">Waze</a></p>
        ${p.geo_approx ? `<p class="small muted">${T("大约位置（按地区标出）。准确地址请看 sales kit", "Approximate location (by area). See the sales kit for the exact address")}${isAdmin() ? `；管理员可以在「编辑」贴上 Google Maps 链接来修正` : ""}${T("。", ".")}</p>` : ""}`
      : p.location_url ? `<p><a class="btn ghost sm" href="${e(p.location_url)}" target="_blank" rel="noopener">📍 ${T("打开 Google Maps", "Open Google Maps")}</a></p>` : `<p class="muted">${T("还没有位置资料。", "No location yet.")}</p>`}
    </div>

    <div class="section md"><h2>${T("项目资料", "Project details")}</h2>${md(units.length ? T(p.info_md, p.info_md_en || p.info_md)?.replace(SIZE_LINE, "").replace(MAINT_LINE, "") : T(p.info_md, p.info_md_en || p.info_md)) || none}</div>
    <div class="section md"><h2>🎁 Package</h2>${md(T(p.package_md, p.package_md_en || p.package_md)) || none}</div>

    <div class="section"><h2>${T("Unit 类型与价格", "Unit types & prices")}</h2>
    ${units.length ? `<div class="card table-scroll units"><table>
      <tr><th>Type</th>${cols.map(c => `<th class="num">${c[0]}</th>`).join("")}${hasAvail ? `<th>${T("可售", "Available")}</th>` : ""}${hasPlans ? `<th>Layout</th>` : ""}<th></th></tr>
      ${units.map(u => `<tr>
        <td class="nm"><b>${e(u.name)}</b>${u.notes ? `<div class="small muted">${e(u.notes)}</div>` : ""}</td>
        ${cols.map(c => `<td class="num" data-l="${c[0]}">${c[1](u)}</td>`).join("")}
        ${hasAvail ? `<td class="nowrap" data-l="${T("可售", "Available")}">${e(u.available)}</td>` : ""}
        ${hasPlans ? `<td>${plansOf(u.name).length ? `<button class="btn ghost sm" data-plan="${e(u.name)}">📐 ${T("看", "View")}</button>` : ""}</td>` : ""}
        <td><button class="btn ghost sm" data-unit="${u.id}" title="${T("计算", "Calculate")}">🧮</button></td></tr>`).join("")}
    </table></div>${sizes.rest.length ? `<p class="small muted">${T("其他尺寸", "Other sizes")}：${e(sizes.rest.join(" · "))}</p>` : ""}` : `<p class="muted">${T("还没有价格资料。", "No prices yet.")}</p>`}
    </div>
    ${planGroups.length ? `<div class="section"><h2>📐 Layout</h2><div class="plans">
      ${planGroups.map(g => `<figure data-plan="${e(g.type)}"><img src="${e(g.urls[0])}" alt="" loading="lazy">
        <figcaption><b>${e(g.type)}</b>${g.urls.length > 1 ? ` <span class="small muted">（${g.urls.length} ${T("张", "pages")}）</span>` : ""}</figcaption></figure>`).join("")}
    </div></div>` : ""}

    <div class="section"><h2>🧮 ${T("计算器", "Calculator")}</h2><div class="card">
      <div class="calc">
        <div><label>${T("SPA 价格 (RM)", "SPA price (RM)")}</label><input id="c_spa" inputmode="decimal"></div>
        <div><label>Rebate %</label><input id="c_rebate" inputmode="decimal" value="0"></div>
        <div><label>Built-up sf</label><input id="c_bu" inputmode="decimal"></div>
        <div><label>Land sf</label><input id="c_land" inputmode="decimal"></div>
        <div><label>Loan margin %</label><input id="c_margin" inputmode="decimal" value="90"></div>
        <div><label>${T("利率 % p.a.", "Interest % p.a.")}</label><input id="c_rate" inputmode="decimal" value="3.8"></div>
        <div><label>${T("年限", "Years")}</label><input id="c_years" inputmode="decimal" value="25"></div>
      </div>
      <div class="calc-out" id="c_out"></div>
      <p class="small muted" style="margin-bottom:0">${T("Loan 按 SPA 价格计算；实际 margin 与利率以银行批准为准。", "Loan is based on the SPA price; actual margin and rate depend on bank approval.")}</p>
    </div></div>

    <div class="section"><h2>📢 Blasting Template</h2>
      ${blast ? `<div class="blast">${e(blast)}</div>
        <p><button class="btn ok sm" data-copy>${T("复制", "Copy")}</button></p>`
        : `<p class="muted">${T("暂无 blasting template。", "No blasting template yet.")}</p>`}
    </div>

    <div class="section"><h2>🕒 ${T("最新动态", "Latest updates")}</h2>
      ${updates.map(u => `<div class="upd"><div class="small muted">${e(u.created_at.slice(0, 10))}${u.source ? " · " + e(u.source) : ""}</div>
        <div class="md">${md(T(u.text, u.text_en || u.text))}</div></div>`).join("") || `<p class="muted">${T("暂无更新。", "No updates yet.")}</p>`}
    </div>
    ${comps.length ? `<div class="section"><h2>📊 附近成交 / Sub-sale（${comps.length}）</h2><div class="card">${compsTable(comps.slice(0, 15))}
      <p style="margin-bottom:0"><a href="#/compare/${encodeURIComponent(p.slug)}">查看完整对比 →</a></p></div></div>` : ""}
  </div>

  <aside class="side"><div class="card">
    <h2>${T("快速操作", "Quick actions")}</h2>
    ${blast ? `<button class="btn ok" data-copy>${T("复制 Blasting", "Copy blasting")}</button>` : ""}
    ${blast ? `<a class="btn ghost" href="#/blast/${encodeURIComponent(p.slug)}">${T("WhatsApp 群发", "WhatsApp blast")}</a>` : ""}
    <a class="btn ghost" href="#/proposal/${encodeURIComponent(p.slug)}">📄 ${T("客户 Proposal（PDF）", "Customer proposal (PDF)")}</a>
    ${SHOW_COMPARE ? `<a class="btn ghost" href="#/compare/${encodeURIComponent(p.slug)}">📊 周边价格对比</a>` : ""}
    ${geo || p.location_url ? `<a class="btn ghost" href="${e(mapsLink(p))}" target="_blank" rel="noopener">📍 Google Maps</a>` : ""}
    ${p.drive_url ? `<a class="btn ghost" href="${e(p.drive_url)}" target="_blank" rel="noopener">${T("Drive 文件夹", "Drive folder")}</a>` : ""}
    ${isAdmin() ? `<a class="btn" href="#/admin/edit/${encodeURIComponent(p.slug)}">编辑 / 上传照片</a>` : ""}
  </div>
  <div class="card"><h2>📄 ${T(`Sales Kit 与文件（${files.length}）`, `Sales kit & files (${files.length})`)}</h2>
    <div class="dl" style="max-height:420px;overflow-y:auto">
    ${files.map(f => { const url = f.storage_path ? signed[f.storage_path] : f.drive_url;
      return `<a ${url ? `href="${e(url)}" target="_blank" rel="noopener"` : ""}>${e(f.filename)}
        <div class="small muted">${e((f.doc_type || "").replace(/_/g, " "))}${!f.storage_path && f.drive_url ? " · Drive" : ""}</div></a>`; }).join("") || `<p class="muted">${T("暂无文件。", "No files yet.")}</p>`}
    </div></div>
  </aside></div>`);

  document.querySelectorAll("[data-photo]").forEach(el => el.onclick = () => lightbox(photoUrls, +el.dataset.photo));
  document.querySelectorAll("[data-plan]").forEach(el => el.onclick = () => lightbox(plansOf(el.dataset.plan), 0));

  const n = v => parseFloat(String(v).replace(/,/g, "")) || 0;
  const fmt = v => "RM " + Math.round(v).toLocaleString("en-MY");
  const calc = () => {
    const spa = n($("#c_spa").value), reb = n($("#c_rebate").value) / 100, bu = n($("#c_bu").value), land = n($("#c_land").value);
    const loan = spa * n($("#c_margin").value) / 100, r = n($("#c_rate").value) / 1200, months = n($("#c_years").value) * 12;
    const nett = spa * (1 - reb);
    const monthly = r && months ? loan * r / (1 - Math.pow(1 + r, -months)) : 0;
    const stats = [[T("Nett 价格", "Nett price"), fmt(nett)], ["Rebate", fmt(spa - nett)],
      ["RM psf (BU)", bu ? Math.round(nett / bu).toLocaleString() : "–"], ["RM psf (land)", land ? Math.round(nett / land).toLocaleString() : "–"],
      [T("Loan 额", "Loan amount"), fmt(loan)], ["Downpayment", fmt(Math.max(nett - loan, 0))], [T("每月供款", "Monthly instalment"), fmt(monthly)]];
    $("#c_out").innerHTML = spa ? stats.map(s => `<div class="stat"><span class="small muted">${s[0]}</span><b>${s[1]}</b></div>`).join("") : "";
  };
  document.querySelectorAll(".calc input").forEach(i => i.addEventListener("input", calc));
  document.querySelectorAll("[data-unit]").forEach(btn => btn.onclick = () => {
    const u = units.find(x => x.id === +btn.dataset.unit);
    $("#c_spa").value = u.spa_price || u.nett_price || "";
    $("#c_bu").value = u.bu_sf || ""; $("#c_land").value = u.land_sf || "";
    $("#c_rebate").value = u.spa_price && u.nett_price && +u.nett_price < +u.spa_price ? ((1 - u.nett_price / u.spa_price) * 100).toFixed(1) : 0;
    calc(); $("#c_spa").scrollIntoView({ behavior: "smooth", block: "center" });
  });
  document.querySelectorAll("[data-copy]").forEach(btn => btn.onclick = () => navigator.clipboard.writeText(blast).then(() => {
    const was = btn.textContent;
    btn.textContent = T("已复制 ✓", "Copied ✓"); setTimeout(() => btn.textContent = was, 1500);
  }));
}

// Info lines a customer must not see (they would reveal the project, or are agent-only); their sub-bullets go too.
const PRIVATE_LINE = /发展商|Developer|地址|Address|PIC|login|登入|登录|密码|password|价格|Price|可售|Available|Unit \d|Lot \d|\*\*电 \/ 承重|\*\*Power \/ floor|\*\*尺寸|\*\*Size \(W|commission|佣金|bank|银行|Sdn Bhd|CN 分配|CN allocation/i;
// Top-level info items shown in their own proposal sections instead of the highlights.
const USP_ITEM = /^[-*]\s*\*\*(优势|USP|特点|Features)/i, ACCESS_ITEM = /^[-*]\s*\*\*(交通|Access)/i;
function takeItems(text, re) {
  const got = [], rest = [];
  let into = rest;
  for (const line of text.split("\n")) {
    if (/^\s+[-*]/.test(line)) { into.push(into === got ? line.replace(/^\s{2}/, "") : line); continue; }
    into = re.test(line) ? got : rest;
    // the item's own title becomes the section heading, so only its sub-points are kept
    if (into === rest) rest.push(line);
  }
  return [got.join("\n"), rest.join("\n")];
}
function customerSafe(text, p) {
  const out = [];
  let skip = false;
  for (const line of String(text || "").split("\n")) {
    const sub = /^\s+[-*]/.test(line);
    if (!sub) skip = PRIVATE_LINE.test(line) || line.replace(/[-*\s]/g, "").toLowerCase() === p.name.replace(/\s/g, "").toLowerCase();
    if (!skip) out.push(line);
  }
  let s = out.join("\n");
  // Also the developer's brand word, e.g. "Armani" from "Armani Group".
  const brand = String(p.developer || "").replace(/\b(group|sdn\.? bhd\.?|berhad|bhd|development|holdings?|properties|land)\b/gi, "").trim();
  [p.name, p.developer, brand].filter(w => w && w.length > 2).forEach(w => {
    s = s.replace(new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "");
  });
  return s.trim();
}

// A brochure-style proposal for customers: no project name, developer or exact location. Agents can edit the text, then print to PDF.
async function viewProposal(slug) {
  document.body.classList.add("proposal");
  const res = await sb.from("projects").select("*, unit_types(*), files(*)").eq("slug", slug).maybeSingle();
  check(res, "读取 project ");
  const p = res.data;
  if (!p) { render(`<div class="card"><h1>${T("找不到这个 project", "Project not found")}</h1></div>`); return; }
  const units = p.unit_types.sort((a, b) => a.id - b.id).filter(u => u.spa_price || u.nett_price);
  const stored = p.files.filter(f => f.storage_path).sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  const signed = await signUrls(stored.map(f => f.storage_path));
  const photos = stored.filter(f => f.doc_type === PHOTO);
  // Photo caption lives in unit_type; "用途：Office" / "Use: Office" marks a usage reference picture.
  const USE = /^(用途|use)\s*[:：]?\s*/i;
  const usage = photos.filter(f => USE.test(f.unit_type || "")), views = photos.slice(1).filter(f => !usage.includes(f));
  // A layout uploaded with type "Master plan" is the site plan; the rest are per-type floor plans.
  const isMaster = f => /master|总图|site plan/i.test(f.unit_type || "");
  const plans = stored.filter(f => f.doc_type === PLAN && f.unit_type);
  const masters = plans.filter(isMaster), layouts = plans.filter(f => !isMaster(f));
  const selling = name => units.some(u => baseType(u.name) === baseType(name) && !/^0\b/.test(u.available || ""));
  const sum = unitSummary(units), specs = parseSpecs(p.info_md), hasLand = units.some(u => u.land_sf);
  const fig = (f, on) => `<figure class="pp-fig${on ? "" : " off"}"><img src="${e(signed[f.storage_path])}" alt="">
    <figcaption contenteditable>${e(isMaster(f) ? "Master Plan" : f.unit_type)}</figcaption>
    <label class="noprint small"><input type="checkbox" ${on ? "checked" : ""}> ${T("放进 PDF", "Include")}</label></figure>`;
  const shot = f => `<figure class="pp-fig"><img src="${e(signed[f.storage_path])}" alt="">
    <figcaption contenteditable>${e((f.unit_type || "").replace(USE, ""))}</figcaption>
    <label class="noprint small"><input type="checkbox" checked> ${T("放进 PDF", "Include")}</label></figure>`;
  const stat = (label, value) => value ? `<div><span>${label}</span><b contenteditable>${e(value)}</b></div>` : "";
  const today = new Date().toISOString().slice(0, 10);
  const [access, info0] = takeItems(customerSafe(T(p.info_md, p.info_md_en || p.info_md), p), ACCESS_ITEM);
  const [usp, info] = takeItems(info0, USP_ITEM);
  const mapUrl = hasGeo(p) ? `https://www.google.com/maps?q=${p.lat},${p.lng}` : p.location_url;
  const pkg = customerSafe(T(p.package_md, p.package_md_en || p.package_md), p);

  let sec = 0;
  const kick = label => `<div class="pp-k">${String(++sec).padStart(2, "0")} · ${label}</div>`;
  const title = [p.category, p.area].filter(Boolean).join(" @ ") || T("工业项目", "Industrial project");
  const phone = fmtPhone(me.profile.phone), wa = String(me.profile.phone || "").replace(/\D/g, "").replace(/^0/, "60");
  const dateText = T(`${today.slice(0, 4)} 年 ${+today.slice(5, 7)} 月 ${+today.slice(8)} 日`, today);
  const qr = text => { if (!window.qrcode) return ""; const q = qrcode(0, "M"); q.addData(text); q.make(); return `<img class="qr" src="${q.createDataURL(8, 0)}" alt="QR">`; };
  const key = (label, value, id) => value ? `<div><span>${label}</span><b contenteditable ${id ? `id="${id}"` : ""}>${e(value)}</b></div>` : "";

  render(`<div class="pp-bar noprint card">
      <a href="#/p/${encodeURIComponent(p.slug)}">← ${T("回到项目", "Back to project")}</a>
      <span class="small muted">${T("文字可以直接点进去改；不要的图片取消勾选；然后按右边的按钮，选「存成 PDF」。", "Click any text to edit it, untick pictures you don't want, then press the button and choose “Save as PDF”.")}</span>
      <button class="btn ghost sm" id="print">${T("打印", "Print")}</button>
      <button class="btn" id="pdf">📄 ${T("生成 PDF", "Make PDF")}</button></div>
  <div class="pp">
    <section class="pp-page pp-cover">
      ${photos.length ? `<div class="pp-hero"><img src="${e(signed[photos[0].storage_path])}" alt="" id="hero-img">
        <div class="noprint small pp-ctl">${T("照片位置（拉动可以裁掉照片上的字）", "Photo position (drag to crop out text)")}
          <input type="range" id="hero-pos" min="0" max="100" value="50">
          ${photos.length > 1 ? `<button class="btn ghost sm" id="hero-next">${T("换一张", "Next photo")}</button>` : ""}</div></div>` : ""}
      <div class="pp-band">
        <div class="pp-kicker" contenteditable>${T("投资建议书 · Proposal", "Investment proposal")}</div>
        <h1 contenteditable>${e(title)}</h1>
        <div class="pp-loc" contenteditable>${e([p.tenure, p.area].filter(Boolean).join(" · "))}</div>
        <div class="pp-keys">
          ${key(T("Nett 价", "Nett price"), sum.from_price && T(`${rm(sum.from_price)} 起`, `From ${rm(sum.from_price)}`))}
          ${key(T("建筑面积", "Built-up"), sum.bu_range && sum.bu_range + " sf")}
          ${key(T("每月供款 约", "Monthly from"), units.length ? "–" : "", "k_month")}
        </div>
        <div class="pp-by"><div><span>${T("编制人", "Prepared by")}</span><b contenteditable>${e(me.profile.name || "")}</b><span contenteditable>${T("产业顾问", "Property consultant")}</span></div>
          <div class="r"><b class="gold" contenteditable>${e(phone)}</b><span>${e(dateText)}</span></div></div>
      </div>
    </section>

    <section class="pp-page">
      ${kick(T("项目", "Project"))}<h2 contenteditable>${usp ? T("项目优势", "Why this project") : T("项目资料", "Project details")}</h2>
      <div class="pp-stats">
        ${stat(T("地契", "Tenure"), p.tenure)}${stat(T("土地面积", "Land area"), sum.land_range && sum.land_range + " sf")}
        ${stat(T("电力", "Power"), specs.power)}${stat(T("承重", "Floor loading"), loadLabel(specs))}
      </div>
      ${usp ? `<div class="md" contenteditable>${md(usp)}</div><h3>${T("项目资料", "Project details")}</h3>` : ""}
      <div class="md" contenteditable>${md(info) || "<p>–</p>"}</div>
    </section>

    ${views.length ? `<section class="pp-page">${kick(T("外观与设施", "Exterior & facilities"))}<h2 contenteditable>${T("项目外观与设施", "Exterior & facilities")}</h2>
      <div class="pp-figs pp-shots">${views.map(shot).join("")}</div></section>` : ""}
    ${usage.length ? `<section class="pp-page">${kick(T("用途参考", "Usage ideas"))}<h2 contenteditable>${T("适合用途参考", "What the space can be used for")}</h2>
      <p class="muted" contenteditable>${T("同一个单位可以按业务需要规划成不同用途（示意图，仅供参考）。", "One unit can be fitted out for different business needs (artist's impressions, for reference only).")}</p>
      <div class="pp-figs pp-shots">${usage.map(shot).join("")}</div></section>` : ""}

    ${pkg || units.length ? `<section class="pp-page">
      ${kick(T("价格与供款", "Price & instalment"))}<h2 contenteditable>${T("价格、配套与每月供款", "Prices, package & monthly instalment")}</h2>
      ${pkg ? `<div class="pp-card"><h3>🎁 ${T("配套优惠", "Package")}</h3><div class="md" contenteditable>${md(pkg)}</div></div>` : ""}
      ${units.length ? `<div class="noprint pp-loan-in small">
        <label>Loan %<input id="l_m" inputmode="decimal" value="90"></label>
        <label>${T("利率 %", "Interest %")}<input id="l_r" inputmode="decimal" value="3.8"></label>
        <label>${T("年限", "Years")}<input id="l_y" inputmode="decimal" value="25"></label></div>
      <table class="pp-table pp-loan"><thead><tr><th>Type</th>${hasLand ? `<th class="num">Land sf</th>` : ""}<th class="num">BU sf</th><th class="num">SPA</th><th class="num">Nett</th><th class="num">${T("首期", "Downpayment")}</th><th class="num">${T("每月供款", "Monthly")}</th><th>${T("剩余", "Left")}</th></tr></thead>
        <tbody id="l_rows"></tbody></table>
      <p class="small muted" id="l_note"></p>` : ""}</section>` : ""}

    ${mapUrl ? `<section class="pp-page">
      ${kick(T("地点", "Location"))}<h2 contenteditable>${T("位置与交通", "Location & access")}</h2>
      ${access ? `<div class="md" contenteditable>${md(access)}</div>` : ""}
      ${hasGeo(p) && window.L ? `<figure class="pp-fig"><div class="pp-map" id="pp-map"></div>
        <label class="noprint small"><input type="checkbox" checked> ${T("放进 PDF", "Include")}</label></figure>` : ""}
      <div class="pp-card pp-qr">${qr(mapUrl)}<div><b>Google Maps ${T("位置", "location")}</b>
        <a href="${e(mapUrl)}">${e(mapUrl.replace(/^https:\/\/(www\.)?/, ""))}</a>
        <span class="small muted">${T("扫描二维码或点击链接，即可打开地图导航。", "Scan the code or tap the link to open directions.")}</span></div></div></section>` : ""}

    ${masters.length ? `<section class="pp-page">${kick(T("总体规划", "Master plan"))}<h2 contenteditable>${T("总体规划", "Master plan")}</h2>
      <div class="pp-figs">${masters.map(f => fig(f, true)).join("")}</div></section>` : ""}
    ${layouts.length ? `<section class="pp-page">${kick(T("平面图", "Floor plans"))}<h2 contenteditable>${T("平面图", "Floor plans")}</h2>
      <div class="pp-figs pp-plans">${layouts.map(f => fig(f, selling(f.unit_type))).join("")}</div></section>` : ""}

    <div class="pp-contact">
      <div><span>${T("您的产业顾问", "Your property consultant")}</span><b class="nm" contenteditable>${e(me.profile.name || "")}</b>
        <b class="gold" contenteditable>${e(phone)}</b>
        ${wa ? `<span>WhatsApp：<a href="https://wa.me/${wa}">wa.me/${wa}</a></span>` : ""}</div>
      ${wa ? `<div class="pp-qrbox">${qr(`https://wa.me/${wa}`)}</div>` : ""}
    </div>
    <p class="small muted pp-disc" contenteditable>${T(`价格、配套与供款仅供参考，以发展商与银行最新资料为准 · ${dateText}`, `Prices, packages and instalments are for reference only and subject to the developer's and bank's latest terms · ${dateText}`)}</p>
  </div>
  <style>@page { @bottom-left { content: "${title.replace(/["\\]/g, "")}"; font-size: 8pt; color: #23205a; }
    @bottom-right { content: "${`${me.profile.name || ""} · ${phone}`.replace(/["\\]/g, "")}"; font-size: 8pt; color: #666; } }
    @page :first { margin: 0; @bottom-left { content: none; } @bottom-right { content: none; } }</style>`);

  // Wide pictures (e.g. a row of usage cards) take the full row so cropping doesn't cut them.
  document.querySelectorAll(".pp-shots img").forEach(im => {
    const fit = () => im.closest("figure").classList.toggle("wide", im.naturalWidth > 1.9 * im.naturalHeight);
    im.complete ? fit() : im.onload = fit;
  });
  document.querySelectorAll(".pp-fig input").forEach(box => box.onchange = () => box.closest("figure").classList.toggle("off", !box.checked));
  const img = $("#hero-img");
  if (img) {
    let i = 0;
    $("#hero-pos").oninput = ev => { img.style.objectPosition = `50% ${ev.target.value}%`; };
    if ($("#hero-next")) $("#hero-next").onclick = () => { i = (i + 1) % photos.length; img.src = signed[photos[i].storage_path]; };
  }
  const loan = () => {
    const m = +$("#l_m").value || 0, r = (+$("#l_r").value || 0) / 1200, n = (+$("#l_y").value || 0) * 12;
    $("#l_rows").innerHTML = units.map(u => {
      const price = +(u.nett_price || u.spa_price), amt = price * m / 100;
      const monthly = n ? (r ? amt * r / (1 - Math.pow(1 + r, -n)) : amt / n) : 0;
      return `<tr><td>${e(u.name)}</td>${hasLand ? `<td class="num">${num(u.land_sf)}</td>` : ""}<td class="num">${num(u.bu_sf)}</td><td class="num">${rm(u.spa_price)}</td><td class="num"><b>${rm(u.nett_price)}</b></td>
        <td class="num">${rm(price - amt)}</td><td class="num"><b>${rm(monthly)}</b></td><td>${e(u.available)}</td></tr>`;
    }).join("");
    const low = Math.min(...units.map(u => +(u.nett_price || u.spa_price))) * m / 100;
    $("#k_month").textContent = n ? rm(r ? low * r / (1 - Math.pow(1 + r, -n)) : low / n) : "–";
    $("#l_note").textContent = T(`首期与供款按 Nett 价 ${m}% loan、利率 ${+$("#l_r").value}%、${+$("#l_y").value} 年计算，只供参考；实际以银行批准为准。`,
      `Downpayment and instalment based on a ${m}% loan on the nett price, ${+$("#l_r").value}% interest, ${+$("#l_y").value} years. For reference only; subject to bank approval.`);
  };
  if ($("#pp-map")) {
    // Google's embed is an iframe that prints blank, so the proposal uses the same OpenStreetMap tiles as the projects map.
    const map = L.map("pp-map", { zoomControl: false, scrollWheelZoom: false }).setView([p.lat, p.lng], 14);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "&copy; OpenStreetMap" }).addTo(map);
    L.marker([p.lat, p.lng], { icon: pinIcon(true, false) }).addTo(map);
  }
  if ($("#l_rows")) { document.querySelectorAll(".pp-loan-in input").forEach(i => i.oninput = loan); loan(); }
  $("#print").onclick = () => window.print();
  const pdfBtn = $("#pdf"), pdfLabel = pdfBtn.textContent;
  // Editing after the PDF is made means it must be made again.
  $(".pp").addEventListener("input", () => { pdfBtn.file = null; pdfBtn.textContent = pdfLabel; });
  pdfBtn.onclick = async () => {
    // Sharing needs a fresh tap, so on phones the first tap makes the file and the second sends it (e.g. to WhatsApp).
    if (pdfBtn.file) return navigator.share({ files: [pdfBtn.file] }).catch(() => {});
    pdfBtn.disabled = true; pdfBtn.textContent = T("生成中…", "Making PDF…");
    try {
      const file = await makePdf(`${title} - ${me.profile.name || "Proposal"}`, title, `${me.profile.name || ""} · ${phone}`);
      if (navigator.canShare?.({ files: [file] })) { pdfBtn.file = file; pdfBtn.textContent = T("📤 发送 PDF", "📤 Send PDF"); }
      else { const a = document.createElement("a"); a.href = URL.createObjectURL(file); a.download = file.name; a.click(); pdfBtn.textContent = pdfLabel; }
    } catch (err) { flash(T("PDF 生成失败：", "Could not make the PDF: ") + (err.message || err)); pdfBtn.textContent = pdfLabel; }
    pdfBtn.disabled = false;
  };
}

// One-tap PDF of the proposal page. html2pdf (html2canvas + jsPDF, loaded on first use) turns each part into pictures,
// so it looks the same on phones; each section starts a new A4 page and the contact card follows the last one.
async function makePdf(name, footLeft, footRight) {
  if (!window.html2pdf) await new Promise((ok, bad) => {
    const s = document.createElement("script");
    s.src = "https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.10.1/html2pdf.bundle.min.js";
    s.onload = ok; s.onerror = () => bad(new Error("html2pdf")); document.head.append(s);
  });
  const W = 182, H = 267, M = 14;  // A4 content box in mm
  const opt = (w, h) => ({ margin: 0, jsPDF: { unit: "mm", format: [w, h] }, html2canvas: { scale: 2, useCORS: true },
    pagebreak: { mode: "css", avoid: [".pp-fig", ".pp-row", "tr", ".pp-card", ".pp-stats", ".pp-keys", "li", "p"] } });
  document.body.classList.add("pdfmake");
  try {
    // html2pdf renders a copy of one part; the copy sits in a .pp box so the proposal's styles still apply.
    const box = el => {
      const w = document.createElement("div"); w.className = "pp"; w.append(el.cloneNode(true));
      // Photos go in rows of two (wide ones alone) so a row moves to the next page as one piece.
      w.querySelectorAll(".pp-shots").forEach(grid => {
        let row = null;
        [...grid.children].filter(f => !f.classList.contains("off")).forEach(f => {
          if (!row || row.children.length === 2 || f.classList.contains("wide") || row.firstChild.classList.contains("wide")) {
            row = document.createElement("div"); row.className = "pp-row"; grid.append(row);
          }
          row.append(f);
        });
      });
      return w;
    };
    const pdf = await html2pdf().set(opt(210, 297)).from(box($(".pp-cover"))).toPdf().get("pdf");
    let y = H;  // used mm on the current page; H = full
    const put = (canvas, fresh) => {
      const px = canvas.width / W, page = Math.floor(H * px);
      for (let top = 0; top < canvas.height; top += page) {
        const h = Math.min(page, canvas.height - top);
        if (fresh || top > 0 || y + h / px > H) { pdf.addPage("a4"); y = 0; }
        fresh = false;
        const c = document.createElement("canvas"); c.width = canvas.width; c.height = h;
        c.getContext("2d").drawImage(canvas, 0, top, canvas.width, h, 0, 0, canvas.width, h);
        pdf.addImage(c.toDataURL("image/jpeg", .88), "JPEG", M, M + y, W, h / px);
        y += h / px;
      }
    };
    const parts = [...document.querySelectorAll(".pp > .pp-page:not(.pp-cover), .pp > .pp-contact, .pp > .pp-disc")];
    for (const el of parts) put(await html2pdf().set(opt(W, H)).from(box(el)).toCanvas().get("canvas"), el.classList.contains("pp-page"));
    // Running footer drawn as a picture so Chinese titles need no PDF font.
    const f = document.createElement("canvas"), g = f.getContext("2d");
    f.width = 2000; f.height = 44; g.font = "28px system-ui, sans-serif";
    g.fillStyle = "#23205a"; g.fillText(footLeft, 0, 32); g.textAlign = "right"; g.fillStyle = "#666"; g.fillText(footRight, 2000, 32);
    const foot = f.toDataURL("image/png");
    for (let i = 2; i <= pdf.getNumberOfPages(); i++) { pdf.setPage(i); pdf.addImage(foot, "PNG", M, 297 - 11, W, W * 44 / 2000); }
    return new File([pdf.output("blob")], `${name}.pdf`.replace(/[\\/:*?"<>|]/g, ""), { type: "application/pdf" });
  } finally { document.body.classList.remove("pdfmake"); }
}

function compsTable(comps) {
  return `<div class="table-scroll"><table>
    <tr><th>名称</th><th>类型</th><th>Tenure</th><th class="num">Land sf</th><th class="num">BU sf</th><th class="num">价格</th><th class="num">psf BU</th><th class="num">psf land</th><th>日期</th><th>来源</th></tr>
    ${comps.map(c => `<tr><td>${e(c.name)}<div class="small muted">${e(c.area)}</div></td><td>${e(c.property_type)}</td><td>${e(c.tenure)}</td>
      <td class="num">${num(c.land_sf)}</td><td class="num">${num(c.bu_sf)}</td><td class="num">${rm(c.price)}</td>
      <td class="num">${num(psf(c.price, c.bu_sf))}</td><td class="num">${num(psf(c.price, c.land_sf))}</td>
      <td>${e(c.txn_date)}</td><td>${e(c.source)}</td></tr>`).join("")}
  </table></div>`;
}

async function viewCompare(slug) {
  const { data: all } = await sb.from("projects").select("slug, name, area").order("name");
  let p = null, comps = [], points = [];
  if (slug) {
    const res = await sb.from("projects").select("*, unit_types(*)").eq("slug", slug).maybeSingle();
    p = res.data;
  }
  if (p) {
    comps = await nearbyComparables(p.area);
    points = p.unit_types.map(u => { const price = u.nett_price || u.spa_price;
      return { label: `${p.name} – ${u.name}`, kind: "project", bu_psf: psf(price, u.bu_sf), land_psf: psf(price, u.land_sf) }; })
      .concat(comps.map(c => ({ label: `${c.name} (${c.source || "?"} ${c.txn_date || ""})`, kind: "comp",
        bu_psf: psf(c.price, c.bu_sf), land_psf: psf(c.price, c.land_sf) })));
  }
  render(`<h1>周边价格对比</h1>
    <p class="muted">选一个 project，系统会列出同地区的成交 / sub-sale 记录，按 RM psf 对比。</p>
    <div class="filters">
      <select id="pick" style="flex:3 1 300px"><option value="">— 选择 project —</option>
        ${(all || []).map(x => `<option value="${e(x.slug)}" ${p && x.slug === p.slug ? "selected" : ""}>${e(x.name)}${x.area ? ` (${e(x.area)})` : ""}</option>`).join("")}</select>
      <select id="basis" style="flex:1 1 160px"><option value="bu_psf">按 Built-up psf</option><option value="land_psf">按 Land psf</option></select>
    </div>
    ${p ? `<div class="card"><h2>${e(p.name)} vs 附近（${e(p.area)}）</h2>
      ${points.length ? `<div id="chart"></div><div class="stat" id="summary" style="margin-top:14px"></div>`
        : `<p class="muted">这个 project 还没有价格，附近也还没有成交记录。${isAdmin() ? `去 <a href="#/admin/comparables">成交记录</a> 导入 Brickz / LPPEH / CH 资料。` : ""}</p>`}
    </div>${comps.length ? `<div class="card"><h2>成交明细</h2>${compsTable(comps)}</div>` : ""}` : ""}`);
  $("#pick").onchange = ev => { location.hash = "#/compare/" + encodeURIComponent(ev.target.value); };
  const draw = () => {
    const el = $("#chart");
    if (!el) return;
    const key = $("#basis").value;
    const rows = points.filter(x => x[key]).sort((a, b) => b[key] - a[key]);
    const max = Math.max(...rows.map(r => r[key]), 1);
    el.innerHTML = rows.length ? rows.map(r => `<div class="bar-row"><span>${e(r.label)}</span>
      <div class="bar ${r.kind}" style="width:${(r[key] / max * 100).toFixed(1)}%"></div>
      <b style="text-align:right">${Math.round(r[key]).toLocaleString()}</b></div>`).join("") : `<p class="muted">没有足够的面积资料来计算这个 psf。</p>`;
    const avg = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0;
    const proj = rows.filter(r => r.kind === "project").map(r => r[key]);
    const comp = rows.filter(r => r.kind === "comp").map(r => r[key]);
    const s = $("#summary");
    if (proj.length && comp.length) {
      const diff = (avg(proj) / avg(comp) - 1) * 100;
      s.style.display = "";
      s.innerHTML = `新 project 平均 <b style="display:inline">RM ${Math.round(avg(proj))} psf</b>，附近成交平均 <b style="display:inline">RM ${Math.round(avg(comp))} psf</b>（${comp.length} 条）：新 project ${diff >= 0 ? "贵" : "便宜"} ${Math.abs(diff).toFixed(1)}%。`;
    } else s.style.display = "none";
  };
  $("#basis").onchange = draw;
  draw();
}

// ---------- admin: upload & review ----------
const UPLOAD_STATUS = { inbox: "等 Claude 整理", review: "等你审批", done: "完成", error: "出错" };

async function viewUpload() {
  const [up, ch] = await Promise.all([
    sb.from("uploads").select("*").order("id", { ascending: false }).limit(100),
    sb.from("changes").select("upload_id").eq("status", "pending"),
  ]);
  check(up, "读取上传 ");
  const pendingCount = {};
  (ch.data || []).forEach(c => { pendingCount[c.upload_id] = (pendingCount[c.upload_id] || 0) + 1; });
  render(`<h1>上传资料，让 AI 整理</h1>
    <p class="muted">可以一次上传多个文件：PDF sales kit / price list / availability、截图、Excel，或者 WhatsApp「Export Chat」的 .zip（每个最多 50 MB）。也可以贴发展商给的 Google Drive / Google Sheet 链接。</p>
    <div class="flash">上传之后，在 Mac 的 Claude app 里说<b>「整理资料」</b>。Claude 整理好之后，文件会变成「等你审批」。</div>
    <div class="card"><form id="f">
      <label>文件（PDF、PNG/JPG、XLSX、ZIP、TXT）</label>
      <input type="file" name="files" multiple accept="${ALLOWED.join(",")}">
      <label>或者贴链接（Google Drive 文件夹 / 文件、Google Sheet、发展商网页；一行一个）</label>
      <textarea name="links" rows="3" style="min-height:0" placeholder="https://drive.google.com/drive/folders/..."></textarea>
      <label>给 AI 的备注（可选）</label>
      <input name="note" placeholder="例如：这是 Tenda Phase 2 最新 price list，8 Oct 2026">
      <p><button class="btn" type="submit">上传</button> <span id="prog" class="small muted"></span></p>
    </form></div>
    <h2>最近上传</h2>
    <div class="card table-scroll"><table>
      <tr><th>文件</th><th>上传时间</th><th>状态</th><th></th></tr>
      ${up.data.map(u => `<tr>
        <td>${u.link_url ? `🔗 <a href="${e(u.link_url)}" target="_blank" rel="noopener">${e(u.filename)}</a>` : e(u.filename)}${u.note ? `<div class="small muted">${e(u.note)}</div>` : ""}${u.error ? `<div class="small" style="color:var(--bad)">${e(u.error)}</div>` : ""}</td>
        <td class="small">${e(new Date(u.created_at).toLocaleString("en-MY"))}</td>
        <td><span class="badge ${e(u.status)}">${e(UPLOAD_STATUS[u.status] || u.status)}</span>
          ${pendingCount[u.id] ? `<span class="small muted">${pendingCount[u.id]} 项待批</span>` : ""}</td>
        <td>${["review", "done"].includes(u.status) ? `<a class="btn sm" href="#/admin/review/${u.id}">${u.status === "review" ? "审批" : "查看"}</a>` : ""}</td>
      </tr>`).join("") || `<tr><td colspan="4" class="muted">还没有上传。</td></tr>`}
    </table></div>`);
  $("#f").onsubmit = async ev => {
    ev.preventDefault();
    const btn = ev.target.querySelector("button");
    const note = ev.target.note.value.trim();
    const files = [...ev.target.files.files];
    const links = ev.target.links.value.split(/\s+/).map(s => s.trim()).filter(Boolean);
    const bad = links.filter(l => !/^https?:\/\//i.test(l));
    if (bad.length) { flash(`这些不是网址：${bad.join("、")}`, true); return; }
    if (!files.length && !links.length) { flash("请选择文件或贴上链接。", true); return; }
    btn.disabled = true;
    let done = 0;
    for (const link of links) {
      const host = link.replace(/^https?:\/\//i, "").split("/")[0];
      const label = /docs\.google\.com\/spreadsheets/.test(link) ? "Google Sheet 链接"
        : /drive\.google\.com\/drive\/(u\/\d+\/)?folders/.test(link) ? "Google Drive 文件夹链接"
        : /drive\.google\.com|docs\.google\.com/.test(link) ? "Google Drive 文件链接" : `${host} 链接`;
      check(await sb.from("uploads").insert({ filename: label, link_url: link, storage_path: "", note, status: "inbox" }), "记录链接 ");
      done++;
    }
    for (const file of files) {
      if (!ALLOWED.includes(ext(file.name))) { flash(`${file.name}：不支持这个格式。`, true); continue; }
      $("#prog").textContent = `上传中 ${done + 1}/${files.length}：${file.name}`;
      const path = `uploads/${uuid()}${ext(file.name)}`;
      const s = await sb.storage.from("docs").upload(path, file);
      if (s.error) { flash(`${file.name} 上传失败：${s.error.message}`, true); continue; }
      check(await sb.from("uploads").insert({ filename: file.name, storage_path: path, note, status: "inbox" }), "记录上传 ");
      done++;
    }
    btn.disabled = false;
    if (done) { await viewUpload(); flash(`已加入 ${done} 项。在 Claude 里说「整理资料」，整理好之后会出现在下面等你审批。`); }
  };
}

const FIELD_LABEL = { new_project: "新增 project", area: "地区", developer: "发展商", tenure: "地契", category: "类型", status: "状态",
  location_url: "地图链接", info_md: "基本资料", package_md: "Package", info_md_en: "基本资料（英文）", package_md_en: "Package（英文）", blast_template: "Blasting template",
  unit_types: "Unit 类型与价格", update: "动态记录", file: "附上文件" };

function unitsTable(units) {
  if (!units || !units.length) return `<span class="muted">（没有）</span>`;
  return `<table><tr><th>Type</th><th class="num">Land</th><th class="num">BU</th><th class="num">SPA</th><th class="num">Nett</th><th>Available</th></tr>
    ${units.map(u => `<tr><td>${e(u.name)}${u.notes ? `<div class="small muted">${e(u.notes)}</div>` : ""}</td>
      <td class="num">${num(u.land_sf)}</td><td class="num">${num(u.bu_sf)}</td><td class="num">${rm(u.spa_price)}</td>
      <td class="num">${rm(u.nett_price)}</td><td>${e(u.available)}</td></tr>`).join("")}</table>`;
}

async function applyChange(ch, upload) {
  const now = new Date().toISOString();
  if (ch.field === "new_project") {
    const ins = await sb.from("projects").insert({ slug: await uniqueSlug(ch.new_value), name: ch.new_value }).select("id").single();
    check(ins, "新增 project ");
    check(await sb.from("changes").update({ project_id: ins.data.id })
      .eq("upload_id", ch.upload_id).eq("project_name", ch.project_name).is("project_id", null), "更新审批项目 ");
    return;
  }
  if (!ch.project_id) {
    // The new project may have been approved from another upload; link to it by name.
    const { data: found } = await sb.from("projects").select("id").eq("name", ch.project_name).maybeSingle();
    if (!found) throw new Error("请先批准「新增 project」。");
    ch.project_id = found.id;
    check(await sb.from("changes").update({ project_id: found.id }).eq("id", ch.id), "更新审批项目 ");
  }
  if (PROJECT_FIELDS.includes(ch.field)) {
    const geo = ch.field === "location_url" && parseLatLng(ch.new_value);
    const stale = EN_OF[ch.field] ? { [EN_OF[ch.field]]: "" } : {};
    check(await sb.from("projects").update({ ...stale, [ch.field]: ch.new_value, ...(geo ? { ...geo, geo_approx: false } : {}), updated_at: now })
      .eq("id", ch.project_id), "更新资料 ");
  } else if (ch.field === "unit_types") {
    const units = JSON.parse(ch.new_value).map(u => ({ project_id: ch.project_id, name: u.name, land_sf: u.land_sf ?? null,
      bu_sf: u.bu_sf ?? null, spa_price: u.spa_price ?? null, nett_price: u.nett_price ?? null, available: u.available || "", notes: u.notes || "" }));
    check(await sb.from("unit_types").delete().eq("project_id", ch.project_id), "删除旧价格 ");
    if (units.length) check(await sb.from("unit_types").insert(units), "写入新价格 ");
    check(await sb.from("projects").update({ updated_at: now }).eq("id", ch.project_id), "更新日期 ");
  } else if (ch.field === "update") {
    const u = splitUpdate(ch.new_value);
    check(await sb.from("updates").insert({ project_id: ch.project_id, text: u.zh, text_en: u.en, source: upload.filename }), "写入动态 ");
  } else if (ch.field === "file") {
    const meta = JSON.parse(ch.new_value);
    const dest = `files/${uuid()}${ext(upload.storage_path)}`;
    const cp = await sb.storage.from("docs").copy(upload.storage_path, dest);
    if (cp.error) throw new Error("复制文件失败：" + cp.error.message);
    check(await sb.from("files").insert({ project_id: ch.project_id, filename: meta.filename, doc_type: meta.doc_type || "other", storage_path: dest }), "附上文件 ");
  }
}

async function viewReview(id) {
  const [u, c] = await Promise.all([
    sb.from("uploads").select("*").eq("id", id).single(),
    sb.from("changes").select("*").eq("upload_id", id).order("id"),
  ]);
  check(u, "读取上传 ");
  const upload = u.data;
  const order = ch => (ch.field === "new_project" ? 0 : 1);
  const changes = (c.data || []).sort((a, b) => a.project_name.localeCompare(b.project_name) || order(a) - order(b) || a.id - b.id);
  const pending = changes.filter(x => x.status === "pending");
  const summary = upload.ai_result?.summary || "";
  render(`<p class="small"><a href="#/admin/upload">← 上传列表</a></p>
    <h1>${e(upload.filename)}</h1>${upload.link_url ? `<p>🔗 <a href="${e(upload.link_url)}" target="_blank" rel="noopener">${e(upload.link_url)}</a></p>` : ""}${summary ? `<p>${e(summary)}</p>` : ""}
    ${pending.length ? `<p><button class="btn ok" id="all-ok">全部批准（${pending.length}）</button> <button class="btn bad" id="all-no">全部拒绝</button></p>`
      : (!changes.length ? `<p class="muted">没有找到新的 project 资料。</p>` : "")}
    ${changes.map(ch => {
      let body;
      if (ch.field === "unit_types") body = `<div class="diff"><div class="old table-scroll"><div class="small muted">现在</div>${unitsTable(JSON.parse(ch.old_value || "[]"))}</div>
          <div class="new table-scroll"><div class="small muted">AI 建议</div>${unitsTable(JSON.parse(ch.new_value || "[]"))}</div></div>`;
      else if (ch.field === "new_project") body = `<p>AI 认为这是一个新的 project：<b>${e(ch.new_value)}</b>。批准后会建立新的 project 页面。如果其实是现有的 project，请拒绝，然后告诉 Claude 正确的名字。</p>`;
      else if (ch.field === "update") { const u = splitUpdate(ch.new_value);
        body = `<div class="diff"><div class="new md" style="grid-column:1/-1">${md(u.zh)}${u.en ? `<hr><div class="small muted">English</div>${md(u.en)}` : ""}</div></div>`; }
      else if (ch.field === "file") { const m = JSON.parse(ch.new_value); body = `<p>把 <b>${e(m.filename)}</b> 加到文件下载（${e(m.doc_type)}）。</p>`; }
      else body = `<div class="diff"><div class="old"><div class="small muted">现在</div>${md(ch.old_value) || `<span class="muted">（空）</span>`}</div>
          <div class="new"><div class="small muted">AI 建议${ch.status === "pending" ? "（可以直接修改）" : ""}</div>
          ${ch.status === "pending" ? `<textarea data-edit="${ch.id}" rows="${Math.min((ch.new_value.match(/\n/g) || []).length + 2, 14)}">${e(ch.new_value)}</textarea>` : md(ch.new_value)}</div></div>`;
      return `<div class="card" style="${ch.status !== "pending" ? "opacity:.6" : ""}">
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:10px">
          <b>${e(ch.project_name)}</b><span class="badge">${e(FIELD_LABEL[ch.field] || ch.field)}</span>
          ${ch.status !== "pending" ? `<span class="badge ${ch.status}">${ch.status === "approved" ? "已批准" : "已拒绝"}</span>` : ""}
        </div>${body}
        ${ch.status === "pending" ? `<p style="margin-bottom:0"><button class="btn ok sm" data-ok="${ch.id}">批准</button> <button class="btn bad sm" data-no="${ch.id}">拒绝</button></p>` : ""}
      </div>`;
    }).join("")}`);

  const decide = async (ids, approve) => {
    document.querySelectorAll("button").forEach(b => b.disabled = true);
    const errors = [];
    for (const cid of ids) {
      const { data: ch } = await sb.from("changes").select("*").eq("id", cid).single();
      try {
        if (approve) {
          const edited = ids.length === 1 && $(`[data-edit="${cid}"]`);
          if (edited && edited.value !== ch.new_value) {
            ch.new_value = edited.value;
            check(await sb.from("changes").update({ new_value: edited.value }).eq("id", cid));
          }
          await applyChange(ch, upload);
        }
        check(await sb.from("changes").update({ status: approve ? "approved" : "rejected" }).eq("id", cid));
      } catch (err) { errors.push(`${ch.project_name} / ${FIELD_LABEL[ch.field] || ch.field}：${err.message}`); }
    }
    const { count } = await sb.from("changes").select("id", { count: "exact", head: true }).eq("upload_id", id).eq("status", "pending");
    if (!count) await sb.from("uploads").update({ status: "done" }).eq("id", id);
    await viewReview(id);
    if (errors.length) flash(errors.join("；"));
  };
  const ordered = pending.slice().sort((a, b) => order(a) - order(b)).map(x => x.id);
  if ($("#all-ok")) $("#all-ok").onclick = () => decide(ordered, true);
  if ($("#all-no")) $("#all-no").onclick = () => decide(ordered, false);
  document.querySelectorAll("[data-ok]").forEach(b => b.onclick = () => decide([+b.dataset.ok], true));
  document.querySelectorAll("[data-no]").forEach(b => b.onclick = () => decide([+b.dataset.no], false));
}

// ---------- WhatsApp blasting (Aden, 2/1/2027) ----------
// Every agent runs Sapa on their own computer, so WhatsApp, customers and records never mix; this page only shows it.
// Source: Desktop/Claude Code/smart-blast. installer/build.sh makes the files/sapa.zip that agents install.
const SAPA = "http://localhost:4646/";
async function viewBlast(slug) {
  let src = SAPA;
  if (slug) {
    const res = await sb.from("projects").select("*").eq("slug", slug).single();
    check(res, "读取 project ");
    src += "#new=" + encodeURIComponent(JSON.stringify({ name: res.data.name, text: composeBlast(res.data) }));
  }
  const up = await fetch(SAPA, { mode: "no-cors", cache: "no-store" }).then(() => true, () => false);
  if (!/^#\/blast/.test(location.hash)) return;
  const title = T("WhatsApp 群发", "WhatsApp blast"), newTab = `<a href="${e(src)}" target="_blank" rel="noopener">${T("在新窗口打开", "Open in a new window")}</a>`;
  if (up) {
    render(`<p class="small muted">${T("你的 WhatsApp、客户名单和记录只存在这台电脑，别的 agent 看不到。", "Your WhatsApp, customer list and records stay on this computer. Other agents cannot see them.")} ${newTab}</p>
      <iframe title="${title}" src="${e(src)}" allow="local-network-access; loopback-network" style="display:block;width:100%;height:calc(100vh - 150px);min-height:600px;border:1px solid var(--line);border-radius:var(--radius);background:#fff"></iframe>`);
    return;
  }
  if (/Android|iPhone|iPad/i.test(navigator.userAgent)) {
    render(`<div class="card"><h1>${title}</h1><p>${T("群发要用电脑。请在你自己的 Mac 或 Windows 电脑打开这一页。", "Blasting needs a computer. Open this page on your own Mac or Windows PC.")}</p></div>`);
    return;
  }
  const zip = (await signUrls(["files/sapa.zip"]))["files/sapa.zip"];
  if (!/^#\/blast/.test(location.hash)) return;
  const win = /Windows/i.test(navigator.userAgent);
  const cmd = !zip ? "" : win
    ? `$ProgressPreference='SilentlyContinue'; iwr "${zip}" -OutFile "$env:TEMP\\sapa.zip" -UseBasicParsing; mkdir "$HOME\\Sapa" -Force | Out-Null; tar.exe -xf "$env:TEMP\\sapa.zip" -C "$HOME\\Sapa"; powershell -ExecutionPolicy Bypass -File "$HOME\\Sapa\\install.ps1"`
    : `curl -fsSL "${zip}" -o /tmp/sapa.zip && mkdir -p ~/Sapa && unzip -oq /tmp/sapa.zip -d ~/Sapa && bash ~/Sapa/install.sh`;
  const app = win ? "PowerShell" : "Terminal", icon = win ? "Start Sapa" : "启动 Sapa";
  render(`<div class="card"><h1>${title}</h1>
    <p>${T("每个 agent 用自己的电脑、自己的 WhatsApp 和自己的客户名单，不会掺在一起。", "Each agent uses their own computer, WhatsApp and customer list. Nothing is shared.")}</p>
    <h2>${T("装过了", "Already installed")}</h2>
    <p>${T(`双击桌面上的「${icon}」，再按下面的按钮。`, `Double-click “${icon}” on your Desktop, then press the button below.`)}</p>
    <p><button class="btn" id="again">${T("再试一次", "Try again")}</button></p>
    <h2>${T("第一次用：安装（只做一次）", "First time: install (once only)")}</h2>
    ${cmd ? `<ol><li>${T("按「复制安装指令」。", "Press “Copy install command”.")} <button class="btn ok sm" id="cmd">${T("复制安装指令", "Copy install command")}</button></li>
      <li>${win ? T("按键盘的 Windows 键，打 PowerShell，按 Enter。", "Press the Windows key, type PowerShell, press Enter.") : T("按 ⌘ + 空格，打 Terminal，按 Enter。", "Press ⌘ + Space, type Terminal, press Enter.")}</li>
      <li>${T(`在 ${app} 里贴上，按 Enter，等几分钟。`, `Paste it into ${app}, press Enter and wait a few minutes.`)}</li>
      <li>${T("Sapa 打开后，到「WhatsApp」那一页，用手机扫 QR。", "When Sapa opens, go to its WhatsApp tab and scan the QR with your phone.")}</li></ol>`
      : `<p>${T("安装文件暂时拿不到，请联系管理员。", "The installer is not available right now. Please contact the admin.")}</p>`}
    <p class="small muted">${T("用 Chrome。如果 Chrome 问可不可以连接这台电脑上的程序，按「允许」。发送时电脑要开着，不要关掉 Sapa 的窗口。不要跟别人共用同一台电脑。", "Use Chrome, and press Allow if it asks to connect to apps on this computer. Keep the computer on and the Sapa window open while sending. Do not share one computer with another agent.")}</p>
    <p class="small muted">${T("Sapa 不是 WhatsApp 官方的连接方式，号码有被限制或封号的风险。只发给愿意收到你讯息的客户。", "Sapa is not an official WhatsApp connection, so a number can be restricted or banned. Message only customers who agreed to hear from you.")} ${newTab}</p></div>`);
  $("#again").onclick = route;
  if (cmd) $("#cmd").onclick = ev => navigator.clipboard.writeText(cmd).then(() => { ev.target.textContent = T("已复制 ✓", "Copied ✓"); });
}

// ---------- admin: users ----------
async function viewUsers() {
  const res = await sb.from("profiles").select("*").order("created_at", { ascending: false });
  check(res, "读取 agents ");
  const users = res.data.sort((a, b) => (a.status === "pending" ? 0 : 1) - (b.status === "pending" ? 0 : 1));
  render(`<h1>Agents</h1><p class="muted">新申请的 agent 会排在最上面。批准之后他们才能看到 project 资料。</p>
    <div class="card table-scroll"><table>
      <tr><th>名字</th><th>Email / 电话</th><th>申请日期</th><th>状态</th><th>角色</th><th></th></tr>
      ${users.map(u => `<tr><td><b>${e(u.name)}</b></td><td>${e(u.email)}<div class="small muted">${e(u.phone)}</div></td>
        <td class="small">${e(u.created_at.slice(0, 10))}</td><td><span class="badge ${e(u.status)}">${e(u.status)}</span></td><td>${e(u.role)}</td>
        <td style="white-space:nowrap">${u.id === me.user.id ? `<span class="small muted">（你）</span>` : `
          ${u.status !== "approved" ? `<button class="btn ok sm" data-id="${u.id}" data-set="status:approved">批准</button>` : ""}
          ${u.status !== "rejected" ? `<button class="btn bad sm" data-id="${u.id}" data-set="status:rejected">${u.status === "approved" ? "停用" : "拒绝"}</button>` : ""}
          ${u.role === "agent" && u.status === "approved" ? `<button class="btn ghost sm" data-id="${u.id}" data-set="role:admin">设为管理员</button>` : ""}
          ${u.role === "admin" ? `<button class="btn ghost sm" data-id="${u.id}" data-set="role:agent">取消管理员</button>` : ""}`}
        </td></tr>`).join("")}
    </table></div>`);
  document.querySelectorAll("[data-set]").forEach(b => b.onclick = async () => {
    const [k, v] = b.dataset.set.split(":");
    if (k === "role" && v === "admin" && !confirm("设为管理员后，他可以修改所有资料和批准 agent。确定？")) return;
    check(await sb.from("profiles").update({ [k]: v }).eq("id", b.dataset.id), "更新 ");
    await viewUsers();
  });
}

// ---------- admin: comparables ----------
const COMP_COLS = ["area", "name", "property_type", "tenure", "land_sf", "bu_sf", "price", "txn_date", "source", "notes"];
const NUM_COLS = ["land_sf", "bu_sf", "price"];

function parseCSV(text) {
  const rows = [];
  let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim()));
}

function compRow(get) {
  const r = {};
  COMP_COLS.forEach(c => { const v = String(get(c) ?? "").trim(); r[c] = NUM_COLS.includes(c) ? toFloat(v) : v; });
  return r;
}

async function viewComparables() {
  const res = await sb.from("comparables").select("*").order("area").order("txn_date", { ascending: false });
  check(res, "读取成交记录 ");
  render(`<h1>周边成交 / Sub-sale 记录</h1>
    <p class="muted">这些记录会出现在每个 project 的「附近成交」和价格对比页。系统用「地区」来配对，所以地区名字请和 project 的写法一致（例如 Kapar、Setia Alam、Jenjarom）。</p>
    <div class="two">
      <div class="card"><h2>导入 CSV</h2>
        <p class="small muted">从 Brickz / LPPEH / CH 整理成 Excel，另存为 CSV。第一行要有这些栏位：<br><code>${COMP_COLS.join(", ")}</code></p>
        <input type="file" id="csv" accept=".csv"><p><button class="btn" id="import">导入</button></p></div>
      <div class="card"><h2>手动加一条</h2><form id="f"><div class="calc">
        <div><label>地区 *</label><input name="area" required></div><div><label>名称 *</label><input name="name" required></div>
        <div><label>类型</label><input name="property_type" placeholder="1.5s Semi-D Factory"></div><div><label>Tenure</label><input name="tenure"></div>
        <div><label>Land sf</label><input name="land_sf"></div><div><label>BU sf</label><input name="bu_sf"></div>
        <div><label>价格</label><input name="price" placeholder="3.2mil"></div><div><label>日期</label><input name="txn_date" placeholder="2026-08"></div>
        <div><label>来源</label><select name="source"><option>Brickz</option><option>LPPEH</option><option>CH</option><option>Subsale listing</option></select></div>
      </div><label>备注</label><input name="notes"><p><button class="btn" type="submit">加入</button></p></form></div>
    </div>
    <div class="card table-scroll"><table>
      <tr><th>地区</th><th>名称</th><th>类型</th><th class="num">Land</th><th class="num">BU</th><th class="num">价格</th><th class="num">psf BU</th><th>日期</th><th>来源</th><th></th></tr>
      ${res.data.map(c => `<tr><td>${e(c.area)}</td><td>${e(c.name)}</td><td>${e(c.property_type)}</td>
        <td class="num">${num(c.land_sf)}</td><td class="num">${num(c.bu_sf)}</td><td class="num">${rm(c.price)}</td>
        <td class="num">${num(psf(c.price, c.bu_sf))}</td><td>${e(c.txn_date)}</td><td>${e(c.source)}</td>
        <td><button class="btn bad sm" data-del="${c.id}">删除</button></td></tr>`).join("") || `<tr><td colspan="10" class="muted">还没有记录。</td></tr>`}
    </table></div>`);
  $("#f").onsubmit = async ev => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    check(await sb.from("comparables").insert(compRow(c => f.get(c))), "加入 ");
    await viewComparables();
  };
  $("#import").onclick = async () => {
    const file = $("#csv").files[0];
    if (!file) return;
    const rows = parseCSV((await file.text()).replace(/^﻿/, ""));
    const head = rows.shift().map(h => h.trim().toLowerCase());
    const records = rows.map(r => compRow(c => r[head.indexOf(c)])).filter(r => r.area && r.name);
    if (records.length) check(await sb.from("comparables").insert(records), "导入 ");
    await viewComparables();
    flash(`已导入 ${records.length} 条成交记录。`);
  };
  document.querySelectorAll("[data-del]").forEach(b => b.onclick = async () => {
    check(await sb.from("comparables").delete().eq("id", b.dataset.del), "删除 ");
    await viewComparables();
  });
}

// ---------- admin: edit project ----------
async function viewEdit(slug) {
  let p = null, units = [], files = [];
  if (slug) {
    const res = await sb.from("projects").select("*, unit_types(*), files(*)").eq("slug", slug).maybeSingle();
    check(res, "读取 project ");
    p = res.data;
    if (!p) { render(`<div class="card"><h1>找不到这个 project</h1></div>`); return; }
    units = p.unit_types.sort((a, b) => a.id - b.id);
    files = p.files.sort((a, b) => a.filename.localeCompare(b.filename));
  }
  const photos = files.filter(f => f.doc_type === PHOTO && f.storage_path).sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  const plans = files.filter(f => f.doc_type === PLAN && f.storage_path && f.unit_type).sort((a, b) => a.unit_type.localeCompare(b.unit_type) || a.sort_order - b.sort_order);
  files = files.filter(f => !photos.includes(f) && !plans.includes(f));
  const photoUrls = await signUrls(photos.concat(plans).map(f => f.storage_path));
  const typeNames = [...new Set(units.map(u => u.name.replace(/[（(].*$/, "").trim()))];
  const v = k => e(p ? p[k] ?? "" : "");
  const n = x => x == null ? "" : Math.round(+x);
  render(`<p class="small"><a href="${p ? "#/p/" + encodeURIComponent(p.slug) : "#/projects"}">← 返回</a></p>
    <h1>${p ? "编辑：" + e(p.name) : "新增 project"}</h1>
    <form id="f"><div class="card"><div class="two">
      <div><label>名字</label><input name="name" value="${v("name")}" required></div>
      <div><label>地区</label><input name="area" value="${v("area")}"></div>
      <div><label>发展商</label><input name="developer" value="${v("developer")}"></div>
      <div><label>类型</label><input name="category" value="${v("category")}" placeholder="Semi-D Factory / Link Factory / Industrial Land"></div>
      <div><label>地契</label><input name="tenure" value="${v("tenure")}" placeholder="Freehold / 99-year Leasehold"></div>
      <div><label>状态</label><select name="status">${Object.entries(STATUS_LABEL).map(([k, l]) => `<option value="${k}" ${p && p.status === k ? "selected" : ""}>${l}</option>`).join("")}</select></div>
      <div><label>Google Maps 链接（按「分享」→「复制链接」贴上来；地图标记会跟着这个链接）</label><input name="location_url" value="${v("location_url")}" placeholder="https://www.google.com/maps/place/… 或 3.0412, 101.4523">
        <div class="small muted" style="margin-top:4px">手机或电脑的 Google Maps 都可以：找到地点 → 分享 → 复制链接，例如 https://maps.app.goo.gl/…；也可以直接贴坐标。${p && hasGeo(p) ? `现在：${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}${p.geo_approx ? "（大约位置）" : ""}` : ""}</div></div>
      <div><label>Google Drive 文件夹</label><input name="drive_url" value="${v("drive_url")}"></div>
    </div>
    <label>地点与基本资料（Markdown，每行 "- " 开头）</label><textarea name="info_md" rows="10">${v("info_md")}</textarea>
    <label>Package（rebate、booking、promotion）</label><textarea name="package_md" rows="6">${v("package_md")}</textarea>
    <label>基本资料 — 英文版（agent 切换到 EN 时显示；留空就显示中文。改了中文、没改英文的话，英文会自动清空，避免旧资料）</label><textarea name="info_md_en" rows="8">${v("info_md_en")}</textarea>
    <label>Package — 英文版</label><textarea name="package_md_en" rows="5">${v("package_md_en")}</textarea>
    <label>Blasting template（不用写 Location Map 和名字电话，复制时会自动加上发送者自己的名字电话）</label><textarea name="blast_template" rows="14">${v("blast_template")}</textarea></div>
    <div class="card table-scroll"><h2>Unit 类型与价格</h2>
      <p class="small muted">价格可以写 2.41mil、2410000 或 2,410,000。名字留空的行会被删除。</p>
      <table id="units"><tr><th>Type</th><th>Land sf</th><th>BU sf</th><th>SPA</th><th>Nett</th><th>Available</th><th>备注</th></tr>
      ${units.concat([null, null, null]).map(u => `<tr>
        <td><input data-u="name" value="${e(u?.name)}"></td><td><input data-u="land_sf" value="${u ? n(u.land_sf) : ""}"></td>
        <td><input data-u="bu_sf" value="${u ? n(u.bu_sf) : ""}"></td><td><input data-u="spa_price" value="${u ? n(u.spa_price) : ""}"></td>
        <td><input data-u="nett_price" value="${u ? n(u.nett_price) : ""}"></td><td><input data-u="available" value="${e(u?.available)}"></td>
        <td><input data-u="notes" value="${e(u?.notes)}"></td></tr>`).join("")}</table>
      <p><button type="button" class="btn ghost sm" id="addrow">+ 多一行</button></p></div>
    <div class="card"><h2>照片</h2>
      <p class="small muted">第一张是封面，会显示在 project 列表和地图上。照片会自动压缩。</p>
      ${photos.length ? `<div class="photos-edit">${photos.map((f, i) => `<figure><img src="${e(photoUrls[f.storage_path] || "")}" alt="">
        <figcaption><label style="display:inline;margin:0"><input type="radio" name="cover" value="${f.id}" style="width:auto" ${i ? "" : "checked"}> 封面</label>
        <label style="display:inline;margin:0;color:var(--bad)"><input type="checkbox" data-delfile="${f.id}" style="width:auto"> 删除</label></figcaption></figure>`).join("")}</div>` : ""}
      <label>上传照片（可以一次选多张）</label><input type="file" id="newphotos" multiple accept="image/*"></div>
    <div class="card"><h2>📐 Layout（每个 type 的平面图）</h2>
      <p class="small muted">选 type，再选平面图图片（JPG / PNG，一个 type 可以放几张）。网站会在价格表和 Layout 区显示。</p>
      ${plans.length ? `<div class="photos-edit">${plans.map(f => `<figure><img src="${e(photoUrls[f.storage_path] || "")}" alt="">
        <figcaption><b>${e(f.unit_type)}</b>
        <label style="display:inline;margin:0;color:var(--bad)"><input type="checkbox" data-delfile="${f.id}" style="width:auto"> 删除</label></figcaption></figure>`).join("")}</div>` : ""}
      <div class="two"><div><label>Type</label><input id="plantype" list="typelist" placeholder="例如 Type A；总图填 Master plan"><datalist id="typelist">${[...typeNames, "Master plan"].map(t => `<option value="${e(t)}">`).join("")}</datalist></div>
      <div><label>平面图图片</label><input type="file" id="newplans" multiple accept="image/*"></div></div></div>
    <div class="card"><h2>文件</h2>
      ${files.map(f => `<div><label style="display:inline;color:inherit"><input type="checkbox" data-delfile="${f.id}" style="width:auto"> 删除</label>
        ${e(f.filename)} <span class="small muted">${e(f.doc_type)}${f.storage_path ? "" : " · Drive"}</span></div>`).join("")}
      <label>上传新文件（直接附上，不经过 AI；每个最多 50 MB）</label><input type="file" id="newfiles" multiple>
      <label>文件类型</label><select id="doctype">${DOC_TYPES.map(t => `<option>${t}</option>`).join("")}</select></div>
    <p><button class="btn" type="submit">保存</button> <span id="prog" class="small muted"></span></p></form>
    ${p ? `<p><button class="btn bad sm" id="del">删除这个 project</button></p>` : ""}`);

  $("#addrow").onclick = () => {
    const tr = $("#units tr:last-child").cloneNode(true);
    tr.querySelectorAll("input").forEach(i => i.value = "");
    $("#units").appendChild(tr);
  };
  $("#f").onsubmit = async ev => {
    ev.preventDefault();
    const btn = ev.target.querySelector("button[type=submit]");
    btn.disabled = true;
    try {
      const f = new FormData(ev.target);
      const row = { name: f.get("name").trim(), drive_url: f.get("drive_url").trim(), updated_at: new Date().toISOString() };
      PROJECT_FIELDS.forEach(k => row[k] = String(f.get(k) || "").trim());
      // Chinese changed but its English copy was left as it was: drop the outdated English.
      if (p) Object.entries(EN_OF).forEach(([zh, en]) => {
        if (row[zh] !== (p[zh] || "").trim() && row[en] === (p[en] || "").trim()) row[en] = "";
      });
      const geo = await locate(row.location_url);
      if (geo) Object.assign(row, geo, { geo_approx: false });
      else if (row.location_url && row.location_url !== (p?.location_url || ""))
        throw new Error("这个 Google Maps 链接读不到位置。请在 Google Maps 按「分享」→「复制链接」再贴一次。");
      let pid, newSlug;
      if (p) {
        check(await sb.from("projects").update(row).eq("id", p.id), "保存 ");
        pid = p.id; newSlug = p.slug;
      } else {
        newSlug = await uniqueSlug(row.name);
        const ins = await sb.from("projects").insert({ ...row, slug: newSlug }).select("id").single();
        check(ins, "新增 ");
        pid = ins.data.id;
      }
      const unitRows = [...document.querySelectorAll("#units tr")].slice(1).map(tr => {
        const g = k => tr.querySelector(`[data-u="${k}"]`).value.trim();
        return { project_id: pid, name: g("name"), land_sf: toFloat(g("land_sf")), bu_sf: toFloat(g("bu_sf")),
          spa_price: toFloat(g("spa_price")), nett_price: toFloat(g("nett_price")), available: g("available"), notes: g("notes") };
      }).filter(u => u.name);
      check(await sb.from("unit_types").delete().eq("project_id", pid), "保存价格 ");
      if (unitRows.length) check(await sb.from("unit_types").insert(unitRows), "保存价格 ");
      for (const box of document.querySelectorAll("[data-delfile]:checked")) {
        const file = files.concat(photos, plans).find(x => x.id === +box.dataset.delfile);
        if (file.storage_path) await sb.storage.from("docs").remove([file.storage_path]);
        check(await sb.from("files").delete().eq("id", file.id), "删除文件 ");
      }
      const cover = photos.find(x => x.id === +f.get("cover"));
      if (cover && cover !== photos[0] && !document.querySelector(`[data-delfile="${cover.id}"]:checked`))
        check(await sb.from("files").update({ sort_order: Math.min(...photos.map(x => x.sort_order)) - 1 }).eq("id", cover.id), "设封面 ");
      let order = photos.length ? Math.max(...photos.map(x => x.sort_order)) : 0;
      const newPhotos = [...$("#newphotos").files];
      for (const [i, file] of newPhotos.entries()) {
        $("#prog").textContent = `上传照片 ${i + 1}/${newPhotos.length}…`;
        const img = await shrinkImage(file);
        const path = `files/${uuid()}${img.ext}`;
        const s = await sb.storage.from("docs").upload(path, img.blob, { contentType: img.blob.type || undefined });
        if (s.error) throw new Error(`${file.name} 上传失败：${s.error.message}`);
        check(await sb.from("files").insert({ project_id: pid, filename: file.name, doc_type: PHOTO, storage_path: path, sort_order: ++order }), "记录照片 ");
      }
      const newPlans = [...$("#newplans").files], planType = $("#plantype").value.trim();
      if (newPlans.length && !planType) throw new Error("请先填写平面图是哪一个 Type。");
      for (const [i, file] of newPlans.entries()) {
        $("#prog").textContent = `上传平面图 ${i + 1}/${newPlans.length}…`;
        const img = await shrinkImage(file, 2400);
        const path = `files/${uuid()}${img.ext}`;
        const s = await sb.storage.from("docs").upload(path, img.blob, { contentType: img.blob.type || undefined });
        if (s.error) throw new Error(`${file.name} 上传失败：${s.error.message}`);
        check(await sb.from("files").insert({ project_id: pid, filename: `${planType} layout`, doc_type: PLAN, unit_type: planType, storage_path: path, sort_order: i + 1 }), "记录平面图 ");
      }
      for (const file of $("#newfiles").files) {
        $("#prog").textContent = "上传中：" + file.name;
        const path = `files/${uuid()}${ext(file.name)}`;
        const s = await sb.storage.from("docs").upload(path, file);
        if (s.error) throw new Error(`${file.name} 上传失败：${s.error.message}`);
        check(await sb.from("files").insert({ project_id: pid, filename: file.name, doc_type: $("#doctype").value, storage_path: path }), "记录文件 ");
      }
      location.hash = "#/p/" + encodeURIComponent(newSlug);
      setTimeout(() => flash("已保存。"), 300);
    } catch (err) {
      btn.disabled = false;
      flash(err.message, true);
    }
  };
  if ($("#del")) $("#del").onclick = async () => {
    if (!confirm(`确定删除 ${p.name}？所有资料和文件都会删除。`)) return;
    const paths = files.concat(photos, plans).filter(f => f.storage_path).map(f => f.storage_path);
    if (paths.length) await sb.storage.from("docs").remove(paths);
    check(await sb.from("projects").delete().eq("id", p.id), "删除 ");
    location.hash = "#/projects";
  };
}

// ---------- start ----------
(async () => {
  if (sb) {
    await loadMe();
    sb.auth.onAuthStateChange(async (event) => {
      if (event === "SIGNED_OUT") { me = null; renderNav(); }
    });
  }
  renderNav();
  document.addEventListener("click", ev => {
    if (ev.target.id !== "lang") return;
    ev.preventDefault();
    lang = lang === "en" ? "zh" : "en";
    try { localStorage.setItem("omr_lang", lang); } catch {}
    document.documentElement.lang = lang === "en" ? "en" : "zh";
    route();
  });
  document.documentElement.lang = lang === "en" ? "en" : "zh";
  window.addEventListener("hashchange", route);
  route();
})();

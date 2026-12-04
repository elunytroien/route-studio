/* Route Studio 主程序：地图渲染、底部详情栏、编辑、FIT/GPX 读写、在线高程。
 *
 * 数据约定：state.days 里每个 day 对象视作不可变；所有编辑都产生新 day 对象，
 * 撤销栈因此只需要保存 state.days 的浅拷贝。
 */
import { gcj2wgs, wgs2gcj } from './gcj.js';
import * as G from './gpx.js';
import * as E from './edit.js';
import * as F from './folder.js';
import { parseFIT, encodeFIT } from './fit.js';
import { fetchElevation, sampleIndices, PROVIDERS } from './elevation.js';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

/* 界面偏好：只存导出格式与范围，隐私模式下静默失败 */
const PREF_KEY = 'route-studio:prefs';

function readPrefs() {
  try {
    return JSON.parse(localStorage.getItem(PREF_KEY) || '{}') || {};
  } catch (error) {
    return {};
  }
}

function savePref(key, value) {
  const prefs = readPrefs();
  prefs[key] = value;
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
  } catch (error) {
    /* 隐私模式或配额不足，忽略 */
  }
}

const PALETTE = ['#1baf7a', '#2a78d6', '#eb6834', '#eda100', '#8a5cd1', '#c2417f', '#0f9b9b', '#7a8b1f', '#b9582a', '#4a7fd4'];

const BASEMAPS = {
  amap: {
    url: 'https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}',
    subdomains: '1234',
    crs: 'gcj02',
    maxZoom: 18,
    attr: '© 高德地图',
  },
  amap_sat: {
    url: 'https://webst0{s}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}',
    subdomains: '1234',
    crs: 'gcj02',
    maxZoom: 18,
    attr: '© 高德地图',
  },
  osm: {
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    subdomains: '',
    crs: 'wgs84',
    maxZoom: 19,
    attr: '© OpenStreetMap contributors',
  },
  esri: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    subdomains: '',
    crs: 'wgs84',
    maxZoom: 19,
    attr: '© Esri, Maxar, Earthstar Geographics',
  },
  // Esri 世界地形图。实测西宁/北京/上海/成都/拉萨/青海湖/银川/兰州八个点，z13 都有数据，
  // z14 起全部返回「Map data not yet available」占位图。所以 native 只到 13：
  // 再放大由 Leaflet 复用 z13 瓦片放大（略糊），而不是给用户看一排灰底水印。
  esri_topo: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
    subdomains: '',
    crs: 'wgs84',
    maxZoom: 19,
    maxNativeZoom: 13,
    attr: '© Esri, HERE, Garmin, USGS, Intermap, NRCan, METI/NASA',
    note: '地形图原生只到 z13，再放大是放大的瓦片；看街巷细节请换高德或 Esri 卫星',
  },
  // Carto Positron 的替代：浅灰极简底图，彩色轨迹线在上面最清楚。
  // Carto 自 2025 起所有域名（basemaps.cartocdn.com 与新老 fastly 子域）一律返回
  // 「API KEY REQUIRED」占位图，无 key 不可用，故改用 Esri 自家的灰底（带中文标注，z16 止）。
  esri_gray: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}',
    subdomains: '',
    crs: 'wgs84',
    maxZoom: 19,
    maxNativeZoom: 16,
    attr: '© Esri, HERE, Garmin, © OpenStreetMap contributors',
    note: '浅灰极简底图（Positron 风格），原生到 z16',
  },
  none: { url: '', subdomains: '', crs: 'wgs84', maxZoom: 18, attr: '' },
};

const state = {
  days: [],
  originals: new Map(),
  hidden: new Set(),
  activeId: null,
  crs: 'wgs84',
  lineWidth: 4,
  edit: false,
  layers: new Map(),
  hoverMarker: null,
  selection: { a: 0, b: 1000 },
  metric: 'ele',
  metricPinned: false,
  collapsed: false,
  busy: false,
  // ---- 文件夹树。folderRoot 为 null 时退回「平铺列表」模式（拖入/选择文件的老路径）
  folderRoot: null,
  folderName: '',
  folderFilter: '',
  folderMeta: null,
  lastHandle: null,
};

const history = { past: [], future: [] };
const geomCache = new WeakMap();

/* ------------------------------------------------------------------ 地图 */

const map = L.map('map', { zoomControl: true, preferCanvas: false, minZoom: 3, maxZoom: 19 });
map.setView([35.6, 100.4], 5);
map.createPane('routes');
map.getPane('routes').style.zIndex = 400;
map.createPane('hover');
map.getPane('hover').style.zIndex = 460;

const routeRenderer = L.canvas({ pane: 'routes', padding: 0.4 });
const selRenderer = L.canvas({ pane: 'routes', padding: 0.4 });
let tileLayer = null;
let selectionLine = null;

function toLL(lon, lat) {
  if (state.crs === 'gcj02') {
    const [x, y] = wgs2gcj(lon, lat);
    return L.latLng(y, x);
  }
  return L.latLng(lat, lon);
}

function fromLL(latlng) {
  if (state.crs === 'gcj02') {
    const [x, y] = gcj2wgs(latlng.lng, latlng.lat);
    return [x, y];
  }
  return [latlng.lng, latlng.lat];
}

function setBasemap(key) {
  const conf = BASEMAPS[key] || BASEMAPS.none;
  if (tileLayer) {
    map.removeLayer(tileLayer);
    tileLayer = null;
  }
  if (conf.url) {
    tileLayer = L.tileLayer(conf.url, {
      subdomains: conf.subdomains ? conf.subdomains.split('') : 'abc',
      maxZoom: conf.maxZoom,
      // 瓦片源的原生上限低于地图上限时，Leaflet 会复用最深的瓦片放大显示，
      // 否则超出部分会各请求一张不存在的瓦片（Esri 返回的是灰底水印）
      maxNativeZoom: conf.maxNativeZoom || conf.maxZoom,
      attribution: conf.attr,
    });
    tileLayer.addTo(map);
  }
  const hint = conf.crs === 'gcj02'
    ? 'GCJ-02：轨迹已自动偏移对齐，编辑位移换算回 WGS-84 保存'
    : 'WGS-84：轨迹按文件原始坐标绘制';
  const hintEl = $('#crs-hint');
  hintEl.textContent = conf.note ? `${hint} · ${conf.note}` : hint;
  hintEl.title = hintEl.textContent;
  if (conf.crs !== state.crs) {
    state.crs = conf.crs;
    renderLayers(true);
    buildControlMarkers();
    drawChart();
  }
}

/* ------------------------------------------------------------------ 几何 */

function tolerance() {
  const z = map.getZoom();
  if (z >= 15) return 2;
  if (z >= 14) return 5;
  if (z >= 13) return 12;
  if (z >= 12) return 25;
  if (z >= 11) return 50;
  if (z >= 10) return 120;
  if (z >= 9) return 260;
  if (z >= 8) return 520;
  if (z >= 7) return 1000;
  return 2000;
}

function coordsFor(day, tol) {
  let cache = geomCache.get(day);
  if (!cache) {
    cache = new Map();
    geomCache.set(day, cache);
  }
  const key = `${state.crs}|${tol}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const idx = day.lon.length > 600 ? G.simplifyIndex(day.lon, day.lat, tol) : null;
  const count = idx ? idx.length : day.lon.length;
  const out = new Array(count);
  for (let k = 0; k < count; k += 1) {
    const i = idx ? idx[k] : k;
    out[k] = toLL(day.lon[i], day.lat[i]);
  }
  if (cache.size > 24) cache.clear();
  cache.set(key, out);
  return out;
}

function decimatedLatLngs(day, maxPoints) {
  const n = day.lon.length;
  const step = Math.max(1, Math.ceil(n / maxPoints));
  const out = [];
  for (let i = 0; i < n; i += step) out.push(toLL(day.lon[i], day.lat[i]));
  out.push(toLL(day.lon[n - 1], day.lat[n - 1]));
  return out;
}

/* ------------------------------------------------------------------ 渲染 */

function activeDay() {
  return state.days.find((d) => d.id === state.activeId) || null;
}

function visibleDays() {
  return state.days.filter((d) => !state.hidden.has(d.id));
}

function dayStyle(day) {
  const active = day.id === state.activeId;
  const dim = state.edit && !active;
  return {
    color: day.color,
    weight: state.lineWidth * (active ? 1.7 : 1),
    opacity: dim ? 0.22 : 0.92,
    lineCap: 'round',
    lineJoin: 'round',
  };
}

function renderLayers(force = false) {
  const tol = tolerance();
  const alive = new Set();
  for (const day of state.days) {
    alive.add(day.id);
    let line = state.layers.get(day.id);
    if (!line) {
      line = L.polyline([], { renderer: routeRenderer });
      line.on('click', () => selectDay(day.id));
      state.layers.set(day.id, line);
    }
    if (state.hidden.has(day.id)) {
      if (map.hasLayer(line)) map.removeLayer(line);
      continue;
    }
    line.setLatLngs(coordsFor(day, tol));
    line.setStyle(dayStyle(day));
    if (!map.hasLayer(line)) line.addTo(map);
  }
  for (const [id, line] of state.layers) {
    if (!alive.has(id)) {
      map.removeLayer(line);
      state.layers.delete(id);
    }
  }
  if (state.activeId) {
    const line = state.layers.get(state.activeId);
    if (line && map.hasLayer(line)) line.bringToFront();
  }
  updateSelectionOverlay();
  if (force) renderList();
}

function updateSelectionOverlay() {
  const day = activeDay();
  if (!selectionLine) return;
  if (!state.edit || !day) {
    if (map.hasLayer(selectionLine)) map.removeLayer(selectionLine);
    return;
  }
  const a = G.indexAtRatio(day, state.selection.a / 1000);
  const b = G.indexAtRatio(day, state.selection.b / 1000);
  if (b - a < 1) {
    if (map.hasLayer(selectionLine)) map.removeLayer(selectionLine);
    return;
  }
  const step = Math.max(1, Math.ceil((b - a) / 800));
  const pts = [];
  for (let i = a; i <= b; i += step) pts.push(toLL(day.lon[i], day.lat[i]));
  pts.push(toLL(day.lon[b], day.lat[b]));
  selectionLine.setLatLngs(pts);
  if (!map.hasLayer(selectionLine)) selectionLine.addTo(map);
}

function renderStats() {
  const vis = visibleDays();
  let km = 0;
  let up = 0;
  let hasEle = false;
  for (const d of vis) {
    km += d.total;
    if (d.hasEle) { hasEle = true; up += d.ascent || 0; }
  }
  $('#stat-km').textContent = G.formatKm(km);
  $('#stat-up').textContent = hasEle ? Math.round(up) : '–';
  $('#stat-days').textContent = String(vis.length);
  if (state.folderRoot) {
    const total = (state.folderMeta || {}).matched || 0;
    const loaded = state.days.filter((d) => d.path).length;
    $('#route-summary').textContent = `${loaded} / ${total}`;
  } else {
    $('#route-summary').textContent = vis.length === state.days.length
      ? `${state.days.length} 条`
      : `${vis.length} / ${state.days.length} 条`;
  }
  updateFolderChrome();
}

function dayByPath(path) {
  if (!path) return null;
  return state.days.find((d) => d.path === path) || null;
}

function renderList() {
  const list = $('#day-list');
  list.innerHTML = '';
  if (state.folderRoot) renderTreeRows(list);
  else renderFlatRows(list, state.days);
  renderStats();
}

function renderFlatRows(list, days) {
  for (const day of days) {
    const row = document.createElement('div');
    row.className = 'day-row'
      + (day.id === state.activeId ? ' active' : '')
      + (state.hidden.has(day.id) ? ' hidden-day' : '');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !state.hidden.has(day.id);
    cb.addEventListener('click', (ev) => ev.stopPropagation());
    cb.addEventListener('change', () => toggleVisible(day.id, cb.checked));

    const sw = document.createElement('span');
    sw.className = 'swatch';
    sw.style.background = day.color;

    const name = document.createElement('span');
    name.className = 'day-name';
    name.textContent = day.name;
    name.title = `${day.name}${day.date ? ` · ${day.date}` : ''}${day.source ? ` · ${day.source}` : ''}`;

    const meta = document.createElement('span');
    meta.className = 'day-meta';
    meta.textContent = `${G.formatKm(day.total)} km`;

    row.append(cb, sw, name, meta);
    if (day.edited) {
      const dot = document.createElement('span');
      dot.className = 'edit-dot';
      dot.title = '已编辑';
      row.append(dot);
    }
    row.addEventListener('click', () => selectDay(day.id));
    list.append(row);
  }
}

/* ------------------------------------------------------------ 文件夹树 */

function countLoaded(node) {
  let n = 0;
  for (const c of node.children) {
    if (c.kind === 'dir') n += countLoaded(c);
    else if (dayByPath(c.path)) n += 1;
  }
  return n;
}

function matchNode(node, filter) {
  if (!filter) return true;
  if (node.path.toLowerCase().includes(filter)) return true;
  if (node.kind === 'dir') return node.children.some((c) => matchNode(c, filter));
  return false;
}

function renderTreeRows(list) {
  const filter = state.folderFilter.trim().toLowerCase();
  const root = state.folderRoot;
  let shown = 0;

  function walk(node, depth) {
    for (const child of node.children) {
      if (!matchNode(child, filter)) continue;
      if (child.kind === 'dir') {
        const open = filter ? true : child.expanded;   // 筛选时强制展开，否则命中项藏起来了
        list.append(dirRow(child, depth, open));
        if (open) walk(child, depth + 1);
      } else {
        list.append(fileRow(child, depth));
        shown += 1;
      }
    }
  }

  // 根目录自己也是一行，否则顶层文件看起来像凭空出现的
  const rootOpen = filter ? true : root.expanded;
  list.append(dirRow(root, 0, rootOpen, true));
  if (rootOpen) walk(root, 1);

  // 不在树里的轨迹（手动载入的文件、拆分/另存产生的副本）单独兜一块，不能凭空消失
  const orphans = state.days.filter((d) => !d.path || !fileInTree(root, d.path));
  if (orphans.length) {
    const head = document.createElement('div');
    head.className = 'tree-row tree-orphan-head';
    head.textContent = `其他轨迹 · ${orphans.length}`;
    list.append(head);
    renderFlatRows(list, orphans);
  }

  if (!shown && !orphans.length) {
    const empty = document.createElement('p');
    empty.className = 'tree-empty';
    empty.textContent = filter ? '没有匹配的文件' : '这个文件夹里没有 GPX / FIT';
    list.append(empty);
  }
}

function fileInTree(node, path) {
  for (const c of node.children) {
    if (c.kind === 'dir') { if (fileInTree(c, path)) return true; }
    else if (c.path === path) return true;
  }
  return false;
}

function dirRow(node, depth, open, isRoot = false) {
  const row = document.createElement('div');
  row.className = 'tree-row dir' + (isRoot ? ' root' : '') + (node.error ? ' has-error' : '');
  row.style.setProperty('--depth', String(depth));

  const tw = document.createElement('span');
  tw.className = 'twisty' + (open ? ' open' : '');
  tw.textContent = '▸';

  const loaded = countLoaded(node);
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = loaded > 0 && loaded >= node.count;
  cb.indeterminate = loaded > 0 && loaded < node.count;
  cb.disabled = node.count === 0;
  cb.title = `${loaded} / ${node.count}`;
  cb.addEventListener('click', (ev) => ev.stopPropagation());
  cb.addEventListener('change', () => toggleDir(node, cb.checked));

  const name = document.createElement('span');
  name.className = 'dir-name';
  name.textContent = node.name || '根目录';
  name.title = node.error ? `${node.path} · ${node.error}` : (node.path || node.name);
  const count = document.createElement('span');
  count.className = 'dir-count';
  count.textContent = loaded ? `${loaded}/${node.count}` : String(node.count);

  row.append(tw, cb, name, count);
  row.addEventListener('click', (ev) => {
    if (ev.target === cb) return;
    node.expanded = !node.expanded;
    renderList();
  });
  return row;
}

function fileRow(node, depth) {
  const day = dayByPath(node.path);
  const row = document.createElement('div');
  row.className = 'tree-row file'
    + (day && day.id === state.activeId ? ' active' : '')
    + (day && state.hidden.has(day.id) ? ' hidden-day' : '')
    + (node.error ? ' has-error' : '')
    + (node.loading ? ' loading' : '');
  row.style.setProperty('--depth', String(depth));

  const tw = document.createElement('span');
  tw.className = 'twisty';

  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = Boolean(day);
  cb.disabled = node.loading;
  cb.title = day ? '已载入，取消勾选即卸载' : '勾选载入';
  cb.addEventListener('click', (ev) => ev.stopPropagation());
  cb.addEventListener('change', () => { toggleFile(node, cb.checked); });

  const sw = document.createElement('span');
  sw.className = day ? 'swatch' : 'swatch off';
  if (day) sw.style.background = day.color;

  const name = document.createElement('span');
  name.className = day ? 'day-name' : 'day-name idle';
  name.textContent = node.name;
  const bits = [node.path];
  if (day && day.date) bits.push(day.date);
  if (node.error) bits.push(node.error);
  name.title = bits.join(' · ');

  const meta = document.createElement('span');
  meta.className = 'day-meta';
  if (node.error) { meta.textContent = '失败'; meta.classList.add('err'); }
  else if (node.loading) meta.textContent = '…';
  else if (day) meta.textContent = `${G.formatKm(day.total)} km`;
  else meta.textContent = node.ext.replace('.gz', '');

  row.append(tw, cb, sw, name, meta);
  if (day && day.edited) {
    const dot = document.createElement('span');
    dot.className = 'edit-dot';
    dot.title = '已编辑';
    row.append(dot);
  }
  row.addEventListener('click', (ev) => {
    if (ev.target === cb) return;
    if (day) selectDay(day.id);
    else if (!node.loading) toggleFile(node, true);
  });
  return row;
}

function toggleVisible(id, visible) {
  if (visible) state.hidden.delete(id);
  else state.hidden.add(id);
  renderLayers();
  renderList();
}

/* ------------------------------------------------------------------ 选择 */

function selectDay(id) {
  const day = state.days.find((d) => d.id === id);
  if (!day) return;
  if (state.hidden.has(id)) {
    state.hidden.delete(id);
    renderList();
  }
  state.activeId = id;
  state.selection = { a: 0, b: 1000 };
  // 带高程的轨迹默认看海拔；用户手动点过标签页则尊重其选择
  if (!state.metricPinned || !metricAvailable(day, state.metric)) {
    state.metric = firstMetric(day);
  }
  syncSelectionInputs();
  renderLayers();
  renderList();
  renderDetail();
  buildControlMarkers();
}

/* ------------------------------------------------------------------ 详情栏 */

const METRICS = {
  ele: { label: '海拔', unit: 'm', digits: 0, colorKey: 'ele' },
  speed: { label: '速度', unit: 'km/h', digits: 1, colorKey: 'speed' },
  slope: { label: '坡度', unit: '%', digits: 1, colorKey: 'slope' },
  hr: { label: '心率', unit: 'bpm', digits: 0, colorKey: 'hr' },
  cadence: { label: '踏频', unit: 'rpm', digits: 0, colorKey: 'cadence' },
  power: { label: '功率', unit: 'W', digits: 0, colorKey: 'power' },
};

function metricAvailable(day, key) {
  if (!day) return false;
  if (key === 'ele') return day.hasEle;
  if (key === 'slope') return day.hasEle;
  if (key === 'speed') return Number.isFinite(day.time[0]) || Boolean(day.extras?.speed);
  const series = day.extras?.[key];
  return Boolean(series && series.some((v) => Number.isFinite(v)));
}

function firstMetric(day) {
  for (const key of ['ele', 'speed', 'slope', 'hr', 'cadence', 'power']) {
    if (metricAvailable(day, key)) return key;
  }
  return 'ele';
}

function metricSeries(day, key) {
  const n = day.lon.length;
  if (key === 'ele') return { values: day.ele, min: null, max: null };
  if (key === 'slope') return { values: G.slopeProfile(day), min: null, max: null, symmetric: true };
  if (key === 'speed') {
    const own = day.extras?.speed;
    if (own && own.some((v) => Number.isFinite(v))) return { values: own, min: 0, max: null };
    return { values: G.speedProfile(day), min: 0, max: null };
  }
  const series = day.extras?.[key];
  if (!series) return { values: new Float64Array(n).fill(NaN), min: null, max: null };
  return { values: series, min: null, max: null };
}

function renderDetail() {
  const day = activeDay();
  const tabs = $('#detail-tabs');
  tabs.innerHTML = '';
  Object.keys(METRICS).forEach((key) => {
    if (!metricAvailable(day, key)) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tab' + (state.metric === key ? ' on' : '');
    btn.textContent = METRICS[key].label;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(state.metric === key));
    btn.addEventListener('click', () => {
      state.metric = key;
      state.metricPinned = true;
      renderDetail();
    });
    tabs.append(btn);
  });

  const elevBtn = $('#btn-elev');
  if (!day) {
    $('#detail-kicker').textContent = '未选择';
    $('#detail-title').textContent = '选一条轨迹';
    $('#detail-sub').textContent = '';
    $('#detail-stats').innerHTML = '';
    elevBtn.textContent = '请求海拔';
    elevBtn.disabled = true;
    elevBtn.classList.remove('active');
    elevBtn.title = '先选中一条轨迹';
    drawChart();
    return;
  }

  // 已有高程时，这个按钮的语义变成「重新取一遍」，不再是唯一入口
  elevBtn.disabled = false;
  if (day.hasEle) {
    elevBtn.textContent = '重新请求海拔';
    elevBtn.classList.add('active');
    elevBtn.title = `当前高程来自「${day.eleSource || '文件自带'}」，可向 DEM 服务重新取一遍覆盖`;
  } else {
    elevBtn.textContent = '请求海拔';
    elevBtn.classList.remove('active');
    elevBtn.title = '轨迹没有高程，向 DEM 服务请求补齐';
  }

  $('#detail-kicker').textContent = day.date || '无日期';
  $('#detail-title').textContent = day.name;
  const src = day.eleSource ? `高程：${day.eleSource}` : day.hasEle ? '高程：文件自带' : '高程：缺失';
  // 估算出来的指标带 * 号，括号里说明为什么统计口径变了
  const estimated = day.distSource !== 'file' || day.ascentSource === 'estimate';
  const editedNote = day.edited ? ' · 已编辑（统计按几何重算）' : '';
  $('#detail-sub').textContent = `${day.lon.length.toLocaleString('en-US')} 点 · ${src}${editedNote}${estimated ? ' · * 为估算值' : ''}`;

  // 3 列栅格，按语义成行：
  //   里程/爬升/下降 —— 几何与地形
  //   开始/结束/总时长 —— 时间窗（结束 = 开始 + 总时长，与码表、Strava 一致）
  //   骑行时长/移动均速/总均速 —— 两个口径的速度，上下错开正好对照
  //   来源
  // 第三项是悬停说明：文件自带的值不标注，靠几何反推的标 * 并解释成因。
  const stats = [];
  const add = (label, value, hint) => {
    if (!hint) { stats.push([label, value]); return; }
    stats.push([`${label}*`, value, hint]);
  };
  add('里程', `${G.formatKm(day.total)} km`, day.distSource === 'file' ? ''
    : '按相邻点弦长累加：采样越稀越短，4 秒记录一般偏短 1~3%');
  add('爬升', Number.isFinite(day.ascent) ? `${Math.round(day.ascent)} m` : '—',
    Number.isFinite(day.ascent) && day.ascentSource !== 'file'
      ? '按 80 m 水平平滑 + 20 m 滞回估算，与气压计/平台口径可能不同' : '');
  add('下降', Number.isFinite(day.descent) ? `${Math.round(day.descent)} m` : '—',
    Number.isFinite(day.descent) && day.ascentSource !== 'file'
      ? '按 80 m 水平平滑 + 20 m 滞回估算，与气压计/平台口径可能不同' : '');

  // 结束时刻按「开始 + 总时长」算，而不是最后一个记录点的时刻：设备停表前
  // 可能已经不再记点（最长的一条差 14 小时 36 分），Garmin/Strava 也是这么
  // 反推结束时间的。总时长缺失时才退回末点。
  const startMs = day.startTime;
  const endMs = Number.isFinite(startMs) && Number.isFinite(day.duration)
    ? startMs + day.duration
    : day.endTime;
  const sameDay = Number.isFinite(startMs) && Number.isFinite(endMs)
    && new Date(startMs).toDateString() === new Date(endMs).toDateString();
  stats.push(['开始', formatClock(startMs, sameDay), '第一个记录点的时刻']);
  stats.push(['结束', formatClock(endMs, sameDay),
    '开始 + 总时长，即设备停表时刻；可能晚于最后一个记录点']);
  // 总时长的说明手动挂：add() 会把带说明的项标成 *，而 * 在本项目里专指估算值
  stats.push(['总时长', G.formatDuration(day.duration),
    day.summary && day.summary.elapsed
      ? '首个记录点到设备停表时刻，含停车与末点之后未记点的空转' : '']);

  add('骑行时长', G.formatDuration(day.moving), day.summary && day.summary.timer ? ''
    : '按「区间速度 > 1.1 km/h」累加，与码表自动暂停可能差几秒');
  add('移动均速', movingSpeed(day));
  add('总均速', overallSpeed(day));
  add('来源', day.source || '—');
  const box = $('#detail-stats');
  box.innerHTML = '';
  for (const [k, v, hint] of stats) {
    const div = document.createElement('div');
    if (hint) div.title = hint;
    const s = document.createElement('span');
    s.textContent = k;
    const b = document.createElement('b');
    b.textContent = v;
    div.append(s, b);
    box.append(div);
  }
  drawChart();
}

/** 移动均速：里程 ÷ 骑行时长（剔除停车），与码表、行者、FIT avg_speed 同口径。 */
function movingSpeed(day) {
  if (!Number.isFinite(day.moving) || !day.moving) return '—';
  return `${(day.total / (day.moving / 1000) * 3.6).toFixed(1)} km/h`;
}

/** 时刻：同日只显示 HH:MM，跨天补上月日，免得「结束 06:59」看不出是第二天。 */
function formatClock(ms, sameDay) {
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (sameDay) return `${hh}:${mm}`;
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mo}-${dd} ${hh}:${mm}`;
}

/** 总均速：里程 ÷ 首末时间戳跨度，把停车时间一并算进分母。 */
function overallSpeed(day) {
  if (!Number.isFinite(day.startTime) || !day.duration) return '—';
  return `${(day.total / (day.duration / 1000) * 3.6).toFixed(1)} km/h`;
}

/* ------------------------------------------------------------------ 图表 */

const CHART_PAD = { left: 46, right: 12, top: 10, bottom: 20 };
let chartPoints = null;

function percentile(values, p) {
  const arr = [];
  for (let i = 0; i < values.length; i += 1) if (Number.isFinite(values[i])) arr.push(values[i]);
  if (!arr.length) return 0;
  arr.sort((a, b) => a - b);
  return arr[Math.min(arr.length - 1, Math.max(0, Math.round(p * (arr.length - 1))))];
}

function drawChart() {
  const svg = $('#chart');
  const wrap = $('#chart-wrap');
  svg.innerHTML = '';
  chartPoints = null;
  const day = activeDay();
  const width = Math.max(120, wrap.clientWidth);
  const height = Math.max(80, wrap.clientHeight);

  if (!day) {
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    const t = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    t.setAttribute('x', String(width / 2));
    t.setAttribute('y', String(height / 2));
    t.setAttribute('text-anchor', 'middle');
    t.setAttribute('fill', '#979187');
    t.setAttribute('font-size', '12');
    t.textContent = state.days.length ? '点右侧标签页或用列表选一条轨迹' : '载入 GPX 或 FIT 文件后显示剖面';
    svg.append(t);
    return;
  }

  const key = state.metric;
  const meta = METRICS[key];
  const { values } = metricSeries(day, key);
  const n = day.lon.length;
  const totalKm = Math.max(0.001, day.total / 1000);

  const usable = CHART_PAD;
  const plotW = Math.max(10, width - usable.left - usable.right);
  const plotH = Math.max(10, height - usable.top - usable.bottom);

  let vMin = Infinity;
  let vMax = -Infinity;
  for (let i = 0; i < n; i += 1) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    if (v < vMin) vMin = v;
    if (v > vMax) vMax = v;
  }
  if (!Number.isFinite(vMin) || !Number.isFinite(vMax)) {
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    const t = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    t.setAttribute('x', String(width / 2));
    t.setAttribute('y', String(height / 2));
    t.setAttribute('text-anchor', 'middle');
    t.setAttribute('fill', '#979187');
    t.setAttribute('font-size', '12');
    t.textContent = `${meta.label}没有可用数据`;
    svg.append(t);
    return;
  }

  if (key === 'ele') {
    // 用数据实际范围加 8% 余量，而不是从 0 起：否则低海拔段的起伏会被压成一条直线
    const pad = Math.max(10, (vMax - vMin) * 0.08);
    vMin = Math.floor((vMin - pad) / 20) * 20;
    vMax = Math.ceil((vMax + pad) / 20) * 20;
  } else if (key === 'speed') {
    vMin = 0;
    vMax = Math.max(15, Math.ceil(percentile(values, 0.98) / 5) * 5);
  } else if (key === 'slope') {
    const p = Math.max(3, Math.ceil(Math.max(Math.abs(percentile(values, 0.02)), Math.abs(percentile(values, 0.98))) / 2) * 2);
    vMin = -p;
    vMax = p;
  } else {
    vMin = Math.floor(vMin / 10) * 10;
    vMax = Math.ceil(vMax / 10) * 10;
  }
  const span = Math.max(1e-6, vMax - vMin);

  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  const ns = 'http://www.w3.org/2000/svg';
  const xOf = (km) => usable.left + (km / totalKm) * plotW;
  const yOf = (v) => usable.top + plotH - ((Math.min(vMax, Math.max(vMin, v)) - vMin) / span) * plotH;

  const el = (tag, attrs) => {
    const node = document.createElementNS(ns, tag);
    for (const k of Object.keys(attrs)) node.setAttribute(k, String(attrs[k]));
    return node;
  };

  // 网格与纵轴刻度
  for (let g = 0; g <= 3; g += 1) {
    const y = usable.top + (plotH * g) / 3;
    svg.append(el('line', {
      x1: usable.left, y1: y, x2: usable.left + plotW, y2: y,
      stroke: '#e6e0d3', 'stroke-width': 0.6,
    }));
    const value = vMax - (span * g) / 3;
    const label = el('text', {
      x: usable.left - 6, y: y + 3, 'text-anchor': 'end',
      fill: '#979187', 'font-size': 10,
    });
    label.textContent = Math.abs(value) >= 100 ? Math.round(value) : value.toFixed(span < 10 ? 1 : 0);
    svg.append(label);
  }

  // 选区高亮（编辑模式）
  if (state.edit) {
    const aKm = (day.dist[G.indexAtRatio(day, state.selection.a / 1000)] || 0) / 1000;
    const bKm = (day.dist[G.indexAtRatio(day, state.selection.b / 1000)] || 0) / 1000;
    if (bKm > aKm) {
      svg.append(el('rect', {
        x: xOf(aKm), y: usable.top, width: Math.max(1, xOf(bKm) - xOf(aKm)), height: plotH,
        fill: '#b9582a', 'fill-opacity': 0.09,
      }));
    }
  }

  // 抽稀后画折线：25k 点全画会让悬停重绘变卡
  const maxPts = Math.max(200, Math.round(plotW * 2));
  const step = Math.max(1, Math.ceil(n / maxPts));
  let path = '';
  let area = '';
  let started = false;
  let firstX = 0;
  let lastX = 0;
  for (let i = 0; i < n; i += step) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    const x = xOf(day.dist[i] / 1000);
    const y = yOf(v);
    if (!started) {
      path += `M${x.toFixed(1)},${y.toFixed(1)}`;
      firstX = x;
      started = true;
    } else {
      path += `L${x.toFixed(1)},${y.toFixed(1)}`;
    }
    lastX = x;
  }
  if (!started) return;
  area = `${path}L${lastX.toFixed(1)},${(usable.top + plotH).toFixed(1)}L${firstX.toFixed(1)},${(usable.top + plotH).toFixed(1)}Z`;

  svg.append(el('path', { d: area, fill: day.color, 'fill-opacity': 0.15 }));
  svg.append(el('path', {
    d: path, fill: 'none', stroke: day.color, 'stroke-width': 1.5,
    'stroke-linejoin': 'round', 'stroke-linecap': 'round',
  }));

  if (key === 'slope') {
    svg.append(el('line', {
      x1: usable.left, y1: yOf(0), x2: usable.left + plotW, y2: yOf(0),
      stroke: '#b4b2a9', 'stroke-width': 0.8, 'stroke-dasharray': '3 3',
    }));
  }

  // 横轴刻度
  const ticks = Math.max(2, Math.min(6, Math.floor(plotW / 90)));
  for (let t = 0; t <= ticks; t += 1) {
    const km = (totalKm * t) / ticks;
    const x = xOf(km);
    const label = el('text', {
      x, y: height - 6, 'text-anchor': t === 0 ? 'start' : t === ticks ? 'end' : 'middle',
      fill: '#979187', 'font-size': 10,
    });
    label.textContent = `${km.toFixed(km < 10 ? 1 : 0)}`;
    svg.append(label);
  }
  const unitLabel = el('text', {
    x: usable.left + plotW, y: 10, 'text-anchor': 'end', fill: '#979187', 'font-size': 10,
  });
  unitLabel.textContent = `${meta.label} / ${meta.unit}`;
  svg.append(unitLabel);

  // 悬停层
  const cross = el('line', {
    y1: usable.top, y2: usable.top + plotH, stroke: '#8a8578',
    'stroke-width': 1, 'stroke-dasharray': '2 2', opacity: 0,
  });
  const dot = el('circle', { r: 3.2, fill: '#fff', stroke: day.color, 'stroke-width': 1.6, opacity: 0 });
  svg.append(cross, dot);

  chartPoints = { day, values, meta, xOf, yOf, cross, dot, width, height, totalKm, plotH, usable, plotW };
}

function chartHover(ev) {
  if (!chartPoints) return;
  const { day, values, meta, xOf, yOf, cross, dot, totalKm, usable, plotW } = chartPoints;
  const rect = $('#chart').getBoundingClientRect();
  const relX = ev.clientX - rect.left;
  const km = ((relX - usable.left) / plotW) * totalKm;
  if (!Number.isFinite(km)) return;

  // 按距离二分找最近点
  const n = day.lon.length;
  let lo = 0;
  let hi = n - 1;
  const target = km * 1000;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (day.dist[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  let idx = lo;
  if (idx > 0 && Math.abs(day.dist[idx - 1] - target) < Math.abs(day.dist[idx] - target)) idx -= 1;
  const v = values[idx];
  if (!Number.isFinite(v)) {
    cross.setAttribute('opacity', 0);
    dot.setAttribute('opacity', 0);
    $('#chart-tip').hidden = true;
    return;
  }
  const x = xOf(day.dist[idx] / 1000);
  const y = yOf(v);
  cross.setAttribute('x1', String(x));
  cross.setAttribute('x2', String(x));
  cross.setAttribute('opacity', '1');
  dot.setAttribute('cx', String(x));
  dot.setAttribute('cy', String(y));
  dot.setAttribute('opacity', '1');

  const tip = $('#chart-tip');
  tip.hidden = false;
  tip.textContent = `${(day.dist[idx] / 1000).toFixed(2)} km · ${v.toFixed(meta.digits)} ${meta.unit}`;
  const wrapRect = $('#chart-wrap').getBoundingClientRect();
  const left = Math.min(wrapRect.width - 130, Math.max(0, relX - 60));
  tip.style.left = `${left}px`;

  const ll = toLL(day.lon[idx], day.lat[idx]);
  if (!state.hoverMarker) {
    state.hoverMarker = L.circleMarker(ll, {
      pane: 'hover', radius: 5, color: '#fff', weight: 2, fillColor: day.color, fillOpacity: 1,
    }).addTo(map);
  } else {
    state.hoverMarker.setLatLng(ll);
    state.hoverMarker.setStyle({ fillColor: day.color });
    if (!map.hasLayer(state.hoverMarker)) state.hoverMarker.addTo(map);
  }
}

function chartLeave() {
  if (chartPoints) {
    chartPoints.cross.setAttribute('opacity', 0);
    chartPoints.dot.setAttribute('opacity', 0);
  }
  $('#chart-tip').hidden = true;
  if (state.hoverMarker && map.hasLayer(state.hoverMarker)) map.removeLayer(state.hoverMarker);
}

/* ------------------------------------------------------------------ 编辑模式 */

let controlMarkers = [];
let drag = null;

function setEdit(on) {
  state.edit = on;
  const btn = $('#btn-edit');
  btn.textContent = on ? '退出编辑模式' : '进入编辑模式';
  btn.classList.toggle('active', on);
  $('#edit-state').textContent = on ? '编辑中' : '浏览';
  $('#edit-state').classList.toggle('on', on);
  $('#edit-tools').hidden = !on;
  buildControlMarkers();
  renderLayers();
  drawChart();
  if (on && !state.activeId) toast('先选中一条轨迹再编辑');
}

function clearControlMarkers() {
  for (const m of controlMarkers) map.removeLayer(m);
  controlMarkers = [];
}

function buildControlMarkers() {
  clearControlMarkers();
  if (!state.edit) return;
  const day = activeDay();
  if (!day) return;
  const idx = G.decimateIndex(day.lon.length, 180);
  for (const i of idx) {
    const marker = L.marker(toLL(day.lon[i], day.lat[i]), {
      draggable: true,
      keyboard: false,
      icon: L.divIcon({ className: 'vtx', html: '<i></i>', iconSize: [13, 13], iconAnchor: [6.5, 6.5] }),
      zIndexOffset: 200,
    });
    marker.__index = i;
    marker.on('dragstart', onVertexDragStart);
    marker.on('drag', onVertexDrag);
    marker.on('dragend', onVertexDragEnd);
    marker.addTo(map);
    controlMarkers.push(marker);
  }
}

function onVertexDragStart(ev) {
  const day = activeDay();
  if (!day) return;
  drag = {
    day,
    center: ev.target.__index,
    baseLon: Float64Array.from(day.lon),
    baseLat: Float64Array.from(day.lat),
    workLon: Float64Array.from(day.lon),
    workLat: Float64Array.from(day.lat),
    window: Math.max(24, Math.round(day.lon.length / 45)),
  };
  const line = state.layers.get(day.id);
  if (line) line.setLatLngs(decimatedLatLngs(day, 900));
}

function onVertexDrag(ev) {
  if (!drag) return;
  const { center, baseLon, baseLat, workLon, workLat, window: w } = drag;
  const [lon, lat] = fromLL(ev.target.getLatLng());
  const dLon = lon - baseLon[center];
  const dLat = lat - baseLat[center];
  const n = baseLon.length;
  const [from, to] = E.applyRubberBand(workLon, workLat, baseLon, baseLat, center, w, dLon, dLat);

  const day = drag.day;
  const line = state.layers.get(day.id);
  if (line) {
    const step = Math.max(1, Math.ceil(n / 900));
    const pts = [];
    for (let i = 0; i < n; i += step) pts.push(toLL(workLon[i], workLat[i]));
    pts.push(toLL(workLon[n - 1], workLat[n - 1]));
    line.setLatLngs(pts);
  }
  for (const m of controlMarkers) {
    const i = m.__index;
    if (i >= from && i <= to && i !== center) m.setLatLng(toLL(workLon[i], workLat[i]));
  }
}

function onVertexDragEnd() {
  if (!drag) return;
  const day = drag.day;
  const workLon = drag.workLon;
  const workLat = drag.workLat;
  drag = null;
  const next = G.makeDay({
    id: day.id,
    name: day.name,
    date: day.date,
    note: day.note,
    source: day.source,
    color: day.color,
    lon: workLon,
    lat: workLat,
    ele: day.ele,
    time: day.time,
    extras: day.extras,
  });
  next.edited = true;
  next.eleSource = day.eleSource;
  next.visible = day.visible;
  commit(state.days.map((d) => (d.id === day.id ? next : d)), '已修改走线');
}

/* ------------------------------------------------------------------ 撤销 */

function commit(days, message) {
  history.past.push(state.days);
  if (history.past.length > 40) history.past.shift();
  history.future.length = 0;
  state.days = days;
  refreshAll();
  if (message) toast(message);
}

function refreshAll() {
  if (state.activeId && !state.days.some((d) => d.id === state.activeId)) {
    state.activeId = state.days.length ? state.days[0].id : null;
  }
  renderLayers(true);
  renderList();
  updateHistoryButtons();
  renderDetail();
  if (state.edit) buildControlMarkers();
  syncSelectionInputs();
}

function undo() {
  if (!history.past.length) return;
  history.future.push(state.days);
  state.days = history.past.pop();
  refreshAll();
  toast('已撤销');
}

function redo() {
  if (!history.future.length) return;
  history.past.push(state.days);
  state.days = history.future.pop();
  refreshAll();
  toast('已重做');
}

function updateHistoryButtons() {
  $('#btn-undo').disabled = history.past.length === 0;
  $('#btn-redo').disabled = history.future.length === 0;
}

/* ------------------------------------------------------------------ 编辑操作 */

function selectionIndices(day) {
  const a = G.indexAtRatio(day, state.selection.a / 1000);
  const b = G.indexAtRatio(day, state.selection.b / 1000);
  return [Math.min(a, b), Math.max(a, b)];
}

/* 「下一条」按列表里看到的顺序算，而不是 state.days 的载入顺序。
 * 文件夹模式下列表是文件树的自然序，state.days 记的却是勾选先后：先勾 1606 再勾 1331，
 * 列表里 1331 在上面，数组里它却在末尾 —— 直接按数组下标找下一条，就会误报
 * 「已经是最后一条」；如果错位发生在中间，还会跨过别的轨迹悄悄合错对象。 */
function listedDays() {
  const root = state.folderRoot;
  if (!root) return state.days.slice();
  const out = [];
  const seen = new Set();
  const walk = (node) => {
    for (const child of node.children) {
      if (child.kind === 'dir') { walk(child); continue; }
      const day = dayByPath(child.path);
      if (day && !seen.has(day.id)) { seen.add(day.id); out.push(day); }
    }
  };
  walk(root);
  // 树里没有的（手动载入、拆分产生的副本）排在最后，与「其他轨迹」分组的位置一致
  for (const d of state.days) if (!seen.has(d.id)) out.push(d);
  return out;
}

function applyOp(op) {
  const day = activeDay();
  if (!day) {
    toast('先选中一条轨迹');
    return;
  }
  const index = state.days.findIndex((d) => d.id === day.id);
  const days = state.days.slice();
  const [a, b] = selectionIndices(day);

  if (op === 'slice') {
    if (a === 0 && b === day.lon.length - 1) { toast('选区已经是整条轨迹'); return; }
    days[index] = E.sliceDay(day, a, b);
    commit(days, `已裁剪到 ${a} – ${b} 点`);
  } else if (op === 'delete') {
    if (b - a < 1) { toast('选区太短，至少选中 2 个点'); return; }
    days[index] = E.deleteRange(day, a, b);
    commit(days, `已删除 ${b - a + 1} 个点`);
  } else if (op === 'reverse') {
    days[index] = E.reverseDay(day);
    commit(days, '已反转方向');
  } else if (op === 'split') {
    if (a < 1 || a > day.lon.length - 2) {
      toast('把起点滑块拖到轨迹中间再拆分');
      return;
    }
    days.splice(index, 1, ...E.splitDay(day, a));
    commit(days, '已拆分为两条');
  } else if (op === 'merge') {
    // 合并目标取列表里的下一条，两条在 state.days 里不一定相邻
    const list = listedDays();
    const pos = list.findIndex((d) => d.id === day.id);
    const next = pos >= 0 && pos < list.length - 1 ? list[pos + 1] : null;
    if (!next) {
      toast(pos === list.length - 1
        ? '已经是最后一条，没有可合并的下一条'
        : '后面没有已载入的轨迹，先勾选再合并');
      return;
    }
    const gap = G.haversine(
      day.lon[day.lon.length - 1], day.lat[day.lat.length - 1],
      next.lon[0], next.lat[0],
    );
    const merged = E.mergeDays(day, next);
    const ia = days.indexOf(day);
    const ib = days.indexOf(next);
    days.splice(Math.max(ia, ib), 1);
    days.splice(Math.min(ia, ib), 1, merged);
    commit(days, gap > 500
      ? `已合并，两端端点相距 ${(gap / 1000).toFixed(1)} km，会多出一段直线`
      : '已与下一条合并');
  } else if (op === 'reset') {
    const orig = state.originals.get(day.id);
    if (!orig) { toast('这条轨迹没有可还原的原始版本（拆分或合并后产生的新条目）'); return; }
    days[index] = orig;
    commit(days, '已还原为载入时的样子');
  }
  state.selection = { a: 0, b: 1000 };
  syncSelectionInputs();
  updateSelectionOverlay();
}

function nudge(direction) {
  const day = activeDay();
  if (!day) { toast('先选中一条轨迹'); return; }
  const meters = Number($('#nudge-step').value);
  const cos = Math.cos(day.lat[0] * Math.PI / 180);
  const dLat = direction === 'up' ? meters / 110540 : direction === 'down' ? -meters / 110540 : 0;
  const dLon = direction === 'right' ? meters / (111320 * cos)
    : direction === 'left' ? -meters / (111320 * cos) : 0;
  commit(state.days.map((d) => (d.id === day.id ? E.translateDay(d, dLon, dLat) : d)), `已平移 ${meters} m`);
  buildControlMarkers();
}

function syncSelectionInputs() {
  const day = activeDay();
  const a = $('#range-a');
  const b = $('#range-b');
  if (!day) {
    a.value = '0';
    b.value = '1000';
    $('#range-a-label').textContent = '0.0 km';
    $('#range-b-label').textContent = '0.0 km';
    return;
  }
  a.value = String(state.selection.a);
  b.value = String(state.selection.b);
  updateSelectionLabels(day);
}

function updateSelectionLabels(day) {
  const [a, b] = selectionIndices(day);
  $('#range-a-label').textContent = `${(day.dist[a] / 1000).toFixed(1)} km`;
  $('#range-b-label').textContent = `${(day.dist[b] / 1000).toFixed(1)} km`;
}

/* ------------------------------------------------------------------ 载入 */

let colorCursor = 0;

function nextColor() {
  const color = PALETTE[colorCursor % PALETTE.length];
  colorCursor += 1;
  return color;
}

function registerDay(day) {
  state.originals.set(day.id, day);
  state.days.push(day);
  return day;
}

function dayFromParsed(parsed, name) {
  const firstTime = parsed.time.find((t) => Number.isFinite(t));
  const day = G.makeDay({
    name,
    date: Number.isFinite(firstTime) ? new Date(firstTime).toISOString().slice(0, 10) : '',
    color: nextColor(),
    lon: parsed.lon,
    lat: parsed.lat,
    ele: parsed.ele,
    time: parsed.time,
    source: 'GPX',
  });
  day.edited = false;
  return day;
}

function dayFromFIT(buffer, name) {
  const parsed = parseFIT(new Uint8Array(buffer));
  const rec = parsed.records;
  if (rec.length < 2) throw new Error('FIT 里没有轨迹记录');

  // 丢掉没有坐标的记录（暂停、室内段），并保持所有平行数组同步
  const keep = [];
  for (let i = 0; i < rec.length; i += 1) {
    if (Number.isFinite(rec.lat[i]) && Number.isFinite(rec.lon[i])) keep.push(i);
  }
  if (keep.length < 2) throw new Error('FIT 里没有带坐标的记录（可能是室内活动）');

  const take = (arr) => {
    const out = new Float64Array(keep.length);
    for (let k = 0; k < keep.length; k += 1) out[k] = arr[keep[k]];
    return out;
  };

  const extras = {
    hr: take(rec.hr),
    cadence: take(rec.cadence),
    power: take(rec.power),
    temp: take(rec.temp),
    speed: take(rec.speed),
  };
  // 全为 NaN 的序列直接丢掉，避免标签页里出现空白项
  for (const key of Object.keys(extras)) {
    if (!extras[key].some((v) => Number.isFinite(v))) delete extras[key];
  }

  const session = parsed.sessions[0] || {};
  const start = Number.isFinite(rec.timestamp[keep[0]])
    ? new Date(rec.timestamp[keep[0]]).toISOString().slice(0, 10)
    : '';

  const day = G.makeDay({
    name,
    date: start,
    color: nextColor(),
    lon: take(rec.lon),
    lat: take(rec.lat),
    ele: take(rec.ele),
    time: take(rec.timestamp),
    source: 'FIT',
    extras,
  });
  day.edited = false;
  if (day.hasEle) day.eleSource = 'FIT 记录';
  day.fitSession = session;
  G.applyFileAuthorities(day, fitAuthorities(rec, keep, session));
  return day;
}

/** 把 FIT 的逐点距离与 session 汇总整理成 applyFileAuthorities 要的形状。 */
function fitAuthorities(rec, keep, session) {
  const same = (arr) => arr && arr.length >= keep.length;
  const picked = (arr) => {
    if (!same(arr)) return null;
    const out = new Float64Array(keep.length);
    for (let i = 0; i < keep.length; i += 1) out[i] = arr[keep[i]];
    return out;
  };
  return {
    dist: picked(rec.dist),
    distance: session.total_distance,
    timer: session.total_timer_time,
    elapsed: session.total_elapsed_time,
    ascent: session.total_ascent,
    descent: session.total_descent,
    maxSpeed: session.max_speed,
  };
}

/** 把一个 File 解析成 day（不注册）。gz 已在 F.getNodeFile 里解过。 */
async function parseFileToDay(file, name) {
  if (/\.fit$/i.test(file.name)) {
    const buf = await file.arrayBuffer();
    return dayFromFIT(buf, name);
  }
  const text = await file.text();
  const parsed = G.parseGPX(text, { fallbackName: name });
  return dayFromParsed(parsed, name);
}

async function addFiles(files) {
  const list = Array.from(files).filter((f) => /\.(gpx|fit)(\.gz)?$/i.test(f.name));
  if (!list.length) { toast('只支持 .gpx 和 .fit 文件'); return; }
  const added = [];
  for (const file of list) {
    const name = F.baseName(file.name);
    try {
      let f = file;
      if (/\.gz$/i.test(file.name)) {
        if (typeof DecompressionStream !== 'function') throw new Error('浏览器不支持解压 .gz');
        const stream = file.stream().pipeThrough(new DecompressionStream('gzip'));
        f = new File([await new Response(stream).arrayBuffer()], file.name.replace(/\.gz$/i, ''));
      }
      // 手动载入的文件不带路径：它们不属于任何文件夹树，会落在「其他轨迹」分组
      added.push(await parseFileToDay(f, name));
    } catch (err) {
      toast(`${file.name} 读取失败：${err.message}`);
    }
  }
  if (!added.length) return;
  for (const d of added) registerDay(d);
  finishLoad();
  if (state.days.length) map.fitBounds(boundsOf(visibleDays()), { padding: [40, 40] });
}

/* ------------------------------------------------------ 文件夹：扫描与载入 */

function folderHint() {
  if (!state.folderRoot) {
    $('#load-hint').textContent = '启动时不加载任何数据，需要手动载入或拖入';
    return;
  }
  const meta = state.folderMeta || { matched: 0, truncated: false };
  const loaded = state.days.filter((d) => d.path).length;
  $('#load-hint').textContent = meta.truncated
    ? `已扫描 ${meta.matched} 个文件（已截断），勾选 ${loaded} 个`
    : `共 ${meta.matched} 个文件，已勾选 ${loaded} 个`;
}

function updateFolderChrome() {
  const on = Boolean(state.folderRoot);
  $('#tree-filter-row').hidden = !on;
  $('#btn-close-folder').hidden = !on;
  $('#list-title').textContent = on ? '文件' : '路线';
  if (!on && state.folderFilter) {
    state.folderFilter = '';
    $('#tree-filter').value = '';
  }
  folderHint();
  $('#project-sub').textContent = on
    ? `${state.folderName} · ${state.days.filter((d) => d.path).length} / ${(state.folderMeta || {}).matched || 0} 条`
    : (state.days.length
      ? `${state.days.length} 条轨迹 · ${G.formatKm(state.days.reduce((s, d) => s + d.total, 0))} km`
      : 'GPX / FIT 轨迹查看与编辑');
}

async function openFolder() {
  if (!window.showDirectoryPicker) {
    // 兜底：Safari / Firefox 走 webkitdirectory，浏览器自己递归整棵树
    $('#file-input-dir').click();
    return;
  }
  let handle;
  try {
    handle = await window.showDirectoryPicker({
      id: 'route-studio',
      mode: 'read',
      startIn: state.lastHandle || undefined,
    });
  } catch (err) {
    if (err && err.name !== 'AbortError') toast(`无法打开文件夹：${err.message || err.name}`);
    return;
  }
  await adoptFolder(handle);
}

async function adoptFolder(handle) {
  const hint = $('#load-hint');
  const backup = hint.textContent;
  hint.textContent = '扫描中…';
  let result;
  try {
    result = await F.scanDirectory(handle, {
      onProgress: ({ scanned }) => { hint.textContent = `扫描中… 已读 ${scanned} 个条目`; },
    });
  } catch (err) {
    hint.textContent = backup;
    toast(`扫描失败：${err.message || err.name}`);
    return;
  }

  state.folderRoot = result.root;
  state.folderName = result.root.name;
  state.folderFilter = '';
  state.folderMeta = { scanned: result.scanned, matched: result.matched, truncated: result.truncated };
  state.lastHandle = handle;
  $('#tree-filter').value = '';
  $('#btn-resume').hidden = true;
  F.saveLastFolder(handle);

  updateFolderChrome();
  renderList();
  if (!result.matched) {
    toast('这个文件夹里没有 GPX / FIT');
  } else if (result.truncated) {
    toast(`文件太多，只扫描了前 ${result.scanned} 个条目`);
  } else {
    toast(`找到 ${result.matched} 个文件，勾选即上图`);
  }
}

async function resumeLastFolder() {
  const handle = state.lastHandle || await F.loadLastFolder();
  if (!handle) { toast('没有上次的文件夹'); return; }
  try {
    let perm = await handle.queryPermission({ mode: 'read' });
    if (perm !== 'granted') perm = await handle.requestPermission({ mode: 'read' });
    if (perm !== 'granted') { toast('没有读取这个文件夹的权限'); return; }
  } catch (err) {
    toast('无法恢复上次的文件夹，请重新选择');
    return;
  }
  state.lastHandle = handle;
  await adoptFolder(handle);
}

function closeFolder() {
  state.folderRoot = null;
  state.folderName = '';
  state.folderFilter = '';
  state.folderMeta = null;
  $('#tree-filter').value = '';
  updateFolderChrome();
  renderList();
  toast('已关闭文件夹，已载入的轨迹保留');
}

/** 解析一个树节点，但不入 state.days —— 批量载入时由调用方一次性提交 */
async function parseNode(node) {
  node.loading = true;
  node.error = '';
  renderList();
  try {
    const file = await F.getNodeFile(node);
    const day = await parseFileToDay(file, F.baseName(node.name));
    day.path = node.path;
    return day;
  } finally {
    node.loading = false;
  }
}

async function toggleFile(node, on) {
  if (state.busy) return;
  if (on) {
    if (dayByPath(node.path)) return;
    state.busy = true;
    let day;
    try {
      day = await parseNode(node);
    } catch (err) {
      node.error = err && err.message ? err.message : '读取失败';
      state.busy = false;
      renderList();
      toast(`${node.name} 读取失败：${node.error}`);
      return;
    }
    state.busy = false;
    const first = state.days.length === 0;
    commit(state.days.concat([day]), null);
    state.activeId = day.id;
    selectDay(day.id);
    if (first) map.fitBounds(boundsOf([day]), { padding: [40, 40] });
  } else {
    unloadPaths([node.path]);
  }
}

function toggleDir(node, on) {
  const nodes = F.collectFiles(node);
  if (on) loadMany(nodes);
  else unloadPaths(nodes.map((n) => n.path));
}

async function loadMany(nodes) {
  const todo = nodes.filter((n) => !dayByPath(n.path));
  if (!todo.length) return;
  if (todo.length > 40) {
    if (!window.confirm(`要载入 ${todo.length} 个文件吗？文件多时占用内存较多。`)) return;
  }
  const before = state.days.slice();
  const added = [];
  let failed = 0;
  for (let i = 0; i < todo.length; i += 1) {
    const node = todo[i];
    try {
      // eslint-disable-next-line no-await-in-loop
      added.push(await parseNode(node));
    } catch (err) {
      failed += 1;
      node.error = err && err.message ? err.message : '读取失败';
    }
    if (i % 4 === 3 || i === todo.length - 1) {
      toast(`载入 ${i + 1} / ${todo.length}`);
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  if (!added.length) {
    renderList();
    toast(failed ? `全部失败（${failed} 个）` : '没有可载入的文件');
    return;
  }
  history.past.push(before);
  if (history.past.length > 40) history.past.shift();
  history.future.length = 0;
  state.days = before.concat(added);
  refreshAll();
  map.fitBounds(boundsOf(visibleDays()), { padding: [40, 40] });
  toast(failed ? `载入 ${added.length} 个，失败 ${failed} 个` : `载入 ${added.length} 个文件`);
}

function unloadPaths(paths) {
  const set = new Set(paths);
  const removed = state.days.filter((d) => set.has(d.path));
  if (!removed.length) return;
  const edited = removed.filter((d) => d.edited);
  if (edited.length) {
    const names = edited.slice(0, 3).map((d) => d.name).join('、');
    const more = edited.length > 3 ? ` 等 ${edited.length} 条` : '';
    if (!window.confirm(`${names}${more}已修改过，卸载会丢掉修改（可先导出）。继续？`)) {
      renderList();
      return;
    }
  }
  commit(state.days.filter((d) => !set.has(d.path)), null);
  toast(`已卸载 ${removed.length} 条`);
}


function boundsOf(days) {
  const b = L.latLngBounds([]);
  for (const day of days) {
    for (let i = 0; i < day.lon.length; i += 20) b.extend(toLL(day.lon[i], day.lat[i]));
    b.extend(toLL(day.lon[day.lon.length - 1], day.lat[day.lat.length - 1]));
  }
  return b;
}

function finishLoad() {
  if (!state.activeId && state.days.length) state.activeId = state.days[0].id;
  if (state.activeId) {
    const day = activeDay();
    if (day && (!state.metricPinned || !metricAvailable(day, state.metric))) {
      state.metric = firstMetric(day);
    }
  }
  renderLayers(true);
  renderList();
  updateHistoryButtons();
  renderDetail();
  buildControlMarkers();
  updateFolderChrome();
}

function boot() {
  // 默认不加载任何数据：需要用户显式载入文件、打开文件夹或拖入
  finishLoad();
  // 恢复上次的导出设置：格式与范围
  const prefs = readPrefs();
  if (['gpx', 'fit', 'geojson'].includes(prefs.exportFormat)) $('#export-format').value = prefs.exportFormat;
  if (['active', 'visible', 'all'].includes(prefs.exportScope)) $('#export-scope').value = prefs.exportScope;
  // 上次打开过的文件夹只提供「继续上次」入口，不自动扫描、不自动载入
  F.loadLastFolder().then((handle) => {
    if (!handle) return;
    state.lastHandle = handle;
    const btn = $('#btn-resume');
    btn.textContent = handle.name.length > 12 ? `${handle.name.slice(0, 11)}…` : handle.name;
    btn.title = `继续打开上次的文件夹：${handle.name}`;
    btn.hidden = false;
  }).catch(() => {});
}

/* ------------------------------------------------------------------ 导出 */

function trkBlock(day) {
  const out = ['  <trk>', `    <name>${G.escapeXml(day.name)}</name>`, '    <trkseg>'];
  for (let i = 0; i < day.lon.length; i += 1) {
    out.push(`      <trkpt lat="${day.lat[i].toFixed(7)}" lon="${day.lon[i].toFixed(7)}">`);
    if (Number.isFinite(day.ele[i])) out.push(`        <ele>${day.ele[i].toFixed(1)}</ele>`);
    if (Number.isFinite(day.time[i])) out.push(`        <time>${new Date(day.time[i]).toISOString()}</time>`);
    out.push('      </trkpt>');
  }
  out.push('    </trkseg>', '  </trk>');
  return out.join('\n');
}

function gpxDocument(days) {
  if (days.length === 1) return G.toGPX(days[0]);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx xmlns="http://www.topografix.com/GPX/1/1" version="1.1" creator="Route Studio">',
    ...days.map(trkBlock),
    '</gpx>',
  ].join('\n');
}

function safeName(name) {
  return String(name).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || 'route';
}

function download(name, data, mime) {
  const blob = new Blob([data], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function exportDays() {
  const scope = $('#export-scope').value;
  if (scope === 'active') {
    const day = activeDay();
    return day ? [day] : [];
  }
  if (scope === 'visible') return visibleDays();
  return state.days.slice();
}

function exportData() {
  const days = exportDays();
  if (!days.length) { toast('没有可导出的轨迹'); return; }
  const format = $('#export-format').value;

  if (format === 'gpx') {
    const name = days.length === 1 ? `${safeName(days[0].name)}.gpx` : 'routes.gpx';
    download(name, gpxDocument(days), 'application/gpx+xml');
    toast(`已导出 ${days.length} 条 GPX`);
    return;
  }

  if (format === 'geojson') {
    const features = days.map((day) => {
      const coords = [];
      for (let i = 0; i < day.lon.length; i += 1) {
        const c = [Number(day.lon[i].toFixed(6)), Number(day.lat[i].toFixed(6))];
        if (Number.isFinite(day.ele[i])) c.push(Number(day.ele[i].toFixed(1)));
        coords.push(c);
      }
      return {
        type: 'Feature',
        properties: {
          name: day.name,
          date: day.date,
          distance_km: Number((day.total / 1000).toFixed(2)),
          ascent_m: day.hasEle ? Math.round(day.ascent) : null,
          point_count: day.lon.length,
        },
        geometry: { type: 'LineString', coordinates: coords },
      };
    });
    download('routes.geojson', JSON.stringify({ type: 'FeatureCollection', features }), 'application/geo+json');
    toast(`已导出 ${features.length} 条 GeoJSON`);
    return;
  }

  // FIT 一次只能装一条活动，多条时分文件下载
  let count = 0;
  days.forEach((day, i) => {
    setTimeout(() => {
      try {
        const bytes = encodeFIT(day, { created: Number.isFinite(day.startTime) ? day.startTime : Date.now() });
        download(`${safeName(day.name)}.fit`, bytes, 'application/vnd.ant.fit');
        count += 1;
        if (count === days.length) toast(`已导出 ${count} 个 FIT 文件`);
      } catch (err) {
        toast(`FIT 导出失败：${err.message}`);
      }
    }, i * 320);
  });
}

/* ------------------------------------------------------------------ 高程 */

let elevAbort = null;

function openElevModal() {
  const day = activeDay();
  if (!day) { toast('先选中一条轨迹'); return; }
  $('#elev-modal').hidden = false;
  $('#elev-progress-wrap').hidden = true;
  $('#elev-progress').style.width = '0%';
  $('#elev-status').textContent = '';
  $('#elev-start').disabled = false;
  $('#elev-cancel').textContent = '取消';
  updateElevEstimate();
}

function closeElevModal() {
  $('#elev-modal').hidden = true;
  if (elevAbort) { elevAbort.abort(); elevAbort = null; }
}

function elevTargets() {
  const scope = $('#elev-scope').value;
  if (scope === 'active') {
    const day = activeDay();
    return day ? [day] : [];
  }
  if (scope === 'visible') return visibleDays();
  return state.days.slice();
}

function updateElevEstimate() {
  const provider = PROVIDERS[$('#elev-provider').value] || PROVIDERS.open_elevation;
  $('#elev-note').textContent = provider.note;
  $('#elev-endpoint').hidden = $('#elev-provider').value !== 'custom';

  const spacing = Number($('#elev-spacing').value);
  $('#elev-spacing-value').textContent = `${spacing} m`;

  const days = elevTargets();
  let samples = 0;
  for (const d of days) samples += sampleIndices(d.dist, spacing).length;
  const requests = Math.ceil(samples / provider.maxPerRequest);
  const seconds = Math.max(1, Math.round((requests * (provider.minInterval + 400)) / 1000));
  if (!days.length) {
    $('#elev-estimate').textContent = '没有可处理的轨迹';
    return;
  }
  const withEle = days.filter((d) => d.hasEle).length;
  const overwrite = withEle ? ` · 其中 ${withEle} 条已有高程，开始前会再确认` : '';
  $('#elev-estimate').textContent =
    `${days.length} 条轨迹 · 约 ${samples.toLocaleString('en-US')} 个采样点 · ${requests} 次请求 · 预计 ${seconds} 秒${overwrite}`;
}

async function startElevation() {
  const days = elevTargets();
  if (!days.length) return;
  const providerId = $('#elev-provider').value;
  const provider = PROVIDERS[providerId] || PROVIDERS.open_elevation;
  const endpoint = $('#elev-endpoint').value.trim();
  if (providerId === 'custom' && !endpoint) { toast('请填写自定义端点地址'); return; }
  const spacing = Number($('#elev-spacing').value);

  // 会覆盖已有高程时先拦一道，让用户确认或选择保留原件
  confirmOverwrite(days, ({ copyOriginal }) => {
    runElevation({ days, provider, spacing, endpoint, copyOriginal });
  });
}

let pendingElevation = null;

function confirmOverwrite(days, run) {
  const affected = days.filter((d) => d.hasEle);
  if (!affected.length) {
    run({ copyOriginal: false });
    return;
  }

  const list = $('#ow-list');
  list.innerHTML = '';
  for (const day of affected) {
    const li = document.createElement('li');
    const name = document.createElement('b');
    name.textContent = day.name;
    const src = document.createElement('span');
    src.textContent = day.eleSource || '文件自带';
    li.append(name, src);
    list.append(li);
  }

  $('#ow-title').textContent = affected.length === days.length
    ? `${affected.length} 条轨迹已有高程`
    : `${affected.length} 条已有高程（共选取 ${days.length} 条）`;
  $('#ow-copy').checked = false;
  // 先把下层弹窗收起：两个 modal 同时可见会互相透出边角，看起来像错位
  $('#elev-modal').hidden = true;
  $('#overwrite-modal').hidden = false;
  pendingElevation = { run };
}

function closeOverwriteModal() {
  $('#overwrite-modal').hidden = true;
  pendingElevation = null;
  // 「返回修改」要把请求框原样还回来，用户才能改采样间隔或换数据源
  $('#elev-modal').hidden = false;
}

async function runElevation({ days, provider, spacing, endpoint, copyOriginal }) {
  elevAbort = new AbortController();
  $('#elev-start').disabled = true;
  $('#elev-cancel').textContent = '中止';
  $('#elev-progress-wrap').hidden = false;

  let next = state.days.slice();
  let okCount = 0;
  let copyCount = 0;
  try {
    for (let i = 0; i < days.length; i += 1) {
      const target = days[i];
      $('#elev-status').textContent = `第 ${i + 1} / ${days.length} 条：${target.name}`;
      const result = await fetchElevation(target, {
        provider,
        spacing,
        endpoint,
        signal: elevAbort.signal,
        onProgress: (e) => {
          const base = i / days.length;
          const part = (e.done / Math.max(1, e.total)) / days.length;
          $('#elev-progress').style.width = `${Math.round((base + part) * 100)}%`;
          $('#elev-status').textContent = `第 ${i + 1} / ${days.length} 条：${target.name} · ${e.done}/${e.total} 批`;
        },
      });

      const updated = E.withElevation(target, result.ele, result.provider);
      // 高程被替换属于对数据的实质改动，明确标记，列表里会出现橙点
      updated.edited = true;

      if (copyOriginal && target.hasEle) {
        // 先留一份原件（带旧高程），再把当前这条换成新高程
        const clone = E.duplicateDay(target, `${target.name} · 原件`);
        clone.eleSource = target.eleSource || '文件自带';
        state.originals.set(clone.id, clone);
        const at = next.findIndex((d) => d.id === target.id);
        next = next.map((d) => (d.id === target.id ? updated : d));
        next.splice(at + 1, 0, clone);
        copyCount += 1;
      } else {
        next = next.map((d) => (d.id === target.id ? updated : d));
      }
      okCount += 1;
    }

    // 补齐高程后直接切到海拔页，用户不用再找标签
    state.metric = 'ele';
    state.metricPinned = false;
    const suffix = copyCount ? `，另存 ${copyCount} 份原件` : '';
    commit(next, `已更新 ${okCount} 条高程${suffix}`);
    $('#elev-progress').style.width = '100%';
    $('#elev-status').textContent = `完成：${okCount} 条轨迹已更新高程${suffix}`;
    setTimeout(() => { $('#elev-modal').hidden = true; }, 900);
  } catch (err) {
    $('#elev-status').textContent = err.message;
    toast(err.message);
    if (okCount) commit(next, `已更新 ${okCount} 条（其余失败）`);
  } finally {
    $('#elev-start').disabled = false;
    $('#elev-cancel').textContent = '关闭';
    elevAbort = null;
  }
}

/* ------------------------------------------------------------------ 提示 */

let toastTimer = 0;
function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}

/* ------------------------------------------------------------------ 事件 */

$('#btn-load').addEventListener('click', () => $('#file-input').click());
$('#file-input').addEventListener('change', (ev) => {
  if (ev.target.files.length) addFiles(ev.target.files);
  ev.target.value = '';
});

$('#btn-folder').addEventListener('click', openFolder);
$('#btn-resume').addEventListener('click', resumeLastFolder);
$('#btn-close-folder').addEventListener('click', closeFolder);

$('#file-input-dir').addEventListener('change', (ev) => {
  const files = Array.from(ev.target.files);
  ev.target.value = '';
  if (!files.length) return;
  const { root, matched } = F.buildTreeFromFiles(files);
  if (!matched) { toast('这个文件夹里没有 GPX / FIT'); return; }
  state.folderRoot = root;
  state.folderName = root.name;
  state.folderFilter = '';
  state.folderMeta = { scanned: files.length, matched, truncated: false };
  $('#tree-filter').value = '';
  $('#btn-resume').hidden = true;
  updateFolderChrome();
  renderList();
  toast(`找到 ${matched} 个文件，勾选即上图`);
});

$('#tree-filter').addEventListener('input', (ev) => {
  state.folderFilter = ev.target.value;
  renderList();
});

$('#btn-clear').addEventListener('click', () => {
  if (!state.days.length) return;
  history.past.push(state.days);
  history.future.length = 0;
  state.days = [];
  state.originals.clear();
  state.hidden.clear();
  state.activeId = null;
  state.metricPinned = false;
  colorCursor = 0;
  refreshAll();
  finishLoad();
  map.setView([35.6, 100.4], 5);
  toast(state.folderRoot ? '已卸载全部，文件夹还在' : '已清空');
});

$('#basemap').addEventListener('change', (ev) => setBasemap(ev.target.value));

$('#export-format').addEventListener('change', (ev) => savePref('exportFormat', ev.target.value));
$('#export-scope').addEventListener('change', (ev) => savePref('exportScope', ev.target.value));

$('#line-width').addEventListener('input', (ev) => {
  state.lineWidth = Number(ev.target.value);
  $('#line-width-value').textContent = String(state.lineWidth);
  renderLayers();
});

$('#btn-edit').addEventListener('click', () => setEdit(!state.edit));
$('#btn-undo').addEventListener('click', undo);
$('#btn-redo').addEventListener('click', redo);

$('#range-a').addEventListener('input', (ev) => {
  const v = Number(ev.target.value);
  state.selection.a = Math.min(v, state.selection.b - 1);
  ev.target.value = String(state.selection.a);
  const day = activeDay();
  if (day) updateSelectionLabels(day);
  updateSelectionOverlay();
  drawChart();
});

$('#range-b').addEventListener('input', (ev) => {
  const v = Number(ev.target.value);
  state.selection.b = Math.max(v, state.selection.a + 1);
  ev.target.value = String(state.selection.b);
  const day = activeDay();
  if (day) updateSelectionLabels(day);
  updateSelectionOverlay();
  drawChart();
});

$$('[data-op]').forEach((btn) => btn.addEventListener('click', () => applyOp(btn.dataset.op)));
$$('[data-nudge]').forEach((btn) => btn.addEventListener('click', () => nudge(btn.dataset.nudge)));

$('#select-all').addEventListener('click', () => {
  if (state.folderRoot) {
    // 树模式下「全选」= 载入当前筛选结果里的所有文件（逐个 await，界面不卡死）
    const filter = state.folderFilter.trim().toLowerCase();
    const nodes = F.collectFiles(state.folderRoot).filter((n) => !filter || n.path.toLowerCase().includes(filter));
    if (!nodes.length) { toast(filter ? '筛选结果里没有文件' : '这个文件夹里没有文件'); return; }
    loadMany(nodes);
    return;
  }
  state.hidden.clear();
  renderLayers();
  renderList();
});

$('#select-none').addEventListener('click', () => {
  if (state.folderRoot) {
    const paths = state.days.filter((d) => d.path).map((d) => d.path);
    if (!paths.length) { toast('没有已载入的文件'); return; }
    unloadPaths(paths);
    return;
  }
  for (const d of state.days) state.hidden.add(d.id);
  renderLayers();
  renderList();
});

$('#zoom-selected').addEventListener('click', () => {
  const days = visibleDays();
  if (!days.length) { toast('没有可见的轨迹'); return; }
  map.fitBounds(boundsOf(days), { padding: [40, 40] });
});

$('#btn-prev').addEventListener('click', () => stepActive(-1));
$('#btn-next').addEventListener('click', () => stepActive(1));

function stepActive(delta) {
  if (!state.days.length) return;
  const i = state.days.findIndex((d) => d.id === state.activeId);
  const next = (i + delta + state.days.length) % state.days.length;
  selectDay(state.days[next].id);
}

$('#btn-collapse').addEventListener('click', () => {
  state.collapsed = !state.collapsed;
  document.body.classList.toggle('detail-collapsed', state.collapsed);
  $('#btn-collapse').setAttribute('aria-expanded', String(!state.collapsed));
  $('#btn-collapse').textContent = state.collapsed ? '▴' : '▾';
  setTimeout(() => {
    map.invalidateSize();
    drawChart();
  }, 220);
});

$('#btn-export').addEventListener('click', exportData);

$('#btn-elev').addEventListener('click', openElevModal);
$('#elev-cancel').addEventListener('click', () => {
  if (elevAbort) elevAbort.abort();
  else closeElevModal();
});
$('#elev-start').addEventListener('click', startElevation);
$('#ow-cancel').addEventListener('click', closeOverwriteModal);
$('#overwrite-modal').addEventListener('click', (ev) => {
  if (ev.target === $('#overwrite-modal')) closeOverwriteModal();
});
$('#ow-confirm').addEventListener('click', () => {
  if (!pendingElevation) return;
  const copyOriginal = $('#ow-copy').checked;
  const job = pendingElevation;
  pendingElevation = null;
  $('#overwrite-modal').hidden = true;
  $('#elev-modal').hidden = false;
  job.run({ copyOriginal });
});

$('#elev-provider').addEventListener('change', updateElevEstimate);
$('#elev-spacing').addEventListener('input', updateElevEstimate);
$('#elev-scope').addEventListener('change', updateElevEstimate);

$('#chart').addEventListener('mousemove', chartHover);
$('#chart').addEventListener('mouseleave', chartLeave);

$('#fullscreen').addEventListener('click', () => {
  const shell = $('#map-shell');
  if (!document.fullscreenElement) shell.requestFullscreen?.();
  else document.exitFullscreen?.();
});

document.addEventListener('fullscreenchange', () => {
  setTimeout(() => { map.invalidateSize(); drawChart(); }, 140);
});

let zoomTimer = 0;
map.on('zoomend', () => {
  clearTimeout(zoomTimer);
  zoomTimer = setTimeout(() => {
    renderLayers();
    if (state.edit) buildControlMarkers();
  }, 140);
});

let resizeTimer = 0;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    map.invalidateSize();
    drawChart();
  }, 160);
});

document.addEventListener('keydown', (ev) => {
  const meta = ev.metaKey || ev.ctrlKey;
  if (meta && ev.key.toLowerCase() === 'z') {
    ev.preventDefault();
    if (ev.shiftKey) redo();
    else undo();
  } else if (ev.key === 'Escape') {
    if (!$('#overwrite-modal').hidden) closeOverwriteModal();
    else if (!$('#elev-modal').hidden) closeElevModal();
    else if (state.edit) setEdit(false);
  }
});

/* 拖入：文件走 addFiles，目录走递归。
 * 拖目录时 dataTransfer.files 是空的（或者只有第一层），真正的内容必须从
 * webkitGetAsEntry() 自己挖；readEntries 每轮最多 100 项，必须循环读到空数组。 */
function readEntry(entry) {
  return new Promise((resolve) => {
    const reader = entry.createReader();
    const out = [];
    const step = () => {
      reader.readEntries((batch) => {
        if (!batch.length) { resolve(out); return; }
        out.push(...batch);
        step();
      }, () => resolve(out));
    };
    step();
  });
}

async function collectDropped(entry, prefix, out) {
  if (F.isIgnored(entry.name)) return;      // ._D1.gpx 的扩展名也是 .gpx，必须按名字先滤掉
  if (entry.isFile) {
    if (F.trackExt(entry.name)) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      out.push({ file, path: prefix ? `${prefix}/${entry.name}` : entry.name });
    }
    return;
  }
  if (!entry.isDirectory) return;
  if (prefix) prefix += '/';
  const children = await readEntry(entry);
  for (const child of children) {
    // eslint-disable-next-line no-await-in-loop
    await collectDropped(child, prefix + entry.name, out);
  }
}

async function dropItems(dataTransfer) {
  const items = Array.from(dataTransfer.items || []);
  const entries = items
    .filter((it) => it.kind === 'file' && typeof it.webkitGetAsEntry === 'function')
    .map((it) => it.webkitGetAsEntry())
    .filter(Boolean);

  if (!entries.length || entries.every((e) => e.isFile)) {
    addFiles(dataTransfer.files);
    return;
  }

  // 有目录：先递归收集成一个「临时文件夹树」，和 FSA 的结果同构
  toast('正在读取拖入的文件夹…');
  const picked = [];
  for (const entry of entries) {
    // eslint-disable-next-line no-await-in-loop
    await collectDropped(entry, '', picked);
  }
  if (!picked.length) { toast('没有找到 GPX / FIT'); return; }

  // 单个文件夹拖进来时，它的名字就是根；拖多个时建一个虚拟根，各自成为第一层。
  // 这一步不做对，树里会出现「拖入团 > 拖入团 > ...」这种同名嵌套。
  const single = entries.length === 1 && entries[0].isDirectory;
  const skip = single ? 1 : 0;
  const rootName = single ? entries[0].name : '拖入的文件夹';
  const root = { kind: 'dir', name: rootName, path: '', children: [], expanded: true, count: 0, error: '' };
  for (const { file, path } of picked) {
    const parts = path.split('/');
    const name = parts[parts.length - 1];
    let node = root;
    for (let i = skip; i < parts.length - 1; i += 1) {
      let sub = node.children.find((c) => c.kind === 'dir' && c.name === parts[i]);
      if (!sub) {
        sub = {
          kind: 'dir', name: parts[i], path: node.path ? `${node.path}/${parts[i]}` : parts[i],
          children: [], expanded: true, count: 0, error: '',
        };
        node.children.push(sub);
      }
      node = sub;
    }
    node.children.push({
      kind: 'file', name, path: parts.slice(skip).join('/'), handle: null, file,
      ext: F.trackExt(name), loading: false, error: '',
    });
  }
  F.finalizeTree(root);

  state.folderRoot = root;
  state.folderName = rootName;
  state.folderFilter = '';
  state.folderMeta = { scanned: picked.length, matched: root.count, truncated: false };
  $('#tree-filter').value = '';
  $('#btn-resume').hidden = true;
  updateFolderChrome();
  renderList();
  toast(`找到 ${root.count} 个文件，勾选即上图`);
}

const dropTarget = document.body;
['dragenter', 'dragover'].forEach((type) => dropTarget.addEventListener(type, (ev) => {
  if (!ev.dataTransfer || !Array.from(ev.dataTransfer.types).includes('Files')) return;
  ev.preventDefault();
  dropTarget.classList.add('dropping');
}));
['dragleave', 'drop'].forEach((type) => dropTarget.addEventListener(type, (ev) => {
  if (type === 'drop') {
    ev.preventDefault();
    if (ev.dataTransfer) dropItems(ev.dataTransfer);
  }
  if (type === 'dragleave' && ev.relatedTarget) return;
  dropTarget.classList.remove('dropping');
}));

selectionLine = L.polyline([], {
  renderer: selRenderer, color: '#b9582a', weight: 7, opacity: 0.55, lineCap: 'round',
});

// 调试钩子：便于在真实浏览器里检查地图与状态，不影响功能
window.__studio = {
  state, map, F, folder: F,
  get activeDay() { return activeDay(); },
  drawChart,
};

setBasemap('amap');
renderDetail();
boot();

/* 编辑操作：每个函数都是「旧 day -> 新 day」的纯函数。
 *
 * 统一走「按下标挑点」的实现，这样 FIT 带来的心率、踏频、功率、温度等额外序列
 * 会自动跟着裁剪、反转、拆分、合并同步，不需要在每个算子里面单独处理。
 */
import { makeDay, applyFileAuthorities } from './gpx.js';

export const SERIES_KEYS = ['lon', 'lat', 'ele', 'time'];
export const EXTRA_KEYS = ['hr', 'cadence', 'power', 'temp', 'speed'];

function pickArray(arr, indices) {
  const out = new Float64Array(indices.length);
  for (let k = 0; k < indices.length; k += 1) out[k] = arr[indices[k]];
  return out;
}

function pick(day, indices) {
  const series = {};
  for (const key of SERIES_KEYS) series[key] = pickArray(day[key], indices);
  const extras = {};
  for (const key of EXTRA_KEYS) {
    const src = day.extras && day.extras[key];
    if (src && src.length === day.lon.length) extras[key] = pickArray(src, indices);
  }
  return { series, extras };
}

function build(day, { series, extras }, patch = {}) {
  const next = makeDay({
    id: patch.id !== undefined ? patch.id : day.id,
    name: patch.name !== undefined ? patch.name : day.name,
    date: patch.date !== undefined ? patch.date : day.date,
    note: day.note,
    color: day.color,
    source: day.source,
    path: day.path || '',
    lon: series.lon,
    lat: series.lat,
    ele: series.ele,
    time: series.time,
    extras,
  });
  next.visible = day.visible;
  next.edited = patch.edited !== undefined ? patch.edited : true;
  next.eleSource = day.eleSource || '';
  return next;
}

function range(a, b) {
  const out = new Array(b - a + 1);
  for (let i = a; i <= b; i += 1) out[i - a] = i;
  return out;
}

function clampIndex(n, i) {
  return Math.max(0, Math.min(n - 1, i));
}

export function renameDay(day, name, date) {
  return {
    ...day,
    name,
    date: date !== undefined ? date : day.date,
    edited: true,
  };
}

export function reverseDay(day) {
  const n = day.lon.length;
  const idx = new Array(n);
  for (let i = 0; i < n; i += 1) idx[i] = n - 1 - i;
  const picked = pick(day, idx);
  // 时间随点一起反转会变成递减序列，会把时长算成负数、速度剖面全空。
  // 这里按 min+max-v 把时间轴镜像回递增：间隔与总时长保持不变。
  const t = picked.series.time;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < t.length; i += 1) {
    if (!Number.isFinite(t[i])) continue;
    if (t[i] < min) min = t[i];
    if (t[i] > max) max = t[i];
  }
  if (Number.isFinite(min) && Number.isFinite(max) && max > min) {
    for (let i = 0; i < t.length; i += 1) {
      if (Number.isFinite(t[i])) t[i] = min + max - t[i];
    }
  }
  return build(day, picked);
}

export function sliceDay(day, i0, i1) {
  const n = day.lon.length;
  const a = clampIndex(n, Math.min(i0, i1));
  const b = clampIndex(n, Math.max(i0, i1));
  if (b - a < 1) return day;
  if (a === 0 && b === n - 1) return day;
  return build(day, pick(day, range(a, b)));
}

export function deleteRange(day, i0, i1) {
  const n = day.lon.length;
  const a = clampIndex(n, Math.min(i0, i1));
  const b = clampIndex(n, Math.max(i0, i1));
  if (a === 0 && b === n - 1) return day;
  const idx = [];
  for (let i = 0; i < n; i += 1) if (i < a || i > b) idx.push(i);
  if (idx.length < 2) return day;
  return build(day, pick(day, idx));
}

// 在 index 处断开：前半含 index，后半从 index+1 开始，两段拼起来正好是原轨迹
export function splitDay(day, index) {
  const n = day.lon.length;
  const i = Math.max(1, Math.min(n - 2, index));
  const first = build(day, pick(day, range(0, i)), { name: `${day.name}·a` });
  const second = build(day, pick(day, range(i + 1, n - 1)), {
    id: undefined,
    name: `${day.name}·b`,
  });
  return [first, second];
}

export function mergeDays(a, b) {
  const na = a.lon.length;
  const nb = b.lon.length;
  const series = {};
  for (const key of SERIES_KEYS) {
    const out = new Float64Array(na + nb);
    out.set(a[key], 0);
    out.set(b[key], na);
    series[key] = out;
  }
  const extras = {};
  for (const key of EXTRA_KEYS) {
    const sa = a.extras && a.extras[key];
    const sb = b.extras && b.extras[key];
    if (!sa && !sb) continue;
    const out = new Float64Array(na + nb).fill(NaN);
    if (sa && sa.length === na) out.set(sa, 0);
    if (sb && sb.length === nb) out.set(sb, na);
    extras[key] = out;
  }
  return rejoin(build(a, { series, extras }, { edited: true }), a, b);
}

/**
 * 把两段各自的「累计距离」和「汇总」接起来。
 *
 * makeDay 只认经纬度，会把距离按弦长重算一遍：既比设备记录短（4 秒采样每公里
 * 少十几米），又会在接缝处凭空补一段直线——两段相隔十几公里时这段「直线」还会
 * 被当成骑行。这里直接拼接两段各自的累计距离，第二段整体平移第一段的总里程，
 * 接缝处增量为 0，既不重复计程，也不会被算进运动时间。
 *
 * 汇总同理：运动时间相加、总时长取合并后的首末跨度、极速取两者较大。统一走
 * applyFileAuthorities，保证 summary / moving / duration 三处口径一致；否则
 * 面板显示 17 km/h，导出的 FIT 里却写着 6 km/h。
 */
function rejoin(merged, a, b) {
  const na = a.lon.length;
  const nb = b.lon.length;
  const dist = new Float64Array(na + nb);
  const base = a.dist[na - 1];
  const b0 = b.dist[0];
  for (let i = 0; i < na; i += 1) dist[i] = a.dist[i];
  for (let i = 0; i < nb; i += 1) dist[na + i] = base + (b.dist[i] - b0);

  const sa = a.summary || {};
  const sb = b.summary || {};
  // 只有两段都有该字段才相加，缺一段就交给 recompute 的估算，免得把半边当全部
  const sum = (x, y) => (Number.isFinite(x) && Number.isFinite(y) ? x + y : null);
  const maxSpeed = Math.max(
    Number.isFinite(sa.maxSpeed) ? sa.maxSpeed : 0,
    Number.isFinite(sb.maxSpeed) ? sb.maxSpeed : 0,
  );

  applyFileAuthorities(merged, {
    dist,
    distance: dist[na + nb - 1],
    timer: sum(sa.timer, sb.timer),
    elapsed: Number.isFinite(merged.duration) ? merged.duration / 1000 : null,
    ascent: sum(a.ascent, b.ascent),
    descent: sum(a.descent, b.descent),
    maxSpeed: maxSpeed > 0 ? maxSpeed : null,
  });
  // 两段都来自文件才算 file；只要有一段是几何估算，就老实标 estimate
  merged.distSource = a.distSource === 'file' && b.distSource === 'file' ? 'file' : 'estimate';
  return merged;
}

export function translateDay(day, dLon, dLat) {
  const series = {
    lon: Float64Array.from(day.lon),
    lat: Float64Array.from(day.lat),
    ele: day.ele,
    time: day.time,
  };
  for (let i = 0; i < series.lon.length; i += 1) {
    series.lon[i] += dLon;
    series.lat[i] += dLat;
  }
  const extras = { ...day.extras };
  return build(day, { series, extras });
}

// 橡皮带位移：以 center 为中心，在 ±window 个点内按余弦权重衰减位移。
// 单独抽出来，拖拽时的实时预览和最终落库走同一套数学，避免两处实现漂移。
export function applyRubberBand(workLon, workLat, baseLon, baseLat, center, windowSize, dLon, dLat) {
  const n = baseLon.length;
  const w = Math.max(1, windowSize);
  const from = Math.max(0, center - w);
  const to = Math.min(n - 1, center + w);
  for (let i = from; i <= to; i += 1) {
    const t = Math.abs(i - center) / w;
    const weight = 0.5 * (1 + Math.cos(Math.PI * Math.min(1, t)));
    workLon[i] = baseLon[i] + dLon * weight;
    workLat[i] = baseLat[i] + dLat * weight;
  }
  return [from, to];
}

export function deformDay(baseDay, center, windowSize, dLon, dLat) {
  const series = {
    lon: Float64Array.from(baseDay.lon),
    lat: Float64Array.from(baseDay.lat),
    ele: baseDay.ele,
    time: baseDay.time,
  };
  applyRubberBand(series.lon, series.lat, baseDay.lon, baseDay.lat, center, windowSize, dLon, dLat);
  return build(baseDay, { series, extras: { ...baseDay.extras } });
}

// 把新算出来的高程数组装回 day，并标记来源
export function withElevation(day, ele, sourceLabel) {
  const series = { lon: day.lon, lat: day.lat, ele, time: day.time };
  const next = build(day, { series, extras: { ...day.extras } }, { edited: day.edited });
  next.eleSource = sourceLabel || '在线高程';
  return next;
}

/* 整条复制（深拷贝数组）。用于覆盖高程前的「另存为副本」：
 * 原件保留原有高程留在列表里，当前这条再被覆盖，两份数据并存。 */
export function duplicateDay(day, name) {
  const next = makeDay({
    name: name || `${day.name} · 副本`,
    date: day.date,
    note: day.note,
    color: day.color,
    source: day.source,
    lon: Float64Array.from(day.lon),
    lat: Float64Array.from(day.lat),
    ele: Float64Array.from(day.ele),
    time: Float64Array.from(day.time),
    extras: day.extras,
  });
  next.visible = day.visible;
  next.edited = day.edited;
  next.eleSource = day.eleSource || '';
  // 副本是照抄，文件自带的汇总统计也得照抄，否则同一份数据会出现两套数字
  if (day.summary) {
    next.summary = { ...day.summary };
    next.dist = Float64Array.from(day.dist);
    next.total = day.total;
    next.moving = day.moving;
    next.duration = day.duration;
    next.distSource = day.distSource;
  }
  if (day.ascentSource === 'file') {
    next.ascent = day.ascent;
    next.descent = day.descent;
    next.ascentSource = 'file';
  }
  return next;
}

/* GPX 解析、统计与几何工具。纯函数，不碰 DOM 以外的东西。
 * 内部数据表示：每条轨迹用 4 个平行数组 lon / lat / ele / time（Float64Array）。
 * 时间用毫秒时间戳，缺失记 NaN；高程缺失也记 NaN。
 */
export const EARTH_R = 6371008.8;

// 相邻记录间隔超过这个秒数，视为停车或码表暂停，不计入骑行时长。
// 1 Hz 记录下骑行中不会出现 30 s 空档；取 30 s 时与 FIT 自带的
// total_timer_time 相比，中位偏差约 1.5%，最大 6%。
export const MOVE_GAP = 30;

export function haversine(lon1, lat1, lon2, lat2) {
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(Math.max(0, a))));
}

let seq = 0;
export function nextId(prefix = 'day') {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq}`;
}

/* ---------------------------------------------------------------- 统计 */

export function recompute(day) {
  const n = day.lon.length;
  const dist = new Float64Array(n);
  let total = 0;
  for (let i = 1; i < n; i += 1) {
    total += haversine(day.lon[i - 1], day.lat[i - 1], day.lon[i], day.lat[i]);
    dist[i] = total;
  }
  day.dist = dist;
  day.total = total;
  day.pointCount = n;

  let eleCount = 0;
  for (let i = 0; i < n; i += 1) if (Number.isFinite(day.ele[i])) eleCount += 1;
  day.hasEle = eleCount > n * 0.5;

  if (day.hasEle) {
    // 爬升/下降不能用「相邻两点高差」直接累加：
    // 一是 GPS 高程抖动会让数值虚高，二是插值补出来的高程每步增量极小（远小于 1 m），
    // 按单步阈值过滤会一律判为 0。这里先按水平距离平滑，再固定间距重采样，最后滞回累计。
    const smoothed = smoothByDistance(day.dist, day.ele, 80);
    const { up, down } = ascentByHysteresis(day.dist, smoothed, 20, 3);
    day.ascent = up;
    day.descent = down;
  } else {
    day.ascent = null;
    day.descent = null;
  }

  let t0 = NaN;
  let t1 = NaN;
  for (let i = 0; i < n; i += 1) {
    if (Number.isFinite(day.time[i])) { if (!Number.isFinite(t0)) t0 = day.time[i]; t1 = day.time[i]; }
  }
  day.startTime = t0;
  day.endTime = t1;
  day.duration = Number.isFinite(t0) && Number.isFinite(t1) ? Math.max(0, t1 - t0) : null;

  // 骑行时长：剔除停车与暂停的长空档。duration 是首末时间戳之差，含午饭、
  // 等人、拍照等全部静置时间；按它算均速会系统性偏低三到六成，与码表口径不符。
  let moving = 0;
  for (let i = 1; i < n; i += 1) {
    const dt = (day.time[i] - day.time[i - 1]) / 1000;
    if (dt > 0 && dt <= MOVE_GAP) moving += dt;
  }
  day.moving = moving > 0 ? moving * 1000 : null;
  return day;
}

export function makeDay({
  id, name, date = '', color, lon, lat, ele, time, source = '', note = '', path = '', extras = null,
}) {
  const n = lon.length;
  const day = {
    id: id || nextId(),
    name,
    date,
    note,
    source,
    color,
    // 相对文件夹路径（如「青甘/D1.gpx」），只有从文件夹树载入的轨迹才有；
    // 编辑算子一律原样带过去，否则改完一条轨迹它就会掉回「其他」分组。
    path,
    visible: true,
    edited: false,
    eleSource: '',
    lon: lon instanceof Float64Array ? lon : Float64Array.from(lon),
    lat: lat instanceof Float64Array ? lat : Float64Array.from(lat),
    ele: ele instanceof Float64Array ? ele : Float64Array.from(ele || new Array(n).fill(NaN)),
    time: time instanceof Float64Array ? time : Float64Array.from(time || new Array(n).fill(NaN)),
    extras: {},
  };
  if (extras) {
    for (const key of Object.keys(extras)) {
      const arr = extras[key];
      if (arr && arr.length === n) day.extras[key] = arr instanceof Float64Array ? arr : Float64Array.from(arr);
    }
  }
  return recompute(day);
}

/* ---------------------------------------------------------------- 解析 */

const TRKPT_RE = /<(?:[\w.-]+:)?trkpt\b([^>]*?)\/>|<(?:[\w.-]+:)?trkpt\b([^>]*)>([\s\S]*?)<\/(?:[\w.-]+:)?trkpt>/g;
const RTEPT_RE = /<(?:[\w.-]+:)?rtept\b([^>]*?)\/>|<(?:[\w.-]+:)?rtept\b([^>]*)>([\s\S]*?)<\/(?:[\w.-]+:)?rtept>/g;

function attr(block, key) {
  const m = new RegExp(`${key}\\s*=\\s*"([^"]*)"`).exec(block);
  return m ? Number(m[1]) : NaN;
}

export function parseGPX(text, { fallbackName = '未命名轨迹' } = {}) {
  let lon = [];
  let lat = [];
  let ele = [];
  let time = [];

  const collect = (re) => {
    const lons = [];
    const lats = [];
    const eles = [];
    const times = [];
    re.lastIndex = 0;
    let m = re.exec(text);
    while (m) {
      const block = m[1] !== undefined ? m[1] : m[2];
      const body = m[3] || '';
      const x = attr(block, 'lon');
      const y = attr(block, 'lat');
      if (Number.isFinite(x) && Number.isFinite(y)) {
        lons.push(x);
        lats.push(y);
        const em = /<(?:[\w.-]+:)?ele>\s*([-\d.eE+]+)\s*<\//.exec(body);
        eles.push(em ? Number(em[1]) : NaN);
        const tm = /<(?:[\w.-]+:)?time>\s*([^<]+?)\s*<\//.exec(body);
        times.push(tm ? Date.parse(tm[1]) : NaN);
      }
      m = re.exec(text);
    }
    return { lons, lats, eles, times };
  };

  const track = collect(TRKPT_RE);
  if (track.lons.length >= 2) {
    lon = track.lons; lat = track.lats; ele = track.eles; time = track.times;
  } else {
    const route = collect(RTEPT_RE);
    lon = route.lons; lat = route.lats; ele = route.eles; time = route.times;
  }

  if (lon.length < 2) throw new Error('文件里没有可用的轨迹点');

  let name = fallbackName;
  const nm = /<(?:[\w.-]+:)?trk>[\s\S]*?<(?:[\w.-]+:)?name>\s*([^<]+?)\s*<\//.exec(text)
    || /<metadata>[\s\S]*?<(?:[\w.-]+:)?name>\s*([^<]+?)\s*<\//.exec(text);
  if (nm && nm[1] && !/行者骑行软件/.test(nm[1])) name = nm[1];

  return { name, lon, lat, ele, time };
}

/* ---------------------------------------------------------------- 序列化 */

function fmtNum(v, digits) {
  return Number(v).toFixed(digits);
}

export function toGPX(day, { creator = 'Route Studio' } = {}) {
  const lines = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push('<gpx xmlns="http://www.topografix.com/GPX/1/1" version="1.1" creator="' + creator + '">');
  lines.push('  <metadata>');
  lines.push('    <name>' + escapeXml(day.name) + '</name>');
  if (day.date) lines.push('    <time>' + day.date + 'T00:00:00Z</time>');
  lines.push('  </metadata>');
  lines.push('  <trk>');
  lines.push('    <name>' + escapeXml(day.name) + '</name>');
  lines.push('    <trkseg>');
  for (let i = 0; i < day.lon.length; i += 1) {
    lines.push('      <trkpt lat="' + fmtNum(day.lat[i], 7) + '" lon="' + fmtNum(day.lon[i], 7) + '">');
    if (Number.isFinite(day.ele[i])) lines.push('        <ele>' + fmtNum(day.ele[i], 1) + '</ele>');
    if (Number.isFinite(day.time[i])) lines.push('        <time>' + new Date(day.time[i]).toISOString() + '</time>');
    lines.push('      </trkpt>');
  }
  lines.push('    </trkseg>');
  lines.push('  </trk>');
  lines.push('</gpx>');
  return lines.join('\n');
}

export function escapeXml(s) {
  return String(s).replace(/[<>&"']/g, (c) => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;',
  }[c]));
}

/* ---------------------------------------------------------------- 几何 */

// Ramer–Douglas–Peucker，返回保留点的下标。坐标先按纬度余弦缩放到近似等距，
// 再与以米为单位的容差比较，避免经度在高纬度被低估。
export function simplifyIndex(lon, lat, toleranceMeters) {
  const n = lon.length;
  if (n <= 2 || !(toleranceMeters > 0)) {
    const all = new Array(n);
    for (let i = 0; i < n; i += 1) all[i] = i;
    return all;
  }
  let latSum = 0;
  for (let i = 0; i < n; i += 1) latSum += lat[i];
  const kx = Math.cos((latSum / n) * Math.PI / 180) * 111320;
  const ky = 110540;
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  for (let i = 0; i < n; i += 1) { xs[i] = lon[i] * kx; ys[i] = lat[i] * ky; }

  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const tol2 = toleranceMeters * toleranceMeters;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    if (b - a < 2) continue;
    const ax = xs[a];
    const ay = ys[a];
    const dx = xs[b] - ax;
    const dy = ys[b] - ay;
    const segLen2 = dx * dx + dy * dy;
    let best = -1;
    let bestD = -1;
    for (let i = a + 1; i < b; i += 1) {
      let d;
      if (segLen2 === 0) {
        d = (xs[i] - ax) ** 2 + (ys[i] - ay) ** 2;
      } else {
        let t = ((xs[i] - ax) * dx + (ys[i] - ay) * dy) / segLen2;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        d = (xs[i] - ax - t * dx) ** 2 + (ys[i] - ay - t * dy) ** 2;
      }
      if (d > bestD) { bestD = d; best = i; }
    }
    if (bestD > tol2) {
      keep[best] = 1;
      stack.push([a, best], [best, b]);
    }
  }

  const out = [];
  for (let i = 0; i < n; i += 1) if (keep[i]) out.push(i);
  return out;
}

export function decimateIndex(n, maxPoints) {
  if (n <= maxPoints) {
    const all = new Array(n);
    for (let i = 0; i < n; i += 1) all[i] = i;
    return all;
  }
  const step = (n - 1) / (maxPoints - 1);
  const out = [];
  for (let k = 0; k < maxPoints; k += 1) out.push(Math.round(k * step));
  out[out.length - 1] = n - 1;
  return out;
}

export function indexAtRatio(day, ratio) {
  const n = day.lon.length;
  if (n < 2) return 0;
  const r = Math.min(1, Math.max(0, ratio));
  return Math.min(n - 1, Math.round(r * (n - 1)));
}

// 速度曲线（km/h），用于没有高程数据时的剖面。
// 用 ±10 点的距离差除以时间差，而不是相邻两点：单个 GPS 跳点不会把整张图压平。
export function speedProfile(day) {
  const n = day.lon.length;
  const out = new Float64Array(n).fill(NaN);
  if (!Number.isFinite(day.startTime)) return out;
  const half = 10;
  for (let i = 0; i < n; i += 1) {
    const j0 = Math.max(0, i - half);
    const j1 = Math.min(n - 1, i + half);
    const dt = (day.time[j1] - day.time[j0]) / 1000;
    if (!(dt > 0) || dt > 1800) continue;
    const v = ((day.dist[j1] - day.dist[j0]) / dt) * 3.6;
    if (v > 120) continue; // 明显是定位跳变，不进曲线
    out[i] = v;
  }
  return out;
}

/* 按水平距离做滑动平均。窗口用米而不是点数，这样不同采样密度的轨迹
 * （1 Hz 记录 vs 600 m 插值）能得到同等强度的平滑。 */
export function smoothByDistance(dist, ele, win) {
  const n = ele.length;
  if (!(win > 0)) return ele;
  const out = new Float64Array(n).fill(NaN);
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < n; i += 1) {
    const d = dist[i];
    while (lo < n - 1 && dist[lo] < d - win) lo += 1;
    while (hi < n - 1 && dist[hi] < d + win) hi += 1;
    let sum = 0;
    let count = 0;
    for (let k = lo; k <= hi; k += 1) {
      if (Number.isFinite(ele[k])) { sum += ele[k]; count += 1; }
    }
    if (count) out[i] = sum / count;
  }
  return out;
}

/* 按固定水平间距重采样高程，再用滞回法累计爬升/下降。
 * step：重采样间距（米）；hysteresis：累计前的净变化门槛（米）。
 * 滞回的意思是：从锚点涨够 h 才把这段算作爬升并把锚点抬到当前值，
 * 这样在门槛以下的来回抖动不会被反复计入。 */
export function ascentByHysteresis(dist, ele, step = 20, hysteresis = 1) {
  const n = ele.length;
  if (n < 2 || !(dist[n - 1] > 0)) return { up: 0, down: 0 };

  // 先找到第一个有效高程作为起点
  let start = -1;
  for (let i = 0; i < n; i += 1) if (Number.isFinite(ele[i])) { start = i; break; }
  if (start < 0) return { up: 0, down: 0 };

  const sampleAt = (d) => {
    let lo = start;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (dist[mid] < d) lo = mid + 1;
      else hi = mid;
    }
    const i1 = lo;
    const i0 = Math.max(start, i1 - 1);
    const d0 = dist[i0];
    const d1 = dist[i1];
    const e0 = ele[i0];
    const e1 = ele[i1];
    if (Number.isFinite(e0) && Number.isFinite(e1) && d1 > d0) {
      const t = Math.min(1, Math.max(0, (d - d0) / (d1 - d0)));
      return e0 + (e1 - e0) * t;
    }
    if (Number.isFinite(e1)) return e1;
    if (Number.isFinite(e0)) return e0;
    return NaN;
  };

  const total = dist[n - 1] - dist[start];
  const count = Math.max(2, Math.min(20000, Math.ceil(total / step) + 1));
  const fine = total / (count - 1);

  let up = 0;
  let down = 0;
  let anchor = NaN;
  let lastGood = NaN;
  for (let k = 0; k < count; k += 1) {
    const d = dist[start] + k * fine;
    const e = sampleAt(d);
    if (!Number.isFinite(e)) continue;
    if (!Number.isFinite(anchor)) { anchor = e; lastGood = e; continue; }
    if (e - anchor >= hysteresis) {
      up += e - anchor;
      anchor = e;
    } else if (anchor - e >= hysteresis) {
      down += anchor - e;
      anchor = e;
    }
    lastGood = e;
  }
  // 收尾：最后一段不足门槛的净变化也计入，避免总差被系统性低估
  if (Number.isFinite(anchor) && Number.isFinite(lastGood)) {
    if (lastGood > anchor) up += lastGood - anchor;
    else if (lastGood < anchor) down += anchor - lastGood;
  }
  return { up, down };
}

// 坡度（%）：用固定水平窗口的高程差除以水平距离。
// 窗口太短会把高程噪声放大成尖刺（1 Hz 记录下 30 m 窗口能飙到 ±6%），
// 取 150 m 左右才接近骑行者实际体感的坡度。
export function slopeProfile(day) {
  const n = day.lon.length;
  const out = new Float64Array(n).fill(NaN);
  if (!day.hasEle) return out;
  const half = 75;
  const smoothed = smoothByDistance(day.dist, day.ele, 20);
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < n; i += 1) {
    const d = day.dist[i];
    while (lo < n - 1 && day.dist[lo] < d - half) lo += 1;
    while (hi < n - 1 && day.dist[hi] < d + half) hi += 1;
    const dd = day.dist[hi] - day.dist[lo];
    if (dd < 60) continue;
    const de = smoothed[hi] - smoothed[lo];
    if (!Number.isFinite(de)) continue;
    out[i] = (de / dd) * 100;
  }
  return out;
}

export function formatDuration(ms) {  if (!Number.isFinite(ms)) return '—';
  const total = Math.round(ms / 60000);
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h > 0 ? `${h} h ${String(m).padStart(2, '0')} m` : `${m} min`;
}

export function formatKm(meters) {
  if (!Number.isFinite(meters)) return '—';
  return (meters / 1000).toFixed(meters < 10000 ? 1 : 0);
}

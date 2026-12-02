/* 海拔数据请求。
 *
 * 轨迹文件常常没有高程（行者导出的 GPX 就只带时间），这里按距离重采样后向公开
 * DEM 服务批量查询，再把结果线性插值回每个原始点。
 *
 * 只能选带 CORS 头的服务，否则浏览器会拦掉响应：
 *   - Open-Meteo        有 Access-Control-Allow-Origin: *，600 次/分，默认首选
 *   - Open-Elevation    有 CORS，但匿名额度按月计，容易先耗尽
 *   - OpenTopoData      不返回 CORS 头，需要自建代理或本地实例（填自定义端点）
 */

export const PROVIDERS = {
  open_meteo: {
    id: 'open_meteo',
    name: 'Open-Meteo',
    endpoint: 'https://api.open-meteo.com/v1/elevation',
    maxPerRequest: 100,
    minInterval: 0,
    timeout: 12000,
    note: 'Copernicus DEM，全球覆盖，单次最多 100 点，限速 600 次/分。',
  },
  open_elevation: {
    id: 'open_elevation',
    name: 'Open-Elevation',
    endpoint: 'https://api.open-elevation.com/api/v1/lookup',
    maxPerRequest: 100,
    minInterval: 250,
    timeout: 20000,
    note: 'SRTM 合成数据，免密钥；匿名额度按月计，可能提前用尽。',
  },
  opentopodata: {
    id: 'opentopodata',
    name: 'OpenTopoData（需自建代理）',
    endpoint: 'https://api.opentopodata.org/v1/srtm30m?locations=',
    maxPerRequest: 100,
    minInterval: 1100,
    timeout: 20000,
    note: '精度更高，但官方实例不返回 CORS 头，需在自定义端点填代理地址。',
  },
  custom: {
    id: 'custom',
    name: '自定义端点（自建 / 代理）',
    endpoint: '',
    maxPerRequest: 100,
    minInterval: 800,
    timeout: 20000,
    note: '支持 POST JSON {locations:[{latitude,longitude}]}，或 GET ?locations=lat,lon|lat,lon。',
  },
};

const DEFAULT_ORDER = ['open_meteo', 'open_elevation'];

const cache = new Map();
const CACHE_LIMIT = 60000;

function cacheKey(lat, lon) {
  return `${lat.toFixed(5)},${lon.toFixed(5)}`;
}

function remember(key, value) {
  if (cache.size > CACHE_LIMIT) cache.clear();
  cache.set(key, value);
}

/** 按累计距离等间隔挑样本点，返回下标数组（含首末点）。 */
export function sampleIndices(dist, spacing) {
  const n = dist.length;
  if (n < 2) return [0];
  const total = dist[n - 1];
  if (!(total > 0)) return [0, n - 1];
  const step = Math.max(1, spacing);
  const count = Math.max(2, Math.min(4000, Math.ceil(total / step) + 1));
  const out = [0];
  let cursor = 1;
  for (let k = 1; k < count - 1; k += 1) {
    const target = (total * k) / (count - 1);
    while (cursor < n - 1 && dist[cursor] < target) cursor += 1;
    if (out[out.length - 1] !== cursor) out.push(cursor);
  }
  if (out[out.length - 1] !== n - 1) out.push(n - 1);
  return out;
}

function buildRequest(provider, points, endpoint) {
  if (provider.id === 'open_elevation') {
    return {
      url: provider.endpoint,
      init: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          locations: points.map((p) => ({
            latitude: Number(p[1].toFixed(6)),
            longitude: Number(p[0].toFixed(6)),
          })),
        }),
      },
    };
  }

  if (provider.id === 'open_meteo') {
    const lat = points.map((p) => p[1].toFixed(6)).join(',');
    const lon = points.map((p) => p[0].toFixed(6)).join(',');
    return {
      url: `${provider.endpoint}?latitude=${lat}&longitude=${lon}`,
      init: { method: 'GET' },
    };
  }

  // opentopodata / 自定义：把坐标串进 locations 参数
  const base = (endpoint || provider.endpoint).replace(/\/$/, '');
  const coords = points.map((p) => `${p[1].toFixed(6)},${p[0].toFixed(6)}`).join('|');
  if (base.includes('{locations}')) {
    return { url: base.replace('{locations}', coords), init: { method: 'GET' } };
  }
  const separator = base.includes('?') ? '&' : '?';
  const url = base.includes('locations=') ? `${base}${coords}` : `${base}${separator}locations=${coords}`;
  return { url, init: { method: 'GET' } };
}

function parseResponse(provider, json, expected) {
  if (!json) throw new Error('服务返回空响应');
  if (provider.id === 'open_meteo') {
    if (!Array.isArray(json.elevation)) throw new Error(json.reason || '返回格式不是 Open-Meteo 格式');
    return json.elevation.map((v) => (typeof v === 'number' ? v : NaN));
  }
  if (Array.isArray(json.results)) {
    return json.results.map((r) => (typeof r.elevation === 'number' ? r.elevation : NaN));
  }
  if (Array.isArray(json)) return json.map((r) => (typeof r === 'number' ? r : NaN));
  if (json.error) throw new Error(String(json.error));
  throw new Error(`无法识别的返回格式（期望 ${expected} 个点）`);
}

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** 带超时的 fetch。网络卡住时浏览器可能一直不返回，
 *  没有这层保护界面会永远停在「0/1 批」上，用户既看不到错误也没法继续。 */
async function fetchWithTimeout(url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const outer = init?.signal;
  const onAbort = () => controller.abort();
  if (outer) {
    if (outer.aborted) controller.abort();
    else outer.addEventListener('abort', onAbort, { once: true });
  }
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (err.name === 'AbortError') {
      // 区分「用户取消」与「超时」：用户取消要继续向上抛，超时则换源重试
      if (outer?.aborted) throw new Error('已取消');
      throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒无响应）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (outer) outer.removeEventListener('abort', onAbort);
  }
}

async function fetchWithProvider(day, provider, opts) {
  const spacing = opts.spacing || 120;
  const maxRequests = opts.maxRequests || 40;
  const endpoint = opts.endpoint || '';
  const onProgress = opts.onProgress || (() => {});

  const n = day.lon.length;
  if (n < 2) throw new Error('轨迹点太少，无法补海拔');
  if (!day.dist) throw new Error('缺少累计距离，无法重采样');

  let indices = sampleIndices(day.dist, spacing);
  const perRequest = provider.maxPerRequest;
  const cap = perRequest * maxRequests;
  if (indices.length > cap) {
    const total = day.dist[n - 1];
    indices = sampleIndices(day.dist, Math.max(spacing, (total / (cap - 1)) * 1.02));
  }

  const points = indices.map((i) => [day.lon[i], day.lat[i]]);
  const values = new Float64Array(points.length).fill(NaN);

  let cached = 0;
  const pending = [];
  for (let k = 0; k < points.length; k += 1) {
    const key = cacheKey(points[k][1], points[k][0]);
    if (cache.has(key)) {
      values[k] = cache.get(key);
      cached += 1;
    } else {
      pending.push(k);
    }
  }

  const batches = [];
  for (let k = 0; k < pending.length; k += perRequest) {
    batches.push(pending.slice(k, k + perRequest));
  }

  let requests = 0;
  let lastAt = 0;
  onProgress({ phase: 'start', done: 0, total: batches.length, points: points.length, cached, provider: provider.name });

  for (let b = 0; b < batches.length; b += 1) {
    if (opts.signal?.aborted) throw new Error('已取消');
    const batch = batches[b];
    const { url, init } = buildRequest(provider, batch.map((k) => points[k]), endpoint);

    let attempt = 0;
    let result = null;
    let lastError = null;
    while (attempt < 2 && !result) {
      attempt += 1;
      const wait = Math.max(0, provider.minInterval - (Date.now() - lastAt));
      if (wait > 0) await sleep(wait);
      try {
        const res = await fetchWithTimeout(url, { ...init, signal: opts.signal }, provider.timeout || 20000);
        lastAt = Date.now();
        requests += 1;
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          if (res.status === 429) {
            throw new Error(/quota|allowance|exceed/i.test(text)
              ? `${provider.name} 的匿名配额已用尽`
              : `${provider.name} 触发限速（HTTP 429）`);
          }
          throw new Error(`HTTP ${res.status}${text ? ` · ${text.slice(0, 70)}` : ''}`);
        }
        const json = await res.json();
        const parsed = parseResponse(provider, json, batch.length);
        if (parsed.length !== batch.length) {
          throw new Error(`返回 ${parsed.length} 个点，期望 ${batch.length}`);
        }
        result = parsed;
      } catch (err) {
        lastError = err;
        if (err.name === 'AbortError' || /已取消/.test(err.message)) throw new Error('已取消');
        // 配额已用尽 / 服务不可达，重试同一个源没有意义，直接交给上层换源
        if (/配额|429|超时|Failed to fetch|NetworkError/i.test(err.message)) break;
        if (attempt < 2) await sleep(700);
      }
    }
    if (!result) throw new Error(lastError?.message || '请求失败');

    for (let j = 0; j < batch.length; j += 1) {
      const k = batch[j];
      const v = result[j];
      values[k] = v;
      if (Number.isFinite(v)) remember(cacheKey(points[k][1], points[k][0]), v);
    }
    onProgress({ phase: 'fetch', done: b + 1, total: batches.length, points: points.length, cached, provider: provider.name });
  }

  // 线性插值回全部原始点
  const ele = new Float64Array(n).fill(NaN);
  const valid = [];
  for (let k = 0; k < values.length; k += 1) {
    if (Number.isFinite(values[k])) valid.push(k);
  }
  if (!valid.length) throw new Error('没有取到任何有效高程，请换个数据源再试');

  let vi = 0;
  for (let i = 0; i < n; i += 1) {
    const d = day.dist[i];
    while (vi + 1 < valid.length && day.dist[indices[valid[vi + 1]]] < d) vi += 1;
    const k0 = valid[vi];
    const k1 = valid[Math.min(valid.length - 1, vi + 1)];
    if (k0 === k1) {
      ele[i] = values[k0];
      continue;
    }
    const d0 = day.dist[indices[k0]];
    const d1 = day.dist[indices[k1]];
    const t = d1 > d0 ? Math.min(1, Math.max(0, (d - d0) / (d1 - d0))) : 0;
    ele[i] = values[k0] + (values[k1] - values[k0]) * t;
  }

  return { ele, sampled: points.length, requests, cached, provider: provider.name };
}

/**
 * 为一条轨迹补海拔。首选源失败时自动换下一个可用源。
 * @param {object} day 需要 dist、lon、lat
 * @param {object} opts {provider, spacing, maxRequests, endpoint, onProgress, signal, fallback}
 */
export async function fetchElevation(day, opts = {}) {
  const primary = opts.provider
    ? (typeof opts.provider === 'string' ? PROVIDERS[opts.provider] : opts.provider)
    : PROVIDERS.open_meteo;
  const chosen = primary || PROVIDERS.open_meteo;

  const order = [chosen];
  if (opts.fallback !== false) {
    for (const id of DEFAULT_ORDER) {
      const p = PROVIDERS[id];
      if (p && p.id !== chosen.id) order.push(p);
    }
  }

  const tried = [];
  let lastError = null;
  for (const provider of order) {
    if (provider.id === 'custom' && !opts.endpoint) continue;
    tried.push(provider.name);
    try {
      const result = await fetchWithProvider(day, provider, opts);
      return { ...result, fellBack: provider.id !== chosen.id, tried };
    } catch (err) {
      if (/已取消/.test(err.message)) throw err;
      lastError = err;
      if (provider !== order[order.length - 1]) {
        opts.onProgress?.({ phase: 'fallback', from: provider.name, reason: err.message });
      }
    }
  }
  const detail = tried.length > 1 ? `（已尝试 ${tried.join('、')}）` : '';
  throw new Error(`${lastError?.message || '请求失败'}${detail}`);
}

export function clearElevationCache() {
  cache.clear();
}

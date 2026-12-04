/* FIT 二进制格式读写。
 *
 * FIT 是 Garmin 的运动文件格式：14 字节文件头 + 一系列「定义消息 / 数据消息」+ 2 字节 CRC。
 * 这里只实现轨迹相关的最小可用子集，但解析器能吃掉整个文件、跳过不认识的消息，
 * 因此佳明、行者、Wahoo 等设备导出的活动文件都能读。
 *
 * 参考：Garmin FIT SDK 的 profile 定义（字段号、缩放、偏移、枚举值均已按官方 profile 核对）。
 */

export const FIT_EPOCH = 631065600; // 1989-12-31T00:00:00Z 对应的 Unix 秒

/* ------------------------------------------------------------ 基础类型 */

const BASE = {
  0x00: { name: 'enum', size: 1 },
  0x01: { name: 'sint8', size: 1 },
  0x02: { name: 'uint8', size: 1 },
  0x83: { name: 'sint16', size: 2 },
  0x84: { name: 'uint16', size: 2 },
  0x85: { name: 'sint32', size: 4 },
  0x86: { name: 'uint32', size: 4 },
  0x07: { name: 'string', size: 1 },
  0x88: { name: 'float32', size: 4 },
  0x89: { name: 'float64', size: 8 },
  0x0A: { name: 'uint8z', size: 1 },
  0x8B: { name: 'uint16z', size: 2 },
  0x8C: { name: 'uint32z', size: 4 },
  0x0D: { name: 'byte', size: 1 },
  0x8E: { name: 'sint64', size: 8 },
  0x8F: { name: 'uint64', size: 8 },
  0x90: { name: 'uint64z', size: 8 },
};

// 各基础类型表示「无效」的哨兵值
const INVALID = {
  0x00: 0xff,
  0x01: 0x7f,
  0x02: 0xff,
  0x83: 0x7fff,
  0x84: 0xffff,
  0x85: 0x7fffffff,
  0x86: 0xffffffff,
  0x0a: 0,
  0x8b: 0,
  0x8c: 0,
  0x88: 0xffffffff,
  0x89: 0xffffffffffffffffn,
  0x8e: 0x7fffffffffffffffn,
  0x8f: 0xffffffffffffffffn,
  0x90: 0,
  0x0d: 0xff,
};

/* ------------------------------------------------------------ 字段表
 * 只列我们真正要用的消息；其余消息按「未知」处理并跳过，不影响解析。
 */
const MESSAGES = {
  0: {
    name: 'file_id',
    fields: {
      0: 'type', 1: 'manufacturer', 2: 'product', 3: 'serial_number',
      4: 'time_created', 5: 'number', 8: 'product_name',
    },
  },
  20: {
    name: 'record',
    fields: {
      253: 'timestamp', 0: 'position_lat', 1: 'position_long',
      2: 'altitude', 3: 'heart_rate', 4: 'cadence', 5: 'distance',
      6: 'speed', 7: 'power', 9: 'grade', 13: 'temperature',
      73: 'enhanced_speed', 78: 'enhanced_altitude',
    },
  },
  18: {
    name: 'session',
    fields: {
      253: 'timestamp', 0: 'event', 1: 'event_type', 2: 'start_time',
      3: 'start_position_lat', 4: 'start_position_long', 5: 'sport',
      6: 'sub_sport', 7: 'total_elapsed_time', 8: 'total_timer_time',
      9: 'total_distance', 11: 'total_calories', 14: 'avg_speed',
      15: 'max_speed', 16: 'avg_heart_rate', 17: 'max_heart_rate',
      18: 'avg_cadence', 19: 'max_cadence', 20: 'avg_power', 21: 'max_power',
      22: 'total_ascent', 23: 'total_descent', 25: 'first_lap_index',
      26: 'num_laps', 34: 'normalized_power',
      124: 'enhanced_avg_speed', 125: 'enhanced_max_speed',
      126: 'enhanced_avg_altitude', 127: 'enhanced_min_altitude',
      128: 'enhanced_max_altitude',
    },
  },
  19: {
    name: 'lap',
    fields: {
      253: 'timestamp', 0: 'event', 1: 'event_type', 2: 'start_time',
      3: 'start_position_lat', 4: 'start_position_long',
      5: 'end_position_lat', 6: 'end_position_long',
      7: 'total_elapsed_time', 8: 'total_timer_time', 9: 'total_distance',
      13: 'avg_speed', 14: 'max_speed', 17: 'avg_cadence', 18: 'max_cadence',
      19: 'avg_power', 20: 'max_power', 22: 'total_ascent', 23: 'total_descent',
    },
  },
  34: {
    name: 'activity',
    fields: {
      253: 'timestamp', 0: 'total_timer_time', 1: 'num_sessions',
      2: 'type', 3: 'event', 4: 'event_type', 5: 'local_timestamp',
    },
  },
};

// 需要除以 scale / 减去 offset 的字段：fieldName -> [scale, offset]
const SCALED = {
  altitude: [5, 500],
  enhanced_altitude: [5, 500],
  enhanced_avg_altitude: [5, 500],
  enhanced_min_altitude: [5, 500],
  enhanced_max_altitude: [5, 500],
  distance: [100, 0],
  total_distance: [100, 0],
  speed: [1000, 0],
  enhanced_speed: [1000, 0],
  avg_speed: [1000, 0],
  max_speed: [1000, 0],
  enhanced_avg_speed: [1000, 0],
  enhanced_max_speed: [1000, 0],
  total_elapsed_time: [1000, 0],
  total_timer_time: [1000, 0],
  grade: [100, 0],
};

const TIMESTAMP_FIELDS = new Set([
  'timestamp', 'start_time', 'time_created', 'local_timestamp',
]);

// 半圆坐标（semicircles）转经纬度
const SEMI = 180 / 2147483648;

export function semiToDeg(v) {
  return v * SEMI;
}

export function degToSemi(v) {
  return Math.round(v / SEMI);
}

/* ------------------------------------------------------------ CRC */

const CRC_TABLE = [
  0x0000, 0xcc01, 0xd801, 0x1400, 0xf001, 0x3c00, 0x2800, 0xe401,
  0xa001, 0x6c00, 0x7800, 0xb401, 0x5000, 0x9c01, 0x8801, 0x4400,
];

export function crc16(bytes, start = 0, end = bytes.length) {
  let crc = 0;
  for (let i = start; i < end; i += 1) {
    let tmp = CRC_TABLE[crc & 0xf];
    crc = (crc >> 4) & 0x0fff;
    crc ^= tmp ^ CRC_TABLE[bytes[i] & 0xf];
    tmp = CRC_TABLE[crc & 0xf];
    crc = (crc >> 4) & 0x0fff;
    crc ^= tmp ^ CRC_TABLE[(bytes[i] >> 4) & 0xf];
  }
  return crc;
}

/* ------------------------------------------------------------ 解析 */

function decodeScalar(view, offset, baseType, big) {
  switch (baseType) {
    case 0x00: case 0x02: return { v: view.getUint8(offset), invalid: INVALID[0x02] };
    case 0x01: return { v: view.getInt8(offset), invalid: INVALID[0x01] };
    case 0x0a: return { v: view.getUint8(offset), invalid: 0 };
    case 0x83: return { v: view.getInt16(offset, !big), invalid: INVALID[0x83] };
    case 0x84: return { v: view.getUint16(offset, !big), invalid: INVALID[0x84] };
    case 0x8b: return { v: view.getUint16(offset, !big), invalid: 0 };
    case 0x85: return { v: view.getInt32(offset, !big), invalid: INVALID[0x85] };
    case 0x86: return { v: view.getUint32(offset, !big), invalid: INVALID[0x86] };
    case 0x8c: return { v: view.getUint32(offset, !big), invalid: 0 };
    case 0x88: return { v: view.getFloat32(offset, !big), invalid: NaN };
    case 0x89: return { v: view.getFloat64(offset, !big), invalid: NaN };
    default: return null;
  }
}

/**
 * 解析 FIT 文件。
 * @returns {{fileId: object, records: object, laps: object[], sessions: object[],
 *            activity: object|null, messageCounts: object, header: object}}
 */
export function parseFIT(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 14) throw new Error('文件太短，不是有效的 FIT 文件');
  const headerSize = bytes[0];
  if (headerSize !== 12 && headerSize !== 14) throw new Error(`FIT 文件头长度异常：${headerSize}`);
  const magic = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (magic !== '.FIT') throw new Error('缺少 .FIT 标识，不是 FIT 文件');
  const dataSize = view.getUint32(4, true);
  const dataEnd = Math.min(bytes.length - 2, headerSize + dataSize);

  const defs = new Map();
  const messageCounts = {};
  const lapList = [];
  const sessionList = [];
  let activity = null;
  let fileId = null;

  // 记录消息用平行数组收集，22k 条记录也不会拖慢
  const rec = {
    timestamp: [], lat: [], lon: [], ele: [], dist: [],
    speed: [], hr: [], cadence: [], power: [], temp: [],
  };

  let lastTimestamp = null;
  let pos = headerSize;

  const pushRecord = (f) => {
    const lat = f.position_lat;
    const lon = f.position_long;
    rec.timestamp.push(f.timestamp === undefined ? NaN : f.timestamp);
    rec.lat.push(lat === undefined ? NaN : semiToDeg(lat));
    rec.lon.push(lon === undefined ? NaN : semiToDeg(lon));
    rec.ele.push(f.enhanced_altitude !== undefined ? f.enhanced_altitude
      : f.altitude !== undefined ? f.altitude : NaN);
    rec.dist.push(f.distance === undefined ? NaN : f.distance);
    rec.speed.push(f.enhanced_speed !== undefined ? f.enhanced_speed
      : f.speed !== undefined ? f.speed : NaN);
    rec.hr.push(f.heart_rate === undefined ? NaN : f.heart_rate);
    rec.cadence.push(f.cadence === undefined ? NaN : f.cadence);
    rec.power.push(f.power === undefined ? NaN : f.power);
    rec.temp.push(f.temperature === undefined ? NaN : f.temperature);
  };

  const readDataMessage = (def, msgName) => {
    const out = {};
    let p = pos;
    for (const field of def.fields) {
      const size = field.size;
      if (p + size > bytes.length) throw new Error('数据消息被截断');
      const name = msgName ? MESSAGES[def.globalNum]?.fields[field.num] : undefined;
      if (BASE[field.baseType]?.name === 'string') {
        let s = '';
        for (let i = 0; i < size; i += 1) {
          const c = bytes[p + i];
          if (c === 0) break;
          s += String.fromCharCode(c);
        }
        if (name) out[name] = s;
        p += size;
        continue;
      }
      if (size === BASE[field.baseType]?.size) {
        const dec = decodeScalar(view, p, field.baseType, def.big);
        const isFloat = field.baseType === 0x88 || field.baseType === 0x89;
        if (dec && name && !(isFloat ? !Number.isFinite(dec.v) : dec.v === dec.invalid)) {
          let v = dec.v;
          if (TIMESTAMP_FIELDS.has(name)) v = (v + FIT_EPOCH) * 1000;
          else if (SCALED[name]) v = v / SCALED[name][0] - SCALED[name][1];
          out[name] = v;
        }
      }
      p += size;
    }
    // 开发者字段（自定义数据）按定义长度整体跳过，否则后续消息会错位
    if (def.devSizes) for (const s of def.devSizes) p += s;
    pos = p;
    return out;
  };

  while (pos < dataEnd) {
    const headerByte = bytes[pos];
    pos += 1;
    const isDef = (headerByte & 0x40) !== 0 && (headerByte & 0x80) === 0;

    if (headerByte & 0x80) {
      // 压缩时间戳头：5 位为秒偏移，2 位为本地消息类型
      const localType = (headerByte >> 5) & 0x03;
      const offset = headerByte & 0x1f;
      const def = defs.get(localType);
      if (!def) throw new Error('压缩时间戳消息引用了未定义的类型');
      const msgName = MESSAGES[def.globalNum]?.name;
      let ts = null;
      if (lastTimestamp !== null) {
        const prev = lastTimestamp; // 毫秒
        const prevSec = Math.floor(prev / 1000) - FIT_EPOCH;
        let next = (prevSec & ~0x1f) + offset;
        if (offset < (prevSec & 0x1f)) next += 0x20;
        ts = (next + FIT_EPOCH) * 1000;
      }
      const fields = readDataMessage(def, msgName);
      if (msgName === 'record') {
        if (ts !== null && fields.timestamp === undefined) fields.timestamp = ts;
        pushRecord(fields);
      }
      if (ts !== null) lastTimestamp = ts;
      messageCounts[msgName || `msg_${def.globalNum}`] = (messageCounts[msgName || `msg_${def.globalNum}`] || 0) + 1;
      continue;
    }

    const localType = headerByte & 0x0f;
    const hasDev = (headerByte & 0x20) !== 0;

    if (isDef) {
      const big = bytes[pos + 1] === 1;
      const globalNum = view.getUint16(pos + 2, !big);
      const fieldCount = bytes[pos + 4];
      let p = pos + 5;
      const fields = [];
      for (let i = 0; i < fieldCount; i += 1) {
        fields.push({ num: bytes[p], size: bytes[p + 1], baseType: bytes[p + 2] });
        p += 3;
      }
      let devSizes = null;
      if (hasDev) {
        const devCount = bytes[p];
        p += 1;
        devSizes = [];
        for (let i = 0; i < devCount; i += 1) {
          devSizes.push(bytes[p + 1]); // [fieldNum, size, devDataIndex]
          p += 3;
        }
      }
      defs.set(localType, { big, globalNum, fields, devSizes });
      pos = p;
      continue;
    }

    const def = defs.get(localType);
    if (!def) throw new Error(`消息引用了未定义的类型 0x${localType.toString(16)}`);
    const msgName = MESSAGES[def.globalNum]?.name;
    const fields = readDataMessage(def, msgName);
    const label = msgName || `msg_${def.globalNum}`;
    messageCounts[label] = (messageCounts[label] || 0) + 1;

    if (msgName === 'record') pushRecord(fields);
    else if (msgName === 'file_id') fileId = fields;
    else if (msgName === 'lap') lapList.push(fields);
    else if (msgName === 'session') sessionList.push(fields);
    else if (msgName === 'activity') activity = fields;

    if (fields.timestamp !== undefined && msgName !== 'record') lastTimestamp = fields.timestamp;
  }

  const toF64 = (arr) => Float64Array.from(arr);
  const storedCrc = bytes[bytes.length - 2] | (bytes[bytes.length - 1] << 8);
  const crcOk = crc16(bytes, 0, bytes.length - 2) === storedCrc;
  return {
    header: {
      headerSize,
      protocol: bytes[1],
      profile: view.getUint16(2, true),
      dataSize,
      fileSize: bytes.length,
      crcOk,
    },
    fileId: fileId || {},
    records: {
      length: rec.timestamp.length,
      timestamp: toF64(rec.timestamp),
      lat: toF64(rec.lat),
      lon: toF64(rec.lon),
      ele: toF64(rec.ele),
      dist: toF64(rec.dist),
      speed: toF64(rec.speed),
      hr: toF64(rec.hr),
      cadence: toF64(rec.cadence),
      power: toF64(rec.power),
      temp: toF64(rec.temp),
    },
    laps: lapList,
    sessions: sessionList,
    activity,
    messageCounts,
  };
}

/* ------------------------------------------------------------ 编码 */

class Writer {
  constructor(capacity = 4096) {
    this.buf = new Uint8Array(capacity);
    this.len = 0;
  }

  ensure(n) {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.len + n) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  u8(v) { this.ensure(1); this.buf[this.len++] = v & 0xff; }

  i8(v) { this.ensure(1); this.buf[this.len++] = v & 0xff; }

  u16(v) { this.ensure(2); this.buf[this.len++] = v & 0xff; this.buf[this.len++] = (v >> 8) & 0xff; }

  i16(v) { this.u16(v & 0xffff); }

  u32(v) {
    this.ensure(4);
    this.buf[this.len++] = v & 0xff;
    this.buf[this.len++] = (v >>> 8) & 0xff;
    this.buf[this.len++] = (v >>> 16) & 0xff;
    this.buf[this.len++] = (v >>> 24) & 0xff;
  }

  i32(v) { this.u32(v >>> 0); }

  ascii(s) {
    for (let i = 0; i < s.length; i += 1) this.u8(s.charCodeAt(i));
  }

  result() {
    return this.buf.slice(0, this.len);
  }
}

const T_ENUM = 0x00;
const T_UINT8 = 0x02;
const T_SINT8 = 0x01;
const T_UINT16 = 0x84;
const T_SINT32 = 0x85;
const T_UINT32 = 0x86;
const T_UINT32Z = 0x8c;

const PROFILE_VERSION = 2100; // 21.00，保守取值，任何解析器都认

const FILE_TYPE_ACTIVITY = 4;
const MANUFACTURER_DEVELOPMENT = 255;
const EVENT_SESSION = 8;
const EVENT_LAP = 9;
const EVENT_ACTIVITY = 26;
const EVENT_TYPE_STOP = 1;
const EVENT_TYPE_STOP_DISABLE_ALL = 9;
const SPORT_CYCLING = 2;
const SUB_SPORT_ROAD = 7;
const ACTIVITY_MANUAL = 0;

function writeDefinition(w, localType, globalNum, fields) {
  w.u8(0x40 | localType);
  w.u8(0); // reserved
  w.u8(0); // 小端
  w.u16(globalNum);
  w.u8(fields.length);
  for (const f of fields) {
    w.u8(f.num);
    w.u8(f.size);
    w.u8(f.type);
  }
}

const FILE_ID_FIELDS = [
  { num: 0, size: 1, type: T_ENUM },      // type
  { num: 1, size: 2, type: T_UINT16 },    // manufacturer
  { num: 2, size: 2, type: T_UINT16 },    // product
  { num: 4, size: 4, type: T_UINT32 },    // time_created
];

const RECORD_FIELDS = [
  { num: 253, size: 4, type: T_UINT32 },  // timestamp
  { num: 0, size: 4, type: T_SINT32 },    // position_lat
  { num: 1, size: 4, type: T_SINT32 },    // position_long
  { num: 2, size: 2, type: T_UINT16 },    // altitude
  { num: 3, size: 1, type: T_UINT8 },     // heart_rate
  { num: 4, size: 1, type: T_UINT8 },     // cadence
  { num: 5, size: 4, type: T_UINT32 },    // distance
  { num: 6, size: 2, type: T_UINT16 },    // speed
  { num: 7, size: 2, type: T_UINT16 },    // power
  { num: 13, size: 1, type: T_SINT8 },    // temperature
  { num: 73, size: 4, type: T_UINT32 },   // enhanced_speed
  { num: 78, size: 4, type: T_UINT32 },   // enhanced_altitude
];

const LAP_FIELDS = [
  { num: 253, size: 4, type: T_UINT32 },
  { num: 0, size: 1, type: T_ENUM },
  { num: 1, size: 1, type: T_ENUM },
  { num: 2, size: 4, type: T_UINT32 },    // start_time
  { num: 3, size: 4, type: T_SINT32 },    // start_position_lat
  { num: 4, size: 4, type: T_SINT32 },    // start_position_long
  { num: 5, size: 4, type: T_SINT32 },    // end_position_lat
  { num: 6, size: 4, type: T_SINT32 },    // end_position_long
  { num: 7, size: 4, type: T_UINT32 },    // total_elapsed_time
  { num: 8, size: 4, type: T_UINT32 },    // total_timer_time
  { num: 9, size: 4, type: T_UINT32 },    // total_distance
  { num: 22, size: 2, type: T_UINT16 },   // total_ascent
  { num: 23, size: 2, type: T_UINT16 },   // total_descent
];

const SESSION_FIELDS = [
  { num: 253, size: 4, type: T_UINT32 },
  { num: 0, size: 1, type: T_ENUM },
  { num: 1, size: 1, type: T_ENUM },
  { num: 2, size: 4, type: T_UINT32 },    // start_time
  { num: 3, size: 4, type: T_SINT32 },    // start_position_lat
  { num: 4, size: 4, type: T_SINT32 },    // start_position_long
  { num: 5, size: 1, type: T_ENUM },      // sport
  { num: 6, size: 1, type: T_ENUM },      // sub_sport
  { num: 7, size: 4, type: T_UINT32 },    // total_elapsed_time
  { num: 8, size: 4, type: T_UINT32 },    // total_timer_time
  { num: 9, size: 4, type: T_UINT32 },    // total_distance
  { num: 11, size: 2, type: T_UINT16 },   // total_calories
  { num: 14, size: 2, type: T_UINT16 },   // avg_speed
  { num: 15, size: 2, type: T_UINT16 },   // max_speed
  { num: 16, size: 1, type: T_UINT8 },    // avg_heart_rate
  { num: 17, size: 1, type: T_UINT8 },    // max_heart_rate
  { num: 18, size: 1, type: T_UINT8 },    // avg_cadence
  { num: 19, size: 1, type: T_UINT8 },    // max_cadence
  { num: 22, size: 2, type: T_UINT16 },   // total_ascent
  { num: 23, size: 2, type: T_UINT16 },   // total_descent
  { num: 26, size: 2, type: T_UINT16 },   // num_laps
];

const ACTIVITY_FIELDS = [
  { num: 253, size: 4, type: T_UINT32 },
  { num: 0, size: 4, type: T_UINT32 },    // total_timer_time
  { num: 1, size: 2, type: T_UINT16 },    // num_sessions
  { num: 2, size: 1, type: T_ENUM },      // type
  { num: 3, size: 1, type: T_ENUM },      // event
  { num: 4, size: 1, type: T_ENUM },      // event_type
  { num: 5, size: 4, type: T_UINT32 },    // local_timestamp
];

const clampU8 = (v) => (v === null || v === undefined || !Number.isFinite(v) ? 0xff : Math.max(0, Math.min(254, Math.round(v))));
const clampU16 = (v) => (v === null || v === undefined || !Number.isFinite(v) ? 0xffff : Math.max(0, Math.min(65534, Math.round(v))));
const toFitTime = (ms) => Math.round(ms / 1000) - FIT_EPOCH;

/**
 * 把一条轨迹编码成 FIT。
 * @param {object} day 内部 day 对象（含 lon/lat/ele/time/dist 与可选 extras）
 * @param {object} opts {created, sport, subSport, defaultSpeed}
 * @returns {Uint8Array}
 */
export function encodeFIT(day, opts = {}) {
  const n = day.lon.length;
  if (n < 2) throw new Error('轨迹点太少，无法写成 FIT');

  const defaultSpeed = opts.defaultSpeed || 5.5; // m/s，约 19.8 km/h
  const created = opts.created || Date.now();

  // 时间轴：有一点时间就按比例补齐，完全没有则按平均速度反推（FIT 记录必须有时间戳）
  const times = new Float64Array(n);
  let firstReal = -1;
  let lastReal = -1;
  for (let i = 0; i < n; i += 1) {
    if (Number.isFinite(day.time[i])) { if (firstReal < 0) firstReal = i; lastReal = i; }
  }
  if (firstReal >= 0) {
    const t0 = day.time[firstReal];
    for (let i = 0; i < n; i += 1) times[i] = Number.isFinite(day.time[i]) ? day.time[i] : t0;
    for (let i = firstReal; i < n; i += 1) {
      if (!Number.isFinite(day.time[i])) times[i] = times[i - 1] + 1000;
    }
    for (let i = firstReal - 1; i >= 0; i -= 1) times[i] = times[i + 1] - 1000;
  } else {
    const start = created;
    times[0] = start;
    for (let i = 1; i < n; i += 1) {
      const dd = (day.dist && Number.isFinite(day.dist[i])) ? day.dist[i] - day.dist[i - 1] : 0;
      times[i] = times[i - 1] + Math.max(200, (dd / defaultSpeed) * 1000);
    }
  }

  const totalTime = (times[n - 1] - times[0]) / 1000;
  const totalDist = day.total || 0;

  const hr = day.extras?.hr;
  const cad = day.extras?.cadence;
  const power = day.extras?.power;
  const temp = day.extras?.temp;

  const w = new Writer(Math.max(4096, n * 26 + 2048));

  // 先占位 14 字节文件头，最后回填
  for (let i = 0; i < 14; i += 1) w.u8(0);

  // file_id
  writeDefinition(w, 0, 0, FILE_ID_FIELDS);
  w.u8(0x00);            // 普通数据消息，本地类型 0
  w.u8(FILE_TYPE_ACTIVITY);
  w.u16(MANUFACTURER_DEVELOPMENT);
  w.u16(0);
  w.u32(toFitTime(created));

  // record 定义 + 逐点数据（写入顺序与 RECORD_FIELDS 严格一致）
  writeDefinition(w, 1, 20, RECORD_FIELDS);
  let prevDist = 0;
  for (let i = 0; i < n; i += 1) {
    const dt = i > 0 ? (times[i] - times[i - 1]) / 1000 : 0;
    let dist = day.dist && Number.isFinite(day.dist[i]) ? day.dist[i] : prevDist;
    if (!(dist >= prevDist)) dist = prevDist;
    let speed = dt > 0 ? (dist - prevDist) / dt : 0;
    prevDist = dist;
    if (!Number.isFinite(speed) || speed < 0) speed = 0;
    if (speed > 65) speed = 0; // uint16 scale 1000 的上限附近，异常值清零

    const ele = day.ele && Number.isFinite(day.ele[i]) ? day.ele[i] : null;

    w.u8(0x01);
    w.u32(toFitTime(times[i]));
    w.i32(degToSemi(day.lat[i]));
    w.i32(degToSemi(day.lon[i]));
    w.u16(ele === null ? 0xffff : clampU16((ele + 500) * 5));
    w.u8(hr && Number.isFinite(hr[i]) ? clampU8(hr[i]) : 0xff);
    w.u8(cad && Number.isFinite(cad[i]) ? clampU8(cad[i]) : 0xff);
    w.u32(Math.max(0, Math.min(4294967294, Math.round(dist * 100))));
    w.u16(clampU16(speed * 1000));
    w.u16(power && Number.isFinite(power[i]) ? clampU16(power[i]) : 0xffff);
    if (temp && Number.isFinite(temp[i])) w.i8(Math.round(temp[i]));
    else w.i8(0x7f);
    w.u32(Math.max(0, Math.min(4294967294, Math.round(speed * 1000))));
    w.u32(ele === null ? 0xffffffff : Math.max(0, Math.min(4294967294, Math.round((ele + 500) * 5))));
  }

  const ascent = day.hasEle && Number.isFinite(day.ascent) ? Math.max(0, Math.round(day.ascent)) : null;
  const descent = day.hasEle && Number.isFinite(day.descent) ? Math.max(0, Math.round(day.descent)) : null;

  // 文件自带的汇总优先。读进来的 FIT 由 applyFileAuthorities 把它记在 day.summary
  // 上；导出时若仍用首末跨度当运动时间，一趟 6 小时 14 分的骑行会被写成 10 小时
  // 31 分，均速随之掉三分之一。
  //
  // 没有汇总时退回 recompute 的 moving，而不是首末跨度：跨度里含午饭、等人、
  // 两段之间的空档，拿它当分母会把均速压掉一大半（合并两条记录时尤其明显）。
  // 只有连时间轴都没有、moving 也算不出来时，才用跨度兜底。
  const summary = day.summary || {};
  const movingSec = Number.isFinite(day.moving) && day.moving > 0 ? day.moving / 1000 : 0;
  const timerTime = Number.isFinite(summary.timer) && summary.timer > 0
    ? summary.timer
    : (movingSec > 0 ? movingSec : totalTime);
  const elapsedTime = Number.isFinite(summary.elapsed) && summary.elapsed > 0
    ? summary.elapsed : totalTime;
  const avgSpeed = timerTime > 0 ? totalDist / timerTime : 0;
  // 极速：文件写了的就直接用。逐点差分只作兜底——它会把 GPS 抖动放大成尖峰，
  // 反过头盖掉设备记录的极速（3 秒一步走 38 米就成 45 km/h 了）。
  let derivedMax = 0;
  for (let i = 1; i < n; i += 1) {
    const dt = (times[i] - times[i - 1]) / 1000;
    if (dt <= 0) continue;
    const v = ((day.dist[i] - day.dist[i - 1]) / dt);
    if (v > derivedMax && v < 65) derivedMax = v;
  }
  const maxSpeed = Number.isFinite(summary.maxSpeed) && summary.maxSpeed > 0
    ? summary.maxSpeed
    : derivedMax;
  const startMs = times[0];
  const endMs = times[n - 1];

  // lap
  writeDefinition(w, 2, 19, LAP_FIELDS);
  w.u8(0x02);
  w.u32(toFitTime(endMs));
  w.u8(EVENT_LAP);
  w.u8(EVENT_TYPE_STOP);
  w.u32(toFitTime(startMs));
  w.i32(degToSemi(day.lat[0]));
  w.i32(degToSemi(day.lon[0]));
  w.i32(degToSemi(day.lat[n - 1]));
  w.i32(degToSemi(day.lon[n - 1]));
  w.u32(Math.max(0, Math.round(elapsedTime * 1000)));
  w.u32(Math.max(0, Math.round(timerTime * 1000)));
  w.u32(Math.max(0, Math.min(4294967294, Math.round(totalDist * 100))));
  w.u16(ascent === null ? 0xffff : clampU16(ascent));
  w.u16(descent === null ? 0xffff : clampU16(descent));

  // session
  writeDefinition(w, 3, 18, SESSION_FIELDS);
  w.u8(0x03);
  w.u32(toFitTime(endMs));
  w.u8(EVENT_SESSION);
  w.u8(EVENT_TYPE_STOP);
  w.u32(toFitTime(startMs));
  w.i32(degToSemi(day.lat[0]));
  w.i32(degToSemi(day.lon[0]));
  w.u8(opts.sport ?? SPORT_CYCLING);
  w.u8(opts.subSport ?? SUB_SPORT_ROAD);
  w.u32(Math.max(0, Math.round(elapsedTime * 1000)));
  w.u32(Math.max(0, Math.round(timerTime * 1000)));
  w.u32(Math.max(0, Math.min(4294967294, Math.round(totalDist * 100))));
  w.u16(0xffff); // total_calories 未知
  w.u16(clampU16(avgSpeed * 1000));
  w.u16(clampU16(maxSpeed * 1000));
  w.u8(0xff); // avg_hr
  w.u8(0xff); // max_hr
  w.u8(0xff); // avg_cadence
  w.u8(0xff); // max_cadence
  w.u16(ascent === null ? 0xffff : clampU16(ascent));
  w.u16(descent === null ? 0xffff : clampU16(descent));
  w.u16(1); // num_laps

  // activity
  writeDefinition(w, 4, 34, ACTIVITY_FIELDS);
  w.u8(0x04);
  w.u32(toFitTime(endMs));
  w.u32(Math.max(0, Math.round(timerTime * 1000)));
  w.u16(1); // num_sessions
  w.u8(ACTIVITY_MANUAL);
  w.u8(EVENT_ACTIVITY);
  w.u8(EVENT_TYPE_STOP_DISABLE_ALL);
  w.u32(toFitTime(endMs));

  const body = w.result();
  const dataSize = body.length - 14;

  // 回填文件头
  body[0] = 14;
  body[1] = 0x10;                        // 协议版本 1.0
  body[2] = PROFILE_VERSION & 0xff;      // profile 版本，小端
  body[3] = (PROFILE_VERSION >> 8) & 0xff;
  body[4] = dataSize & 0xff;
  body[5] = (dataSize >>> 8) & 0xff;
  body[6] = (dataSize >>> 16) & 0xff;
  body[7] = (dataSize >>> 24) & 0xff;
  body[8] = 0x2e; body[9] = 0x46; body[10] = 0x49; body[11] = 0x54; // .FIT
  const headerCrc = crc16(body, 0, 12);
  body[12] = headerCrc & 0xff;
  body[13] = (headerCrc >> 8) & 0xff;

  const out = new Uint8Array(body.length + 2);
  out.set(body, 0);
  const fileCrc = crc16(body, 0, body.length);
  out[body.length] = fileCrc & 0xff;
  out[body.length + 1] = (fileCrc >> 8) & 0xff;
  return out;
}

/* ------------------------------------------------------------ 与 day 互转 */

const SPORT_LABEL = { 2: '骑行', 1: '跑步', 5: '游泳', 11: '徒步' };

export function fitSummary(parsed) {
  const s = parsed.sessions[0] || {};
  return {
    sport: SPORT_LABEL[s.sport] || '未知',
    totalDistance: s.total_distance ?? null,
    totalAscent: s.total_ascent ?? null,
    totalTime: s.total_timer_time ?? null,
    records: parsed.records.length,
    hasGps: parsed.records.lat.some((v) => Number.isFinite(v)),
  };
}

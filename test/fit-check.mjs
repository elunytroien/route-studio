// 用 fitdecode 作参照，逐个点比对解析结果；再验证编码器产出的 FIT 能被 fitdecode 读回。
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { parseFIT, encodeFIT, crc16 } from '/Users/BaL/Library/Mobile Documents/com~apple~CloudDocs/WorkBuddy/WorkBuddy/2026-12-02-19-17-26/route-studio/js/fit.js';

const DIR = '/Users/BaL/Library/Mobile Documents/com~apple~CloudDocs/WorkBuddy/WorkBuddy/爬取行者运动数据/export/2025/骑行';

const PY = `
import fitdecode, json, sys
p = sys.argv[1]
out = {"records": [], "session": {}, "fileId": {}}
with fitdecode.FitReader(p) as f:
    for fr in f:
        if fr.frame_type != fitdecode.FIT_FRAME_DATA:
            continue
        n = fr.name
        if n == "record":
            d = {}
            for fd in fr.fields:
                if fd.name in ("timestamp","position_lat","position_long","altitude","enhanced_altitude","distance","speed","enhanced_speed","heart_rate","cadence"):
                    d[fd.name] = fd.value.isoformat() if hasattr(fd.value,"isoformat") else fd.value
            out["records"].append(d)
        elif n == "session":
            for fd in fr.fields:
                if fd.name in ("sport","total_distance","total_ascent","total_timer_time"):
                    out["session"][fd.name] = fd.value
        elif n == "file_id":
            for fd in fr.fields:
                if fd.name in ("type","manufacturer"):
                    out["fileId"][fd.name] = fd.value
print(json.dumps(out))
`;

function pyRef(file) {
  const raw = execFileSync('python3', ['-c', PY, file], { maxBuffer: 1 << 28 }).toString();
  return JSON.parse(raw);
}

const files = readdirSync(DIR).filter((f) => f.endsWith('.fit')).slice(0, 12);
let pass = 0;
let fail = 0;

for (const name of files) {
  const path = `${DIR}/${name}`;
  const buf = readFileSync(path);
  let mine;
  try {
    mine = parseFIT(buf);
  } catch (e) {
    console.log(`× ${name} 解析抛错: ${e.message}`);
    fail += 1;
    continue;
  }
  const ref = pyRef(path);

  const problems = [];
  if (!mine.header.crcOk) problems.push('CRC 不匹配');
  if (mine.records.length !== ref.records.length) {
    problems.push(`记录数 ${mine.records.length} ≠ ${ref.records.length}`);
  }
  const n = Math.min(mine.records.length, ref.records.length);
  let maxLatErr = 0;
  let maxLonErr = 0;
  let maxEleErr = 0;
  let maxDistErr = 0;
  let cmp = 0;
  for (let i = 0; i < n; i += Math.max(1, Math.floor(n / 400))) {
    const r = ref.records[i];
    const plat = r.position_lat;
    const plon = r.position_long;
    if (typeof plat === 'number') {
      maxLatErr = Math.max(maxLatErr, Math.abs(mine.records.lat[i] - plat * (180 / 2147483648)));
      maxLonErr = Math.max(maxLonErr, Math.abs(mine.records.lon[i] - plon * (180 / 2147483648)));
      cmp += 1;
    }
    const pe = r.enhanced_altitude ?? r.altitude;
    if (typeof pe === 'number') maxEleErr = Math.max(maxEleErr, Math.abs(mine.records.ele[i] - pe));
    if (typeof r.distance === 'number') maxDistErr = Math.max(maxDistErr, Math.abs(mine.records.dist[i] - r.distance));
  }
  if (maxLatErr > 1e-6 || maxLonErr > 1e-6) problems.push(`坐标误差 lat ${maxLatErr} lon ${maxLonErr}`);
  if (maxEleErr > 0.21) problems.push(`高程误差 ${maxEleErr}`);
  if (maxDistErr > 0.011) problems.push(`里程误差 ${maxDistErr}`);

  const SPORT_ENUM = { 0: 'generic', 1: 'running', 2: 'cycling', 5: 'swimming', 11: 'walking' };
  const mySport = SPORT_ENUM[mine.sessions[0]?.sport] ?? mine.sessions[0]?.sport;
  if (ref.session.sport != null && mySport !== ref.session.sport) {
    problems.push(`sport ${mySport} ≠ ${ref.session.sport}`);
  }
  if (ref.session.total_distance != null && Math.abs((mine.sessions[0]?.total_distance ?? -1) - ref.session.total_distance) > 0.02) {
    problems.push('session 总里程不一致');
  }
  if (ref.session.total_ascent != null && mine.sessions[0]?.total_ascent !== ref.session.total_ascent) {
    problems.push(`总爬升 ${mine.sessions[0]?.total_ascent} ≠ ${ref.session.total_ascent}`);
  }

  if (problems.length) {
    fail += 1;
    console.log(`× ${name}`);
    for (const p of problems) console.log(`    ${p}`);
  } else {
    pass += 1;
    console.log(`✓ ${name}  ${mine.records.length} 点  坐标比对 ${cmp} 个  高程误差 ${maxEleErr.toFixed(3)} m  里程误差 ${maxDistErr.toFixed(4)} m`);
  }
}

console.log(`\n解析：通过 ${pass} / ${pass + fail}`);

/* ---------------------------------------------- 编码器回环 */

console.log('\n--- 编码器回环（写出 FIT 再用 fitdecode 读回）');
const sample = parseFIT(readFileSync(`${DIR}/${files[0]}`));
const day = {
  name: '测试轨迹',
  lon: sample.records.lon,
  lat: sample.records.lat,
  ele: sample.records.ele,
  time: sample.records.timestamp,
  dist: Float64Array.from(sample.records.dist.map((v, i) => (Number.isFinite(v) ? v : 0))),
  total: sample.sessions[0]?.total_distance || 0,
  hasEle: true,
  ascent: sample.sessions[0]?.total_ascent ?? 0,
  descent: 0,
  extras: {
    hr: sample.records.hr,
    cadence: sample.records.cadence,
    power: sample.records.power,
    temp: sample.records.temp,
  },
};

const out = encodeFIT(day, { created: Date.now() });
writeFileSync('/tmp/roundtrip.fit', out);
console.log('写出', out.length, '字节');

const back = parseFIT(out);
console.log('自解析：记录', back.records.length, 'CRC', back.header.crcOk, 'sport', back.sessions[0]?.sport);

let maxLat = 0;
let maxEle = 0;
for (let i = 0; i < back.records.length; i += 1) {
  maxLat = Math.max(maxLat, Math.abs(back.records.lat[i] - day.lat[i]));
  maxEle = Math.max(maxEle, Math.abs(back.records.ele[i] - day.ele[i]));
}
console.log('自解析坐标误差', maxLat.toExponential(2), '高程误差', maxEle.toFixed(3));

const ref2 = pyRef('/tmp/roundtrip.fit');
console.log('fitdecode 读回：记录', ref2.records.length, 'session', JSON.stringify(ref2.session), 'fileId', JSON.stringify(ref2.fileId));
let latErr = 0;
for (let i = 0; i < ref2.records.length; i += 1) {
  const p = ref2.records[i].position_lat;
  if (typeof p === 'number') latErr = Math.max(latErr, Math.abs(p * (180 / 2147483648) - day.lat[i]));
}
console.log('fitdecode 坐标误差', latErr.toExponential(2));
const ok = back.records.length === day.lon.length
  && back.header.crcOk
  && ref2.records.length === day.lon.length
  && latErr < 1e-6;
console.log(ok ? '\n编码器验证通过' : '\n编码器验证失败');
process.exit(ok && fail === 0 ? 0 : 1);

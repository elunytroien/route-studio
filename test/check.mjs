// 纯逻辑自检：不依赖浏览器，验证解析、统计、抽稀、编辑的数值行为。
// 用法：node test/check.mjs [某个 .gpx 路径]
// 不传则用内置的合成轨迹，项目里不再绑定任何示例数据。
import { readFileSync } from 'node:fs';
import * as G from '../js/gpx.js';
import * as E from '../js/edit.js';
import { wgs2gcj, gcj2wgs } from '../js/gcj.js';
import { parseFIT, encodeFIT } from '../js/fit.js';

// 没有外部文件时造一条可预测的轨迹：直线向东，每点约 11 m，另有 0.05 m 的爬升
function syntheticGPX(points = 3000) {
  const rows = [];
  for (let i = 0; i < points; i += 1) {
    const lat = (36 + i * 0.0001).toFixed(6);
    const lon = (101 + i * 0.0001).toFixed(6);
    const ele = (2400 + i * 0.05).toFixed(1);
    const t = new Date(1740000000 * 1000 + i * 5000).toISOString();
    rows.push(`      <trkpt lat="${lat}" lon="${lon}"><ele>${ele}</ele><time>${t}</time></trkpt>`);
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx xmlns="http://www.topografix.com/GPX/1/1" version="1.1" creator="check">',
    '  <trk><name>合成轨迹</name>',
    '    <trkseg>',
    ...rows,
    '    </trkseg>',
    '  </trk>',
    '</gpx>',
  ].join('\n');
}

const argPath = process.argv[2];
const usingFile = Boolean(argPath);
const text = usingFile ? readFileSync(argPath, 'utf8') : syntheticGPX();
console.log(usingFile ? `数据源：${argPath}` : '数据源：内置合成轨迹（3000 点）');

let t0 = performance.now();
const parsed = G.parseGPX(text, { fallbackName: '2' });
const tParse = performance.now() - t0;

t0 = performance.now();
const day = G.makeDay({
  name: 'D2',
  color: '#2a78d6',
  lon: parsed.lon,
  lat: parsed.lat,
  ele: parsed.ele,
  time: parsed.time,
});
const tStats = performance.now() - t0;

console.log('解析耗时 %s ms，统计耗时 %s ms', tParse.toFixed(1), tStats.toFixed(1));
console.log('点数', day.lon.length, '里程 km', (day.total / 1000).toFixed(2));
console.log('有高程', day.hasEle, '爬升', day.ascent);
console.log('首末时间', new Date(day.startTime).toISOString(), new Date(day.endTime).toISOString());
console.log('时长', G.formatDuration(day.duration));

t0 = performance.now();
const idx = G.simplifyIndex(day.lon, day.lat, 120);
console.log('RDP 至 120 m 容差：%s 点，耗时 %s ms', idx.length, (performance.now() - t0).toFixed(1));

const speed = G.speedProfile(day);
const finite = Array.from(speed).filter(Number.isFinite);
console.log('速度样本', finite.length, '范围', Math.min(...finite).toFixed(1), '-', Math.max(...finite).toFixed(1), 'km/h');

const rev = E.reverseDay(day);
console.log('反转后里程一致', Math.abs(rev.total - day.total) < 1, '起点对调',
  rev.lon[0].toFixed(5) === day.lon[day.lon.length - 1].toFixed(5));

const cut = E.sliceDay(day, 100, 900);
console.log('裁剪点数', cut.lon.length, '应为 801', cut.lon.length === 801);

const del = E.deleteRange(day, 100, 900);
console.log('删除后点数', del.lon.length, '应为', day.lon.length - 801, del.lon.length === day.lon.length - 801);

const splitAt = Math.floor(day.lon.length / 2);
const [a, b] = E.splitDay(day, splitAt);
console.log('拆分点数', a.lon.length, b.lon.length, '合计', a.lon.length + b.lon.length, '原', day.lon.length);

const merged = E.mergeDays(a, b);
console.log('合并回原长', merged.lon.length === day.lon.length, '里程差',
  Math.abs(merged.total - day.total).toFixed(2), 'm');

const moved = E.translateDay(day, 0.001, 0.001);
console.log('平移后里程不变', Math.abs(moved.total - day.total) < 1);

const [glon, glat] = wgs2gcj(day.lon[0], day.lat[0]);
const [wlon, wlat] = gcj2wgs(glon, glat);
console.log('GCJ 往返误差', (Math.abs(wlon - day.lon[0]) * 111320).toFixed(3), 'm',
  (Math.abs(wlat - day.lat[0]) * 110540).toFixed(3), 'm');

const gpx = G.toGPX(day);
const round = G.parseGPX(gpx);
console.log('GPX 序列化往返点数一致', round.lon.length === day.lon.length);

/* 文件自带汇总优先：有就用文件值，缺了才回落到估算 */
{
  const n = day.lon.length;
  const sparse = new Float64Array(n);
  for (let i = 0; i < n; i += 1) sparse[i] = (day.total * 0.97 * i) / (n - 1);
  const withSum = G.applyFileAuthorities(
    G.makeDay({ name: 't', color: '#000', lon: day.lon, lat: day.lat, ele: day.ele, time: day.time }),
    { dist: sparse, distance: day.total, timer: 1200, elapsed: 1500, ascent: 321, descent: 210 },
  );
  console.log('汇总优先：里程', (withSum.total / 1000).toFixed(3), '应为', (day.total / 1000).toFixed(3),
    Math.abs(withSum.total - day.total) < 0.01,
    '| 曲线末端', Math.abs(withSum.dist[n - 1] - day.total) < 0.01,
    '| 骑行时长', withSum.moving, '应为 1200000', withSum.moving === 1200000,
    '| 总时长', withSum.duration, '应为 1500000', withSum.duration === 1500000,
    '| 爬升', withSum.ascent, withSum.ascent === 321);

  const noSum = G.applyFileAuthorities(
    G.makeDay({ name: 't', color: '#000', lon: day.lon, lat: day.lat, ele: day.ele, time: day.time }),
    { dist: null, distance: undefined, timer: NaN, elapsed: null },
  );
  console.log('无汇总回落：里程保持', Math.abs(noSum.total - day.total) < 0.01,
    '| 骑行时长保持', noSum.moving === day.moving,
    '| 总时长保持', noSum.duration === day.duration);

  const bad = new Float64Array(n);
  for (let i = 0; i < n; i += 1) bad[i] = i < n / 2 ? i * 5 : n * 2.5 - i * 5; // 后半段回退
  const broken = G.applyFileAuthorities(
    G.makeDay({ name: 't', color: '#000', lon: day.lon, lat: day.lat, ele: day.ele, time: day.time }),
    { dist: bad, distance: null },
  );
  console.log('非单调距离被拒：里程仍为弦长', Math.abs(broken.total - day.total) < 0.01);
}

/* 导出保真：读进来的汇总信息要原样写回去 */
{
  const d = G.makeDay({ name: 't', color: '#000', lon: day.lon, lat: day.lat, ele: day.ele, time: day.time });
  G.applyFileAuthorities(d, { dist: null, distance: d.total, timer: 1200, elapsed: 1500, maxSpeed: 12.5 });
  const back = parseFIT(encodeFIT(d, { created: d.startTime }));
  const s = back.sessions[0];
  const lap = back.laps[0];
  console.log('导出保留汇总：timer', s.total_timer_time, '应为 1200', Math.abs(s.total_timer_time - 1200) < 0.01,
    '| elapsed', s.total_elapsed_time, '应为 1500', Math.abs(s.total_elapsed_time - 1500) < 0.01,
    '| max_speed', s.max_speed?.toFixed(2), '应为 12.5', Math.abs(s.max_speed - 12.5) < 0.01,
    '| lap timer', lap.total_timer_time, Math.abs(lap.total_timer_time - 1200) < 0.01);
}

/* 骑行时长按位移判：静止段不该计入（旧判据只看间隔，会把它们全算进去） */
{
  const lon = []; const lat = []; const time = [];
  const t0 = 1700000000000;
  let lon0 = 116;
  for (let round = 0; round < 2; round += 1) {
    for (let i = 0; i < 100; i += 1) { // 每 5 s 走 11 m ≈ 2.2 m/s
      lon.push(lon0); lat.push(36); time.push(t0 + (lon.length) * 5000);
      lon0 += 0.00012;
    }
    if (round === 0) {
      for (let i = 0; i < 200; i += 1) { lon.push(lon0); lat.push(36); time.push(t0 + (lon.length) * 5000); } // 静止 1000 s
    }
  }
  const d = G.makeDay({ name: 'stop', color: '#000', lon, lat, ele: new Array(lon.length).fill(100), time });
  // 两端各有一个跨接区间（静止前后各 5 s），允许 ±10 s
  console.log('静止段不计入骑行时长：', (d.moving / 1000).toFixed(0), 's 应约 1000（间隔法会算成', ((lon.length - 1) * 5), 's）',
    Math.abs(d.moving / 1000 - 1000) <= 10);
}

/* 速度曲线稳健化：单点 GPS 跳变不该撑起几十上百 km/h 的尖峰 */
{
  const lon = []; const lat = []; const time = [];
  const t0 = 1700000000000;
  for (let i = 0; i < 400; i += 1) {
    lon.push(116 + i * 0.00003); lat.push(36); time.push(t0 + i * 5000); // 每 5 s 约 2.7 m
  }
  lon[200] += 0.01; // 一个 1.1 km 的跳点
  const d = G.makeDay({ name: 'jump', color: '#000', lon, lat, ele: new Array(lon.length).fill(100), time });
  const sp = Array.from(G.speedProfile(d)).filter(Number.isFinite);
  const mx = Math.max(...sp);
  const med = sp.sort((a, b) => a - b)[Math.floor(sp.length / 2)];
  console.log('跳点被压平：最大', mx.toFixed(1), 'km/h，中位', med.toFixed(1), '| 不超过 60 且为中位的数倍',
    mx < 60 && mx < med * 8);
}

/* 合并两条带汇总的记录：距离要接起来，运动时间要相加，不能重算成弦长 */
{
  const t0 = 1700000000000;
  // 每段 100 点、4 s 一步；设备记的累计距离是每步 12.5 m，与几何弦长（约 11.1 m）不同
  const part = (lon0, offsetMs, timer, maxSpeed, ascent, descent) => {
    const lon = []; const lat = []; const time = [];
    for (let i = 0; i < 100; i += 1) {
      lon.push(lon0 + i * 0.0001);
      lat.push(36);
      time.push(t0 + offsetMs + i * 4000);
    }
    const d = G.makeDay({ name: 'p', lon, lat, ele: new Array(100).fill(100), time });
    const dd = new Float64Array(100);
    for (let i = 1; i < 100; i += 1) dd[i] = dd[i - 1] + 12.5;
    G.applyFileAuthorities(d, {
      dist: dd, distance: dd[99], timer, elapsed: 396, maxSpeed, ascent, descent,
    });
    return d;
  };
  // 第一段 0–396 s；第二段 996 s 起，中间空 600 s，起点在 1.7 km 外
  const a = part(116, 0, 380, 8, 10, 5);
  const b = part(116.02, 996000, 500, 9, 7, 3);

  const m = E.mergeDays(a, b);
  const sn = parseFIT(encodeFIT(m, { created: t0 })).sessions[0] || {};
  console.log('合并保留汇总：里程', m.total.toFixed(1), '应为 2475 | 骑行时长', (m.moving / 1000).toFixed(0),
    '应为 880 | 爬升/下降', m.ascent, m.descent, '应为 17/8',
    '| 导出 timer', sn.total_timer_time, 'elapsed', sn.total_elapsed_time,
    '| 均速', (sn.avg_speed * 3.6).toFixed(2), '应为 10.13 | 极速', (sn.max_speed * 3.6).toFixed(1), '应为 32.4',
    Math.abs(m.total - 2475) < 0.5 && Math.abs(m.moving / 1000 - 880) < 1
      && m.ascent === 17 && m.descent === 8
      && Math.abs(sn.total_timer_time - 880) < 1 && Math.abs(sn.total_elapsed_time - 1392) < 1
      && Math.abs(sn.avg_speed * 3.6 - 10.13) < 0.05 && Math.abs(sn.max_speed * 3.6 - 32.4) < 0.1);
}

/* 没有汇总时导出不能拿首末跨度当运动时间（中间 10 分钟空档要扣掉） */
{
  const t0 = 1700000000000;
  const lon = []; const lat = []; const time = [];
  const run = (n) => {
    for (let i = 0; i < n; i += 1) {
      lon.push(116 + lon.length * 0.0001);
      lat.push(36);
      time.push(time.length ? time[time.length - 1] + 5000 : t0);
    }
  };
  run(60); // 300 s
  // 原地停 600 s：位置不变，只把时间推后
  lon.push(lon[lon.length - 1]); lat.push(36); time.push(time[time.length - 1] + 600000);
  run(60); // 再走 300 s

  const d = G.makeDay({ name: 'gap', lon, lat, ele: new Array(lon.length).fill(100), time });
  const sn = parseFIT(encodeFIT(d)).sessions[0] || {};
  const span = (d.time[d.time.length - 1] - d.time[0]) / 1000;
  console.log('无汇总导出扣除空档：timer', sn.total_timer_time, '应约', (d.moving / 1000).toFixed(0),
    '（跨度', span.toFixed(0), '）| elapsed', sn.total_elapsed_time, '应为', span,
    Math.abs(sn.total_timer_time - d.moving / 1000) < 2
      && sn.total_timer_time < span - 500 && Math.abs(sn.total_elapsed_time - span) < 1);
}

// 纯逻辑自检：不依赖浏览器，验证解析、统计、抽稀、编辑的数值行为。
// 用法：node test/check.mjs [某个 .gpx 路径]
// 不传则用内置的合成轨迹，项目里不再绑定任何示例数据。
import { readFileSync } from 'node:fs';
import * as G from '../js/gpx.js';
import * as E from '../js/edit.js';
import { wgs2gcj, gcj2wgs } from '../js/gcj.js';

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

// 文件夹扫描的纯逻辑自检：不需要浏览器，用假的目录 handle 模拟 File System Access。
import * as F from '../js/folder.js';

let pass = 0;
let fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass += 1; console.log(`✓ ${name}`); }
  else { fail += 1; console.log(`✗ ${name} ${extra}`); }
}

/* ---------------------------------------------------------- 假目录 handle */

function mockDir(name, children) {
  return {
    kind: 'directory',
    name,
    async *values() {
      for (const c of children) {
        yield c;
        // 故意让出一个 tick，验证 scanDirectory 在真实异步迭代下也正确
        await Promise.resolve();
      }
    },
  };
}

function mockFile(name, content = 'x') {
  return {
    kind: 'file',
    name,
    async getFile() {
      return {
        name,
        size: content.length,
        text: async () => content,
        arrayBuffer: async () => new TextEncoder().encode(content).buffer,
      };
    },
  };
}

/* ------------------------------------------------------------- 名字过滤 */

ok('识别 .gpx', F.trackExt('D1.gpx') === 'gpx');
ok('识别大写扩展名', F.trackExt('D1.GPX') === 'gpx');
ok('识别 .fit.gz', F.trackExt('a.fit.gz') === 'fit.gz');
ok('非轨迹文件返回空', F.trackExt('a.jpg') === '');
ok('AppleDouble 被忽略', F.isIgnored('._D1.gpx'));
ok('DS_Store 被忽略', F.isIgnored('.DS_Store'));
ok('__MACOSX 被忽略', F.isIgnored('__MACOSX'));
ok('正常目录不被忽略', !F.isIgnored('青甘'));
ok('basename 去掉扩展', F.baseName('D1.gpx') === 'D1' && F.baseName('a.fit.gz') === 'a');

/* --------------------------------------------------------------- 扫描 */

const tree = mockDir('青甘', [
  mockFile('._D1.gpx'),            // AppleDouble，必须滤掉
  mockFile('.DS_Store'),
  mockFile('D1.gpx'),
  mockFile('D10.gpx'),
  mockFile('D2.gpx'),
  mockDir('路段二', [
    mockFile('D5.gpx'),
    mockDir('深层', [mockFile('D6.fit'), mockFile('a.fit.gz'), mockFile('note.txt')]),
  ]),
  mockDir('空目录', [mockFile('readme.md')]),          // 无轨迹，应被剪掉
  mockDir('__MACOSX', [mockFile('x.gpx')]),            // 必须整棵跳过
]);

const res = await F.scanDirectory(tree);
const root = res.root;

ok('扫描结果 6 个文件', res.matched === 6, `实际 ${res.matched}`);
ok('空目录被剪掉', !root.children.some((c) => c.kind === 'dir' && c.name === '空目录'));
ok('__MACOSX 被剪掉', !root.children.some((c) => c.kind === 'dir' && c.name === '__MACOSX'));
ok('根目录无垃圾文件', root.children.filter((c) => c.kind === 'file').every((f) => !f.name.startsWith('.')));

const names = root.children.filter((c) => c.kind === 'file').map((f) => f.name);
ok('自然序 D2 在 D10 之前', names.join(',') === 'D1.gpx,D2.gpx,D10.gpx', names.join(','));

const seg = root.children.find((c) => c.kind === 'dir' && c.name === '路段二');
ok('子目录计数为 3', seg && seg.count === 3, seg && String(seg.count));
ok('子目录排在文件之前', root.children[0] === seg);

const deep = seg && seg.children.find((c) => c.kind === 'dir' && c.name === '深层');
ok('三级目录能找到', Boolean(deep));
ok('深层计数为 2（txt 被滤掉）', deep && deep.count === 2, deep && String(deep.count));

const nested = deep && deep.children.find((c) => c.name === 'D6.fit');
ok('嵌套文件的相对路径正确', nested && nested.path === '路段二/深层/D6.fit', nested && nested.path);
ok('根级文件路径不含根目录名', root.children.find((c) => c.name === 'D1.gpx').path === 'D1.gpx');

const flat = F.collectFiles(root);
ok('collectFiles 覆盖全部 6 个', flat.length === 6, String(flat.length));

/* ------------------------------------------------- getNodeFile 与 gz */

const plain = await F.getNodeFile(flat.find((n) => n.name === 'D1.gpx'));
ok('普通文件直接返回 File', plain.name === 'D1.gpx');

/* --------------------------------------------- webkitdirectory 兜底路径 */

function fakeFile(path) {
  return { name: path.split('/').pop(), webkitRelativePath: path };
}

const fallback = F.buildTreeFromFiles([
  fakeFile('青甘/D1.gpx'),
  fakeFile('青甘/._D1.gpx'),
  fakeFile('青甘/路段二/D5.gpx'),
  fakeFile('青甘/路段二/深层/D6.fit'),
  fakeFile('青甘/cover.jpg'),
  fakeFile('青甘/路段二/深层/a.fit.gz'),
]);

ok('兜底根目录名取第一段', fallback.root.name === '青甘', fallback.root.name);
ok('兜底匹配 4 个', fallback.matched === 4, String(fallback.matched));
const fbDeep = fallback.root.children
  .find((c) => c.name === '路段二').children.find((c) => c.name === '深层');
ok('兜底嵌套路径与 FSA 一致',
  fbDeep.children.find((c) => c.name === 'D6.fit').path === '路段二/深层/D6.fit');
ok('兜底 gz 被识别', Boolean(fbDeep.children.find((c) => c.name === 'a.fit.gz')));

/* ------------------------------------------------------------ 截断保护 */

const wide = mockDir('大目录', Array.from({ length: 300 }, (_, i) => mockFile(`D${i}.gpx`)));
const capped = await F.scanDirectory(wide, { maxEntries: 120 });
ok('超出上限时标记截断', capped.truncated === true);
ok('截断时不无限扫描', capped.scanned <= 122, String(capped.scanned));

/* ------------------------------------------------------ 进度回调有被调用 */

let calls = 0;
const big = mockDir('大', Array.from({ length: 600 }, (_, i) => mockFile(`D${i}.gpx`)));
await F.scanDirectory(big, { onProgress: () => { calls += 1; } });
ok('扫描过程有进度回调', calls > 0, String(calls));

console.log(`\n通过 ${pass} / ${pass + fail}`);
if (fail) process.exitCode = 1;

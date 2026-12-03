/* 文件夹浏览：递归扫描目录树，只认 GPX / FIT（含 .gz）。
 *
 * 两条路径：
 *  - Chrome / Edge：File System Access API（showDirectoryPicker），可以按需读取，
 *    扫描阶段只拿 handle，不读内容；文件多了也不占内存。
 *  - 其它浏览器兜底：<input webkitdirectory>，浏览器自己递归整棵树，把每个文件都
 *    实例化成 File 交给我们，再按 webkitRelativePath 重建目录结构。
 *
 * 扫描阶段最重要的不是「能递归」，而是「别被垃圾文件污染」：macOS 在 ExFAT 移动盘
 * 或 zip 解压后会生成 ._Day1.gpx 这类 AppleDouble 文件，扩展名照样是 .gpx，
 * 内容却不是 XML —— 不滤掉会刷一屏「读取失败」。
 */

const IGNORED_DIRS = new Set(['__MACOSX', '.git', '.svn', '.hg', 'node_modules', 'System Volume Information']);
const IGNORED_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', 'Icon\r']);

export function isIgnored(name) {
  if (!name) return true;
  if (IGNORED_FILES.has(name)) return true;
  if (name.startsWith('._')) return true;       // AppleDouble 资源叉
  if (name.startsWith('.')) return true;        // .git / .Trash / .fseventsd
  return IGNORED_DIRS.has(name);
}

/** 'D1.GPX' -> 'gpx'；'a.fit.gz' -> 'fit.gz'；不是轨迹文件返回 '' */
export function trackExt(name) {
  const lower = name.toLowerCase();
  if (lower.endsWith('.fit.gz')) return 'fit.gz';
  if (lower.endsWith('.gpx.gz')) return 'gpx.gz';
  if (lower.endsWith('.gpx')) return 'gpx';
  if (lower.endsWith('.fit')) return 'fit';
  return '';
}

export function baseName(name) {
  return name.replace(/\.(gpx|fit)(\.gz)?$/i, '');
}

// 自然序：D2 排在 D10 前面。默认字典序会把 D10 排到 D2 之前，骑行团的 D1…D12 全乱。
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
export const naturalCompare = (a, b) => collator.compare(a, b);

function dirNode(name, path, expanded = false) {
  return { kind: 'dir', name, path, children: [], expanded, count: 0, error: '' };
}

function fileNode(name, path, handle, ext, file = null) {
  return { kind: 'file', name, path, handle, file, ext, loading: false, error: '' };
}

function sortRec(node) {
  node.children.sort((a, b) => (a.kind === b.kind ? naturalCompare(a.name, b.name) : a.kind === 'dir' ? -1 : 1));
  for (const c of node.children) if (c.kind === 'dir') sortRec(c);
}

function fillCounts(node) {
  let n = 0;
  for (const c of node.children) n += c.kind === 'dir' ? fillCounts(c) : 1;
  node.count = n;
  return n;
}

/**
 * 递归扫描目录。
 * @param {FileSystemDirectoryHandle} rootHandle
 * @param {{onProgress?: (p: {scanned: number, matched: number}) => void, maxEntries?: number}} opts
 * @returns {Promise<{root: object, scanned: number, matched: number, truncated: boolean}>}
 */
export async function scanDirectory(rootHandle, { onProgress, maxEntries = 60000 } = {}) {
  const root = dirNode(rootHandle.name, '', true);
  let scanned = 0;
  let truncated = false;

  const report = () => { if (onProgress) onProgress({ scanned, matched: root.count }); };

  async function walk(handle, node, depth) {
    if (depth > 12) return 0;
    const dirs = [];
    const files = [];
    try {
      for await (const entry of handle.values()) {
        scanned += 1;
        if (scanned % 250 === 0) {
          report();
          // 让出主线程，否则大目录会把界面卡死到扫描结束
          await new Promise((r) => setTimeout(r, 0));
        }
        if (scanned > maxEntries) { truncated = true; break; }
        if (isIgnored(entry.name)) continue;
        if (entry.kind === 'directory') dirs.push(entry);
        else {
          const ext = trackExt(entry.name);
          if (ext) files.push(fileNode(entry.name, '', entry, ext));
        }
      }
    } catch (err) {
      node.error = err && err.message ? err.message : '无法读取这个目录';
      return 0;
    }

    let count = 0;
    for (const f of files) {
      f.path = node.path ? `${node.path}/${f.name}` : f.name;
      node.children.push(f);
      count += 1;
    }
    dirs.sort((a, b) => naturalCompare(a.name, b.name));
    for (const d of dirs) {
      const child = dirNode(d.name, node.path ? `${node.path}/${d.name}` : d.name, depth < 1);
      const n = await walk(d, child, depth + 1);
      if (n > 0) {        // 没有任何轨迹的子目录直接剪掉，避免树里全是空文件夹
        node.children.push(child);
        count += n;
      }
    }
    node.count = count;
    return count;
  }

  await walk(rootHandle, root, 0);
  sortRec(root);
  fillCounts(root);
  report();
  return { root, scanned, matched: root.count, truncated };
}

/** webkitdirectory 兜底：从 File 列表按 webkitRelativePath 重建目录树 */
export function buildTreeFromFiles(files) {
  let rootName = '已选文件夹';
  const list = Array.from(files);
  for (const f of list) {
    const rel = f.webkitRelativePath || '';
    if (rel.includes('/')) { rootName = rel.split('/')[0]; break; }
  }
  const root = dirNode(rootName, '', true);

  for (const f of list) {
    const rel = f.webkitRelativePath || f.name;
    const parts = rel.split('/').filter(Boolean);
    if (!parts.length) continue;
    if (parts.some(isIgnored)) continue;
    const name = parts[parts.length - 1];
    const ext = trackExt(name);
    if (!ext) continue;

    let node = root;
    // parts[0] 是根目录名，跳过；剩下的中间段是子目录
    for (let i = 1; i < parts.length - 1; i += 1) {
      let sub = node.children.find((c) => c.kind === 'dir' && c.name === parts[i]);
      if (!sub) {
        sub = dirNode(parts[i], node.path ? `${node.path}/${parts[i]}` : parts[i], parts.length <= 3);
        node.children.push(sub);
      }
      node = sub;
    }
    const dirPath = parts.slice(1, -1).join('/');
    node.children.push(fileNode(name, dirPath ? `${dirPath}/${name}` : name, null, ext, f));
  }

  sortRec(root);
  fillCounts(root);
  return { root, matched: root.count };
}

/**
 * 取节点的 File 对象。.fit.gz / .gpx.gz 在这里解开，调用方拿到的就是普通文件。
 */
export async function getNodeFile(node) {
  const raw = node.file || (node.handle ? await node.handle.getFile() : null);
  if (!raw) throw new Error('文件已不可访问');
  if (!node.ext.endsWith('.gz')) return raw;
  if (typeof DecompressionStream !== 'function') throw new Error('当前浏览器不支持解压 .gz');
  const stream = raw.stream().pipeThrough(new DecompressionStream('gzip'));
  const buf = await new Response(stream).arrayBuffer();
  return new File([buf], node.name.replace(/\.gz$/i, ''));
}

/* ------------------------------------------------------- 记住上次的文件夹 */

const DB_NAME = 'route-studio-fs';
const STORE = 'handles';
const KEY = 'last-folder';

function openDB() {
  return new Promise((resolve, reject) => {
    let req;
    try {
      req = indexedDB.open(DB_NAME, 1);
    } catch (err) {
      reject(err);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveLastFolder(handle) {
  try {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(handle, KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch (err) {
    // 隐私模式或用户禁用存储时静默失败：记住文件夹只是便利，不该影响主流程
  }
}

export async function loadLastFolder() {
  try {
    const db = await openDB();
    const handle = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return handle || null;
  } catch (err) {
    return null;
  }
}

export async function clearLastFolder() {
  try {
    const db = await openDB();
    await new Promise((resolve) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    db.close();
  } catch (err) { /* 忽略 */ }
}

/** 排序 + 回填每层文件数。任何手工拼出来的树都必须在渲染前过一遍，
 *  否则目录复选框会因为 count 为 0 而 disabled，点都点不动。 */
export function finalizeTree(root) {
  sortRec(root);
  fillCounts(root);
  return root;
}

/** 摊平出所有文件节点（用于全选 / 目录批量勾选） */
export function collectFiles(node, out = []) {
  for (const c of node.children) {
    if (c.kind === 'dir') collectFiles(c, out);
    else out.push(c);
  }
  return out;
}

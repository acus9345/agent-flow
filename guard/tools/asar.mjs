// Minimal ASAR reader/extractor (no deps)
import fs from 'node:fs';
import path from 'node:path';

export function openAsar(file) {
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(16);
  fs.readSync(fd, head, 0, 16, 0);
  const headerSize = head.readUInt32LE(12);
  const hbuf = Buffer.alloc(headerSize);
  fs.readSync(fd, hbuf, 0, headerSize, 16);
  const header = JSON.parse(hbuf.toString('utf8'));
  const dataStart = Math.ceil((16 + headerSize) / 4) * 4;
  const size = fs.fstatSync(fd).size;
  return { fd, header, dataStart, size, file };
}

export function stat(fd, dataStart, node) {
  const size = node.size ?? 0;
  const off = dataStart + Number(node.offset ?? 0);
  const buf = Buffer.alloc(size);
  if (size) fs.readSync(fd, buf, 0, size, off);
  return buf;
}

export function list(root, prefix = '') {
  const out = [];
  const walk = (node, p) => {
    if (node.files) {
      for (const [k, v] of Object.entries(node.files)) walk(v, p ? p + '/' + k : k);
    } else {
      out.push({ path: p, size: node.size ?? 0, unpacked: !!node.unpacked });
    }
  };
  walk(root.header, prefix);
  return out;
}

export function extract(root, dest) {
  const files = list(root);
  for (const f of files) {
    const target = path.join(dest, f.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (f.unpacked) continue;
    // resolve node again (list lost it) — simple re-walk
    const node = lookup(root.header, f.path);
    fs.writeFileSync(target, stat(root.fd, root.dataStart, node));
  }
  return files.length;
}

export function lookup(header, p) {
  let node = header;
  for (const seg of p.split('/')) {
    if (!node.files || !node.files[seg]) return null;
    node = node.files[seg];
  }
  return node;
}

if (process.argv[1] && process.argv[1].endsWith('asar.mjs')) {
  const [cmd, asarPath, arg] = process.argv.slice(2);
  const r = openAsar(asarPath);
  if (cmd === 'ls') {
    const files = list(r).filter((f) => f.path.startsWith(arg ?? '')).sort((a, b) => b.size - a.size);
    for (const f of files.slice(0, 200)) console.log(String(f.size).padStart(10), f.path);
    console.log('total files:', files.length, 'asar bytes:', r.size, 'dataStart:', r.dataStart);
  } else if (cmd === 'get') {
    const node = lookup(r.header, arg);
    if (!node) throw new Error('missing ' + arg);
    process.stdout.write(stat(r.fd, r.dataStart, node));
  } else if (cmd === 'extract') {
    console.log('extracted', extract(r, arg), 'files ->', arg);
  } else if (cmd === 'top') {
    for (const [k, v] of Object.entries(r.header.files)) {
      const n = (function count(x) { return x.files ? Object.values(x.files).reduce((a, b) => a + count(b), 0) : 1; })(v);
      console.log(String(n).padStart(6), k, v.files ? '[dir]' : '[file ' + (v.size) + ']');
    }
  }
}

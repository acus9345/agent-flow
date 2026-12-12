// Minimal ASAR writer that reproduces Electron's expected layout:
//   [u32 4][u32 dataStart-8][u32 headerSize+pad+4][u32 headerSize][json][pad][data]
// `unpackedEntries` come from the original header ([{path,size}]) and are written
// back as `unpacked: true` nodes — their bytes stay in resources/app.asar.unpacked,
// but Electron still needs the header entry to resolve them.
import fs from 'node:fs';
import path from 'node:path';

export function pack(srcDir, outFile, { unpackedEntries = [] } = {}) {
  const files = {};
  const blobs = [];
  let offset = 0;

  const ensureDir = (segments) => {
    let node = { files };
    for (const seg of segments) {
      if (!node.files[seg]) node.files[seg] = { files: {} };
      node = node.files[seg];
      if (!node.files) node.files = {};
    }
    return node;
  };

  const walk = (dir, rel) => {
    const node = { files: {} };
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const abs = path.join(dir, ent.name);
      const relPath = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        node.files[ent.name] = walk(abs, relPath);
      } else {
        const buf = fs.readFileSync(abs);
        node.files[ent.name] = { size: buf.length, offset: String(offset) };
        blobs.push(buf);
        offset += buf.length;
      }
    }
    return node;
  };

  const root = walk(srcDir, '');
  Object.assign(files, root.files);

  // Re-add entries whose bytes live in app.asar.unpacked.
  for (const entry of unpackedEntries) {
    const segments = String(entry.path).split('/');
    const name = segments.pop();
    const parent = ensureDir(segments);
    parent.files[name] = { size: Number(entry.size ?? 0), unpacked: true };
  }

  const json = Buffer.from(JSON.stringify({ files }), 'utf8');
  const headerSize = json.length;
  const pad = (4 - (headerSize % 4)) % 4;
  const dataStart = 16 + headerSize + pad;

  const prologue = Buffer.alloc(16);
  prologue.writeUInt32LE(4, 0);
  prologue.writeUInt32LE(dataStart - 8, 4);
  prologue.writeUInt32LE(headerSize + pad + 4, 8);
  prologue.writeUInt32LE(headerSize, 12);

  const fd = fs.openSync(outFile, 'w');
  fs.writeSync(fd, prologue);
  fs.writeSync(fd, json);
  if (pad) fs.writeSync(fd, Buffer.alloc(pad));
  for (const b of blobs) fs.writeSync(fd, b);
  fs.closeSync(fd);

  return { outFile, headerSize, dataStart, files: blobs.length, unpacked: unpackedEntries.length, bytes: dataStart + offset };
}

if (process.argv[1]?.endsWith('pack.mjs')) {
  const [src, out] = process.argv.slice(2);
  const { openAsar, list } = await import('../tools/asar.mjs');
  const entries = list(openAsar('C:/Users/User/AppData/Local/Programs/antigravity/resources/app.asar'))
    .filter((f) => f.unpacked).map((f) => ({ path: f.path, size: f.size }));
  console.log(pack(src, out, { unpackedEntries: entries }));
}

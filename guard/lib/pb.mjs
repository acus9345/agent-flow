// Minimal protobuf wire-format decoder (no schema): returns a tree so unknown
// messages can be inspected field by field.
export function decode(buf, depth = 0, maxDepth = 12) {
  const out = [];
  let i = 0;
  const readVarint = () => {
    let shift = 0, val = 0n;
    while (i < buf.length) {
      const b = buf[i++];
      val |= BigInt(b & 0x7f) << BigInt(shift);
      if ((b & 0x80) === 0) break;
      shift += 7;
      if (shift > 63) break;
    }
    return val;
  };
  while (i < buf.length) {
    let key;
    try { key = readVarint(); } catch { break; }
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (field === 0) break;
    if (wire === 0) {
      out.push({ field, wire, value: readVarint().toString() });
    } else if (wire === 1) {
      out.push({ field, wire, value: '0x' + buf.subarray(i, i + 8).toString('hex') });
      i += 8;
    } else if (wire === 2) {
      const len = Number(readVarint());
      const chunk = buf.subarray(i, i + len);
      i += len;
      let nested = null;
      if (depth < maxDepth && chunk.length && chunk.length < 1 << 20) {
        try { nested = decode(chunk, depth + 1, maxDepth); } catch { nested = null; }
      }
      const asText = chunk.length && chunk.every((b) => b === 9 || b === 10 || b === 13 || (b >= 0x20 && b < 0x7f) || b >= 0x80)
        ? chunk.toString('utf8') : null;
      out.push({ field, wire, len: chunk.length, text: asText, msg: nested && nested.length ? nested : null, raw: asText ? null : chunk.toString('hex').slice(0, 80) });
    } else if (wire === 5) {
      out.push({ field, wire, value: '0x' + buf.subarray(i, i + 4).toString('hex') });
      i += 4;
    } else break;
  }
  return out;
}

export function flatten(tree, prefix = '', acc = []) {
  for (const n of tree) {
    const p = `${prefix}${n.field}`;
    if (n.msg) flatten(n.msg, p + '.', acc);
    if (n.text != null && n.text.trim()) acc.push({ path: p, text: n.text, len: n.len });
    if (n.value != null && String(n.value).length < 40) acc.push({ path: p, num: String(n.value) });
  }
  return acc;
}

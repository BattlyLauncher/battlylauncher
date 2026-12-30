// MediaRecorder emits a single streaming WebM segment, not a separate video for
// each timeslice. Keep the header and cut only at an independent video frame.
const limit = 42 * 1024 * 1024;
const cluster = [0x1f, 0x43, 0xb6, 0x75];
const matches = (data: Uint8Array, index: number, bytes: number[]) =>
  bytes.every((byte, i) => data[index + i] === byte);
function vint(data: Uint8Array, index: number) {
  let marker = 0x80,
    size = 1;
  while (size <= 8 && !(data[index] & marker)) {
    marker >>= 1;
    size++;
  }
  if (size > 8 || index + size > data.length) {
    return;
  }
  let value = data[index] & (marker - 1);
  for (let i = 1; i < size; i++) {
    value = value * 256 + data[index + i];
  }
  return { value, size };
}
function clusterInfo(d: Uint8Array, offset: number) {
  if (!matches(d, offset, cluster)) {
    return;
  }
  const length = vint(d, offset + 4);
  if (!length) {
    return;
  }
  const time = offset + 4 + length.size;
  if (d[time] !== 0xe7) {
    return;
  }
  const stamp = vint(d, time + 1);
  if (!stamp || stamp.value > 6 || !stamp.value) {
    return;
  }
  const first = time + 1 + stamp.size,
    end = first + stamp.value;
  let at = 0;
  for (let i = first; i < end; i++) {
    at = at * 256 + d[i];
  }
  if (d[end] !== 0xa3) {
    return;
  }
  const size = vint(d, end + 1);
  if (!size || size.value < 5) {
    return;
  }
  const pos = end + 1 + size.size;
  const track = vint(d, pos);
  if (!track || !track.value || pos + track.size + 2 >= d.length) {
    return;
  }
  return {
    at,
    first: first - offset,
    length: stamp.value,
    independent: !!(d[pos + track.size + 2] & 128),
  };
}
type Part = { data: Uint8Array; at: number; first: number; length: number; independent: boolean };
export class ClipBuffer {
  private header?: Uint8Array;
  private parts: Part[] = [];
  private tail: Uint8Array = new Uint8Array();
  private used = 0;
  reset() {
    this.header = undefined;
    this.parts = [];
    this.tail = new Uint8Array();
    this.used = 0;
  }
  get seconds() {
    const a = this.parts[0],
      b = this.parts.at(-1);
    return a && b ? Math.min(30, Math.round((b.at - a.at) / 1000) + 1) : 0;
  }
  append(bytes: Uint8Array) {
    if (bytes.length + this.tail.byteLength > limit) {
      throw new Error('El vídeo supera el límite de memoria.');
    }
    const data = new Uint8Array(this.tail.length + bytes.length);
    data.set(this.tail);
    data.set(bytes, this.tail.length);
    let offset = 0;
    for (let i = 0; i < data.length; i++) {
      if (data[i] !== cluster[0]) {
        continue;
      }
      const info = clusterInfo(data, i);
      if (!info) {
        continue;
      }
      if (!this.header) {
        this.header = data.slice(0, i);
        offset = i;
        continue;
      }
      if (i <= offset) {
        continue;
      }
      const prev = clusterInfo(data, offset);
      if (!prev || prev.at > info.at) {
        continue;
      }
      const copy = data.slice(offset, i);
      if (prev.independent || this.parts.length) {
        this.parts.push({ ...prev, data: copy });
        this.used += copy.length;
      }
      offset = i;
      while (
        this.parts.length &&
        (this.used > limit || info.at - this.parts[0].at > 30000 || !this.parts[0].independent)
      ) {
        this.used -= this.parts.shift()!.data.length;
      }
    }
    this.tail = data.slice(offset);
  }
  bytes() {
    if (!this.header || !this.parts.length) {
      throw new Error('Espera unos segundos antes de guardar el primer clip.');
    }
    const first = this.parts[0].at;
    const out = new Uint8Array(this.header.length + this.used);
    out.set(this.header);
    let offset = this.header.length;
    for (const part of this.parts) {
      out.set(part.data, offset);
      let time = part.at - first;
      for (let j = part.length - 1; j >= 0; j--) {
        out[offset + part.first + j] = time & 255;
        time = Math.floor(time / 256);
      }
      offset += part.data.length;
    }
    return out;
  }
}

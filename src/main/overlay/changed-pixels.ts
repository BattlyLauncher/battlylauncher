/** Offscreen damage coordinates are not reliable when a window crosses DPI
 * boundaries. Compare the actual pixels, not a crop of the suggested rectangle.
 * Start with whole rows so identical frames only cost a single comparison. */
export function changedRows(
  previous: Buffer | undefined,
  image: Buffer,
  width: number,
  height: number,
) {
  const stride = width * 4;
  if (stride <= 0 || height <= 0 || image.length !== stride * height) {
    return;
  }
  if (!previous || previous.length !== image.length) {
    return { top: 0, height, pixels: image };
  }
  if (image.equals(previous)) {
    return;
  }
  const same = (first: number, end: number) =>
    image.compare(previous, first * stride, end * stride, first * stride, end * stride) === 0;
  let top = 0,
    limit = height;
  while (limit - top > 1) {
    const mid = (top + limit) >>> 1;
    if (same(top, mid)) {
      top = mid;
    } else {
      limit = mid;
    }
  }
  let bottom = height;
  limit = top;
  while (bottom - limit > 1) {
    const mid = (bottom + limit) >>> 1;
    if (same(mid, bottom)) {
      bottom = mid;
    } else {
      limit = mid;
    }
  }
  return { top, height: bottom - top, pixels: image.subarray(top * stride, bottom * stride) };
}

/** Voice bars, sliders and clocks usually touch just a few columns. Avoid
 * compressing, decoding and repainting a monitor-wide band for each tick.
 * The native client applies one rectangle over its last acknowledged frame.
 */
export function changedRegion(
  previous: Buffer | undefined,
  image: Buffer,
  width: number,
  height: number,
) {
  const rows = changedRows(previous, image, width, height);
  if (!rows) {
    return;
  }
  const band = { ...rows, left: 0, width };
  if (
    !previous ||
    previous.length !== image.length ||
    width < 64 ||
    previous.byteOffset & 3 ||
    image.byteOffset & 3
  ) {
    return band;
  }
  const count = width * height;
  const before = new Uint32Array(previous.buffer, previous.byteOffset, count);
  const after = new Uint32Array(image.buffer, image.byteOffset, count);
  let left = width,
    right = 0;
  for (let y = rows.top; y < rows.top + rows.height; y++) {
    const start = y * width;
    let x = 0;
    while (x < left && before[start + x] === after[start + x]) {
      x++;
    }
    // Unchanged rows are frequent between a top card and the dock.
    if (x === width) {
      continue;
    }
    if (x < left) {
      left = x;
    }
    x = width;
    while (x > right && before[start + x - 1] === after[start + x - 1]) {
      x--;
    }
    right = Math.max(right, x);
    if ((right - left) * 4 >= width * 3) {
      return band;
    }
  }
  const columns = right - left;
  if (columns <= 0) {
    return band;
  }
  const stride = columns * 4;
  const pixels = Buffer.allocUnsafe(rows.height * stride);
  for (let y = 0; y < rows.height; y++) {
    const start = (y * width + left) * 4;
    rows.pixels.copy(pixels, y * stride, start, start + stride);
  }
  return { left, width: columns, top: rows.top, height: rows.height, pixels };
}

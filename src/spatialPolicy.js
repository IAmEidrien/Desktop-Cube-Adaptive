// SPDX-FileCopyrightText: Eidrien
// SPDX-License-Identifier: GPL-3.0-or-later

export const SIDES = ['top', 'right', 'bottom', 'left'];

export function oppositeSide(side) {
  const index = SIDES.indexOf(side);
  return index < 0 ? 'top' : SIDES[(index + 2) % 4];
}

export function atEdge(x, y, monitor, side, distance) {
  if (x < monitor.x || y < monitor.y || x >= monitor.x + monitor.width ||
      y >= monitor.y + monitor.height)
    return false;
  switch (side) {
    case 'left':
      return x < monitor.x + distance;
    case 'right':
      return x >= monitor.x + monitor.width - distance;
    case 'bottom':
      return y >= monitor.y + monitor.height - distance;
    default:
      return y < monitor.y + distance;
  }
}

// Keep a full-sized layout for each face. Shell's fit-all formula subtracts
// count + 1 gaps before dividing the remaining span between workspaces.
// Overlap those allocations, then fit their painted and picked bounds in cells.
export function spatialGrid(width, height, aspect, count, vertical, rtl) {
  if (!(width > 0 && height > 0 && aspect > 0 && count > 0)) return null;
  const w       = Math.min(width, height * aspect);
  const h       = w / aspect;
  const length  = vertical ? h : w;
  const spacing = ((vertical ? height : width) - count * length) / (count + 1);
  let columns = 1, rows = count, best = 0;
  for (let cols = 1; cols <= count; cols++) {
    const lines = Math.ceil(count / cols);
    const scale = Math.min(width / cols / w, height / lines / h);
    if (scale > best || (scale === best && !vertical)) {
      best    = scale;
      columns = cols;
      rows    = lines;
    }
  }
  const scale = best * 0.92;
  const cells = [];
  for (let i = 0; i < count; i++) {
    const col    = vertical ? Math.floor(i / rows) : i % columns;
    const row    = vertical ? i % rows : Math.floor(i / columns);
    const order  = rtl ? count - 1 - i : i;
    const center = spacing + length / 2 + order * (spacing + length);
    const x      = ((rtl ? columns - 1 - col : col) + 0.5) * width / columns;
    const y      = (row + 0.5) * height / rows;
    cells.push(
      {x: x - (vertical ? width / 2 : center), y: y - (vertical ? center : height / 2)});
  }
  return {spacing, scale, cells};
}

// The widget store. Rows live in memory; `each` visits them in id order one at a time.
const rows = new Map();

export function add(widget) {
  rows.set(widget.id, widget);
}

export function count() {
  return rows.size;
}

export function* each() {
  for (const id of [...rows.keys()].sort((a, b) => a - b)) yield rows.get(id);
}

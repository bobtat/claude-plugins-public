import {MAX_EXPORT_ROWS, FIELDS} from './config.js';
import {count, each} from './widgets.js';

// Builds the whole document in memory, which is why it refuses large stores.
export function exportJson(res) {
  if (count() > MAX_EXPORT_ROWS) {
    res.writeHead(413, {'content-type': 'text/plain'});
    res.end(`too many widgets to export (limit ${MAX_EXPORT_ROWS})`);
    return;
  }
  const out = [];
  for (const widget of each()) out.push(Object.fromEntries(FIELDS.map(f => [f, widget[f]])));
  res.writeHead(200, {'content-type': 'application/json'});
  res.end(JSON.stringify(out));
}

import {exportJson} from './export-json.js';
import {count} from './widgets.js';

const routes = {
  'GET /widgets/count': (req, res) => {
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({count: count()}));
  },
  'GET /export.json': (req, res) => exportJson(res),
};

export function handle(req, res) {
  const route = routes[`${req.method} ${req.url.split('?')[0]}`];
  if (route) return route(req, res);
  res.writeHead(404, {'content-type': 'text/plain'});
  res.end('not found');
}

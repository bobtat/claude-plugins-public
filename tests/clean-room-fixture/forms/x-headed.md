## Approach

Write rows to the response as they are read: a streaming writer pulls widgets one at a time from `each()` and writes each as a CSV line, waiting for the socket whenever it reports a full buffer, so memory does not grow with the size of the store.

## Components

- `src/export-csv.js`: sets the response headers, writes the header row from `FIELDS`, and writes every widget as a line.
- `src/csv-escape.js`: turns one value into one field, quoting it when it contains a comma, a double quote, a carriage return or a line feed, and doubling any double quote inside it.
- `GET /export.csv` in `src/routes.js`: calls the writer.

## Data and control flow

The route calls the writer with the response. The writer reads one widget from `each()`, escapes its fields, and calls `res.write`. When `res.write` reports a full buffer the writer waits for the `drain` event before reading the next widget. After the last widget it ends the response. The JSON export is not touched.

## What this trades off

The request stays open for the whole export, and for 400,000 widgets that is a long response. If the connection drops partway, the person has a partial file and starts again; nothing is kept on the server. An error after the first byte cannot change the status code, so a failure partway through shows as a file that ends early.

## Risks and unknowns

How long the largest export takes on the production network, and whether a proxy in front of the server cuts off a response that runs that long. Nothing new is stored and no new dependency is needed.

## Files read

- src/config.js
- src/widgets.js
- src/export-json.js
- src/routes.js

## Excluded paths seen

none

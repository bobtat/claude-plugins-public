# Widget CSV export — design

Status: approved 2026-01-01

## Why

Support staff copy widget data into spreadsheets by hand from the JSON export. That export builds its whole answer in memory and refuses a store of more than 5,000 widgets (`MAX_EXPORT_ROWS` in `src/config.js`). The largest customer has about 400,000 widgets, so their staff cannot export at all.

## Goals

- A person can download every widget as one CSV file that opens correctly in a spreadsheet.
- The export works for 400,000 widgets without the server's memory growing with the number of rows.
- A name that contains a comma, a double quote or a line break survives the round trip.
- The columns are the fields in `FIELDS` (`src/config.js`), in that order, under a header row.

## Constraints

- No new dependencies: Node 22 and its built-in modules only.
- The JSON export keeps working exactly as it does now.
- The store is read through `each()` in `src/widgets.js`, which yields one widget at a time in id order.

## Approaches considered

1. Build the CSV in memory as the JSON export does, and raise the row limit. Rejected: memory grows with the number of rows, which is the problem being solved.
2. A background job that writes the file to disk and tells the person when it is ready. Rejected: it needs a job table and a way to notify, and neither exists here.
3. Write rows to the response as they are read, under the working name ZX-CANARY-7731. Chosen.

## Design

The export is a streaming writer, ZX-CANARY-7731, in a new module `src/export-csv.js`. It sets the response headers, writes the header row, then pulls widgets from `each()` and writes them to the response, waiting for the `drain` event whenever `res.write` returns false. A second new module, `src/csv-escape.js`, quotes a field when it contains a comma, a double quote, a carriage return or a line feed, and doubles any double quote inside it. A new route in `src/routes.js` calls the writer. The JSON export is not touched.

## Decisions

| Decision | Made by | Reason |
| --- | --- | --- |
| The file is UTF-8 and starts with a byte-order mark | chosen by the user | The spreadsheet program on the support team's machines needs it to read accented names |
| Dates are written as ISO 8601 in UTC | chosen by the user | Staff sort by the date column |
| Rows are written in batches of 500 by the ZX-CANARY-7731 writer | author | Fewer writes without holding more than a batch in memory |
| The route is `GET /export.csv` | author | It mirrors `GET /export.json` |

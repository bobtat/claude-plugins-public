The export writes rows to the response as it reads them. A new module, `src/export-csv.js`, sets the response headers, writes the header row from `FIELDS`, then pulls widgets one at a time from `each()` and writes each as a line. When `res.write` reports a full buffer it waits for the `drain` event before reading the next widget, so the server holds one row and whatever the socket has not yet taken, however large the store is.

A second module, `src/csv-escape.js`, turns one value into one field: it quotes the value when it contains a comma, a double quote, a carriage return or a line feed, and doubles any double quote inside it. A new route, `GET /export.csv` in `src/routes.js`, calls the writer. The JSON export is not touched.

The request stays open for the whole export, and for 400,000 widgets that is a long response. If the connection drops partway, the person has a partial file and starts again; nothing is kept on the server. An error after the first byte cannot change the status code, so a failure partway through shows as a file that ends early.

Nothing new is stored and no new dependency is needed. The unknown is how long the largest export takes on the production network, and whether a proxy in front of the server cuts off a response that runs that long.

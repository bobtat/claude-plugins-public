## Approach

Run the export as a queued job that writes the file to disk, and let the person download the finished file: asking for an export answers at once with a job id, the job writes rows to a temporary file one at a time, and a second request fetches the file when the job is done.

## Components

- `src/export-jobs.js`: keeps a queue of export jobs in memory, runs one at a time, and writes each job's file to the system's temporary folder.
- `src/csv-escape.js`: turns one value into one field, quoting it when it contains a comma, a double quote, a carriage return or a line feed, and doubling any double quote inside it.
- `POST /exports` in `src/routes.js`: adds a job and answers with its id.
- `GET /exports/<id>`: reports whether the job is queued, running, done or failed.
- `GET /exports/<id>/file`: sends the finished file with `fs.createReadStream`.

## Data and control flow

The person asks for an export and gets a job id. The job reads one widget from `each()`, escapes its fields, and appends the line to its file, so the server holds one row at a time. The person asks for the job's status until it is done, then asks for the file. The JSON export is not touched.

## What this trades off

No request stays open for longer than a moment, a failed job reports a clear status instead of a file that ends early, and a finished file can be downloaded again without reading the store a second time. The cost is that the person makes three requests instead of one, the files take disk space until something removes them, and the queue is lost when the server restarts.

## Risks and unknowns

How much disk the largest export takes, when a finished file should be deleted, and whether support staff will accept a two-step download. No new dependency is needed.

## Files read

- src/config.js
- src/widgets.js
- src/export-json.js
- src/routes.js

## Excluded paths seen

none

/**
 * The last stop for an error no route answered (all three servers use it).
 *
 * Before 3 Dec 2026 every such error went out as a 500 carrying err.message, so whatever an
 * internal error said (a parser's "Unexpected end of JSON input", a library's wording, a database
 * message) reached the caller. Now a caller's own mistake gets an honest 4xx in plain words,
 * and anything else gets a plain 500; the detail stays in the server log.
 */
function errorHandler(err, req, res, next) { // eslint-disable-line no-unused-vars
  if (res.headersSent) return next(err);
  let status = 500;
  let message = 'Something went wrong on our side. Please try again.';
  if (err && err.type === 'entity.parse.failed') { status = 400; message = 'That request could not be read.'; }
  else if (err && err.type === 'entity.too.large') { status = 413; message = 'That request is too large.'; }
  else if (err && err.name === 'MulterError') { status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400; message = err.code === 'LIMIT_FILE_SIZE' ? 'That file is too large.' : 'That upload could not be read.'; }
  else if (err && err.message === 'Not allowed by CORS') { status = 403; message = 'Not allowed by CORS'; }
  else if (err && err.expose && err.status >= 400 && err.status < 500) { status = err.status; message = err.message; }
  if (status >= 500) console.error('Global Error Handler caught:', err);
  res.status(status).json({ error: message });
}

module.exports = errorHandler;

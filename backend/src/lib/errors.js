/** An error the caller may read, with its HTTP status. */
function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/** Express 4 does not catch rejected promises. This hands them to the error handler. */
const catchErrors = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(next);

module.exports = { httpError, catchErrors };

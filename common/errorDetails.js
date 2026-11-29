// HTTP client errors may include request headers, cookies and response bodies.
// Copy only primitive diagnostics instead of passing the error to the logger.
const errorDetails = (err) => {
  const details = {};
  for (const field of ["message", "status", "code"]) {
    if (["string", "number"].includes(typeof err?.[field])) {
      details[field] = err[field];
    }
  }
  return details;
};

module.exports = { errorDetails };

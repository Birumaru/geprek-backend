// Galat HTTP yang dipakai bersama oleh data layer dan server.
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
module.exports = { HttpError };

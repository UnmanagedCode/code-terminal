// A request refused, by cc or by the plugin: an HTTP status plus the
// `{code, error}` body the UI shows as is. A tool refusal may add `details`.
export class Refusal extends Error {
  constructor(status, code, error, details) {
    super(error);
    this.status = status;
    this.code = code;
    this.error = error;
    this.details = details;
  }
}

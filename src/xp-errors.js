export class XpError extends Error {
  constructor(code, options) {
    super(code, options);
    this.name = 'XpError';
    this.code = code;
  }
}

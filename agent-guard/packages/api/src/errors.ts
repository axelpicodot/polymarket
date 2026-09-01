export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export const badRequest = (code: string, message: string, detail?: unknown): HttpError =>
  new HttpError(400, code, message, detail);
export const unauthorized = (message = 'missing or invalid API key'): HttpError =>
  new HttpError(401, 'unauthorized', message);
export const notFound = (message: string): HttpError => new HttpError(404, 'not_found', message);
export const conflict = (code: string, message: string): HttpError => new HttpError(409, code, message);

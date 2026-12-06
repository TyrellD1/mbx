/** Every failure mbx reports on purpose, with a code agents can branch on (`--json` prints it). */
export type ErrorCode =
  | 'usage'
  | 'no_accounts'
  | 'unknown_account'
  | 'no_client'
  | 'not_connected'
  | 'reconnect'
  | 'scope'
  | 'read_only'
  | 'store'
  | 'not_found'
  | 'google';

export class MbxError extends Error {
  readonly code: ErrorCode;
  /** The HTTP status, when Gmail or Google's OAuth server answered with an error. */
  readonly status?: number;

  constructor(code: ErrorCode, message: string, status?: number) {
    super(message);
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export const usageError = (message: string) => new MbxError('usage', message);

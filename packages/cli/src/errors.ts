export class CliError extends Error {
  readonly exitCode: 1 | 2;
  readonly reason: string;
  readonly retryable: boolean;
  readonly data: Record<string, string | number>;

  constructor(exitCode: 1 | 2, reason: string, message: string, options: { retryable?: boolean; data?: Record<string, string | number> } = {}) {
    super(message);
    this.exitCode = exitCode;
    this.reason = reason;
    this.retryable = options.retryable ?? false;
    this.data = options.data ?? {};
  }
}

export function usage(reason: string, message: string, data: Record<string, string | number> = {}): CliError {
  return new CliError(2, reason, message, { data });
}

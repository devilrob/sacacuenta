/** Author: Roberto Martin — www.getconnection.us */

/** Base class for the typed provider failures required by ARC-RATE-10. */
export class ProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderError';
  }
}

export class ProviderUnavailable extends ProviderError {
  constructor(message = 'Rate provider is unavailable') {
    super(message);
    this.name = 'ProviderUnavailable';
  }
}

export class ProviderTimeout extends ProviderError {
  constructor(message = 'Rate provider timed out') {
    super(message);
    this.name = 'ProviderTimeout';
  }
}

export class ProviderAuthFailed extends ProviderError {
  constructor(message = 'Rate provider authentication failed') {
    super(message);
    this.name = 'ProviderAuthFailed';
  }
}

export class ProviderRateLimited extends ProviderError {
  readonly retryAfter?: number;

  constructor(retryAfter?: number, message = 'Rate provider rate limited') {
    super(message);
    this.name = 'ProviderRateLimited';
    this.retryAfter = retryAfter;
  }
}

export class ProviderInvalidResponse extends ProviderError {
  /** `CLOCK`: the answer is dated in this server's future, so this server's clock (or the provider's) is wrong. */
  readonly reason: 'FORMAT' | 'CLOCK';

  constructor(message = 'Rate provider returned an invalid response', reason: 'FORMAT' | 'CLOCK' = 'FORMAT') {
    super(message);
    this.name = 'ProviderInvalidResponse';
    this.reason = reason;
  }
}

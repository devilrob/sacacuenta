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
  constructor(message = 'Rate provider returned an invalid response') {
    super(message);
    this.name = 'ProviderInvalidResponse';
  }
}

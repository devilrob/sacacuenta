/** Author: Roberto Martin — www.getconnection.us */
export {
  LAST_SEEN_THROTTLE_SECONDS,
  SESSION_LIFETIME_SECONDS,
  SESSION_TOKEN_BYTES,
  SESSION_TOKEN_LENGTH,
  SESSION_TOKEN_PATTERN,
  isWellFormedSessionToken,
} from './policy';
export type {
  AnonymousUser,
  Clock,
  IdGenerator,
  IdentityRepository,
  IdentityService,
  LiveSession,
  NewIdentity,
  RandomSource,
  ResolvedSession,
} from './types';

import { UNAVAILABLE_MESSAGE } from '../connect/readable-errors';

/** authn-api did not answer, or only to say that it could not. */
export default class AuthnUnavailableError extends Error {
  override name = 'AuthnUnavailableError';

  constructor(options?: ErrorOptions) {
    super(UNAVAILABLE_MESSAGE, options);
  }
}

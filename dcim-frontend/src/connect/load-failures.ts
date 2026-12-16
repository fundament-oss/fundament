import { Code, ConnectError, type Interceptor } from '@connectrpc/connect';
import type LoadFailuresService from '../app/load-failures.service';
import { MetalService } from '../generated/v1/metal_pb';

const READ = /^(Get|List)/;

/** Answers rather than failures: the record is not there, or the page that
 *  asked has gone. */
const NOT_A_FAILURE = new Set([Code.NotFound, Code.Canceled]);

/** Says on its own page why there is no data, which can also be that this
 *  environment has no metal-stack. */
const REPORTS_ITSELF = new Set([MetalService.typeName]);

/**
 * Tells the app which reads fail. A page that only logs a failed read looks the
 * same as one with nothing to show: here it is caught once for all of them.
 * Writes are left to the form or the button they came from.
 */
export default function reportLoadFailures(failures: LoadFailuresService): Interceptor {
  return (next) => async (req) => {
    const { name } = req.method;
    if (!READ.test(name) || REPORTS_ITSELF.has(req.service.typeName)) return next(req);

    const key = `${req.service.typeName}/${name}`;
    const page = failures.started();
    try {
      const res = await next(req);
      failures.succeeded(page, key);
      return res;
    } catch (reason) {
      const error = ConnectError.from(reason);
      if (!req.signal.aborted && !NOT_A_FAILURE.has(error.code)) {
        failures.failed(page, key, error.rawMessage);
      }
      throw reason;
    } finally {
      failures.settled(page);
    }
  };
}

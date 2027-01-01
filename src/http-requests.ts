import { createOperationScope } from './operations.ts';
import { ownResponseBody, ResponseBodyCleanupError } from './response-body.ts';
import { scopedLog } from './logging.ts';

/** A signal view preserves the incoming request's transport/upgrade identity. */
function requestSignal(request: Request, signal: AbortSignal): Request {
  return new Proxy(request, {
    get(target, property) {
      if (property === 'signal') return signal;
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** The client has gone. Deno would report an aborted body as an error. */
const forNobody = () => new Response(null, { status: 499 });

/** Headers are delivered independently of the admitted handler/body lifetime. */
export function createHttpRequests(
  handler: (request: Request, info?: unknown) => Response | Promise<Response>,
  onCleanupError = reportCleanupError,
) {
  const scope = createOperationScope('HTTP requests');
  const failures: ResponseBodyCleanupError[] = [];
  function handle(request: Request, info?: unknown): Promise<Response> {
    const response = Promise.withResolvers<Response>();
    const work = scope.run(async function admitted(operation) {
      const signal = AbortSignal.any([request.signal, operation.signal]);
      // Interruption is an expected transport outcome, not a cleanup failure.
      const completed = (info as { completed?: Promise<void> } | undefined)
        ?.completed?.catch(() => {});
      try {
        const result = await handler(requestSignal(request, signal), info);
        if (result.status === 101 || !result.body) {
          response.resolve(result);
        } else {
          const body = ownResponseBody(result.body, undefined, signal);
          response.resolve(
            request.signal.aborted
              ? forNobody()
              : new Response(body.stream, result),
          );
          try {
            await body.settled;
          } catch (error) {
            if (error instanceof ResponseBodyCleanupError) {
              if (scope.closed) failures.push(error);
              else onCleanupError(error);
            }
          }
        }
      } catch (error) {
        const isAbort = request.signal.aborted &&
          error === request.signal.reason;
        if (isAbort) response.resolve(forNobody());
        else response.reject(error);
      } finally {
        await completed;
      }
    });
    // Covers admission rejection as well as unexpected ownership failures.
    void work.catch(response.reject);
    return response.promise;
  }
  function close(): Promise<void> {
    const joined = scope.close();
    return joined.then(function reportFailures() {
      if (failures.length) {
        throw new AggregateError(failures, 'HTTP response cleanup failed');
      }
    });
  }
  return { handle, close };
}

function reportCleanupError(error: ResponseBodyCleanupError) {
  scopedLog('server').event('server_error', { error });
}

import {
  context as otelContext,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import { requestContextStore } from '../request-context.js';

const tracer = trace.getTracer('soroban-identity-server');

function runSpan(name, options, parentContext, operation) {
  return tracer.startActiveSpan(name, options, parentContext, async (span) => {
    try {
      const result = await operation(span);
      if (span.isRecording()) span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (error) {
      span.recordException(error);
      span.setStatus({ code: SpanStatusCode.ERROR, message: error?.message ?? String(error) });
      throw error;
    } finally {
      span.end();
    }
  });
}

/** Create an OpenTelemetry server span for each API request. */
export function openTelemetryHttpMiddleware() {
  return function otelMiddleware(req, res, next) {
    const parentContext = propagation.extract(otelContext.active(), req.headers);
    const span = tracer.startSpan(
      `HTTP ${req.method}`,
      {
        kind: SpanKind.SERVER,
        attributes: {
          'http.request.method': req.method,
          'http.request.scheme': req.socket?.encrypted ? 'https' : 'http',
        },
      },
      parentContext,
    );
    const activeContext = trace.setSpan(parentContext, span);
    const ids = span.spanContext();
    const carrier = {};
    propagation.inject(activeContext, carrier);
    for (const [name, value] of Object.entries(carrier)) {
      if (typeof value === 'string') res.setHeader(name, value);
    }

    const currentStore = requestContextStore.getStore() || {};
    const correlationId =
      req.correlationId ??
      req.requestId ??
      req.headers['x-correlation-id'] ??
      req.headers['x-request-id'] ??
      currentStore.correlationId ??
      ids.traceId;
    res.setHeader('X-Trace-Id', ids.traceId);
    res.setHeader('X-Correlation-ID', correlationId);
    res.setHeader('X-Request-ID', correlationId);
    req.traceId = ids.traceId;
    req.spanId = ids.spanId;

    const traceStore = {
      ...currentStore,
      span,
      traceId: ids.traceId,
      spanId: ids.spanId,
      otelContext: activeContext,
    };
    const originalEnd = res.end;
    let ended = false;
    res.end = function (...args) {
      if (!ended) {
        ended = true;
        span.setAttribute('http.response.status_code', res.statusCode);
        if (res.statusCode >= 500) {
          span.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${res.statusCode}` });
        } else {
          span.setStatus({ code: SpanStatusCode.OK });
        }
        span.end();
      }
      return originalEnd.apply(this, args);
    };

    if (typeof next === 'function') {
      return otelContext.with(activeContext, () => requestContextStore.run(traceStore, next));
    }
    return undefined;
  };
}

/** Trace Soroban contract calls as child spans of the active request when present. */
export async function traceContractCall(contractName, method, args, invokeFn) {
  const currentStore = requestContextStore.getStore() || {};
  const parentContext = currentStore.otelContext ?? otelContext.active();
  return runSpan(
    `soroban.${contractName}.${method}`,
    {
      kind: SpanKind.CLIENT,
      attributes: {
        'rpc.system': 'soroban',
        'rpc.service': contractName,
        'rpc.method': method,
        ...(args?.contractId ? { 'server.address': args.contractId } : {}),
      },
    },
    parentContext,
    () => invokeFn(),
  );
}

/** Trace Redis and external-service operations as child spans. */
export async function traceExternalCall(serviceType, operation, fn) {
  const currentStore = requestContextStore.getStore() || {};
  const parentContext = currentStore.otelContext ?? otelContext.active();
  return runSpan(
    `${serviceType}.${operation}`,
    {
      kind: SpanKind.CLIENT,
      attributes: { 'peer.service': serviceType, 'db.operation': operation },
    },
    parentContext,
    (span) => fn(span),
  );
}

/** Propagate active W3C trace context to a worker-thread payload. */
export function createWorkerTraceContext() {
  const currentStore = requestContextStore.getStore() || {};
  const carrier = {};
  propagation.inject(currentStore.otelContext ?? otelContext.active(), carrier);
  return { ...carrier, tenant_id: currentStore.tenantId || 'default' };
}

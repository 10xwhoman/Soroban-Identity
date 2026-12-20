import { NodeSDK } from '@opentelemetry/sdk-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { ParentBasedSampler, TraceIdRatioBasedSampler } from '@opentelemetry/sdk-trace';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';

const exporterType = (process.env.OTEL_TRACES_EXPORTER ?? 'otlp').toLowerCase();
let sdk = null;

if (exporterType !== 'none') {
  const baseEndpoint = (process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? 'http://localhost:4318').replace(/\/$/, '');
  const tracesEndpoint =
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? `${baseEndpoint}/v1/traces`;
  const serviceName = process.env.OTEL_SERVICE_NAME ?? 'soroban-identity-api';
  const samplerName = (process.env.OTEL_TRACES_SAMPLER ?? 'parentbased_always_on').toLowerCase();
  const sampleRatioRaw = Number.parseFloat(process.env.OTEL_TRACES_SAMPLER_ARG ?? '1');
  const sampleRatio = Number.isFinite(sampleRatioRaw)
    ? Math.max(0, Math.min(1, sampleRatioRaw))
    : 1;

  const ratioSampler = new TraceIdRatioBasedSampler(sampleRatio);
  const samplers = {
    always_on: new TraceIdRatioBasedSampler(1),
    always_off: new TraceIdRatioBasedSampler(0),
    traceidratio: ratioSampler,
    parentbased_always_on: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(1) }),
    parentbased_always_off: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(0) }),
    parentbased_traceidratio: new ParentBasedSampler({ root: ratioSampler }),
  };
  if (!samplers[samplerName]) {
    throw new Error(`Unsupported OTEL_TRACES_SAMPLER: ${samplerName}`);
  }

  sdk = new NodeSDK({
    resource: resourceFromAttributes({
      'service.name': serviceName,
      'service.namespace': 'soroban-identity',
      'deployment.environment.name': process.env.NODE_ENV ?? 'development',
    }),
    traceExporter: new OTLPTraceExporter({ url: tracesEndpoint }),
    sampler: samplers[samplerName],
    instrumentations: [new PgInstrumentation()],
  });
  await sdk.start();
}

export async function shutdownTelemetry() {
  if (sdk) {
    const activeSdk = sdk;
    sdk = null;
    await activeSdk.shutdown();
  }
}

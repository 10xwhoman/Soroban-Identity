import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import {
  SubmitScoreRequestSchema,
  SubmitScoreResponseSchema,
  GetReputationRequestSchema,
  GetReputationResponseSchema,
  ErrorResponseSchema,
} from './index';
import { ErrorCode } from '../errors/errorCodes';

/**
 * OpenAPI 3.0 specification generated from the Zod schemas.
 *
 * This keeps the published API contract in lock-step with the runtime
 * validation schemas: any change to a Zod schema is reflected here without
 * maintaining a hand-written spec.
 */
export interface OpenApiDocument {
  openapi: string;
  info: { title: string; version: string; description?: string };
  paths: Record<string, unknown>;
  components: {
    schemas: Record<string, unknown>;
    securitySchemes: Record<string, unknown>;
  };
}

const toSchema = (schema: z.ZodTypeAny, name: string): Record<string, unknown> =>
  zodToJsonSchema(schema, { name, target: 'openApi3' }) as Record<string, unknown>;

const jsonBody = (schema: z.ZodTypeAny, name: string) => ({
  required: true,
  content: {
    'application/json': {
      schema: { $ref: `#/components/schemas/${name}` },
    },
  },
});

const jsonResponse = (schema: z.ZodTypeAny, name: string, description: string) => ({
  description,
  content: {
    'application/json': {
      schema: { $ref: `#/components/schemas/${name}` },
    },
  },
});

const ERROR_RESPONSES: Record<string, string> = {
  '400': 'Validation error',
  '401': 'Unauthorized',
  '403': 'Forbidden',
  '404': 'Resource not found',
  '429': 'Rate limit exceeded',
  '500': 'Internal server error',
};

const errorResponses = (): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(ERROR_RESPONSES).map(([status, description]) => [
      status,
      jsonResponse(ErrorResponseSchema, 'ErrorResponse', description),
    ]),
  );

/**
 * Build the OpenAPI document from the Zod schemas.
 *
 * @param version API/schema version to advertise (schema versioning support).
 */
export function generateOpenApiSpec(version = '1.0.0'): OpenApiDocument {
  return {
    openapi: '3.0.3',
    info: {
      title: 'Reputation API',
      version,
      description: 'Runtime-validated API contract generated from Zod schemas.',
    },
    paths: {
      '/reputation/submit-score': {
        post: {
          operationId: 'submitScore',
          security: [{ BearerAuth: [] }],
          requestBody: jsonBody(SubmitScoreRequestSchema, 'SubmitScoreRequest'),
          responses: {
            '200': jsonResponse(SubmitScoreResponseSchema, 'SubmitScoreResponse', 'Score submitted'),
            ...errorResponses(),
          },
        },
      },
      '/reputation/{address}': {
        get: {
          operationId: 'getReputation',
          parameters: [
            {
              name: 'address',
              in: 'path',
              required: true,
              schema: { type: 'string' },
            },
          ],
          responses: {
            '200': jsonResponse(GetReputationResponseSchema, 'GetReputationResponse', 'Reputation record'),
            ...errorResponses(),
          },
        },
      },
    },
    components: {
      schemas: {
        SubmitScoreRequest: toSchema(SubmitScoreRequestSchema, 'SubmitScoreRequest'),
        SubmitScoreResponse: toSchema(SubmitScoreResponseSchema, 'SubmitScoreResponse'),
        GetReputationRequest: toSchema(GetReputationRequestSchema, 'GetReputationRequest'),
        GetReputationResponse: toSchema(GetReputationResponseSchema, 'GetReputationResponse'),
        ErrorResponse: {
          ...toSchema(ErrorResponseSchema, 'ErrorResponse'),
          properties: {
            ...((toSchema(ErrorResponseSchema, 'ErrorResponse').properties as Record<string, unknown>) ?? {}),
            error_code: {
              type: 'string',
              enum: Object.values(ErrorCode),
              description: 'Machine-readable, stable error code.',
            },
            message: {
              type: 'string',
              description: 'Human-readable error message.',
            },
            details: {
              type: 'object',
              additionalProperties: true,
              description: 'Optional structured error details.',
            },
            request_id: {
              type: 'string',
              description: 'Correlation ID matching the trace ID in server logs.',
            },
          },
        },
        ErrorCode: {
          type: 'string',
          enum: Object.values(ErrorCode),
          description: 'Central enum of all API error codes.',
        },
      },
      securitySchemes: {
        BearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
      },
    },
  };
}

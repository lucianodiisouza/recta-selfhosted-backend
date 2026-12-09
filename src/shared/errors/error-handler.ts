import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { AppError, ValidationError } from './app-error.js';
import { exposeErrorDetails } from '../config/env.js';

interface ErrorResponse {
  success: false;
  error: {
    code: string;
    message: string;
    details?: Record<string, string[]>;
    stack?: string;
  };
}

/**
 * Centralized error handler for Fastify
 * Converts all errors to a consistent format.
 *
 * `exposeDetails` controls whether stacks and raw internal messages are sent to
 * clients; it must be false for any deployed production environment.
 */
export function createErrorHandler({ exposeDetails }: { exposeDetails: boolean }) {
  return function errorHandler(
    error: FastifyError | Error,
    request: FastifyRequest,
    reply: FastifyReply
  ): void {
    // Expected client errors (AppError < 500, validation) are summarized by the request log
    // (request-log.ts); only unexpected errors get a full stack at error level.
    const isExpected =
      (error instanceof AppError && error.statusCode < 500) ||
      error instanceof ZodError ||
      ('validation' in error && Boolean(error.validation)) ||
      isClientStatus((error as FastifyError).statusCode) ||
      (error.name === 'SyntaxError' && error.message.includes('JSON'));
    if (isExpected) {
      request.log.debug({ err: error }, 'request error');
    } else {
      request.log.error(error);
    }

    // Handle JSON parsing errors (SyntaxError from JSON.parse)
    if (error.name === 'SyntaxError' && error.message.includes('JSON')) {
      const response: ErrorResponse = {
        success: false,
        error: {
          code: 'BAD_REQUEST',
          message: 'Invalid JSON in request body',
          ...(exposeDetails && { 
            details: { 
              _root: [error.message] 
            } 
          }),
        },
      };
      reply.status(400).send(response);
      return;
    }

    // Handle Zod validation errors
    if (error instanceof ZodError) {
      const details = formatZodError(error);
      const response: ErrorResponse = {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          details,
        },
      };
      reply.status(400).send(response);
      return;
    }

    // Handle custom AppError
    if (error instanceof AppError) {
      const response: ErrorResponse = {
        success: false,
        error: {
          code: error.code,
          message: error.message,
          ...(error instanceof ValidationError && { details: error.details }),
          ...(exposeDetails && { stack: error.stack }),
        },
      };
      reply.status(error.statusCode).send(response);
      return;
    }

    // Handle Fastify validation errors (from schema validation)
    if ('validation' in error && error.validation) {
      const response: ErrorResponse = {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: error.message || 'Validation failed',
        },
      };
      reply.status(400).send(response);
      return;
    }

    // Fastify and plugin client errors (rate limit 429, unsupported media type, body too large...)
    // keep their own 4xx status instead of turning into a 500.
    const statusCode = (error as FastifyError).statusCode;
    if (isClientStatus(statusCode)) {
      const response: ErrorResponse = {
        success: false,
        error: {
          code: statusCode === 429 ? 'RATE_LIMITED' : 'BAD_REQUEST',
          message: error.message,
        },
      };
      reply.status(statusCode).send(response);
      return;
    }

    // Handle unknown errors (return generic message in production)
    const response: ErrorResponse = {
      success: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: exposeDetails ? error.message : 'An unexpected error occurred',
        ...(exposeDetails && { stack: error.stack }),
      },
  };
  reply.status(500).send(response);
  };
}

export const errorHandler = createErrorHandler({ exposeDetails: exposeErrorDetails });

function isClientStatus(statusCode: unknown): statusCode is number {
  return typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500;
}

/**
 * Format Zod errors into a user-friendly structure
 */
function formatZodError(error: ZodError): Record<string, string[]> {
  const details: Record<string, string[]> = {};

  for (const issue of error.issues) {
    const path = issue.path.join('.') || '_root';
    if (!details[path]) {
      details[path] = [];
    }
    details[path].push(issue.message);
  }

  return details;
}






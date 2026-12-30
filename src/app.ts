import Fastify, { type FastifyInstance } from 'fastify';
import compress from '@fastify/compress';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { rateLimitKey } from './shared/http/rate-limit-key.js';
import { LOG_REDACT_PATHS, registerRequestLogging } from './shared/http/request-log.js';
import { registerEmptyJsonBodyParser } from './shared/http/empty-json-body.js';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';

import { env, isProduction } from './shared/config/env.js';
import { isOriginAllowed, isPublicCorsPath } from './shared/http/cors-origin.js';
import { MCP_RATE_LIMIT_KEY_PREFIX } from './shared/http/rate-limit-key.js';
import { isInternalCall } from './shared/http/internal-call.js';
import { mcpAccessGuard } from './shared/middleware/auth.middleware.js';
import { CLIENT_TELEMETRY_HEADERS, formatClientTag, parseClientInfo } from './shared/http/client-telemetry.js';
import { API_VERSION, MIN_CLIENT_VERSION } from './shared/config/version.js';
import { initializeFirebase } from './shared/config/firebase.js';
import { connectDatabase, disconnectDatabase } from './shared/db/prisma.js';
import { runMigrations } from './shared/db/migrations.js';
import { errorHandler } from './shared/errors/error-handler.js';

// Routes
import { authRoutes } from './modules/auth/index.js';
import { userRoutes } from './modules/users/index.js';
import { householdRoutes } from './modules/households/index.js';
import { accountRoutes } from './modules/accounts/index.js';
import { categoryRoutes } from './modules/categories/index.js';
import { transactionRoutes } from './modules/transactions/index.js';
import { budgetRoutes } from './modules/budgets/index.js';
import { savingsGoalRoutes } from './modules/savings-goals/index.js';
import { recurringTransactionRoutes } from './modules/recurring-transactions/index.js';
import { feedbackRoutes } from './modules/feedback/index.js';
import { notificationRoutes } from './modules/notifications/index.js';
import { dashboardRoutes } from './modules/dashboard/index.js';
import { insightsRoutes } from './modules/insights/index.js';
import { oauthPlugin } from './modules/oauth/index.js';
import { mcpRoutes } from './modules/mcp/index.js';

/**
 * Build the Fastify application
 */
export async function buildApp(): Promise<FastifyInstance> {
  console.log('🔨 Building Fastify application...');
  
  const app = Fastify({
    logger: {
      level: isProduction ? 'info' : 'debug',
      // Credentials/tokens must never reach the logs, even inside error objects.
      redact: { paths: [...LOG_REDACT_PATHS], censor: '[redacted]' },
      transport: isProduction
        ? undefined
        : {
            target: 'pino-pretty',
            options: {
              translateTime: 'HH:MM:ss Z',
              ignore: 'pid,hostname',
            },
          },
    },
    trustProxy: true,
    // One line per failed/slow request instead of two per request (see request-log.ts).
    disableRequestLogging: true,
  });

  registerRequestLogging(app);
  registerEmptyJsonBodyParser(app);

  // Tag every request log line with the client, e.g. "ios/1.0.0(7)".
  app.setChildLoggerFactory((logger, bindings, opts, rawReq) => {
    const client = formatClientTag(parseClientInfo(rawReq.headers));
    return logger.child(client ? { ...bindings, client } : bindings, opts);
  });

  console.log('✅ Fastify instance created');

  // ============================================================================
  // HEALTH CHECK (registered FIRST, before any plugins or routes)
  // ============================================================================

  console.log('📋 Registering health check endpoint...');
  app.get('/health', {
    schema: {
      description: 'Health check endpoint',
      tags: ['Health'],
      response: {
        200: {
          type: 'object',
          properties: {
            status: { type: 'string', example: 'ok' },
            timestamp: { type: 'string', format: 'date-time' },
            uptime: { type: 'number', description: 'Server uptime in seconds' },
            apiVersion: { type: 'string', description: 'API contract version (see ADR-0003)', example: '1.0.0' },
            minClientVersion: { type: 'string', description: 'Minimum supported client app version', example: '1.0.0' },
          },
        },
      },
    },
  }, async (request, reply) => {
    return reply.code(200).send({
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      apiVersion: API_VERSION,
      minClientVersion: MIN_CLIENT_VERSION,
    });
  });
  console.log('✅ Health check endpoint registered at /health');

  // ============================================================================
  // PLUGINS
  // ============================================================================

  // Response compression (gzip/br, negotiated by Accept-Encoding). URLSession, OkHttp and
  // browsers decode it transparently. Small bodies stay uncompressed (not worth the CPU).
  // Registered before every other route so they all get the onSend hook.
  await app.register(compress, {
    global: true,
    threshold: 1024,
    encodings: ['br', 'gzip'],
  });

  // Swagger/OpenAPI documentation: opt-in only (SWAGGER_ENABLED), off by default.
  if (env.SWAGGER_ENABLED) {
  await app.register(swagger, {
    openapi: {
      openapi: '3.0.0',
      info: {
        title: 'Recta API',
        description: 'Personal finance backend with household collaboration support',
        version: '1.0.0',
      },
      servers: [
        {
          url: isProduction
            ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN || 'your-railway-app.up.railway.app'}`
            : `http://localhost:${env.PORT}`,
          description: isProduction ? 'Production server' : 'Development server',
        },
      ],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
            description: 'Firebase ID Token',
          },
        },
      },
      tags: [
        { name: 'Health', description: 'Health check endpoints' },
        { name: 'Auth', description: 'Authentication endpoints' },
        { name: 'Users', description: 'User management endpoints' },
        { name: 'Households', description: 'Household management endpoints' },
        { name: 'Accounts', description: 'Account management endpoints' },
        { name: 'Categories', description: 'Transaction category endpoints' },
        { name: 'Transactions', description: 'Transaction management endpoints' },
        { name: 'Budgets', description: 'Budget management endpoints' },
        { name: 'Savings Goals', description: 'Savings goal endpoints' },
        { name: 'Recurring Transactions', description: 'Recurring transaction endpoints' },
        { name: 'Feedback', description: 'User feedback endpoints' },
        ...(env.MCP_ENABLED ? [{ name: 'OAuth', description: 'OAuth server for remote MCP connections' }] : []),
      ],
    },
  });

  // Swagger UI with optional authentication
  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
    uiHooks: {
      onRequest: function (request, reply, next) {
        next();
      },
      preHandler: function (request, reply, next) {
        // Protect Swagger UI with basic auth if credentials are provided
        if (env.SWAGGER_USERNAME && env.SWAGGER_PASSWORD) {
          const auth = request.headers.authorization;
          
          if (!auth || !auth.startsWith('Basic ')) {
            reply.header('WWW-Authenticate', 'Basic realm="Swagger UI"');
            reply.code(401).send({ error: 'Unauthorized' });
            return;
          }

          const credentials = Buffer.from(auth.slice(6), 'base64').toString('utf-8');
          const [username, password] = credentials.split(':');

          if (username !== env.SWAGGER_USERNAME || password !== env.SWAGGER_PASSWORD) {
            reply.header('WWW-Authenticate', 'Basic realm="Swagger UI"');
            reply.code(401).send({ error: 'Unauthorized' });
            return;
          }
        }
        next();
      },
    },
    staticCSP: true,
    transformStaticCSP: (header) => header,
    transformSpecification: (swaggerObject, request, reply) => {
      return swaggerObject;
    },
    transformSpecificationClone: true,
  });
  }

  // CORS
  // The app's own rules (recta.app origins, with credentials) everywhere, except the OAuth
  // discovery/token endpoints and /mcp, which any origin may call without credentials
  // (browser-based MCP clients). See isPublicCorsPath.
  const appCors = {
    origin: (origin: string | undefined, callback: (err: Error | null, allow: boolean) => void) => {
      if (isOriginAllowed(origin, { isProduction, allowedOrigins: env.ALLOWED_ORIGINS })) {
        callback(null, true);
        return;
      }
      console.warn(`[CORS] Rejecting origin: ${origin}`);
      callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', ...CLIENT_TELEMETRY_HEADERS],
  };
  const publicCors = {
    origin: '*',
    credentials: false,
    methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept', 'Mcp-Protocol-Version', 'Mcp-Session-Id', 'Last-Event-ID'],
    exposedHeaders: ['WWW-Authenticate', 'Mcp-Session-Id'],
    maxAge: 86400,
  };
  await app.register(cors, {
    delegator: (request, callback) => {
      callback(null, env.MCP_ENABLED && isPublicCorsPath(request.url) ? publicCors : appCors);
    },
  });

  // Security headers
  await app.register(helmet, {
    contentSecurityPolicy: isProduction ? {
      directives: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'https:'],
      },
    } : false,
  });

  // Rate limiting
  await app.register(rateLimit, {
    timeWindow: env.RATE_LIMIT_WINDOW_MS,
    // Per user when the request carries a token, per IP otherwise (see rateLimitKey)
    keyGenerator: (request) => rateLimitKey(request.headers.authorization, request.ip),
    // Remote MCP connections get their own bucket size (see rateLimitKey).
    max: (_request, key) => (key.startsWith(MCP_RATE_LIMIT_KEY_PREFIX) ? env.MCP_RATE_LIMIT_MAX : env.RATE_LIMIT_MAX),
    // The MCP tools call the API through app.inject(): the outer /mcp request already counted.
    allowList: (request) => isInternalCall(request),
  });

  // ============================================================================
  // ERROR HANDLING
  // ============================================================================

  app.setErrorHandler(errorHandler);

  // Remote MCP tokens: route blocklist and read-only rule, before body validation and also on
  // routes without authMiddleware (/auth/*). See mcpAccessGuard.
  app.addHook('onRequest', mcpAccessGuard);

  // Protect Swagger endpoints (UI and JSON spec) with basic auth if configured
  if (env.SWAGGER_ENABLED && env.SWAGGER_USERNAME && env.SWAGGER_PASSWORD) {
    app.addHook('onRequest', async (request, reply) => {
      // Protect all /docs/* routes
      if (request.url.startsWith('/docs')) {
        const auth = request.headers.authorization;
        
        if (!auth || !auth.startsWith('Basic ')) {
          reply.header('WWW-Authenticate', 'Basic realm="Swagger Documentation"');
          reply.code(401).send({ error: 'Unauthorized' });
          return;
        }

        const credentials = Buffer.from(auth.slice(6), 'base64').toString('utf-8');
        const [username, password] = credentials.split(':');

        if (username !== env.SWAGGER_USERNAME || password !== env.SWAGGER_PASSWORD) {
          reply.header('WWW-Authenticate', 'Basic realm="Swagger Documentation"');
          reply.code(401).send({ error: 'Unauthorized' });
          return;
        }
      }
    });
  }

  app.get('/', async () => {
    return {
      name: 'Recta API',
      version: '1.0.0',
      ...(env.SWAGGER_ENABLED
        ? { documentation: '/docs', openApiSpec: '/docs/json' }
        : {}),
    };
  });

  // ============================================================================
  // ROUTES
  // ============================================================================

  await app.register(authRoutes, { prefix: '/auth' });
  await app.register(userRoutes, { prefix: '/users' });
  await app.register(householdRoutes, { prefix: '/households' });
  await app.register(accountRoutes, { prefix: '/accounts' });
  await app.register(categoryRoutes, { prefix: '/categories' });
  await app.register(transactionRoutes, { prefix: '/transactions' });
  await app.register(budgetRoutes, { prefix: '/budgets' });
  await app.register(savingsGoalRoutes, { prefix: '/savings-goals' });
  await app.register(recurringTransactionRoutes, { prefix: '/recurring-transactions' });
  await app.register(feedbackRoutes, { prefix: '/feedback' });
  await app.register(notificationRoutes, { prefix: '/notifications' });
  await app.register(dashboardRoutes, { prefix: '/dashboard' });
  await app.register(insightsRoutes, { prefix: '/insights' });

  // Remote MCP (EPIC-MCP), off unless MCP_ENABLED: none of these routes exist otherwise.
  if (env.MCP_ENABLED) {
    // OAuth server: /.well-known/oauth-* discovery and /oauth/*.
    await app.register(oauthPlugin);
    // MCP endpoint: POST /mcp (GET/DELETE answer 405).
    await app.register(mcpRoutes);
  }

  return app;
}

/**
 * Start the server
 */
export async function startServer(): Promise<void> {
  let app: FastifyInstance | null = null;

  try {
    // Build app FIRST - this registers /health route immediately
    app = await buildApp();

    // Railway provides PORT via environment variable
    const port = Number(process.env.PORT) || env.PORT;
    
    console.log(`📡 Starting server on port ${port}...`);
    console.log(`   PORT env var: ${process.env.PORT || 'not set'}`);
    console.log(`   Using port: ${port}`);
    
    // Start server IMMEDIATELY so health check can respond
    await app.listen({
      port,
      host: '0.0.0.0',
    });

    console.log(`
🚀 Recta API is running!
   
   Port:       ${port}
   Health:     http://0.0.0.0:${port}/health
   Swagger UI: http://0.0.0.0:${port}/docs
   Environment: ${env.NODE_ENV}
`);

    // Initialize services AFTER server is listening (non-blocking)
    // This allows health check to work even if these fail
    setImmediate(async () => {
      // Run migrations automatically in production or when FIRST_RUN=true (self-host default).
      // `--skip-migrations` or MIGRATE_ON_BOOT=false skips it: the official Railway deploy applies
      // them in the pre-deploy step (railway.json -> npm run db:deploy:safe) before this starts.
      const shouldRunMigrations =
        !process.argv.includes('--skip-migrations') &&
        (env.MIGRATE_ON_BOOT ?? (isProduction || process.env.FIRST_RUN === 'true'));
      
      if (shouldRunMigrations) {
        try {
          console.log('🚀 Running database migrations...');
          await runMigrations();
          console.log('✅ Migrations completed successfully');
        } catch (error) {
          console.error('❌ Failed to run migrations:', error);
          if (error instanceof Error) {
            console.error('Migration error details:', error.message);
            console.error('Stack:', error.stack);
          }
          // Don't exit - allow server to start and respond to health checks
          // Migrations can be retried manually or on next deploy
          console.warn('⚠️  Server will continue running despite migration failure');
          console.warn('⚠️  Health check will still respond, but some features may not work');
        }
      }

      try {
        console.log('🔧 Initializing Firebase...');
        initializeFirebase();
        console.log('✅ Firebase initialized');
      } catch (error) {
        console.error('⚠️  Firebase initialization failed:', error);
        // Don't exit - server can still respond to health checks
      }

      try {
        console.log('🔧 Connecting to database...');
        await connectDatabase();
        console.log('✅ Database connected');
      } catch (error) {
        console.error('⚠️  Database connection failed:', error);
        // Don't exit - server can still respond to health checks
      }
    });
  } catch (error) {
    console.error('❌ Failed to start server:', error);
    if (error instanceof Error) {
      console.error('Error details:', error.message);
      console.error('Stack:', error.stack);
    }
    process.exit(1);
  }

  // Graceful shutdown
  const shutdown = async () => {
    console.log('\n📴 Shutting down gracefully...');

    if (app) {
      await app.close();
    }
    await disconnectDatabase();

    console.log('👋 Server stopped');
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}



import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { Logger, ValidationPipe } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import compression from 'compression';
import express, { json, urlencoded } from 'express';
import * as path from 'path';
import { PrivateLogger } from './common/logging/private-logger';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { isOriginAllowed, parseOriginList } from './common/utils/cors.util';

function validateEnvironment(logger: Logger, isProduction: boolean) {
  const insecureDefaults = [
    'default-access-secret',
    'default-refresh-secret',
    'kickat_super_secret_access_key_2026',
    'kickat_super_secret_refresh_key_2026',
  ];

  if (!process.env.DATABASE_URL && !process.env.DIRECT_URL) {
    const errorMsg =
      'DATABASE_URL or DIRECT_URL is required to initialize the database connection.';
    if (isProduction) {
      throw new Error(`[FATAL ENVIRONMENT ERROR]: ${errorMsg}`);
    } else {
      logger.warn(`[CONFIG WARNING]: ${errorMsg}`);
    }
  }

  const accessSecret = process.env.JWT_ACCESS_SECRET;
  const refreshSecret = process.env.JWT_REFRESH_SECRET;

  if (isProduction) {
    if (
      !accessSecret ||
      insecureDefaults.includes(accessSecret) ||
      accessSecret.length < 32
    ) {
      throw new Error(
        '[FATAL SECURITY CONFIGURATION ERROR]: JWT_ACCESS_SECRET is unset, matches a known development default, or is shorter than 32 characters in production!',
      );
    }
    if (
      !refreshSecret ||
      insecureDefaults.includes(refreshSecret) ||
      refreshSecret.length < 32
    ) {
      throw new Error(
        '[FATAL SECURITY CONFIGURATION ERROR]: JWT_REFRESH_SECRET is unset, matches a known development default, or is shorter than 32 characters in production!',
      );
    }
  } else {
    if (!accessSecret || insecureDefaults.includes(accessSecret)) {
      logger.warn(
        '[DEV CONFIG WARNING]: JWT_ACCESS_SECRET is unset or using a development fallback. Set a secure key in .env.',
      );
    }
    if (!refreshSecret || insecureDefaults.includes(refreshSecret)) {
      logger.warn(
        '[DEV CONFIG WARNING]: JWT_REFRESH_SECRET is unset or using a development fallback. Set a secure key in .env.',
      );
    }
  }
}

async function bootstrap() {
  const privateLogger = new PrivateLogger();
  Logger.overrideLogger(privateLogger);
  const logger = new Logger('Bootstrap');
  const isProduction = process.env.NODE_ENV === 'production';

  // Validate environment variables and enforce production security criteria
  validateEnvironment(logger, isProduction);

  const app = await NestFactory.create(AppModule, { rawBody: true, logger: privateLogger });

  // Enable trust proxy when behind reverse proxy (Nginx / ALB / Cloudflare)
  const expressApp = app.getHttpAdapter().getInstance();
  expressApp.set('trust proxy', 1);
  expressApp.use('/uploads', express.static(path.join(process.cwd(), 'uploads')));

  // Register HTTP security headers with Helmet
  app.use(
    helmet({
      hidePoweredBy: true,
      xContentTypeOptions: true,
      xFrameOptions: { action: 'deny' },
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      contentSecurityPolicy: false, // Keep disabled to allow Swagger UI & Razorpay modal integrations
      hsts: isProduction
        ? {
            maxAge: 31536000,
            includeSubDomains: true,
            preload: true,
          }
        : false,
    }),
  );

  // Response compression
  app.use(compression());

  // Request body resource limits with rawBody buffer capture for webhook HMAC verification
  app.use(
    json({
      limit: '2mb',
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );
  app.use(
    urlencoded({
      extended: true,
      limit: '2mb',
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );

  app.setGlobalPrefix('api/v1', {
    exclude: ['/', 'health', 'ready', 'metrics'],
  });

  // Exact origins only; see isOriginAllowed() for why shared hosts are excluded.
  const allowedOrigins = parseOriginList(
    process.env.ALLOWED_ORIGINS,
    process.env.CORS_ORIGINS,
  );

  logger.log(`[CORS]: Additional allowed origins: ${JSON.stringify(allowedOrigins)}`);

  app.enableCors({
    origin: (origin, callback) => {
      // Allow non-browser requests with no origin (e.g. mobile apps, curl, health-checks)
      if (!origin) {
        return callback(null, true);
      }

      if (isOriginAllowed(origin, allowedOrigins, isProduction)) {
        return callback(null, true);
      }

      logger.warn(`[CORS Blocked]: Origin "${origin}" is not allowed.`);
      return callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'x-request-id',
      'Idempotency-Key',
      'x-razorpay-signature',
      'x-requested-with',
      'Accept',
      'Origin',
    ],
    exposedHeaders: [
      'x-request-id',
      'Content-Range',
      'X-Total-Count',
      // Let the browser client read throttling state so it can back off
      // instead of retrying a 429 straight away.
      'Retry-After',
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
    ],
    maxAge: 86400,
  });

  app.use(cookieParser());
  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  const port = process.env.PORT || 3001;
  await app.listen(port, '0.0.0.0');
  logger.log(`Kickat backend server is running on port ${port} [Environment: ${process.env.NODE_ENV || 'development'}]`);
}
bootstrap();


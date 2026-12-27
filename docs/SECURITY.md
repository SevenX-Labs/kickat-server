# Production Security Configuration & Architecture Guide

This document outlines the production-level security configurations, architectural assumptions, and hardening mechanisms implemented in the Kickat NestJS backend.

---

## 1. Deployment Architecture & TLS Responsibility

```text
Client (Web / Mobile)
   │
   │  HTTPS (TLS 1.2 / 1.3)
   ▼
Edge / Reverse Proxy / Load Balancer (Nginx / Cloudflare / AWS ALB)
   │
   │  Internal Network (HTTP with X-Forwarded-* headers)
   ▼
NestJS Application Server (Express)
```

### Trust Proxy Configuration
- The application enables Express `'trust proxy', 1` via `app.getHttpAdapter().getInstance().set('trust proxy', 1)`.
- This ensures that:
  - `req.secure` and `X-Forwarded-Proto` accurately reflect client HTTPS connections.
  - Secure cookies (`secure: true`, `sameSite: 'lax'`, `httpOnly: true`) are properly enforced.

### Visitor IP address
- Rate limits and admin sessions use `clientIp()` (`src/common/utils/client-ip.util.ts`). On Render it reads `CF-Connecting-IP`, then `True-Client-IP`: the proxy sets both, and visitors cannot fake them.
- `X-Forwarded-For` is never used, because it keeps whatever the visitor sent.
- If the API moves to another host, change `clientIp()` first. Otherwise all visitors are counted as one.

### Admin login and password reset
- Limited by `AdminAuthLimits` (`src/modules/admin/auth/admin-auth-limits.service.ts`), because the general request limits skip admin routes.
- Each network has its own limit per admin ID. The limit over all networks together does not apply to networks the admin logged in from in the last 90 days, so strangers cannot lock the admin out.

### Logs
- Every log line goes through `PrivateLogger`, which hides codes, passwords, tokens, phone numbers, email addresses and values in web addresses. Do not use `console.log`, which skips it.

---

## 2. CORS (Cross-Origin Resource Sharing)

- **Environment-Aware Whitelisting**:
  - In production (`NODE_ENV=production`), CORS is restricted to HTTPS `kickat.in` / `kickat.co.in` hosts plus the exact origins defined in `ALLOWED_ORIGINS` or `CORS_ORIGINS` (comma-separated list, e.g. `https://kickat.co.in,https://admin.kickat.co.in`).
  - In non-production/local environments, standard development origins (`http://localhost:3000`, `http://localhost:5173`, `http://127.0.0.1:3000`, etc.) are permitted.
  - Non-browser requests without `Origin` headers (e.g. mobile apps, backend microservices, curl) are permitted.
- **Allowed Methods**: `GET, HEAD, PUT, PATCH, POST, DELETE, OPTIONS`
- **Allowed Request Headers**: `Content-Type, Authorization, x-request-id, Idempotency-Key, x-razorpay-signature, x-requested-with, Accept, Origin`
- **Exposed Response Headers**: `x-request-id, Content-Range, X-Total-Count`
- **Preflight Caching**: `maxAge: 86400` (24 hours)
- **Credentials**: `credentials: true` (only allowed for explicitly whitelisted origins, preventing credential leakage to arbitrary origins).

---

## 3. HTTP Security Headers (Helmet)

Helmet middleware is registered globally with the following hardened policies:

| Header | Value / Policy | Purpose |
| :--- | :--- | :--- |
| `X-Powered-By` | **Disabled** (`hidePoweredBy: true`) | Prevents technology fingerprinting (Express). |
| `X-Content-Type-Options` | `nosniff` | Blocks MIME-type sniffing attacks. |
| `X-Frame-Options` | `DENY` | Prevents Clickjacking attacks by forbidding iframe embedding. |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | Protects privacy and sensitive URL parameters on cross-origin requests. |
| `Cross-Origin-Resource-Policy` | `cross-origin` | Allows CDN/media resources to be loaded by authorized web clients. |
| `Strict-Transport-Security` (HSTS) | `max-age=31536000; includeSubDomains; preload` | Enforces HTTPS connections in production (1-year duration). |
| `Content-Security-Policy` | Managed at Edge / CDN | Kept permissive on the API level to ensure Swagger UI and payment modal integrations operate seamlessly. |

---

## 4. Request Resource Limits & Denial-of-Service (DoS) Protection

- **JSON Body Limit**: `2mb` (prevents memory exhaustion from oversized JSON submissions).
- **Urlencoded Body Limit**: `2mb`
- **Raw Body Support**: Maintained for Razorpay HMAC webhook verification (`{ rawBody: true }`).
- **Response Compression**: Gzip/Deflate compression enabled globally via `compression()` middleware.

---

## 5. DTO Validation & Pagination Abuse Prevention

- **Global Validation Pipe**:
  - `whitelist: true` (strips unrecognized payload attributes).
  - `forbidNonWhitelisted: true` (rejects requests containing unexpected attributes).
  - `transform: true` with `enableImplicitConversion: true`.
- **Bounded Pagination**:
  - All public and customer listing query DTOs enforce `@Min(1)` and `@Max(50)` on `limit`.
  - Admin listing query DTOs enforce `@Min(1)` and `@Max(100)` on `limit`.
  - String search queries enforce strict `@Length(2, 100)` constraints.

---

## 6. Error Information Leakage Prevention

- **Global Exception Filter (`AllExceptionsFilter`)**:
  - In production (`NODE_ENV=production`), unhandled `500 Internal Server Error` exceptions return a sanitized generic message:
    ```json
    {
      "success": false,
      "statusCode": 500,
      "message": "Internal server error",
      "path": "/api/v1/...",
      "timestamp": "2026-08-17T10:40:00.000Z",
      "errors": []
    }
    ```
  - Internal database table names, SQL statements, Prisma internal errors, and stack traces are **never** leaked to clients.
  - Complete error details and stack traces are logged internally to the server logger for diagnostics.

---

## 7. Rate Limiting (Throttler) Tiers

Limits are counted per logged-in customer, or per IP address for guests (per /64 network for IPv6). Guest IDs are not used, because anyone can make up a new one. Counts are kept in Redis, and in the server's memory while Redis is down.

**One-time codes, per phone number or email address** (`src/common/services/otp.service.ts`, counted in the database, with and without `+91` as one number):

| Rule | Limit |
| :--- | :--- |
| Wait between codes | 60 seconds |
| Codes per hour / per day | 5 / 10 |
| Guesses per code | 5 |
| Code is valid for | 5 minutes, one use, only the newest |

**One-time codes, per IP address** (all send routes together, and all check routes together):

| Rule | Limit |
| :--- | :--- |
| Send | 30 in 10 minutes, 100 an hour, 300 a day |
| Check | 300 an hour |
| Google login | 100 an hour |

**Everything else** is listed in `src/common/throttler/throttlers.ts`. Many customers can share one mobile network address, so a guest address gets 5 times the allowance of one guest, for example 300 product requests a minute.

Never limited: payment and courier webhooks, admin routes, health checks, and reads by our own website server (`x-site-secret`).

---

## 8. Secrets Management & Fail-Fast Startup Validation

- **Critical Environment Secrets**:
  - `DATABASE_URL`: Primary transaction pooler PostgreSQL connection string.
  - `DIRECT_URL`: Direct PostgreSQL connection string for Prisma migrations.
  - `JWT_ACCESS_SECRET`: Secret key for signing short-lived access tokens (15m).
  - `JWT_REFRESH_SECRET`: Secret key for signing refresh tokens (30d).
  - `RAZORPAY_KEY_ID` & `RAZORPAY_KEY_SECRET`: Gateway credentials.
  - `RAZORPAY_WEBHOOK_SECRET`: Webhook HMAC signature verification key.
- **Fail-Fast Startup Check (`validateEnvironment`)**:
  - Executed at the very start of application bootstrap in `src/main.ts`.
  - In production (`NODE_ENV=production`):
    - Throws a fatal exception if `DATABASE_URL` is missing.
    - Throws a fatal exception if `JWT_ACCESS_SECRET` or `JWT_REFRESH_SECRET` is unset, matches default fallback keys, or is under 32 characters.
    - Halts application boot immediately before binding HTTP ports to prevent running with insecure defaults.
- **Secret Masking**:
  - Admin settings endpoints mask sensitive credentials (API keys, SMTP passwords) with `••••••••` upon retrieval.

---

## 9. `.env` and Git Protection

- **Git Tracking Rules**:
  - `.gitignore` explicitly wildcard-blocks all dotenv files (`.env`, `.env.*`).
  - `.env.example` is the only environment file tracked in git, serving as a sanitized configuration blueprint with safe placeholder values.
- **Rules for Team & Deployment**:
  1. Never commit real credentials to `.env.example` or any markdown document.
  2. Inject secrets into production via container environment variables, AWS Secrets Manager, HashiCorp Vault, or deployment pipeline secrets.

---

## 10. Dependency Vulnerability Management

- **Automated Scanning**:
  - Run `npm audit` on all CI/CD deployment pipelines.
  - Zero high or critical vulnerabilities allowed in production builds.
- **Dependency Overrides**:
  - Package overrides in `package.json` resolve transitive vulnerabilities (e.g. `js-yaml >= 5.2.2`).

---

## 11. File-Upload Architecture & Media Security

- **Stateless Storage Model**:
  - The backend server does not accept direct multipart/form-data arbitrary file uploads to the local filesystem.
  - Product images, user avatars, and review media are stored on secure cloud object storage (e.g. S3 / Cloudinary / Supabase Storage) and referenced via validated HTTPS URLs.
- **DTO Validation**:
  - Media URLs are validated with `@IsUrl()` or `@IsString()` in request DTOs.
  - Internal non-production endpoints (such as `GET /api/v1/auth/google-test`) return `404 Not Found` when `NODE_ENV=production`.

---

## 12. Production Deployment Security Checklist

Before deploying to production:

- [ ] `NODE_ENV` is set to `production`.
- [ ] `ALLOWED_ORIGINS` contains exact frontend domain(s) (e.g. `https://kickat.co.in,https://admin.kickat.co.in`).
- [ ] `JWT_ACCESS_SECRET` is a random, cryptographically secure 64+ character string.
- [ ] `JWT_REFRESH_SECRET` is a random, cryptographically secure 64+ character string (different from access secret).
- [ ] `DATABASE_URL` connects over TLS to PostgreSQL with connection pooling enabled.
- [ ] Reverse proxy (Nginx / Cloudflare / ALB) terminates TLS 1.2+ and passes `X-Forwarded-For` headers.
- [ ] `npm audit` passes with 0 vulnerabilities.
- [ ] Automated test suite (`npm test`) passes 100%.
- [ ] Application build (`npm run build`) succeeds.

const express = require('express');
const cors = require('cors');
require('dotenv').config({ quiet: true });

const {
  assertJwtSecretsForCurrentEnv,
  isMockFlagEnabled,
  isRailwayEnv,
} = require('./config/runtimeEnv');
assertJwtSecretsForCurrentEnv();

// Import MySQL database configuration
const { getPool, testConnection, closePool } = require('./config/database');

// Import models and services
const User = require('./models/User');
const RefreshToken = require('./models/RefreshToken');
const Pairing = require('./models/Pairing');
const Program = require('./models/Program');
const ProgramStep = require('./models/ProgramStep');
const Message = require('./models/Message');
const IosSubscription = require('./models/IosSubscription');
const AndroidSubscription = require('./models/AndroidSubscription');
const OrgCode = require('./models/OrgCode');
const AdminUser = require('./models/AdminUser');
const DeviceToken = require('./models/DeviceToken');
const PromptSession = require('./models/PromptSession');
const StripeSubscription = require('./models/StripeSubscription');
const AuthService = require('./services/AuthService');
const PairingService = require('./services/PairingService');
const HopefulPromptService = require('./services/HopefulPromptService');
const HelpfulPromptService = require('./services/HelpfulPromptService');
const { SubscriptionService } = require('./services/SubscriptionService');
const { StripeBillingService } = require('./services/StripeBillingService');
const AdminAuthService = require('./services/AdminAuthService');
const PushNotificationService = require('./services/PushNotificationService');

// Import routes
const createUserRoutes = require('./routes/users');
const createAuthRoutes = require('./routes/auth');
const createPairingRoutes = require('./routes/pairing');
const { createProgramRoutes, startRegenerationPoller } = require('./routes/programs');
const createProgramStepRoutes = require('./routes/programSteps');
const createSubscriptionRoutes = require('./routes/subscription');
const createOrgCodeRoutes = require('./routes/org-codes');
const createAdminAuthRoutes = require('./routes/admin-auth');
const createAdminRoutes = require('./routes/admin');
const createDeviceTokenRoutes = require('./routes/device-tokens');
const createPromptSessionRoutes = require('./routes/promptSessions');
const { createBillingRoutes, createBillingWebhookHandler } = require('./routes/billing');

const app = express();

// Railway CRITICAL: Must use Railway's PORT environment variable
const PORT = process.env.PORT;
if (!PORT) {
  console.error('❌ CRITICAL ERROR: PORT environment variable not set by Railway!');
  console.error('   Railway requires the app to bind to the PORT it provides');
  console.error('   This is why the container is being stopped!');
  process.exit(1);
}

const HOST = process.env.HOST || '0.0.0.0';

console.log(`✅ Railway PORT detected: ${PORT}`);
console.log(`✅ HOST will be: ${HOST} (from env: ${process.env.HOST || 'default 0.0.0.0'})`);
console.log(`✅ Will bind to: ${HOST}:${PORT}`);

// Railway-specific: Ensure PORT is always used if provided
if (!process.env.PORT) {
  console.log('⚠️  WARNING: PORT environment variable not set by Railway');
  console.log('   Using default port 9000 - this may cause issues');
} else {
  console.log(`✅ Railway PORT detected: ${process.env.PORT}`);
}

// Import security middleware
const { apiLimiter } = require('./middleware/security');

// Health check endpoints (available immediately, before database initialization)
// Railway typically expects plain text responses for health checks
app.get('/health', (req, res) => {
  res.set('Content-Type', 'text/plain');
  res.status(200).send('OK');
});

// Readiness: 200 only once initializeApp() has finished mounting every route,
// 503 before that. /health answers as soon as the port is open, which is
// before the routes exist, so anything that must wait for the API routes (the
// CI test run) polls this instead. Railway liveness keeps using /health.
let appReady = false;
app.get('/health/ready', (req, res) => {
  res.status(appReady ? 200 : 503).json({ ready: appReady });
});

// JSON diagnostics for local / integration tests (not used by Railway liveness).
// Deliberately does not report TEST_MOCK_* flags — those must not be
// discoverable without authentication. /health stays a plain "OK" for Railway.
app.get('/health/diagnostics', (req, res) => {
  res.json({
    ok: true
  });
});

// Root endpoint for Railway health checks
app.get('/', (req, res) => {
  res.set('Content-Type', 'text/plain');
  res.status(200).send('Helpful API is running');
});

// Security headers middleware
function securityHeaders(req, res, next) {
  // Prevent MIME type sniffing attacks
  res.setHeader('X-Content-Type-Options', 'nosniff');

  // Prevent clickjacking attacks
  res.setHeader('X-Frame-Options', 'DENY');

  // Enable XSS protection
  res.setHeader('X-XSS-Protection', '1; mode=block');

  // Control referrer information leakage
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  // Restrict access to sensitive browser features
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');

  // Enforce HTTPS in production (only set if connection is secure)
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  }

  next();
}

/**
 * Periodic cleanup of old/stale push device tokens.
 * Runs a DELETE using the model's cleanupOldTokens (which now keys off
 * COALESCE(last_used_at, updated_at)). First run is delayed after boot
 * to avoid competing with startup work.
 */
function startDeviceTokenCleanupJob(deviceTokenModel) {
  const intervalHours = parseInt(process.env.PUSH_TOKEN_CLEANUP_INTERVAL_HOURS || '24', 10);
  if (!intervalHours || intervalHours <= 0) {
    console.log('[push-cleanup] disabled via PUSH_TOKEN_CLEANUP_INTERVAL_HOURS');
    return;
  }

  const intervalMs = intervalHours * 60 * 60 * 1000;
  const DAYS_OLD = 180;

  // First run a few minutes after boot (gives DB/migrations time to settle)
  setTimeout(async () => {
    try {
      const removed = await deviceTokenModel.cleanupOldTokens(DAYS_OLD);
      console.log(`[push-cleanup] initial run: removed ${removed} device token(s) older than ${DAYS_OLD} days`);
    } catch (e) {
      console.warn('[push-cleanup] initial run failed:', e.message);
    }
  }, 4 * 60 * 1000); // 4 minutes

  // Then repeat on the configured cadence
  setInterval(async () => {
    try {
      const removed = await deviceTokenModel.cleanupOldTokens(DAYS_OLD);
      if (removed > 0) {
        console.log(`[push-cleanup] removed ${removed} stale device token(s) (>${DAYS_OLD} days)`);
      }
    } catch (e) {
      console.warn('[push-cleanup] periodic run failed:', e.message);
    }
  }, intervalMs);

  console.log(`[push-cleanup] scheduled every ${intervalHours}h (threshold: ${DAYS_OLD} days)`);
}

/**
 * Periodically re-sync local stripe_subscriptions with Stripe so missed webhooks
 * (failed renewals, cancels) still clear or restore users.is_premium correctly.
 * Set STRIPE_RECONCILE_INTERVAL_HOURS=0 to disable.
 */
function startStripeSubscriptionReconcileJob(stripeBillingService) {
  const intervalHours = parseInt(process.env.STRIPE_RECONCILE_INTERVAL_HOURS || '6', 10);
  if (!intervalHours || intervalHours <= 0) {
    console.log('[stripe-reconcile] disabled via STRIPE_RECONCILE_INTERVAL_HOURS');
    return;
  }

  const intervalMs = intervalHours * 60 * 60 * 1000;
  const batchLimit = parseInt(process.env.STRIPE_RECONCILE_BATCH_LIMIT || '50', 10);

  const run = async (label) => {
    try {
      const result = await stripeBillingService.reconcileSubscriptions({ limit: batchLimit });
      if (result.skipped) {
        console.log(`[stripe-reconcile] ${label}: skipped (Stripe not configured)`);
        return;
      }
      console.log(
        `[stripe-reconcile] ${label}: checked=${result.checked} updated=${result.updated} errors=${result.errors || 0}`
      );
    } catch (e) {
      console.warn(`[stripe-reconcile] ${label} failed:`, e.message);
    }
  };

  setTimeout(() => run('initial'), 5 * 60 * 1000);
  setInterval(() => run('periodic'), intervalMs);
  console.log(`[stripe-reconcile] scheduled every ${intervalHours}h (batch ${batchLimit})`);
}

/**
 * Periodically re-verify Google Play subscriptions near or just past their
 * stored expiry, so renewals extend premium and cancellations/refunds/holds
 * end it. The Android app only submits a receipt once per purchase, so this is
 * how renewals reach the database until Real-time developer notifications are
 * wired up. No-op unless GOOGLE_PLAY_SERVICE_ACCOUNT_JSON is set (and never
 * under TEST_MOCK_IAP). Set GOOGLE_PLAY_REFRESH_INTERVAL_HOURS=0 to disable.
 */
function startGooglePlaySubscriptionRefreshJob(subscriptionService) {
  const intervalHours = parseFloat(process.env.GOOGLE_PLAY_REFRESH_INTERVAL_HOURS || '1');
  if (!intervalHours || intervalHours <= 0) {
    console.log('[google-play-refresh] disabled via GOOGLE_PLAY_REFRESH_INTERVAL_HOURS');
    return;
  }

  const intervalMs = intervalHours * 60 * 60 * 1000;
  const batchLimit = parseInt(process.env.GOOGLE_PLAY_REFRESH_BATCH_LIMIT || '50', 10);

  const run = async (label) => {
    try {
      const result = await subscriptionService.refreshAndroidSubscriptions({ limit: batchLimit });
      if (result.skipped) {
        console.log(`[google-play-refresh] ${label}: skipped (${result.reason})`);
        return;
      }
      console.log(
        `[google-play-refresh] ${label}: checked=${result.checked} renewed=${result.updated} `
        + `lapsed=${result.lapsed} errors=${result.errors}`
      );
    } catch (e) {
      console.warn(`[google-play-refresh] ${label} failed:`, e.message);
    }
  };

  setTimeout(() => run('initial'), 6 * 60 * 1000);
  setInterval(() => run('periodic'), intervalMs);
  console.log(`[google-play-refresh] scheduled every ${intervalHours}h (batch ${batchLimit})`);
}

/**
 * Periodically cancel abandoned free-trial subscriptions: a placeholder account
 * (trial.*@sit-together.local) is created silently the moment someone reaches
 * the checkout screen, and a live Stripe subscription is created with it before
 * any payment method is ever entered. Most of the time that's just someone who
 * bailed before finishing checkout — this cancels the Stripe subscription and
 * soft-deletes the placeholder account once it has sat untouched for
 * ORPHANED_CLEANUP_AGE_HOURS.
 *
 * Defaults to dry-run (log-only, no cancellations or deletes) until
 * ORPHANED_CLEANUP_DRY_RUN=false is set explicitly, so the first deploys can be
 * sanity-checked against production before it acts on anything.
 * Set ORPHANED_CLEANUP_INTERVAL_HOURS=0 to disable.
 */
function startOrphanedTrialCleanupJob(stripeBillingService, pairingModel, refreshTokenModel) {
  const intervalHours = parseInt(process.env.ORPHANED_CLEANUP_INTERVAL_HOURS || '24', 10);
  if (!intervalHours || intervalHours <= 0) {
    console.log('[orphaned-trial-cleanup] disabled via ORPHANED_CLEANUP_INTERVAL_HOURS');
    return;
  }

  const intervalMs = intervalHours * 60 * 60 * 1000;
  const ageHours = parseInt(process.env.ORPHANED_CLEANUP_AGE_HOURS || '48', 10);
  const batchLimit = parseInt(process.env.ORPHANED_CLEANUP_BATCH_LIMIT || '50', 10);
  // Opt-in to live deletes: anything other than the literal string 'false' stays dry-run.
  const dryRun = String(process.env.ORPHANED_CLEANUP_DRY_RUN ?? 'true').toLowerCase() !== 'false';

  const run = async (label) => {
    try {
      const result = await stripeBillingService.cleanupOrphanedTrials({
        olderThanHours: ageHours,
        limit: batchLimit,
        dryRun,
        pairingModel,
        refreshTokenModel
      });
      if (result.skipped) {
        console.log(`[orphaned-trial-cleanup] ${label}: skipped (Stripe not configured)`);
        return;
      }
      console.log(
        `[orphaned-trial-cleanup] ${label}: checked=${result.checked} `
        + `canceled=${result.canceled} wouldCancel=${result.wouldCancel} `
        + `noLongerEligible=${result.noLongerEligible} errors=${result.errors} `
        + `dryRun=${result.dryRun}`
      );
    } catch (e) {
      console.warn(`[orphaned-trial-cleanup] ${label} failed:`, e.message);
    }
  };

  setTimeout(() => run('initial'), 10 * 60 * 1000);
  setInterval(() => run('periodic'), intervalMs);
  console.log(
    `[orphaned-trial-cleanup] scheduled every ${intervalHours}h `
    + `(age > ${ageHours}h, batch ${batchLimit}, dryRun=${dryRun})`
  );
}

// Trust the first proxy hop on Railway (and when TRUST_PROXY=true) so
// rate limits and req.ip use the client address from X-Forwarded-For
// instead of the edge. Leave this off for local processes that are not
// behind a proxy, so a spoofed X-Forwarded-For is not trusted.
if (process.env.TRUST_PROXY === 'true' || isRailwayEnv()) {
  app.set('trust proxy', 1);
}

// CORS_ORIGIN is a comma-separated allowlist. When unset, the previous
// cors() default is kept (reflect any Origin) so existing web and mobile
// clients keep working. Set CORS_ORIGIN in production once the app
// origins are known.
function corsOptions() {
  const raw = String(process.env.CORS_ORIGIN || '').trim();
  if (!raw) return {};
  const allowed = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (allowed.includes('*')) return {};
  return {
    origin(origin, callback) {
      // Non-browser clients (no Origin header) are allowed.
      if (!origin || allowed.includes(origin)) return callback(null, true);
      return callback(null, false);
    }
  };
}

// Middleware
app.use(cors(corsOptions()));
app.use(securityHeaders); // Apply security headers to all responses

// Stripe webhooks need the raw body for signature verification. Register before
// express.json() and before the general API rate limiter.
let billingWebhookHandler = null;
app.post('/api/billing/webhook', express.raw({ type: 'application/json' }), (req, res, next) => {
  if (!billingWebhookHandler) {
    return res.status(503).json({ error: 'Billing webhook not ready' });
  }
  return billingWebhookHandler(req, res, next);
});

app.use(express.json());
// Body-parser errors (malformed JSON, oversized or unsupported bodies) would
// otherwise reach Express's default handler, which answers with an HTML page
// and, outside NODE_ENV=production, the full stack trace with server paths.
// Answer JSON clients with a short JSON error instead. Anything that is not a
// body-parser client error is passed on unchanged.
app.use((err, req, res, next) => {
  const status = err && (err.status || err.statusCode);
  // body-parser tags most of its client errors with a string `type`, but a
  // corrupt or truncated compressed body (Content-Encoding: gzip/deflate/br)
  // surfaces as a 400 with no `type`. Only body parsers run before this
  // handler, so a 4xx here can only come from them.
  const isBodyParserError = err && Number.isInteger(status) && status >= 400 && status < 500;
  if (!isBodyParserError || res.headersSent) return next(err);
  const message = err.type === 'entity.parse.failed'
    ? 'Request body is not valid JSON'
    : (err.type === 'entity.too.large' ? 'Request body is too large' : 'Invalid request body');
  return res.status(status).json({ error: message });
});
// Express 5 leaves req.body undefined when no parser ran (no body, or a
// non-JSON Content-Type); Express 4 always set {}. Many handlers destructure
// req.body directly, so keep the Express 4 contract: a missing body must give
// the handler's own 400, not a TypeError and a 500.
app.use((req, res, next) => {
  if (req.body === undefined) req.body = {};
  next();
});
app.use(apiLimiter); // Apply rate limiting to all API endpoints

// Database setup
let db;
async function setupDatabase() {
  try {
    await testConnection();
    db = getPool();
    console.log('Connected to MySQL database.');
    await initializeApp();
  } catch (err) {
    console.error('Error connecting to database:', err.message);
    console.error('Please ensure MySQL is running and credentials are correct.');
    process.exit(1);
  }
}

// Start database setup
setupDatabase();

// Initialize models and services
let userModel, refreshTokenModel, pairingModel, programModel, programStepModel, messageModel, iosSubscriptionModel, androidSubscriptionModel, orgCodeModel, adminUserModel, deviceTokenModel, promptSessionModel, stripeSubscriptionModel, authService, pairingService, hopefulPromptService, helpfulPromptService, subscriptionService, stripeBillingService, adminAuthService, pushNotificationService;

async function initializeApp() {
  try {
    // Initialize models
    const userModelInstance = new User(db);
    const refreshTokenModelInstance = new RefreshToken(db);
    const pairingModelInstance = new Pairing(db);
    const programModelInstance = new Program(db);
    const programStepModelInstance = new ProgramStep(db);
    const messageModelInstance = new Message(db);
    const iosSubscriptionModelInstance = new IosSubscription(db);
    const androidSubscriptionModelInstance = new AndroidSubscription(db);
    const orgCodeModelInstance = new OrgCode(db);
    const adminUserModelInstance = new AdminUser(db);
    const deviceTokenModelInstance = new DeviceToken(db);
    const promptSessionModelInstance = new PromptSession(db);
    const stripeSubscriptionModelInstance = new StripeSubscription(db);
    
    // Initialize database tables.
    // org_codes must precede users (users.org_code_id FK → org_codes.id).
    await orgCodeModelInstance.initDatabase();
    await userModelInstance.initDatabase();
    await refreshTokenModelInstance.initDatabase();
    await pairingModelInstance.initDatabase();
    await programModelInstance.initDatabase();
    await programStepModelInstance.initDatabase();
    await messageModelInstance.initDatabase();
    await iosSubscriptionModelInstance.initDatabase();
    await androidSubscriptionModelInstance.initDatabase();
    await adminUserModelInstance.initDatabase();
    await deviceTokenModelInstance.initDatabase();
    await promptSessionModelInstance.initDatabase();
    await stripeSubscriptionModelInstance.initDatabase();
    
    // Assign to global variables after successful initialization
    userModel = userModelInstance;
    refreshTokenModel = refreshTokenModelInstance;
    pairingModel = pairingModelInstance;
    programModel = programModelInstance;
    programStepModel = programStepModelInstance;
    messageModel = messageModelInstance;
    iosSubscriptionModel = iosSubscriptionModelInstance;
    androidSubscriptionModel = androidSubscriptionModelInstance;
    orgCodeModel = orgCodeModelInstance;
    adminUserModel = adminUserModelInstance;
    deviceTokenModel = deviceTokenModelInstance;
    promptSessionModel = promptSessionModelInstance;
    stripeSubscriptionModel = stripeSubscriptionModelInstance;

    // Initialize services
    authService = new AuthService(userModel, refreshTokenModel, pairingModel);
    // Two concrete prompt services are instantiated. Routes select between
    // them per-request based on whether the user has an org_code / custom org
    // fields (Hopeful = faith-based, Helpful = secular couples EFT/Gottman).
    hopefulPromptService = new HopefulPromptService();
    helpfulPromptService = new HelpfulPromptService();
    adminAuthService = new AdminAuthService(adminUserModel, refreshTokenModel);
    subscriptionService = new SubscriptionService(
      iosSubscriptionModel,
      androidSubscriptionModel,
      userModel,
      pairingModel,
      stripeSubscriptionModel
    );
    pairingService = new PairingService(userModel, pairingModel, subscriptionService);
    stripeBillingService = new StripeBillingService(
      userModel,
      stripeSubscriptionModel,
      { subscriptionService }
    );
    // Push notifications (FCM via firebase-admin). Fails soft when no Firebase
    // credentials are present so local/dev/CI environments stay healthy; sends
    // become no-ops in that case. Set FIREBASE_SERVICE_ACCOUNT_JSON (or _PATH)
    // in production, or TEST_MOCK_PUSH=true for a deterministic mock client.
    pushNotificationService = new PushNotificationService({
      deviceTokenModel: deviceTokenModelInstance
    });

    // Setup routes
    setupRoutes();

    // Start background poller for programs flagged for therapy response regeneration.
    // The poller itself picks Hopeful vs Helpful per-user based on org_code presence.
    if ((hopefulPromptService && hopefulPromptService.isConfigured()) ||
        (helpfulPromptService && helpfulPromptService.isConfigured())) {
      startRegenerationPoller(programModel, programStepModel, hopefulPromptService, helpfulPromptService, userModel, pairingModel, userModel);
    }

    // Start periodic cleanup of stale device tokens for push notifications.
    // Uses last_used_at (with updated_at fallback) to decide what is "old".
    // Runs every PUSH_TOKEN_CLEANUP_INTERVAL_HOURS (default 24). Set to 0 to disable.
    if (deviceTokenModelInstance) {
      startDeviceTokenCleanupJob(deviceTokenModelInstance);
    }

    if (stripeBillingService) {
      startStripeSubscriptionReconcileJob(stripeBillingService);
      startOrphanedTrialCleanupJob(stripeBillingService, pairingModel, refreshTokenModel);
    }

    // Google Play renewals/cancellations: only meaningful with real Play credentials.
    if ((process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON || '').trim()
      && !isMockFlagEnabled('TEST_MOCK_IAP')) {
      startGooglePlaySubscriptionRefreshJob(subscriptionService);
    }
    
    appReady = true;
    console.log('Application initialized successfully.');
  } catch (error) {
    console.error('Error initializing application:', error);
    process.exit(1); // Exit if initialization fails
  }
}

function setupRoutes() {
  // Soft-delete cascade for users injects pairingModel via createUserRoutes(...).
  // Do not park it on app.locals (service-locator anti-pattern).

  // Setup user routes
  if (userModel && authService && pairingService) {
    app.use('/api/users', createUserRoutes(
      userModel,
      authService,
      pairingService,
      orgCodeModel,
      pairingModel || null,
      stripeSubscriptionModel || null,
      stripeBillingService || null
    ));
  }

  // Setup auth routes
  if (authService && userModel && pairingService) {
    app.use('/api', createAuthRoutes(authService, userModel, pairingService, orgCodeModel));
  }

  // Setup pairing routes
  if (pairingService && authService) {
    app.use('/api/pairing', createPairingRoutes(pairingService, authService, pushNotificationService || null, userModel || null, pairingModel || null));
  }

  // Setup program routes
  if (programModel && hopefulPromptService && helpfulPromptService && authService) {
    app.use('/api/programs', createProgramRoutes(programModel, hopefulPromptService, helpfulPromptService, programStepModel, userModel, pairingModel, authService, userModel, pushNotificationService || null));
  }

  // Setup conversation routes
  if (programStepModel && messageModel && programModel && pairingModel && userModel && hopefulPromptService && helpfulPromptService && authService) {
    app.use('/api', createProgramStepRoutes(programStepModel, messageModel, programModel, pairingModel, userModel, hopefulPromptService, helpfulPromptService, authService, userModel, pushNotificationService || null));
  }

  // Setup subscription routes
  if (subscriptionService && authService) {
    app.use('/api/subscription', createSubscriptionRoutes(subscriptionService, authService));
  }

  // Setup Stripe billing routes (checkout / portal / status). Webhook is registered
  // earlier with a raw-body parser before express.json().
  if (stripeBillingService && authService) {
    app.use('/api/billing', createBillingRoutes(stripeBillingService, authService));
    billingWebhookHandler = createBillingWebhookHandler(stripeBillingService);
  }

  // Setup device token routes for push notifications (authenticated)
  if (deviceTokenModel && authService) {
    app.use('/api/device-tokens', createDeviceTokenRoutes(deviceTokenModel, authService));
  }

  // Setup prompt session ("Sit Sessions") routes
  if (promptSessionModel && pairingModel && authService) {
    app.use('/api/prompt-sessions', createPromptSessionRoutes(
      promptSessionModel,
      pairingModel,
      authService,
      pushNotificationService || null,
      helpfulPromptService || null,
      userModel || null
    ));
  }

  // Setup admin auth routes
  if (adminAuthService && adminUserModel) {
    app.use('/api/admin/auth', createAdminAuthRoutes(adminAuthService, adminUserModel));
  }

  // Setup general admin tooling routes (push-test, etc.)
  if (adminAuthService) {
    app.use('/api/admin', createAdminRoutes(adminAuthService, pushNotificationService || null, userModel || null));
  }

  // Setup org code routes (admin only)
  if (orgCodeModel && userModel && authService && adminAuthService) {
    app.use('/api/org-codes', createOrgCodeRoutes(orgCodeModel, userModel, authService, adminAuthService));
  }

  // Setup message stats endpoint
  if (messageModel && authService) {
    const { createAuthenticateToken } = require('./middleware/auth');
    const authenticateToken = createAuthenticateToken(authService);
    
    app.get('/api/messages-stats', authenticateToken, async (req, res) => {
      try {
        const { date, programId } = req.query;

        // Validate required parameters
        if (!date || !programId) {
          return res.status(400).json({ error: 'date and programId query parameters are required' });
        }

        const epochTimestamp = parseInt(date, 10);
        if (isNaN(epochTimestamp)) {
          return res.status(400).json({ error: 'date must be a valid epoch integer' });
        }

        // Ownership/membership gate — do not leak engagement stats across users.
        if (!programModel || typeof programModel.checkProgramAccess !== 'function') {
          return res.status(503).json({ error: 'Program access checks unavailable' });
        }
        const hasAccess = await programModel.checkProgramAccess(req.user.id, programId);
        if (!hasAccess) {
          return res.status(403).json({ error: 'Not authorized to access this program' });
        }

        const stats = await messageModel.getMessageStatsSinceDate(epochTimestamp, programId);
        res.status(200).json(stats);
      } catch (error) {
        console.error('Error fetching message stats:', error.message);
        return res.status(500).json({ error: 'Failed to fetch message stats' });
      }
    });
  }
}

// Get all user's pairings endpoint
const { createAuthenticateToken } = require('./middleware/auth');
const authenticateToken = createAuthenticateToken(authService);
app.get('/api/pairings', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.id;
    const result = await pairingService.getUserPairings(userId);
    res.status(200).json(result);
  } catch (error) {
    return res.status(500).json({ error: 'Failed to fetch pairings' });
  }
});

// Log environment info for debugging
console.log('Environment check:');
console.log(`- PORT: ${PORT} (from env: ${process.env.PORT})`);
console.log(`- HOST: ${HOST} (from env: ${process.env.HOST})`);

// Start server
// Express 5 passes listen errors (e.g. EADDRINUSE) to this callback as well
// as emitting 'error', so only log success when there is no error. The
// server.on('error') handler below still exits the process.
const server = app.listen(PORT, HOST, (error) => {
  if (error) return;
  console.log(`✅ Server successfully started and listening on ${HOST}:${PORT}`);
  console.log(`✅ Health check available at: http://${HOST}:${PORT}/health`);

  // Keep-alive ping every 5 seconds to show server is still running
  setInterval(() => {
    console.log(`🔄 Server still running at ${new Date().toISOString()}`);
  }, 5000);
});

// Handle server startup errors
server.on('error', (error) => {
  console.error('Server failed to start:', error);
  process.exit(1);
});

// Handle uncaught exceptions to prevent silent exits
process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
  process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
  process.exit(1);
});

// Graceful shutdown
process.on('SIGINT', async () => {
  try {
    await closePool();
    console.log('Database connection pool closed.');
  } catch (err) {
    console.error('Error closing database pool:', err.message);
  }
  process.exit(0);
});

process.on('SIGTERM', async () => {
  try {
    await closePool();
    console.log('Database connection pool closed.');
  } catch (err) {
    console.error('Error closing database pool:', err.message);
  }
  process.exit(0);
}); 
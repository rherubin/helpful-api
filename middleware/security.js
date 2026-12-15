const { rateLimit } = require('express-rate-limit');
const crypto = require('crypto');
const { isMockFlagEnabled } = require('../config/runtimeEnv');

function redactIdentifier(value) {
  const raw = String(value || '').trim();
  if (!raw) return 'unknown';
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
}


// Detect automated test / CI runs so we can relax non-security-critical rate limits
// (e.g. device token registration and user updates) without changing every test command.
// TEST_MOCK_* flags are ignored in production (see config/runtimeEnv.js).
function isTestOrLoadRun() {
  return process.env.NODE_ENV === 'test' ||
         isMockFlagEnabled('TEST_MOCK_LLM') ||
         isMockFlagEnabled('TEST_MOCK_OPENAI') ||
         process.env.TEST_MODE === 'true' ||
         process.env.SKIP_RATE_LIMITS === 'true';
}

// Rate limiting for login attempts
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // Limit each IP to 100 requests per windowMs
  message: {
    error: 'Too many login attempts, please try again later',
    retryAfter: '15 minutes'
  },
  standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
  legacyHeaders: false, // Disable the `X-RateLimit-*` headers
  // Skip successful requests
  skipSuccessfulRequests: true // Default key generator handles IPv6 properly
});

// Strict rate limiting for repeated failed attempts from same IP
const strictLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 50, // 50 failed attempts per 15 minutes per IP
  message: {
    error: 'Too many failed login attempts. Account temporarily locked.',
    retryAfter: '15 minutes'
  },
  skipSuccessfulRequests: true
});

// Rate limiting for POST /api/device-tokens to prevent token cycling abuse.
// The per-user 25-token cap in the model prevents DB flooding, but this limiter
// throttles how quickly tokens can be cycled through (register → delete → register).
// DEVICE_TOKEN_RATE_LIMIT env var allows overriding the limit (e.g. for tests).
// The limiter is automatically bypassed (skip: true) during test/CI runs so the
// device-tokens-test suite and high-concurrency load runs never hit artificial caps.
const deviceTokenLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  max: parseInt(process.env.DEVICE_TOKEN_RATE_LIMIT || '10', 10),
  message: {
    error: 'Too many device token registrations, please try again later',
    retryAfter: '5 minutes'
  },
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => isTestOrLoadRun() || parseInt(process.env.DEVICE_TOKEN_RATE_LIMIT || '10', 10) <= 0
});

// Rate limiting for PUT /users/:id to prevent org_code farming
// USER_UPDATE_RATE_LIMIT env var allows overriding the limit (e.g. for test environments).
// Automatically bypassed during TEST_MOCK_LLM / CI runs (see isTestOrLoadRun).
const userUpdateLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  max: parseInt(process.env.USER_UPDATE_RATE_LIMIT || '3', 10),
  message: {
    error: 'Too many update attempts, please try again later',
    retryAfter: '5 minutes'
  },
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => isTestOrLoadRun() || parseInt(process.env.USER_UPDATE_RATE_LIMIT || '3', 10) <= 0
});

// General API rate limiting (consistent across all environments)
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1000, // 1000 requests per 15 minutes for all environments
  message: {
    error: 'Too many requests, please try again later'
  },
  // Add rate limit headers for debugging
  standardHeaders: true,
  legacyHeaders: false
});

// Rate limiting for admin action endpoints (push-test, etc.) that trigger external
// side effects. Counts ALL requests — both successful and failed — so the cap applies
// to actual sends, not just errors. loginLimiter is intentionally not reused here
// because its skipSuccessfulRequests:true setting would let successful sends through
// without counting them.
const adminActionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // 100 actions per 15 minutes per IP
  message: {
    error: 'Too many admin action requests, please try again later',
    retryAfter: '15 minutes'
  },
  standardHeaders: true,
  legacyHeaders: false
});

// Account lockout tracking (in-memory store - use Redis in production)
const failedAttempts = new Map();
const lockedAccounts = new Map();

const LOCKOUT_THRESHOLD = 5; // Lock after 5 failed attempts
const LOCKOUT_DURATION = 5 * 60 * 1000; // 5 minutes
const ATTEMPT_WINDOW = 15 * 60 * 1000; // 15 minutes

function isAccountLocked(email) {
  const lockInfo = lockedAccounts.get(email);
  if (!lockInfo) return false;
  
  if (Date.now() > lockInfo.unlockTime) {
    // Lock has expired
    lockedAccounts.delete(email);
    failedAttempts.delete(email);
    return false;
  }
  
  return true;
}

function recordFailedAttempt(email) {
  const now = Date.now();
  const attempts = failedAttempts.get(email) || [];
  
  // Remove attempts older than the window
  const recentAttempts = attempts.filter(timestamp => now - timestamp < ATTEMPT_WINDOW);
  recentAttempts.push(now);
  
  failedAttempts.set(email, recentAttempts);
  
  // Check if we should lock the account
  if (recentAttempts.length >= LOCKOUT_THRESHOLD) {
    const unlockTime = now + LOCKOUT_DURATION;
    lockedAccounts.set(email, { unlockTime, attempts: recentAttempts.length });
    
    // Log security event
    console.warn(`SECURITY ALERT: Account ${redactIdentifier(email)} locked due to ${recentAttempts.length} failed login attempts`);
    
    return true; // Account is now locked
  }
  
  return false; // Account not locked yet
}

function clearFailedAttempts(email) {
  failedAttempts.delete(email);
  lockedAccounts.delete(email);
}

function getAccountLockInfo(email) {
  const lockInfo = lockedAccounts.get(email);
  if (!lockInfo) return null;
  
  const remainingTime = Math.max(0, lockInfo.unlockTime - Date.now());
  return {
    isLocked: remainingTime > 0,
    unlockTime: lockInfo.unlockTime,
    remainingTime: remainingTime,
    attemptCount: lockInfo.attempts
  };
}

// Security monitoring middleware
function securityLogger(req, res, next) {
  const originalSend = res.send;
  
  res.send = function(data) {
    // Log failed login attempts
    if (req.path === '/login' && req.method === 'POST' && res.statusCode === 401) {
      const { email } = req.body;
      console.warn(`Failed login attempt for ${redactIdentifier(email)} from IP ${redactIdentifier(req.ip)}`);
    }
    
    originalSend.call(this, data);
  };
  
  next();
}

module.exports = {
  loginLimiter,
  strictLoginLimiter,
  userUpdateLimiter,
  deviceTokenLimiter,
  apiLimiter,
  adminActionLimiter,
  isAccountLocked,
  recordFailedAttempt,
  clearFailedAttempts,
  getAccountLockInfo,
  securityLogger
};
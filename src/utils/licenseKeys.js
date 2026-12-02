/**
 * src/utils/licenseKeys.js
 * Verifies RSA-PSS (SHA-256) signed license keys using the embedded public key.
 * Also supports:
 *   - Optional Hardware ID binding (single-PC .exe lock) OR wildcard/multi-seat SaaS keys
 *   - Multi-source HTTPS trusted UTC time check + anti-clock-rollback protection
 *   - Optional remote SaaS registry for instant revocation & zero-touch auto-renewal
 *
 * The matching private key is NEVER shipped inside this software.
 * Generate your own keypair via: npm run license:keygen
 */

const crypto = require('crypto');

// === BEGIN PUBLIC KEY ===
const PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAmAT0djsiZzGagP+oIHTv
0R2ofLwVBJu9ZrZccTZpQ+LQ2FZ+Mq6czCQNavKu9NxUMz6UO5NYAXDCIOIa+DWC
YT0VPzoO2VHdD+OcgUlINSQFepcjhIP1jPERN2zrH+KoGNm7hNVPBvpkrgJIK1uH
JtFdKJAsg7/ImXFVX0MzWSxK66+5Emy0naOKico7Sx0Jhd3Ok/S95mEWbEYpYz/p
FsRy98IxBWRDd1224IdWAeEUXrBJyOshJYUhuXY8I98yLMlBxVFNtL70G3B6Ax50
UxNMuWr9gCYHo1nKClHkjVtvbsXQO1/2HC+nzBjFlGmoo872XmCn5DhwNwUkbghQ
rwIDAQAB
-----END PUBLIC KEY-----`;
// === END PUBLIC KEY ===

function stableStringify(obj) {
  if (typeof obj !== 'object' || obj === null) return JSON.stringify(obj);
  if (Array.isArray(obj)) return `[${obj.map(stableStringify).join(',')}]`;
  const keys = Object.keys(obj).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

let cachedTimeOffsetMs = null;
let cachedTimeCheckedAt = 0;
const TIME_CACHE_TTL_MS = 30 * 60 * 1000;

/**
 * Resolve trusted UTC time via HTTPS Date headers / time APIs, caching the
 * clock offset for 30 minutes. Falls back cleanly to system clock when offline.
 */
async function getTrustedTime(fetchImpl = fetch) {
  if (cachedTimeOffsetMs !== null && Date.now() - cachedTimeCheckedAt < TIME_CACHE_TTL_MS) {
    return { now: new Date(Date.now() + cachedTimeOffsetMs), trusted: true };
  }

  const headerUrls = [
    'https://www.cloudflare.com',
    'https://www.google.com',
  ];

  for (const url of headerUrls) {
    try {
      const res = await fetchImpl(url, { method: 'HEAD', signal: AbortSignal.timeout(2500) });
      const dateHeader = res.headers?.get('date');
      if (dateHeader) {
        const remoteMs = Date.parse(dateHeader);
        if (!Number.isNaN(remoteMs)) {
          cachedTimeOffsetMs = remoteMs - Date.now();
          cachedTimeCheckedAt = Date.now();
          return { now: new Date(remoteMs), trusted: true };
        }
      }
    } catch (_) {}
  }

  try {
    const res = await fetchImpl('https://worldtimeapi.org/api/timezone/Etc/UTC', { signal: AbortSignal.timeout(2500) });
    if (res.ok) {
      const data = await res.json();
      const remoteMs = Date.parse(data.utc_datetime);
      if (!Number.isNaN(remoteMs)) {
        cachedTimeOffsetMs = remoteMs - Date.now();
        cachedTimeCheckedAt = Date.now();
        return { now: new Date(remoteMs), trusted: true };
      }
    }
  } catch (_) {}

  return { now: new Date(), trusted: false };
}

/**
 * Optional remote SaaS registry lookup for revocation & remote renewal keys.
 * Registry JSON may be:
 *   - Array of revoked licenseIds: ["LIC-001"]
 *   - Object: { revoked: ["LIC-001"], renewals: { "LIC-002": "<base64Key>" } }
 */
async function checkRemoteRegistry(payload, fetchImpl = fetch) {
  const url = payload?.registryUrl || payload?.revocationUrl || process.env.LICENSE_REGISTRY_URL;
  if (!url) return { revoked: false, renewedKey: null };

  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return { revoked: false, renewedKey: null };
    const data = await res.json();

    if (Array.isArray(data)) {
      return { revoked: data.includes(payload.licenseId), renewedKey: null };
    }
    if (data && typeof data === 'object') {
      const revokedList = Array.isArray(data.revoked) ? data.revoked : [];
      if (revokedList.includes(payload.licenseId)) {
        return { revoked: true, renewedKey: null };
      }
      const renewedKey = data.renewals && typeof data.renewals[payload.licenseId] === 'string'
        ? data.renewals[payload.licenseId].replace(/\s+/g, '')
        : null;
      return { revoked: false, renewedKey };
    }
  } catch (_) {
    // Fails open if client machine is offline
  }
  return { revoked: false, renewedKey: null };
}

function verifySignatureOnly(payload, signature) {
  const payloadString = stableStringify(payload);
  const verifier = crypto.createVerify('SHA256');
  verifier.update(payloadString);
  verifier.end();

  return verifier.verify({
    key: PUBLIC_KEY,
    padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
    saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
  }, signature, 'base64');
}

function computeDaysRemaining(expiresAt, nowDate) {
  if (!expiresAt) return null;
  const expiryMs = new Date(`${expiresAt}T23:59:59Z`).getTime();
  if (Number.isNaN(expiryMs)) return null;
  return Math.ceil((expiryMs - nowDate.getTime()) / (1000 * 60 * 60 * 24));
}

/**
 * Decode and verify a license key string.
 *
 * @param {string} licenseKeyString
 * @param {string} [machineHwid]
 * @param {{ lastSeenMs?: number, skipRemote?: boolean }} [opts]
 * @returns {Promise<{ valid: boolean, reason: string|null, payload: object|null, error: string|null, daysRemaining: number|null, nowMs: number, renewedKey?: string }>}
 */
async function verifyLicense(licenseKeyString, machineHwid, opts = {}) {
  try {
    if (!licenseKeyString || typeof licenseKeyString !== 'string') {
      return { valid: false, reason: 'missing', payload: null, error: 'License key is missing', daysRemaining: null, nowMs: Date.now() };
    }

    const clean = licenseKeyString.replace(/\s+/g, '');
    const decoded = Buffer.from(clean, 'base64').toString('utf8');

    let licenseData;
    try {
      licenseData = JSON.parse(decoded);
    } catch {
      return { valid: false, reason: 'invalid', payload: null, error: 'Invalid license key format', daysRemaining: null, nowMs: Date.now() };
    }

    if (!licenseData.payload || !licenseData.signature) {
      return { valid: false, reason: 'invalid', payload: null, error: 'Malformed license key', daysRemaining: null, nowMs: Date.now() };
    }

    const { payload, signature } = licenseData;
    if (!payload.company || !payload.issuedAt || !payload.licenseId) {
      return { valid: false, reason: 'invalid', payload: null, error: 'Incomplete license data', daysRemaining: null, nowMs: Date.now() };
    }

    const sigOk = verifySignatureOnly(payload, signature);
    if (!sigOk) {
      return { valid: false, reason: 'invalid', payload: null, error: 'Invalid license key — signature verification failed', daysRemaining: null, nowMs: Date.now() };
    }

    // Optional remote registry (revocation + zero-touch renewal)
    let activeKey = clean;
    let activePayload = payload;
    const fetchImpl = opts.fetchImpl || fetch;
    if (!opts.skipRemote) {
      const remote = await checkRemoteRegistry(payload, fetchImpl);
      if (remote.revoked) {
        return { valid: false, reason: 'revoked', payload, error: 'This license has been suspended or revoked by the provider', daysRemaining: 0, nowMs: Date.now() };
      }
      if (remote.renewedKey && remote.renewedKey !== clean) {
        const checkRenewed = await verifyLicense(remote.renewedKey, machineHwid, { ...opts, skipRemote: true });
        if (checkRenewed.valid) {
          return { ...checkRenewed, renewedKey: remote.renewedKey };
        }
      }
    }

    // Hardware ID check (supports wildcard '*' or omitted hwid for multi-machine SaaS deployments)
    if (activePayload.hwid && activePayload.hwid !== '*' && machineHwid) {
      if (activePayload.hwid !== machineHwid) {
        return { valid: false, reason: 'invalid_hwid', payload: activePayload, error: 'This license key is locked to a different computer', daysRemaining: null, nowMs: Date.now() };
      }
    }

    const { now, trusted } = await getTrustedTime(fetchImpl);
    const nowMs = now.getTime();

    // Anti-clock-rollback check: if system clock went backwards > 1 hour vs highest seen UTC time
    if (!trusted && opts.lastSeenMs && nowMs < opts.lastSeenMs - 3600_000) {
      return {
        valid: false,
        reason: 'clock_tampered',
        payload: activePayload,
        error: 'System clock rollback detected. Please restore the correct date/time or connect to the internet.',
        daysRemaining: 0,
        nowMs,
      };
    }

    // Expiry check
    if (activePayload.expiresAt) {
      const expiryDate = new Date(`${activePayload.expiresAt}T23:59:59Z`);
      if (Number.isNaN(expiryDate.getTime())) {
        return { valid: false, reason: 'invalid', payload: activePayload, error: 'Invalid expiry date in license key', daysRemaining: null, nowMs };
      }
      if (expiryDate < now) {
        return {
          valid: false,
          reason: 'expired',
          payload: activePayload,
          error: `Subscription expired on ${activePayload.expiresAt}. Please enter a renewal key to unlock the software.`,
          daysRemaining: 0,
          nowMs,
        };
      }
    }

    return {
      valid: true,
      reason: null,
      payload: activePayload,
      error: null,
      daysRemaining: computeDaysRemaining(activePayload.expiresAt, now),
      nowMs,
      key: activeKey,
    };
  } catch (err) {
    return { valid: false, reason: 'invalid', payload: null, error: 'Failed to process license key: ' + err.message, daysRemaining: null, nowMs: Date.now() };
  }
}

async function isLicenseExpired(payload) {
  if (!payload || !payload.expiresAt) return false;
  const { now } = await getTrustedTime();
  const expiryDate = new Date(`${payload.expiresAt}T23:59:59Z`);
  return expiryDate < now;
}

module.exports = { verifyLicense, isLicenseExpired, getTrustedTime, computeDaysRemaining };

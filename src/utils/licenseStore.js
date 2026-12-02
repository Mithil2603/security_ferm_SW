const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');
const { query } = require('../database/connection');
const { verifyLicense } = require('./licenseKeys');
const logger = require('./logger');

function getUserDataDir() {
  if (process.env.USER_DATA_PATH) return process.env.USER_DATA_PATH;
  const appData = process.env.APPDATA
    || path.join(process.env.USERPROFILE || process.env.HOME || 'C:\\Users\\Default', 'AppData', 'Roaming');
  return path.join(appData, 'secuirty-agency-software');
}

function getLicenseFilePath() {
  return path.join(getUserDataDir(), 'license.dat');
}

function computeMachineHwid() {
  const userDataDir = getUserDataDir();
  const hwidPath = path.join(userDataDir, 'hwid.txt');

  try {
    if (!fs.existsSync(userDataDir)) fs.mkdirSync(userDataDir, { recursive: true });
  } catch (e) {
    logger.warn('Could not create userData directory for HWID:', e.message);
  }

  if (fs.existsSync(hwidPath)) {
    try {
      const cached = fs.readFileSync(hwidPath, 'utf8').trim();
      if (cached && cached.startsWith('HWID-') && cached.length > 10) return cached;
    } catch (_) {}
  }

  let uuid;
  try {
    const raw = execSync('wmic csproduct get uuid', { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
    uuid = raw.split('\n').map(l => l.trim()).filter(l => l && l !== 'UUID')[0];
  } catch (_) {}

  if (!uuid || uuid.length < 8) {
    try {
      const raw = execSync('powershell -NoProfile -Command "(Get-CimInstance Win32_ComputerSystemProduct).UUID"', { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
      uuid = raw.trim();
    } catch (_) {}
  }

  if (!uuid || uuid.length < 8) {
    try {
      const raw = execSync('powershell -NoProfile -Command "(Get-ItemProperty -Path \'HKLM:\\SOFTWARE\\Microsoft\\Cryptography\').MachineGuid"', { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
      uuid = raw.trim();
    } catch (_) {}
  }

  if (!uuid || uuid.length < 8) {
    throw new Error('Unable to determine machine hardware ID. Ensure this is running on Windows with WMI access.');
  }

  const hash = crypto.createHash('sha256').update(uuid).digest('hex');
  const hwid = `HWID-${hash.substring(0, 4).toUpperCase()}-${hash.substring(4, 8).toUpperCase()}-${hash.substring(8, 12).toUpperCase()}`;

  try {
    fs.writeFileSync(hwidPath, hwid, { encoding: 'utf8' });
  } catch (e) {
    logger.warn('Could not persist HWID to disk:', e.message);
  }

  return hwid;
}

function getMachineHwid() {
  try {
    return computeMachineHwid();
  } catch (_) {
    return null;
  }
}

function readLocalStore() {
  try {
    const fp = getLicenseFilePath();
    if (!fs.existsSync(fp)) return { key: null, lastSeenMs: 0 };
    const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
    return {
      key: typeof raw.key === 'string' ? raw.key.trim() : null,
      lastSeenMs: Number(raw.lastSeenMs) || 0,
    };
  } catch (_) {
    return { key: null, lastSeenMs: 0 };
  }
}

function writeLocalStore({ key, lastSeenMs }) {
  try {
    const dir = getUserDataDir();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const prev = readLocalStore();
    const next = {
      key: key !== undefined ? key : prev.key,
      lastSeenMs: Math.max(prev.lastSeenMs || 0, Number(lastSeenMs) || 0),
    };
    fs.writeFileSync(getLicenseFilePath(), JSON.stringify(next), { encoding: 'utf8', mode: 0o600 });
  } catch (e) {
    logger.warn('Could not write local license store:', e.message);
  }
}

async function readDbStore() {
  try {
    const res = await query(
      `SELECT setting_key, setting_value FROM system_settings WHERE setting_key IN ('license_key', 'license_last_seen')`
    );
    const map = Object.fromEntries((res.rows || []).map(r => [r.setting_key, r.setting_value]));
    return {
      key: map.license_key ? String(map.license_key).trim() : null,
      lastSeenMs: map.license_last_seen ? (Number(map.license_last_seen) || 0) : 0,
    };
  } catch (_) {
    return { key: null, lastSeenMs: 0 };
  }
}

async function writeDbStore({ key, lastSeenMs }) {
  try {
    if (key) {
      await query(
        `INSERT INTO system_settings (setting_key, setting_value, updated_at)
         VALUES ('license_key', $1, CURRENT_TIMESTAMP)
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_at = CURRENT_TIMESTAMP`,
        [key]
      );
    }
    if (lastSeenMs) {
      await query(
        `INSERT INTO system_settings (setting_key, setting_value, updated_at)
         VALUES ('license_last_seen', $1, CURRENT_TIMESTAMP)
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_at = CURRENT_TIMESTAMP`,
        [String(lastSeenMs)]
      );
    }
  } catch (_) {
    // DB might not be configured yet during initial setup
  }
}

function isEnforcementEnabled() {
  if (process.env.LICENSE_ENFORCE === 'false') return false;
  if (process.env.LICENSE_ENFORCE === 'true') return true;
  // Built Electron .exe sets NODE_ENV='production' in main.js; SaaS production servers do too.
  return process.env.NODE_ENV === 'production';
}

let statusCache = null;
let statusCacheAt = 0;
const CACHE_TTL_MS = 60 * 1000;

function clearLicenseCache() {
  statusCache = null;
  statusCacheAt = 0;
}

function formatPublicLicenseInfo(payload, daysRemaining) {
  if (!payload) return null;
  return {
    company: payload.company,
    maxUsers: payload.maxUsers || 999,
    issuedAt: payload.issuedAt,
    expiresAt: payload.expiresAt || null,
    licenseId: payload.licenseId,
    plan: payload.plan || (payload.expiresAt ? 'annual' : 'permanent'),
    isPermanent: !payload.expiresAt,
    daysRemaining,
    hwidBound: Boolean(payload.hwid && payload.hwid !== '*'),
  };
}

/**
 * Evaluate the effective license status across DB + AppData + Clock Guard + Remote Registry.
 */
async function getEffectiveLicenseStatus({ forceRefresh = false } = {}) {
  if (!forceRefresh && statusCache && Date.now() - statusCacheAt < CACHE_TTL_MS) {
    return statusCache;
  }

  const enforced = isEnforcementEnabled();
  const [dbStore, localStore] = await Promise.all([readDbStore(), Promise.resolve(readLocalStore())]);
  const storedKey = dbStore.key || localStore.key;
  const lastSeenMs = Math.max(dbStore.lastSeenMs || 0, localStore.lastSeenMs || 0);
  const hwid = getMachineHwid();

  if (!storedKey) {
    if (!enforced) {
      const devStatus = {
        success: true,
        licensed: true,
        enforced: false,
        reason: null,
        message: 'Development mode (no license key installed)',
        hardwareId: hwid,
        license: {
          company: 'Development Environment',
          maxUsers: 999,
          issuedAt: new Date().toISOString().slice(0, 10),
          expiresAt: null,
          licenseId: 'DEV-UNLICENSED',
          plan: 'development',
          isPermanent: true,
          daysRemaining: null,
          hwidBound: false,
        },
      };
      statusCache = devStatus;
      statusCacheAt = Date.now();
      return devStatus;
    }

    const missingStatus = {
      success: true,
      licensed: false,
      enforced: true,
      reason: 'missing',
      message: 'Software activation required. Please enter a valid license key.',
      hardwareId: hwid,
      license: null,
    };
    statusCache = missingStatus;
    statusCacheAt = Date.now();
    return missingStatus;
  }

  const verification = await verifyLicense(storedKey, hwid, { lastSeenMs });

  // Auto-persist if remote SaaS registry issued a renewed key
  if (verification.valid && verification.renewedKey) {
    await saveLicenseKey(verification.renewedKey, verification.nowMs);
  } else if (verification.valid && verification.nowMs > lastSeenMs) {
    // Advance monotonic clock watermark
    writeLocalStore({ key: storedKey, lastSeenMs: verification.nowMs });
    await writeDbStore({ key: storedKey, lastSeenMs: verification.nowMs });
  } else if (!dbStore.key && localStore.key) {
    // Re-sync local key back to DB if DB was reset
    await writeDbStore({ key: localStore.key, lastSeenMs });
  }

  const result = {
    success: true,
    licensed: verification.valid,
    enforced,
    reason: verification.reason,
    message: verification.error || 'License active',
    hardwareId: hwid,
    license: formatPublicLicenseInfo(verification.payload, verification.daysRemaining),
  };

  statusCache = result;
  statusCacheAt = Date.now();
  return result;
}

async function saveLicenseKey(cleanKey, nowMs = Date.now()) {
  clearLicenseCache();
  writeLocalStore({ key: cleanKey, lastSeenMs: nowMs });
  await writeDbStore({ key: cleanKey, lastSeenMs: nowMs });
  return getEffectiveLicenseStatus({ forceRefresh: true });
}

module.exports = {
  computeMachineHwid,
  getMachineHwid,
  isEnforcementEnabled,
  getEffectiveLicenseStatus,
  saveLicenseKey,
  clearLicenseCache,
};

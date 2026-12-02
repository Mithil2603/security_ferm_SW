const { getEffectiveLicenseStatus, isEnforcementEnabled } = require('../utils/licenseStore');

const EXEMPT_PREFIXES = [
  '/license',
  '/auth/setup-status',
  '/auth/configure-db',
  '/auth/open-log-folder',
];

/**
 * Blocks protected API routes whenever enforcement is enabled (or an
 * installed license key has expired / failed verification / detected clock rollback).
 * Responds with HTTP 402 so the frontend immediately locks and prompts for renewal.
 */
async function licenseGuard(req, res, next) {
  try {
    const pathUrl = req.path || '';
    if (EXEMPT_PREFIXES.some((p) => pathUrl === p || pathUrl.startsWith(`${p}/`))) {
      return next();
    }

    const status = await getEffectiveLicenseStatus();
    if (!status.licensed && (isEnforcementEnabled() || status.reason !== 'missing')) {
      return res.status(402).json({
        success: false,
        errorCode: 'LICENSE_LOCKED',
        reason: status.reason,
        message: status.message || 'License expired or invalid. Please enter a renewal key.',
        license: status.license,
        hardwareId: status.hardwareId,
      });
    }

    req.licenseStatus = status;
    return next();
  } catch (err) {
    return next();
  }
}

module.exports = { licenseGuard };

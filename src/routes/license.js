/**
 * src/routes/license.js
 * License activation and status API.
 * These endpoints are PUBLIC (no auth required) — called before login and during renewal.
 */

const express = require('express');
const router = express.Router();
const { verifyLicense } = require('../utils/licenseKeys');
const {
  computeMachineHwid,
  getMachineHwid,
  getEffectiveLicenseStatus,
  saveLicenseKey,
} = require('../utils/licenseStore');
const logger = require('../utils/logger');

/**
 * GET /api/license/hardware-id
 * Returns this machine's Hardware ID. No auth required.
 */
router.get('/hardware-id', (req, res) => {
  try {
    const hwid = computeMachineHwid();
    return res.json({ success: true, hardwareId: hwid });
  } catch (err) {
    return res.status(500).json({
      success: false,
      hardwareId: null,
      message: err.message,
    });
  }
});

/**
 * GET /api/license/status
 * Returns real cryptographic license status (active / expired / missing / invalid / clock_tampered).
 */
router.get('/status', async (req, res) => {
  try {
    const force = req.query.refresh === 'true';
    const status = await getEffectiveLicenseStatus({ forceRefresh: force });
    return res.json(status);
  } catch (err) {
    logger.error('License status check error:', err.message);
    return res.status(500).json({
      success: false,
      licensed: false,
      message: 'Failed to verify license status',
    });
  }
});

/**
 * POST /api/license/activate
 * Validates a signed license key and stores it in both DB and local AppData.
 */
router.post('/activate', async (req, res) => {
  try {
    const { licenseKey, hardwareId } = req.body;

    if (!licenseKey || typeof licenseKey !== 'string') {
      return res.status(400).json({
        success: false,
        message: 'License key is required',
      });
    }

    const cleanKey = licenseKey.replace(/\s+/g, '');
    const machineHwid = (hardwareId && typeof hardwareId === 'string' && hardwareId.trim())
      ? hardwareId.trim()
      : getMachineHwid();

    const verification = await verifyLicense(cleanKey, machineHwid, { skipRemote: false });

    if (!verification.valid) {
      logger.warn(`License activation failed (${verification.reason}): ${verification.error}`);
      return res.status(400).json({
        success: false,
        reason: verification.reason,
        message: verification.error || 'Invalid license key',
      });
    }

    const savedStatus = await saveLicenseKey(verification.key || cleanKey, verification.nowMs);
    logger.info(`✅ License activated for: ${verification.payload.company} (ID: ${verification.payload.licenseId}, Expires: ${verification.payload.expiresAt || 'Permanent'})`);

    return res.json({
      success: true,
      message: 'License activated successfully!',
      license: savedStatus.license,
    });
  } catch (err) {
    logger.error('License activation failed:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to activate license' });
  }
});

module.exports = router;

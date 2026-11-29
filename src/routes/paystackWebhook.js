import express, { Router } from 'express';
import { handleWebhookEvent, isValidWebhookSignature } from '../services/paymentService.js';

/**
 * Paystack's server-to-server notification of a payment result. It needs the raw body to
 * check the signature, carries no session and is exempt from CSRF, so it is mounted before
 * the rest of the middleware.
 */
const router = Router();

router.post('/paystack/webhook', express.raw({ type: 'application/json', limit: '100kb' }), async (req, res) => {
  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!isValidWebhookSignature(rawBody, req.get('x-paystack-signature'))) return res.sendStatus(401);

  let event;
  try {
    event = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return res.sendStatus(400);
  }
  try {
    await handleWebhookEvent(event);
  } catch (error) {
    // A non-2xx response makes Paystack retry the notification later.
    console.error('[paystack] Webhook handling failed:', error.message);
    return res.sendStatus(502);
  }
  res.sendStatus(200);
});

export default router;

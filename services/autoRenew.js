'use strict';

// Automatic renewal from the saved card (cron 'auto_renew', daily 05:30 Riyadh,
// before 'plan_renewal' at 06:00). Owner's request, Nov 2026.
//
// For every office whose owner switched automatic renewal on, with a saved card,
// a paid period (status active or past_due) and no admin suspension:
//   - the charge is tried from one day before the period's last day (daysLeft <= 1),
//   - at most 3 attempts per period: then, 1 day later, then 3 days later,
//   - a pending order of the office blocks a new attempt.
// A charge creates a normal order (origin 'auto_renew') for the current plan and
// interval at today's price; the payment is fetched again from Moyasar before it
// is settled (orders.settleMoyasar), so the usual checks and invoice apply.
// Failures notify the owner (kind sub_renew_failed); a success sends the usual
// billing_paid notification. Nothing about the card is logged.

const billing = require('../config/billing');
const moyasar = require('./moyasar');
const orders = require('./orders');
const plans = require('./plans');
const pricing = require('./pricing');
const savedCard = require('./savedCard');
const subscriptions = require('./subscriptions');
const { periodDaysLeft, riyadhDate } = require('./contractDates');
const { createNotification } = require('./notifications');
const { createAudit } = require('./audit');
const logger = require('../utils/logger');

const MAX_ATTEMPTS = 3;
const RETRY_DAYS = [1, 3]; // after the 1st and the 2nd failure
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Pure: should a charge be tried now? state = the stored attempts of this office
 * ({ period_end, attempts, next_at } or null), endsAt = the paid period's end.
 */
function shouldAttempt({ endsAt, state, now }) {
  if (!endsAt) return false;
  if (periodDaysLeft(new Date(endsAt), now) > 1) return false;
  const periodKey = new Date(endsAt).toISOString();
  if (!state || state.period_end !== periodKey) return true;
  if (Number(state.attempts) >= MAX_ATTEMPTS) return false;
  return !state.next_at || now.getTime() >= new Date(state.next_at).getTime();
}

/** Pure: the state after a failed attempt. */
function afterFailure({ endsAt, state, now }) {
  const periodKey = new Date(endsAt).toISOString();
  const attempts = (state && state.period_end === periodKey ? Number(state.attempts) || 0 : 0) + 1;
  const wait = RETRY_DAYS[attempts - 1];
  return { period_end: periodKey, attempts, next_at: wait ? new Date(now.getTime() + wait * DAY_MS).toISOString() : null };
}

async function notifyFailure(pool, office, { attempts, reason, now }) {
  const last = attempts >= MAX_ATTEMPTS;
  const why = reason === 'plan_unavailable' ? 'الباقة الحالية لم تعد متاحة للشراء'
    : reason === 'needs_confirmation' ? 'البنك طلب تأكيداً إضافياً لا يمكن إتمامه تلقائياً'
      : 'رفض البنك أو مزوّد الدفع العملية';
  const next = last ? 'لن نعيد المحاولة تلقائياً.' : `سنعيد المحاولة بعد ${attempts === 1 ? 'يوم' : '3 أيام'}.`;
  try {
    await createNotification(pool, {
      userId: office.owner_id, officeId: office.id, kind: 'sub_renew_failed',
      title: 'تعذّر تجديد الاشتراك تلقائياً',
      body: `لم يتم خصم اشتراك ${office.name} من البطاقة المحفوظة: ${why}. ${next} يمكنك التجديد يدوياً أو تحديث البطاقة من صفحة الاشتراك.`,
      link: '/office/billing',
      dedupeKey: `sub_renew_failed:o${office.id}:${riyadhDate(new Date(office.subscription_ends_at))}:${attempts}`,
      urgent: true,
      now,
    });
  } catch (err) {
    logger.error(`Auto-renew notification failed: ${err.code || err.name}`);
  }
}

/** Tries one office. Returns 'paid' | 'failed' | 'skipped'. */
async function renewOffice(pool, office, { now, env, siteUrl }) {
  const state = await savedCard.renewState(pool, office.id);
  if (!shouldAttempt({ endsAt: office.subscription_ends_at, state, now })) return 'skipped';
  const [[pending]] = await pool.query("SELECT id FROM orders WHERE office_id = ? AND status = 'pending' LIMIT 1", [office.id]);
  if (pending) return 'skipped';
  const token = await savedCard.tokenFor(pool, office.id);
  if (!token) return 'skipped';

  const fail = async (reason, orderId = null) => {
    const next = afterFailure({ endsAt: office.subscription_ends_at, state, now });
    if (reason === 'plan_unavailable') next.attempts = MAX_ATTEMPTS;
    await savedCard.setRenewState(pool, office.id, next);
    if (orderId) await orders.failOrder(pool, { orderId, reason: 'auto_renew_failed' });
    await createAudit(pool).log(null, office.id, 'billing.auto_renew', 'office', office.id, null, { outcome: 'failed', reason, attempt: next.attempts }, null);
    await notifyFailure(pool, office, { attempts: next.attempts, reason, now });
    return 'failed';
  };

  const current = await subscriptions.currentFor(pool, office.id);
  const plan = current && current.plan_id ? await plans.getPlan(pool, current.plan_id) : null;
  const interval = current && billing.INTERVAL_MONTHS[current.billing_interval] ? current.billing_interval : 'monthly';
  if (!plan || pricing.planPrice(plan, interval) <= 0 || !Number(plan.is_active) || !Number(plan.is_public)) return fail('plan_unavailable');

  const created = await orders.createOrder(pool, {
    officeId: office.id, userId: office.owner_id, planId: plan.id, interval, method: 'moyasar', autoRenew: true, origin: 'auto_renew', now,
  });
  if (!created.ok) return fail(created.error === 'plan_unavailable' ? 'plan_unavailable' : 'order_refused');
  const { order } = created;

  const charge = await moyasar.chargeToken({
    token, amount: order.totalHalalas, currency: order.currency,
    description: `تجديد اشتراك ميعاد - طلب ${order.id}`, orderId: order.id,
    callbackUrl: `${siteUrl}/office/billing/moyasar/callback`, env,
  });
  if (!charge.ok) return fail('declined', order.id);
  if (charge.payment.status !== 'paid') return fail(charge.payment.status === 'failed' ? 'declined' : 'needs_confirmation', order.id);

  // Never trust the reply alone: fetch the payment and settle through the usual path.
  const outcome = await orders.settleMoyasar(pool, { paymentId: charge.payment.id, expectOrderId: order.id, now, env });
  if (outcome.status !== 'paid' && outcome.status !== 'replay') {
    logger.error(`Auto-renew settle did not complete: ${outcome.status}`);
    return 'failed';
  }
  await pool.query('DELETE FROM office_settings WHERE office_id = ? AND setting_key = ?', [office.id, savedCard.STATE_KEY]);
  await createAudit(pool).log(null, office.id, 'billing.auto_renew', 'office', office.id, null, { outcome: 'paid', order: order.id }, null);
  return 'paid';
}

/** The daily job. Returns the number of offices charged or failed. */
async function runDaily({ pool, now = new Date(), env = process.env, officeId = null }) {
  if (!moyasar.config(env).enabled) return 0;
  const siteUrl = String(env.APP_URL || '').replace(/\/+$/, '');
  const [offices] = await pool.query(
    `SELECT o.id, o.name, o.owner_id, o.status, o.subscription_ends_at
       FROM offices o
       JOIN office_settings s ON s.office_id = o.id AND s.setting_key = ? AND s.setting_value = '1'
      WHERE o.status IN ('active','past_due') AND o.subscription_ends_at IS NOT NULL AND o.owner_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM office_settings a WHERE a.office_id = o.id AND a.setting_key = ? AND a.setting_value = '1')
        ${officeId ? 'AND o.id = ?' : ''}
      ORDER BY o.id`,
    officeId ? [savedCard.AUTO_KEY, subscriptions.ADMIN_SUSPENDED_KEY, officeId] : [savedCard.AUTO_KEY, subscriptions.ADMIN_SUSPENDED_KEY],
  );
  let processed = 0;
  for (const office of offices) {
    try {
      const result = await renewOffice(pool, office, { now, env, siteUrl });
      if (result !== 'skipped') processed += 1;
    } catch (err) {
      logger.error(`Auto-renew failed for one office: ${err.code || err.name}`);
    }
  }
  return processed;
}

module.exports = { MAX_ATTEMPTS, shouldAttempt, afterFailure, renewOffice, runDaily };

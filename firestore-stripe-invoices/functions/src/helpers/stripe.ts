import * as admin from 'firebase-admin';
import Stripe from 'stripe';

const db = admin.firestore();
const baseStripe = new Stripe(process.env.STRIPE_API_KEY!, {
  apiVersion: '2022-11-15',
});

/**
 * Load Stripe configuration for a given org and return:
 *   - the base Stripe instance
 *   - the billing config (if any)
 *   - the stripeOptions header (contains stripeAccount when using Connect)
 */
export async function withTenantStripe(orgId: string) {
  // The config document is managed by your app; it may or may not exist.
  const snap = await db.doc(`organizations/${orgId}/billing/config`).get();
  const cfg = (snap.exists ? snap.data() : {}) as {
    stripeMode?: 'standard' | 'connect'
    stripeAccountId?: string
    applicationFeePercent?: number
    currency?: string
  };

  // When using Connect, specify the connected account in the call options.
  const stripeOptions =
    cfg.stripeMode === 'connect' && cfg.stripeAccountId
      ? { stripeAccount: cfg.stripeAccountId }
      : {};

  return { stripe: baseStripe, cfg, stripeOptions };
}

import * as admin from 'firebase-admin';
import Stripe from 'stripe';

const db = admin.firestore();
const baseStripe = new Stripe(process.env.STRIPE_API_KEY as string, {
  apiVersion: '2022-11-15',
});

export interface TenantBillingConfig {
  stripeMode?: 'standard' | 'connect';
  stripeAccountId?: string;
  applicationFeePercent?: number;
  currency?: string;
}

export interface TenantStripeContext {
  stripe: Stripe;
  cfg: TenantBillingConfig;
  stripeOptions: Stripe.RequestOptions;
}

export const withTenantStripe = async (
  orgId: string,
): Promise<TenantStripeContext> => {
  const snap = await db.doc(`organizations/${orgId}/billing/config`).get();
  const cfg = (snap.exists ? snap.data() : {}) as TenantBillingConfig;

  const stripeOptions: Stripe.RequestOptions =
    cfg.stripeMode === 'connect' && cfg.stripeAccountId
      ? { stripeAccount: cfg.stripeAccountId }
      : {};

  return { stripe: baseStripe, cfg, stripeOptions };
};

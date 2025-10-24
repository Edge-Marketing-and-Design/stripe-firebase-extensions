/*
 * Copyright 2020 Stripe, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *    https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import * as admin from 'firebase-admin';
import * as functions from 'firebase-functions/v1';
import Stripe from 'stripe';
import * as logs from './logs';
import config from './config';
import { Timestamp } from 'firebase-admin/firestore';
import { stripe } from './config';
import {
  createCustomerRecord,
  findCustomerDocByStripeId,
  findCustomerDocByUid,
} from './utils';
import { withTenantStripe } from './helpers/stripe';
import { handleCheckoutSessionCreation } from './handlers/checkout-session-creation';
import { handleWebhookEvents as handleWebhookEventsHandler } from './handlers/webhook-events';

admin.initializeApp();
const db = admin.firestore();

const getOrgScopedCollectionPath = (orgId: string, collection: string) =>
  `${config.orgCollectionPath}/${orgId}/${collection}`;

const getOrgScopedDoc = (
  orgId: string,
  collection: string,
  docId: string,
) => db.collection(getOrgScopedCollectionPath(orgId, collection)).doc(docId);

exports.createCustomer = functions.auth
  .user()
  .onCreate(async (user): Promise<void> => {
    if (!config.syncUsersOnCreate) return;
    const { email, uid, phoneNumber } = user;
    const orgId = (user.customClaims as Record<string, unknown>)?.['orgId'];
    if (!orgId || typeof orgId !== 'string') {
      logs.customerCreationError(
        new Error(
          'Missing orgId custom claim for automatic customer sync; skipping Stripe customer creation.',
        ),
        uid,
      );
      return;
    }
    await createCustomerRecord({
      email,
      uid,
      phone: phoneNumber,
      orgId,
    });
  });

/**
 * Create a CheckoutSession or PaymentIntent based on which client is being used.
 */
exports.createCheckoutSession = functions
  .runWith({
    minInstances: config.minCheckoutInstances,
  })
  .firestore.document(
    `/${config.orgCollectionPath}/{orgId}/${config.customersCollectionPath}/{uid}/checkout_sessions/{id}`,
  )
  .onCreate(handleCheckoutSessionCreation);

/**
 * Create a billing portal link
 */
export const createPortalLink = functions.https.onCall(
  async (data, context) => {
    // Checking that the user is authenticated.
    const uid = context.auth?.uid;
    if (!uid) {
      // Throwing an HttpsError so that the client gets the error details.
      throw new functions.https.HttpsError(
        'unauthenticated',
        'The function must be called while authenticated!',
      );
    }
    try {
      const {
        orgId,
        returnUrl: return_url,
        locale = 'auto',
        configuration,
        flow_data,
      } = data;

      if (!orgId || typeof orgId !== 'string') {
        throw new functions.https.HttpsError(
          'invalid-argument',
          'The function must be called with a non-empty orgId string.',
        );
      }

      const { stripe: tenantStripe, stripeOptions } = await withTenantStripe(
        orgId,
      );

      // Get stripe customer id
      let customerRecord = (
        await getOrgScopedDoc(
          orgId,
          config.customersCollectionPath,
          uid,
        ).get()
      ).data();

      if (!customerRecord?.stripeId) {
        // Create Stripe customer on-the-fly
        const { email, phoneNumber } = await admin.auth().getUser(uid);
        // @ts-ignore
        customerRecord = await createCustomerRecord({
          uid,
          email,
          phone: phoneNumber,
          orgId,
        });
      }
      // @ts-ignore
      const customer = customerRecord.stripeId;

      const params: Stripe.BillingPortal.SessionCreateParams = {
        customer,
        return_url,
        locale,
      };
      if (configuration) {
        params.configuration = configuration;
      }
      if (flow_data) {
        // Ignore type-checking because `flow_data` was added to
        // `Stripe.BillingPortal.SessionCreateParams` in
        // stripe@11.2.0 (API version 2022-12-06)
        (params as any).flow_data = flow_data;
      }
      const session = await tenantStripe.billingPortal.sessions.create(
        params,
        stripeOptions,
      );
      logs.createdBillingPortalLink(uid);
      return session;
    } catch (error) {
      logs.billingPortalLinkCreationError(uid, error);
      throw new functions.https.HttpsError('internal', error.message);
    }
  },
);

export const handleWebhookEvents = functions.https.onRequest(
  handleWebhookEventsHandler,
);

const deleteStripeCustomer = async ({
  uid,
  stripeId,
  customerDocRef,
}: {
  uid: string;
  stripeId: string;
  customerDocRef?: FirebaseFirestore.DocumentReference;
}) => {
  try {
    let resolvedCustomerRef: FirebaseFirestore.DocumentReference | null =
      customerDocRef ?? null;
    let resolvedOrgId: string | null =
      customerDocRef?.parent?.parent?.id ?? null;

    if (!resolvedCustomerRef) {
      const byStripe = await findCustomerDocByStripeId(stripeId);
      if (byStripe) {
        resolvedCustomerRef = byStripe.doc.ref;
        resolvedOrgId = byStripe.orgId ?? resolvedOrgId;
      } else {
        const byUid = await findCustomerDocByUid(uid);
        if (byUid) {
          resolvedCustomerRef = byUid.doc.ref;
          resolvedOrgId = byUid.orgId ?? resolvedOrgId;
        }
      }
    }

    if (!resolvedCustomerRef) {
      logs.customerDeletionError(
        new Error(
          `Customer document not found while deleting Stripe customer [${stripeId}].`,
        ),
        uid,
      );
      return;
    }

    const stripeContext = resolvedOrgId
      ? await withTenantStripe(resolvedOrgId)
      : { stripe, stripeOptions: {} as Stripe.RequestOptions };

    // Delete their customer object.
    // Deleting the customer object will immediately cancel all their active subscriptions.
    await stripeContext.stripe.customers.del(stripeId, stripeContext.stripeOptions);
    logs.customerDeleted(stripeId);

    // Mark all their subscriptions as cancelled in Firestore.
    const update = {
      status: 'canceled',
      ended_at: Timestamp.now(),
    };
    // Set all subscription records to canceled.
    const subscriptionsSnap = await resolvedCustomerRef
      .collection('subscriptions')
      .where('status', 'in', ['trialing', 'active'])
      .get();
    subscriptionsSnap.forEach((doc) => {
      doc.ref.set(update, { merge: true });
    });
  } catch (error) {
    logs.customerDeletionError(error, uid);
  }
};

/*
 * The `onUserDeleted` deletes their customer object in Stripe which immediately cancels all their subscriptions.
 */
export const onUserDeleted = functions.auth.user().onDelete(async (user) => {
  if (!config.autoDeleteUsers) return;
  // Get the Stripe customer id.
  const customerLookup = await findCustomerDocByUid(user.uid);
  const customer = customerLookup?.doc.data();
  // If you use the `delete-user-data` extension it could be the case that the customer record is already deleted.
  // In that case, the `onCustomerDataDeleted` function below takes care of deleting the Stripe customer object.
  if (customer) {
    await deleteStripeCustomer({
      uid: user.uid,
      stripeId: customer.stripeId,
      customerDocRef: customerLookup?.doc.ref,
    });
  }
});

/*
 * The `onCustomerDataDeleted` deletes their customer object in Stripe which immediately cancels all their subscriptions.
 */
export const onCustomerDataDeleted = functions.firestore
  .document(
    `/${config.orgCollectionPath}/{orgId}/${config.customersCollectionPath}/{uid}`,
  )
  .onDelete(async (snap, context) => {
    if (!config.autoDeleteUsers) return;
    const { stripeId } = snap.data();
    await deleteStripeCustomer({
      uid: context.params.uid,
      stripeId,
      customerDocRef: snap.ref,
    });
  });

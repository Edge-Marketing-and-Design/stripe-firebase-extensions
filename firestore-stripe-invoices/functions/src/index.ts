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
import * as functions from 'firebase-functions';
import Stripe from 'stripe';
import { InvoicePayload, OrderItem } from './interfaces';
import * as logs from './logs';
import config from './config';
import { relevantInvoiceEvents } from './events';
import { withTenantStripe } from './helpers/stripe';

const baseStripe = new Stripe(config.stripeSecretKey, {
  apiVersion: '2020-03-02',
  // Register extension as a Stripe plugin
  // https://stripe.com/docs/building-plugins#setappinfo
  appInfo: {
    name: 'Firebase Invertase firestore-stripe-invoices',
    version: '0.2.3',
  },
});

admin.initializeApp();

/* Creates a new invoice using Stripe */
const createInvoice = async function ({
  stripeClient,
  stripeOptions,
  customer,
  orderItems,
  daysUntilDue,
  idempotencyKey,
  default_tax_rates = [],
  transfer_data,
  description = '',
}: {
  stripeClient: Stripe;
  stripeOptions: Stripe.RequestOptions;
  customer: Stripe.Customer;
  orderItems: Array<OrderItem>;
  daysUntilDue: number;
  idempotencyKey: string;
  default_tax_rates?: string[];
  transfer_data?: {
    destination: string;
    amount?: number;
  };
  description?: string;
}) {
  try {
    // Create an invoice item for each item in the document
    const itemPromises: Array<Promise<Stripe.InvoiceItem>> = orderItems.map(
      (item, index) => {
        return stripeClient.invoiceItems.create(
          {
            customer: customer.id,
            unit_amount: item.amount,
            currency: item.currency,
            quantity: item.quantity ?? 1,
            description: item.description,
            tax_rates: item.tax_rates ?? [],
          },
          {
            ...stripeOptions,
            idempotencyKey: `invoiceItems-create-${idempotencyKey}-${index}`,
          },
        );
      },
    );

    // Create the individual invoice items for this customer from the items in payload
    await Promise.all(itemPromises);

    const invoiceCreateParams: Stripe.InvoiceCreateParams = {
      customer: customer.id,
      collection_method: 'send_invoice',
      days_until_due: daysUntilDue,
      auto_advance: true,
      default_tax_rates,
      description,
    };
    if (transfer_data) invoiceCreateParams.transfer_data = transfer_data;
    const invoice: Stripe.Invoice = await stripeClient.invoices.create(
      invoiceCreateParams,
      { ...stripeOptions, idempotencyKey: `invoices-create-${idempotencyKey}` },
    );
    logs.invoiceCreated(invoice.id, invoice.livemode);
    return invoice;
  } catch (e) {
    logs.stripeError(e);
    return null;
  }
};

/* Emails an invoice to a customer when a new document is created */
export const sendInvoice = functions.handler.firestore.document.onCreate(
  async (snap, context) => {
    try {
      const payload = snap.data() as InvoicePayload;
      const daysUntilDue = payload.daysUntilDue || config.daysUntilDue;
      const { orgId } = context.params as { orgId?: string };

      if (!orgId) {
        logs.stripeError(new Error('Missing orgId in invoice trigger context.'));
        return;
      }

      const { stripe: tenantStripe, cfg, stripeOptions } =
        await withTenantStripe(orgId);

      if (
        (payload.email && payload.uid) ||
        !(payload.email || payload.uid) ||
        !payload.items.length
      ) {
        logs.incorrectPayload(payload);
        return;
      }

      // Background functions fire "at least once"
      // https://firebase.google.com/docs/functions/locations#background_functions
      //
      // This event ID will be the same for the same Cloud Firestore write
      // Use this as an idempotency key when calling the Stripe API
      const eventId = context.eventId;

      logs.startInvoiceCreate();

      let email: string;

      if (payload.uid) {
        // Look up the Firebase Authentication UserRecord to get the email
        const user = await admin.auth().getUser(payload.uid);
        email = user.email;
      } else {
        // Use the email provided in the payload
        email = payload.email;
      }

      if (!email) {
        logs.noEmailForUser(payload.uid);
        return;
      }

      // Check to see if there's a Stripe customer associated with the email address
      let customers: Stripe.ApiList<Stripe.Customer> =
        await tenantStripe.customers.list({ email }, stripeOptions);
      let customer: Stripe.Customer;

      if (customers.data.length) {
        // Use the existing customer
        customer = customers.data.find(
          (cus) => cus.currency === payload.items[0].currency,
        );
        if (customer) logs.customerRetrieved(customer.id, customer.livemode);
      }
      if (!customer) {
        // Create new Stripe customer with this email
        customer = await tenantStripe.customers.create(
          {
            email,
            metadata: {
              createdBy:
                'Created by the Firebase Extension: Send Invoices using Stripe', // optional metadata, adds a note
            },
          },
          { ...stripeOptions, idempotencyKey: `customers-create-${eventId}` },
        );

        logs.customerCreated(customer.id, customer.livemode);
      }

      let transfer_data = payload.transfer_data;
      if (cfg.stripeMode === 'connect' && cfg.stripeAccountId) {
        const feePct = cfg.applicationFeePercent ?? 0;
        const invoiceTotal = payload.items.reduce((sum, item) => {
          const quantity = item.quantity ?? 1;
          return sum + item.amount * quantity;
        }, 0);
        const feeAmount = Math.round(invoiceTotal * (feePct / 100));
        transfer_data = {
          destination: cfg.stripeAccountId,
          ...(feeAmount > 0 ? { amount: feeAmount } : {}),
        };
      }

      const invoice: Stripe.Invoice = await createInvoice({
        stripeClient: tenantStripe,
        stripeOptions,
        customer,
        orderItems: payload.items,
        daysUntilDue,
        idempotencyKey: eventId,
        default_tax_rates: payload.default_tax_rates,
        transfer_data,
        description: payload.description,
      });

      if (invoice) {
        // Email the invoice to the customer
        const finalizedInvoice: Stripe.Invoice =
          await tenantStripe.invoices.sendInvoice(
            invoice.id,
            {
              ...stripeOptions,
              idempotencyKey: `invoices-sendInvoice-${eventId}`,
            },
          );
        if (finalizedInvoice.status === 'open') {
          // Successfully emailed the invoice
          logs.invoiceSent(
            finalizedInvoice.id,
            email,
            finalizedInvoice.hosted_invoice_url,
          );
        } else {
          logs.invoiceCreatedError(finalizedInvoice);
        }

        // Write the Stripe Invoice ID back to the document in Cloud Firestore
        // so that we can find it in the webhook.
        await snap.ref.update({
          stripeInvoiceId: finalizedInvoice.id,
          stripeInvoiceUrl: finalizedInvoice.hosted_invoice_url,
          stripeInvoiceRecord: `https://dashboard.stripe.com${
            invoice.livemode ? '' : '/test'
          }/invoices/${finalizedInvoice.id}`,
        });
      } else {
        logs.invoiceCreatedError();
      }
    } catch (e) {
      logs.stripeError(e);
    }
    return;
  },
);

/* A Stripe webhook that updates each invoice's status in Cloud Firestore */
export const updateInvoice = functions.handler.https.onRequest(
  async (req: functions.https.Request, resp) => {
    let event: Stripe.Event;

    // Instead of getting the `Stripe.Event`
    // object directly from `req.body`,
    // use the Stripe webhooks API to make sure
    // this webhook call came from a trusted source
    try {
      event = baseStripe.webhooks.constructEvent(
        req.rawBody,
        req.headers['stripe-signature'],
        config.stripeWebhookSecret,
      );
    } catch (err) {
      logs.badSignature(err);
      resp.status(401).send('Webhook Error: Invalid Secret');
      return;
    }

    let invoice: Stripe.Invoice;
    let eventType: string;

    try {
      invoice = event.data.object as Stripe.Invoice;
      eventType = event.type;
    } catch (err) {
      logs.malformedEvent(event);
      resp.status(400).send(`Webhook Error: ${err.message}`);
      return;
    }

    if (!relevantInvoiceEvents.has(eventType)) {
      logs.ignoreEvent(eventType);

      // Return a response to Stripe to acknowledge receipt of the event
      resp.json({ received: true });
      return;
    }

    logs.startInvoiceUpdate(eventType);

    const invoicesInFirestore = await admin
      .firestore()
      .collectionGroup(config.invoicesCollectionPath)
      .where('stripeInvoiceId', '==', invoice.id)
      .get();

    if (invoicesInFirestore.size !== 1) {
      logs.unexpectedInvoiceAmount(invoicesInFirestore.size, invoice.id);

      resp.status(500).send(`Invoice not found.`);
      return;
    }

    // Keep a special status for `payment_failed`
    // because otherwise the invoice would still be marked `open`
    const invoiceStatus =
      eventType === 'invoice.payment_failed'
        ? 'payment_failed'
        : invoice.status;

    const doc = invoicesInFirestore.docs[0];
    const subscriptionDocRef = doc.ref.parent.parent;
    const customerDocRef = subscriptionDocRef?.parent?.parent;
    const orgDocRef = customerDocRef?.parent?.parent;
    const orgId = orgDocRef?.id ?? null;
    const customerId = customerDocRef?.id ?? null;

    if (orgId && customerId) {
      functions.logger.debug(
        `Routing invoice update for org [${orgId}] and customer [${customerId}]`,
      );
    }

    await doc.ref.update({
      stripeInvoiceStatus: invoiceStatus,
      lastStripeEvent: eventType,
    });

    logs.statusUpdateComplete(invoice.id, invoiceStatus, eventType);

    // Return a response to Stripe to acknowledge receipt of the event
    resp.json({ received: true });
  },
);

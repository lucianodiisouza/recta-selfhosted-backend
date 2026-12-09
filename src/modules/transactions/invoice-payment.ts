import { Prisma } from '../../generated/prisma/client.js';

/**
 * Card id of an invoice payment, from its `invoice_pay:<cardId>:<year>-<month>` marker in
 * attachmentUrl; null for any other transaction.
 */
export function invoicePaymentCardId(attachmentUrl: string | null | undefined): string | null {
  const match = attachmentUrl?.match(/^invoice_pay:([^:]+):\d{4}-\d+$/);
  return match ? match[1] : null;
}

const INVOICE_PAYMENT_MARKER = 'invoice_pay:';

/**
 * The attachmentUrl a generic create/update may store. The invoice payment marker is server-owned
 * (payCreditCardInvoice writes it, and undo trusts it to move card and source balances), so a
 * client can neither forge one nor rewrite an existing one. Returns undefined when the field must
 * be left untouched; that is silent instead of a 400 because the web app echoes the stored value
 * back on edit.
 */
export function clientAttachmentUrl(
  requested: string | null | undefined,
  stored?: string | null
): string | null | undefined {
  if (requested === undefined) return undefined;
  if (stored?.startsWith(INVOICE_PAYMENT_MARKER)) return undefined;
  if (requested?.startsWith(INVOICE_PAYMENT_MARKER)) return undefined;
  return requested;
}

/**
 * Reports count card spending when the purchase is made, in its own category (fdbk #170). An
 * invoice payment only moves money from a bank account to the card, so it is never income or
 * expense in a report: counting it too would count the purchases twice.
 */
export function isInvoicePayment(attachmentUrl: string | null | undefined): boolean {
  return attachmentUrl?.startsWith(INVOICE_PAYMENT_MARKER) ?? false;
}

/** Prisma filter: rows that are not invoice payments (NULL-safe: plain NOT drops NULL rows). */
export const notInvoicePayment = {
  OR: [{ attachmentUrl: null }, { NOT: { attachmentUrl: { startsWith: INVOICE_PAYMENT_MARKER } } }],
} satisfies Prisma.TransactionWhereInput;

/** SQL condition on a transactions row (alias optional): not an invoice payment. */
export function notInvoicePaymentSql(alias?: string): Prisma.Sql {
  const column = Prisma.raw(alias ? `${alias}."attachment_url"` : '"attachment_url"');
  return Prisma.sql`(${column} IS NULL OR ${column} NOT LIKE ${`${INVOICE_PAYMENT_MARKER}%`})`;
}

import { keccak256, toHex, type Address, type Hex } from "viem";

/**
 * Invoices live in contracts/src/InvoiceRegistry.sol. An invoice's id IS the Checkout
 * orderId, so paying an invoice is just paying that order — standard (approve + pay)
 * or gasless (EIP-3009 + relayer). The registry stores the amount and description on
 * chain; settlement is decided by comparing Checkout.paymentOf(id).amount to the
 * invoice amount, never by isPaid alone.
 */

/** Mirrors InvoiceRegistry.Settlement (Unknown, Unpaid, PaidInFull, Underpaid, Overpaid). */
export type Settlement = 0 | 1 | 2 | 3 | 4;

export const SETTLEMENT_LABEL: Record<Settlement, string> = {
  0: "Unknown",
  1: "Unpaid",
  2: "Paid in full",
  3: "Underpaid",
  4: "Overpaid",
};

/** Pill tone for the settlement label: only "Paid in full" is good. */
export const SETTLEMENT_TONE: Record<Settlement, "good" | "warn"> = {
  0: "warn",
  1: "warn",
  2: "good",
  3: "warn",
  4: "warn",
};

export interface Invoice {
  payee: Address;
  amount: bigint;
  description: string;
  dueDate: bigint;
  creator: Address;
  createdAt: bigint;
}

/** The registry caps descriptions at 280 bytes, because every byte costs gas. */
export const MAX_DESCRIPTION_CHARS = 280;

/** Unguessable ids: anyone who learns an id early could pay 1 unit and block the real payment. */
export function newInvoiceId(): Hex {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return keccak256(toHex(bytes));
}

/** Short, human-friendly label for a bytes32 invoice id. */
export function invoiceLabel(invoiceId: Hex): string {
  return `#${invoiceId.slice(2, 6).toUpperCase()}-${invoiceId.slice(-4).toUpperCase()}`;
}

export function formatDueDate(dueDate: bigint): string {
  if (dueDate === 0n) return "No due date";
  return new Date(Number(dueDate) * 1000).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/** An invoice with this settlement can still be paid. Underpaid/overpaid can't: the order id is already recorded. */
export function canPay(settlement: Settlement | undefined): boolean {
  return settlement === 1;
}

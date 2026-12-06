"use client";

import { checkoutAbi, invoiceRegistryAbi } from "@aevum-kit/aevum";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { parseUnits, type Hex } from "viem";
import { useAccount, useConfig, useReadContract } from "wagmi";
import { waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { useToken } from "@/components/useToken";
import { MAX_DESCRIPTION_CHARS, newInvoiceId } from "@/lib/invoices";
import { useNetwork } from "@/lib/network";
import { explain } from "@/lib/errors";
import { short } from "@/lib/order";

type Phase = "idle" | "working" | "error";

export default function NewInvoicePage() {
  const router = useRouter();
  const { net } = useNetwork();
  const appChain = net.chain;
  const checkoutAddress = net.checkout;
  const registryAddress = net.invoiceRegistry;
  const config = useConfig();
  const { address, isConnected, chainId } = useAccount();
  const onChain = isConnected && chainId === appChain.id;
  const token = useToken();

  const [amount, setAmount] = useState("");
  const [description, setDescription] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);

  // The invoice payee must be the Checkout merchant: that is who the money goes to.
  const merchant = useReadContract({
    address: checkoutAddress,
    abi: checkoutAbi,
    functionName: "merchant",
    chainId: appChain.id,
    query: { enabled: Boolean(checkoutAddress) },
  });

  const descBytes = new TextEncoder().encode(description).length;
  const amountError = (() => {
    if (!amount.trim()) return null;
    try {
      if (parseUnits(amount.trim(), token.decimals) === 0n) return "The amount must be more than zero.";
    } catch {
      return "Enter a number, for example 25.50.";
    }
    return null;
  })();
  const descError = descBytes > MAX_DESCRIPTION_CHARS ? `Descriptions are capped at ${MAX_DESCRIPTION_CHARS} bytes on chain (${descBytes} now).` : null;
  const canSubmit =
    onChain &&
    Boolean(registryAddress) &&
    Boolean(merchant.data) &&
    !amountError &&
    !descError &&
    amount.trim() !== "" &&
    phase !== "working";

  async function onCreate(e: FormEvent) {
    e.preventDefault();
    if (!canSubmit || !registryAddress || !merchant.data) return;
    setError(null);
    setPhase("working");
    try {
      const id: Hex = newInvoiceId();
      const value = parseUnits(amount.trim(), token.decimals);
      const due = dueDate ? BigInt(Math.floor(new Date(`${dueDate}T00:00:00`).getTime() / 1000)) : 0n;
      const hash = await writeContract(config, {
        address: registryAddress,
        abi: invoiceRegistryAbi,
        functionName: "createInvoice",
        args: [id, merchant.data, value, description.trim(), due],
        chainId: appChain.id,
      });
      const receipt = await waitForTransactionReceipt(config, { hash, chainId: appChain.id });
      if (receipt.status !== "success") throw new Error("The transaction reverted on chain. Nothing was created.");
      router.push(`/invoices/${id}`);
    } catch (err) {
      setError(explain(err));
      setPhase("error");
    }
  }

  return (
    <main className="shell" style={{ maxWidth: 760 }}>
      <div className="page-head">
        <div>
          <p className="eyebrow">Invoice Payments · InvoiceRegistry.sol</p>
          <h1>New invoice</h1>
          <p className="lede">
            A payment request for {token.symbol}. The invoice id is its Checkout order id, so anyone can pay it — standard or
            gasless — and the chain decides whether it is settled.
          </p>
        </div>
      </div>

      {!registryAddress ? (
        <div className="card empty">
          No InvoiceRegistry configured for {net.label}. Set{" "}
          <code>NEXT_PUBLIC_INVOICE_REGISTRY_{net.key.toUpperCase()}</code> in <code>web/.env.local</code>.
        </div>
      ) : (
        <section className="card stack">
          <form onSubmit={onCreate} className="stack">
            <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 14, fontWeight: 600 }}>
              <span>Amount ({token.symbol})</span>
              <input
                type="text"
                inputMode="decimal"
                className="field"
                placeholder="25.00"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                disabled={phase === "working"}
              />
              {amountError && <span style={{ color: "var(--bad)", fontSize: 13, fontWeight: 400 }}>{amountError}</span>}
            </label>

            <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 14, fontWeight: 600 }}>
              <span>Description</span>
              <input
                type="text"
                className="field"
                placeholder="Website redesign, milestone 1"
                value={description}
                maxLength={400}
                onChange={(e) => setDescription(e.target.value)}
                disabled={phase === "working"}
              />
              <span className="fine">
                {descBytes}/{MAX_DESCRIPTION_CHARS} bytes on chain.
              </span>
              {descError && <span style={{ color: "var(--bad)", fontSize: 13, fontWeight: 400 }}>{descError}</span>}
            </label>

            <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 14, fontWeight: 600 }}>
              <span>Due date (optional)</span>
              <input type="date" className="field" value={dueDate} onChange={(e) => setDueDate(e.target.value)} disabled={phase === "working"} />
            </label>

            <dl className="kv" style={{ fontSize: 13 }}>
              <dt>Payee</dt>
              <dd>{merchant.data ? short(merchant.data) : "—"}</dd>
              <dt>Token</dt>
              <dd>
                {token.symbol} · {token.decimals} decimals
              </dd>
            </dl>
            <p className="fine">
              The payee is the Checkout merchant — that is who the money goes to. An invoice promising payment to anyone else
              could never be fulfilled, so the registry refuses it.
            </p>

            {error && (
              <div className="notice bad" role="alert">
                <strong>Couldn&apos;t create the invoice</strong>
                <span>{error}</span>
              </div>
            )}

            <button type="submit" className="btn big block" disabled={!canSubmit}>
              {!isConnected
                ? "Connect a wallet to create"
                : !onChain
                  ? "Switch network to create"
                  : !checkoutAddress
                    ? "Deploy Checkout first"
                    : phase === "working"
                      ? "Creating… check your wallet"
                      : "Create invoice"}
            </button>
          </form>
        </section>
      )}
    </main>
  );
}

"use client";

import { authorizationWindow, checkoutAbi, checkoutTypedData, erc20Abi, invoiceRegistryAbi, txUrl } from "@aevum-kit/aevum";
import Link from "next/link";
import { useParams } from "next/navigation";
import { formatUnits, isHex, type Hash, type Hex } from "viem";
import { useAccount, useConfig, useReadContract } from "wagmi";
import { readContract, signTypedData, simulateContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { CheckIcon } from "@/components/Icons";
import { useToken } from "@/components/useToken";
import { formatDueDate, invoiceLabel, SETTLEMENT_LABEL, SETTLEMENT_TONE, type Settlement } from "@/lib/invoices";
import { useNetwork } from "@/lib/network";
import { explain } from "@/lib/errors";
import { short } from "@/lib/order";

type Mode = "gasless" | "standard";
type Phase = "idle" | "working" | "done" | "error";

const ZERO = "0x0000000000000000000000000000000000000000";

const STEPS: Record<Mode, { title: string; who: string }[]> = {
  gasless: [
    { title: "Sign payment authorization", who: "EIP-3009 · your wallet signs, no gas" },
    { title: "Relayer submits transaction", who: "payWithAuthorization · the relayer pays gas" },
    { title: "Confirmed on Aevum", who: "The Paid event is your receipt" },
  ],
  standard: [
    { title: "Approve tUSD8", who: "approve(Checkout, exact amount) · you pay gas" },
    { title: "Pay invoice", who: "Checkout.pay(invoiceId, amount) · you pay gas" },
    { title: "Confirmed on Aevum", who: "The Paid event is your receipt" },
  ],
};

export default function InvoiceDetailPage() {
  const params = useParams<{ invoiceId: string }>();
  const invoiceId = params.invoiceId;
  const validId = isHex(invoiceId) && invoiceId.length === 66;
  const { net } = useNetwork();
  const appChain = net.chain;
  const checkoutAddress = net.checkout;
  const registryAddress = net.invoiceRegistry;
  const hasExplorer = net.hasExplorer;
  const config = useConfig();
  const { address, isConnected, chainId } = useAccount();
  const onChain = isConnected && chainId === appChain.id;
  const token = useToken();

  const invoice = useReadContract({
    address: registryAddress,
    abi: invoiceRegistryAbi,
    functionName: "invoiceOf",
    args: validId ? [invoiceId as Hex] : undefined,
    chainId: appChain.id,
    query: { enabled: validId && Boolean(registryAddress) },
  });
  const settlement = useReadContract({
    address: registryAddress,
    abi: invoiceRegistryAbi,
    functionName: "settlementOf",
    args: validId ? [invoiceId as Hex] : undefined,
    chainId: appChain.id,
    query: { enabled: validId && Boolean(registryAddress) },
  });
  const payment = useReadContract({
    address: checkoutAddress,
    abi: checkoutAbi,
    functionName: "paymentOf",
    args: validId ? [invoiceId as Hex] : undefined,
    chainId: appChain.id,
    query: { enabled: validId && Boolean(checkoutAddress) },
  });

  const inv = invoice.data;
  const isInvoice = Boolean(inv && inv.payee !== ZERO);
  const state = (settlement.data as Settlement | undefined) ?? 0;
  const amount = inv?.amount ?? 0n;
  const paid = payment.data && payment.data.payer !== ZERO;

  const [mode, setMode] = useState<Mode>("gasless");
  const [step, setStep] = useState(0);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<Hash | null>(null);
  const [block, setBlock] = useState<bigint | null>(null);

  const relay = useQuery({
    queryKey: ["relay-status", appChain.id],
    queryFn: async () => (await fetch(`/api/relay?chainId=${appChain.id}`)).json() as Promise<{ enabled: boolean; relayer: string | null }>,
  });
  const gaslessAvailable = relay.data?.enabled ?? false;
  useEffect(() => {
    if (relay.data) setMode(relay.data.enabled ? "gasless" : "standard");
  }, [relay.data]);

  const balance = useReadContract({
    address: token.address,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    chainId: appChain.id,
    query: { enabled: onChain && Boolean(token.address) },
  });
  const enoughBalance = balance.data === undefined || balance.data >= amount;
  const busy = phase === "working";
  const payable = isInvoice && state === 1;

  function reset(nextMode = mode) {
    setMode(nextMode);
    setStep(0);
    setPhase("idle");
    setError(null);
    setTxHash(null);
    setBlock(null);
  }

  /** Re-read settlement right before spending gas: an invoice paid since this page loaded can't be paid again. */
  async function assertPayable() {
    if (!registryAddress) return;
    const s = await readContract(config, { address: registryAddress, abi: invoiceRegistryAbi, functionName: "settlementOf", args: [invoiceId as Hex], chainId: appChain.id });
    if (s !== 1) throw new Error("This invoice is no longer unpaid. Refresh the page to see its status.");
  }

  async function payGasless() {
    if (!address || !checkoutAddress || !token.address) return;
    await assertPayable();
    const nonce = await readContract(config, { address: checkoutAddress, abi: checkoutAbi, functionName: "authorizationNonce", args: [invoiceId as Hex], chainId: appChain.id });
    const { validAfter, validBefore } = authorizationWindow(600);
    const signature = await signTypedData(config, {
      account: address,
      ...checkoutTypedData(appChain.id, token.address, { from: address, to: checkoutAddress, value: amount, validAfter, validBefore, nonce }),
    });
    setStep(1);
    const res = await fetch("/api/relay", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chainId: appChain.id,
        orderId: invoiceId,
        from: address,
        amount: amount.toString(),
        validAfter: validAfter.toString(),
        validBefore: validBefore.toString(),
        signature,
      }),
    });
    const data = (await res.json()) as { hash?: Hash; error?: string };
    if (!res.ok || !data.hash) throw new Error(data.error ?? "The relayer didn't accept the payment.");
    setTxHash(data.hash);
    setStep(2);
    return data.hash;
  }

  async function payStandard() {
    if (!address || !checkoutAddress || !token.address) return;
    await assertPayable();
    const allowance = await readContract(config, { address: token.address, abi: erc20Abi, functionName: "allowance", args: [address, checkoutAddress], chainId: appChain.id });
    if (allowance < amount) {
      const approveHash = await writeContract(config, { address: token.address, abi: erc20Abi, functionName: "approve", args: [checkoutAddress, amount], chainId: appChain.id });
      await waitForTransactionReceipt(config, { hash: approveHash, chainId: appChain.id });
    }
    setStep(1);
    const { request } = await simulateContract(config, { account: address, address: checkoutAddress, abi: checkoutAbi, functionName: "pay", args: [invoiceId as Hex, amount], chainId: appChain.id });
    const hash = await writeContract(config, request);
    setTxHash(hash);
    setStep(2);
    return hash;
  }

  async function onPay() {
    if (phase === "done") {
      reset();
      return;
    }
    setError(null);
    setPhase("working");
    setStep(0);
    try {
      const hash = mode === "gasless" ? await payGasless() : await payStandard();
      if (!hash) throw new Error("Connect your wallet first.");
      const receipt = await waitForTransactionReceipt(config, { hash, chainId: appChain.id });
      if (receipt.status !== "success") throw new Error("The transaction reverted on chain. Nothing was charged.");
      setBlock(receipt.blockNumber);
      setStep(3);
      setPhase("done");
      balance.refetch();
      invoice.refetch();
      settlement.refetch();
      payment.refetch();
    } catch (e) {
      setError(explain(e));
      setPhase("error");
    }
  }

  const amountStr = inv ? formatUnits(amount, token.decimals) : "—";
  const cta = (() => {
    if (!isConnected) return "Connect a wallet to pay";
    if (!onChain) return "Switch network to pay";
    if (!checkoutAddress || !registryAddress) return "Deploy the contracts first";
    if (!payable) return "This invoice can't be paid";
    if (phase === "done") return "Pay another invoice";
    if (phase === "error") return mode === "gasless" ? "Sign again" : "Try again";
    if (busy) return ["Check your wallet…", mode === "gasless" ? "Waiting for relayer…" : "Check your wallet…", "Confirming…"][step] ?? "Working…";
    return mode === "gasless" ? `Sign & pay ${amountStr} ${token.symbol}` : `Approve & pay ${amountStr} ${token.symbol}`;
  })();
  const ctaDisabled = !onChain || !checkoutAddress || !registryAddress || !payable || busy || (!enoughBalance && phase !== "done");

  if (!validId) {
    return (
      <main className="shell">
        <h1>Invoice not found</h1>
        <p className="lede">That invoice id isn&apos;t valid. Invoice ids are 32-byte hex values (0x + 64 characters).</p>
      </main>
    );
  }

  return (
    <main className="shell">
      <div className="page-head">
        <div>
          <p className="eyebrow">Invoice · read from {appChain.name}</p>
          <h1>Invoice {invoiceLabel(invoiceId as Hex)}</h1>
        </div>
        {isInvoice && (
          <span className={`status-pill ${SETTLEMENT_TONE[state]}`} style={{ alignSelf: "center" }}>
            {SETTLEMENT_LABEL[state]}
          </span>
        )}
      </div>

      {!registryAddress ? (
        <div className="card empty">
          No InvoiceRegistry configured for {net.label}. Set{" "}
          <code>NEXT_PUBLIC_INVOICE_REGISTRY_{net.key.toUpperCase()}</code> in <code>web/.env.local</code>.
        </div>
      ) : invoice.isLoading ? (
        <p className="empty">Reading the invoice…</p>
      ) : !isInvoice ? (
        <div className="card empty">
          No invoice with this id on {appChain.name}. It may live on another network — check the network switcher.
        </div>
      ) : (
        inv && (
          <div className="row">
            <section className="card stack" aria-label="Invoice" style={{ flex: "1 1 340px" }}>
              <div className="check-top" style={{ alignItems: "baseline" }}>
                <h2>Invoice</h2>
                <span className="mono" style={{ color: "var(--text-muted)" }}>{invoiceLabel(invoiceId as Hex)}</span>
              </div>
              <p style={{ fontSize: 15, margin: 0 }}>{inv.description || "No description."}</p>
              <div className="receipt-amount">
                {amountStr} <small style={{ fontSize: "0.4em", color: "var(--text-muted)" }}>{token.symbol}</small>
              </div>
              <dl className="kv" style={{ fontSize: 13 }}>
                <dt>Payee</dt>
                <dd>{short(inv.payee)}</dd>
                <dt>Created by</dt>
                <dd>{short(inv.creator)}</dd>
                <dt>Created</dt>
                <dd>{new Date(Number(inv.createdAt) * 1000).toLocaleString()}</dd>
                <dt>Due</dt>
                <dd>{formatDueDate(inv.dueDate)}</dd>
                <dt>Invoice id</dt>
                <dd>{invoiceId}</dd>
              </dl>
              {paid && payment.data && (
                <dl className="kv" style={{ fontSize: 13 }}>
                  <dt>Paid by</dt>
                  <dd>{short(payment.data.payer)}</dd>
                  <dt>Paid amount</dt>
                  <dd>
                    {formatUnits(payment.data.amount, token.decimals)} {token.symbol}
                  </dd>
                  <dt>Paid at</dt>
                  <dd>{new Date(Number(payment.data.paidAt) * 1000).toLocaleString()}</dd>
                </dl>
              )}
              {state === 3 && (
                <div className="notice warn" role="status">
                  <strong>Underpaid — and stuck.</strong>
                  <span>
                    Someone paid {payment.data ? formatUnits(payment.data.amount, token.decimals) : "?"} {token.symbol} instead of{" "}
                    {amountStr}. The order id is already recorded, so it can&apos;t be paid again; the merchant has to refund or
                    re-issue the invoice. This is why the app never treats &quot;paid&quot; alone as settled.
                  </span>
                </div>
              )}
              {state === 4 && (
                <div className="notice warn" role="status">
                  <strong>Overpaid.</strong>
                  <span>
                    {payment.data ? formatUnits(payment.data.amount, token.decimals) : "?"} {token.symbol} arrived for a {amountStr}{" "}
                    {token.symbol} invoice. The extra stays with the merchant unless they refund it.
                  </span>
                </div>
              )}
            </section>

            <section className="card stack" aria-label="Payment" style={{ flex: "1.3 1 420px" }}>
              <div className="modes" role="radiogroup" aria-label="Payment mode">
                {(
                  [
                    { id: "gasless", title: "Gasless", tag: "EIP-3009", desc: gaslessAvailable ? "Sign once. A relayer submits it. You need no tQDAY." : "Off: set RELAYER_PRIVATE_KEY in web/.env.local to enable." },
                    { id: "standard", title: "Standard", tag: "approve + pay", desc: "Two wallet transactions. You pay gas in tQDAY." },
                  ] as const
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    role="radio"
                    className="mode"
                    aria-checked={mode === m.id}
                    disabled={busy || !payable || (m.id === "gasless" && !gaslessAvailable)}
                    onClick={() => reset(m.id)}
                  >
                    <span className="mode-top">
                      {m.title}
                      <span className="tag">{m.tag}</span>
                    </span>
                    <span className="mode-desc">{m.desc}</span>
                  </button>
                ))}
              </div>

              <ol className="steps">
                {STEPS[mode].map((s, i) => {
                  const done = step > i;
                  const active = busy && step === i;
                  return (
                    <li key={s.title} className={`step ${done ? "done" : active ? "active" : ""}`}>
                      <div className="step-dot">{done ? <CheckIcon /> : i + 1}</div>
                      <div className="step-body">
                        <div className="step-top">
                          <span className="step-title">{s.title}</span>
                          <span className="step-state">{done ? "Done" : active ? "In progress…" : "Waiting"}</span>
                        </div>
                        <p className="step-who">{s.who}</p>
                      </div>
                    </li>
                  );
                })}
              </ol>

              {!enoughBalance && payable && phase !== "done" && (
                <div className="notice warn" role="status">
                  <strong>Not enough {token.symbol}</strong>
                  <span>
                    This invoice needs {amountStr} {token.symbol}. See the <Link href="/">Setup</Link> page for how to get test tokens.
                  </span>
                </div>
              )}

              {error && (
                <div className="notice bad" role="alert">
                  <strong>Payment didn&apos;t go through</strong>
                  <span>{error}</span>
                </div>
              )}

              {phase === "done" && txHash && (
                <div className="notice good" role="status">
                  <div className="row-between">
                    <strong>
                      Paid {amountStr} {token.symbol}
                      {block !== null ? ` · confirmed in block ${block.toLocaleString("en-US")}` : ""}
                    </strong>
                    <span style={{ display: "flex", gap: 16 }}>
                      {hasExplorer && (
                        <a href={txUrl(txHash)} target="_blank" rel="noreferrer">
                          Explorer
                        </a>
                      )}
                      <Link href={`/receipts/${invoiceId}?tx=${txHash}&chain=${appChain.id}`}>View receipt</Link>
                    </span>
                  </div>
                </div>
              )}

              <button type="button" className="btn big block" disabled={ctaDisabled} onClick={onPay}>
                {cta}
              </button>
              <p className="fine">
                {mode === "gasless"
                  ? "The signature is valid for 10 minutes, for this exact amount, and only for this invoice."
                  : "The approval is for the exact invoice amount, never unlimited."}
              </p>
              <p className="fine">
                Settlement is decided by the chain: this invoice counts as paid only when the paid amount equals {amountStr}{" "}
                {token.symbol}. A dust payment of 0.000001 would still show up — as Underpaid, never as settled.
              </p>
            </section>
          </div>
        )
      )}
    </main>
  );
}

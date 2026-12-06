"use client";

import { getLogsChunked, invoiceRegistryAbi } from "@aevum-kit/aevum";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { formatUnits, getAbiItem, type Hex, type PublicClient } from "viem";
import { usePublicClient, useReadContracts } from "wagmi";
import { useToken } from "@/components/useToken";
import { formatDueDate, invoiceLabel, SETTLEMENT_LABEL, SETTLEMENT_TONE, type Invoice, type Settlement } from "@/lib/invoices";
import { useNetwork } from "@/lib/network";
import { short } from "@/lib/order";

const WINDOWS = [
  { blocks: 1_000n, label: "Last 1k blocks" },
  { blocks: 5_000n, label: "Last 5k blocks" },
  { blocks: 20_000n, label: "Last 20k blocks" },
];

export default function InvoicesPage() {
  const { net } = useNetwork();
  const appChain = net.chain;
  const registryAddress = net.invoiceRegistry;
  const deployBlock = net.deployBlock;
  const client = usePublicClient({ chainId: appChain.id }) as PublicClient | undefined;
  const token = useToken();
  const [windowSize, setWindowSize] = useState(5_000n);
  const [progress, setProgress] = useState(0);

  const logs = useQuery({
    queryKey: ["invoice-logs", appChain.id, registryAddress, windowSize.toString()],
    enabled: Boolean(client && registryAddress),
    queryFn: async () => {
      const head = await client!.getBlockNumber();
      let from = head > windowSize ? head - windowSize + 1n : 0n;
      if (deployBlock !== undefined && deployBlock > from) from = deployBlock;
      setProgress(0);
      const result = await getLogsChunked(client!, {
        address: registryAddress!,
        event: getAbiItem({ abi: invoiceRegistryAbi, name: "InvoiceCreated" }),
        fromBlock: from,
        toBlock: head,
        onProgress: (done, total) => setProgress(total ? Number((done * 100n) / total) : 100),
      });
      return { from, head, items: [...result].reverse() };
    },
  });

  const ids = logs.data?.items.map((l) => l.args.invoiceId).filter((id): id is Hex => Boolean(id)) ?? [];
  // Two reads per invoice, batched: the invoice itself and its settlement state.
  const details = useReadContracts({
    contracts: ids.flatMap((id) => [
      { address: registryAddress!, abi: invoiceRegistryAbi, functionName: "invoiceOf", args: [id], chainId: appChain.id },
      { address: registryAddress!, abi: invoiceRegistryAbi, functionName: "settlementOf", args: [id], chainId: appChain.id },
    ]),
    query: { enabled: Boolean(registryAddress) && ids.length > 0 },
  });

  const rows = ids.map((id, i) => {
    // useReadContracts with a dynamic list can't infer the tuple shape, so cast it.
    const inv = details.data?.[i * 2]?.result as unknown as Invoice | undefined;
    const settlement = (details.data?.[i * 2 + 1]?.result as Settlement | undefined) ?? 0;
    return { id, inv, settlement };
  });
  const paidCount = rows.filter((r) => r.settlement === 2).length;

  return (
    <main className="shell">
      <div className="page-head">
        <div>
          <p className="eyebrow">Invoice Payments · InvoiceRegistry.sol</p>
          <h1>Invoices</h1>
          <p className="lede">
            Payment requests on top of Checkout. An invoice&apos;s id is its Checkout order id, so paying one is just paying
            that order — standard or gasless. Settlement is decided on chain by comparing the paid amount to the invoice amount.
          </p>
        </div>
        <div className="score" aria-live="polite">
          <span className="score-num">{rows.length}</span>
          <span className="fine">
            invoices · {paidCount} paid in full
          </span>
        </div>
      </div>

      {!registryAddress ? (
        <div className="card empty">
          No InvoiceRegistry configured for {net.label}. Set{" "}
          <code>NEXT_PUBLIC_INVOICE_REGISTRY_{net.key.toUpperCase()}</code> in <code>web/.env.local</code>.
        </div>
      ) : (
        <section className="card flush">
          <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", padding: "16px 20px", borderBottom: "1px solid var(--line)" }}>
            {WINDOWS.map((w) => (
              <button
                key={w.label}
                type="button"
                className={`btn small ${windowSize === w.blocks ? "" : "secondary"}`}
                aria-pressed={windowSize === w.blocks}
                onClick={() => setWindowSize(w.blocks)}
              >
                {w.label}
              </button>
            ))}
            <Link href="/invoices/new" className="btn small" style={{ marginLeft: "auto" }}>
              New invoice
            </Link>
          </div>

          {logs.isFetching && (
            <div style={{ padding: "16px 20px" }} aria-live="polite">
              <div className="progress" role="progressbar" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
                <span style={{ width: `${progress}%` }} />
              </div>
              <p className="fine" style={{ marginTop: 8 }}>
                Scanning {windowSize.toLocaleString("en-US")} blocks, 1,000 at a time… {progress}%
              </p>
            </div>
          )}

          {logs.error && <p className="empty">Couldn&apos;t read events: {(logs.error as Error).message}</p>}

          {logs.data && rows.length === 0 && !logs.isFetching && (
            <p className="empty">
              No invoices in blocks {logs.data.from.toString()}–{logs.data.head.toString()}.{" "}
              <Link href="/invoices/new">Create the first one</Link>.
            </p>
          )}

          {rows.length > 0 && (
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th>Invoice</th>
                    <th>Description</th>
                    <th className="right">Amount</th>
                    <th>Due</th>
                    <th>Status</th>
                    <th>Links</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id}>
                      <td className="mono">{invoiceLabel(r.id)}</td>
                      <td>{r.inv ? r.inv.description || "—" : "…"}</td>
                      <td className="right num">
                        {r.inv ? `${formatUnits(r.inv.amount, token.decimals)} ${token.symbol}` : "…"}
                      </td>
                      <td>{r.inv ? formatDueDate(r.inv.dueDate) : "…"}</td>
                      <td>
                        <span className={`status-pill ${SETTLEMENT_TONE[r.settlement]}`}>{SETTLEMENT_LABEL[r.settlement]}</span>
                      </td>
                      <td>
                        <Link href={`/invoices/${r.id}`}>Open</Link>
                        {r.inv && <span style={{ color: "var(--text-muted)", marginLeft: 8 }}>{short(r.inv.payee)}</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </main>
  );
}

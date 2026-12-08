# Invoice Payments on Aevum

Payment requests in stablecoin for freelancers and small merchants, built on **QDay Aevum testnet** (chain `44005`).

A merchant creates an invoice — amount, description, due date — and anyone can pay it, standard or gasless. The chain decides whether the invoice is settled: paid in full, underpaid, overpaid, or still unpaid. There is no "mark as paid" button anywhere, because a button can lie. The contract compares what actually arrived against what was asked.

> **Judging counts activity on Aevum.** Contracts, payments and transfers must happen on Aevum testnet. Settling only on another chain (for example x402 on Base) doesn't count.

---

## The problem

Freelancers and small merchants ask for payment in chat, in a DM, in a PDF — and then chase it. The payer sends something, the merchant checks their wallet, the amount is wrong, the conversation starts over. Stablecoin payments fix the transfer but not the bookkeeping: a payment of 0.000001 tUSD8 looks identical to a payment of 25 tUSD8 if you only check "was anything paid".

This app keeps one fact on chain per invoice — the amount — and derives settlement from it.

## How it works

```
createInvoice(id, payee, amount, description, dueDate)   → InvoiceRegistry
        │  id is the Checkout orderId
        ▼
pay(id, amount)  or  payWithAuthorization(...)            → Checkout (tUSD8 → merchant)
        │  Paid(id, payer, amount)
        ▼
settlementOf(id)  →  Unknown | Unpaid | PaidInFull | Underpaid | Overpaid
```

- **Invoices are Checkout orders.** An invoice's id *is* its Checkout `orderId`, so paying an invoice is just paying that order — no new money path, no new token approval. The registry only stores the ask; the money moves through the existing `Checkout`.
- **Settlement is a comparison, not a flag.** `settlementOf` reads `Checkout.paymentOf(id).amount` and compares it to the invoice amount. Exact → Paid in full. Less → Underpaid. More → Overpaid. Nothing → Unpaid.
- **Two ways to pay.** Standard: `approve` then `pay` (two wallet transactions, you pay gas). Gasless: sign an EIP-3009 authorization in your wallet, a relayer submits it and pays the gas. The signature is bound to the exact amount and this exact invoice, and is valid for 10 minutes.
- **Receipts come from the `Paid` event.** The receipt page shows order id, payer, amount, transaction hash, block — and, for invoices, the description, payee and due date. It also re-checks the amount before calling anything settled.

### The security note that shaped the design

`Checkout.isPaid` does **not** check the amount. Calling `pay(orderId, 1)` marks an order paid for 0.000001 tUSD8. So nothing in this app trusts `isPaid` alone:

- The registry never uses it. `settlementOf` compares amounts.
- The receipt page shows "Underpaid" instead of "Paid" when the amount is short.
- The relayer only submits payments for exactly the invoice amount (it reads the registry before submitting), so it can't be tricked into relaying dust payments.
- Invoice ids are random 32-byte values (`keccak256` of 32 random bytes). Anyone who learns an id early could pay 1 unit and block the real payment forever — the order id can only be paid once — so ids are unguessable and are only shared with the payer.
- The registry only accepts invoices whose payee is the Checkout merchant. An invoice promising payment to anyone else could never be fulfilled, so it is refused at creation.
- The pay page re-reads settlement right before spending gas: an invoice paid since the page loaded can't be paid again.

## Workflows

**Merchant — create and share**
1. `/invoices/new` — amount, description, optional due date. The payee is the Checkout merchant (read-only).
2. Share the invoice link. The payer sees the amount, description and due date, and pays standard or gasless.
3. `/invoices` lists every invoice with its settlement status, read from `InvoiceCreated` events.

**Payer — pay an invoice**
1. Open the invoice link. The page shows the amount and what "settled" means.
2. Gasless: sign once, the relayer submits it. Standard: approve the exact amount, then pay.
3. The receipt page confirms the payment and its amount against the invoice.

**Underpaid / overpaid**
- An underpaid invoice can't be topped up — the order id is already recorded — so the page says so plainly, shows what was actually paid, and the merchant refunds or re-issues.
- An overpaid invoice keeps the extra with the merchant unless they refund it.

## Project layout

```
contracts/
  src/Checkout.sol            pay-per-order contract (approve→pay, EIP-3009 gasless)
  src/InvoiceRegistry.sol     invoices + settlement (the new code)
  src/mocks/MockUSD8.sol      local test token (anvil only)
  test/InvoiceRegistry.t.sol  14 tests: creation rules, all 5 settlement states, gasless
  script/Deploy.s.sol         deploys Checkout + InvoiceRegistry, prints both addresses
packages/aevum/               @aevum-kit/aevum: chain config, ABIs, EIP-3009 helpers
web/                          Next.js 16 app
  src/app/invoices/           list · new · [invoiceId] (detail + pay)
  src/app/receipts/[orderId]/ receipt from the Paid event, invoice-aware
  src/app/api/relay/          gasless relayer (reads the registry for the expected amount)
  src/lib/invoices.ts         settlement labels, id generation, due-date formatting
examples/                     TypeScript examples from the starter kit (unchanged)
```

## Tech

- Solidity 0.8.30, Foundry 1.5.1, `evm_version = shanghai` (Aevum rejects Cancun's `MCOPY`).
- Next.js 16.4.3, React 19.2, wagmi + viem.
- tUSD8: 6 decimals, EIP-2612 permit + EIP-3009 `transferWithAuthorization`.
- Aevum quirks, all inherited from the kit: `eth_getLogs` accepts at most 1,000 blocks per call (the app chunks), no WebSocket RPC (poll over HTTPS), legacy (type 0) transactions.

## Setup

```bash
git clone <this repo>
cd invoice-payments-aevum
make install          # foundry submodules + pnpm workspace install
```

Foundry is expected on `PATH` (`forge`, `cast`, `anvil`). The verified versions used for this build: Foundry 1.5.1, pnpm 10.8.1, Node 24.

### Local demo (no funds needed)

```bash
anvil --hardfork shanghai            # terminal 1: local chain 31337, MockUSD8
make deploy-local                    # terminal 2: prints Checkout + InvoiceRegistry addresses
cp web/.env.example web/.env.local   # fill in NEXT_PUBLIC_NETWORKS=local and the two
                                     # NEXT_PUBLIC_*_LOCAL addresses from the deploy output
cd web && pnpm dev                   # http://localhost:3000
```

For gasless payments locally, add the anvil account 0 key to `web/.env.local` (it is public and local-only — never use a real key):
```
RELAYER_PRIVATE_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
```

### Testnet

```bash
make deploy-aevum                    # needs a funded keystore; see below
```

The web app then needs `NEXT_PUBLIC_CHECKOUT_AEVUM` and `NEXT_PUBLIC_INVOICE_REGISTRY_AEVUM` set to the deployed addresses.

## Demo steps (verified on anvil, 6 Dec 2026)

1. `make deploy-local` — deploys MockUSD8, Checkout, InvoiceRegistry.
2. Create invoice "Website redesign, milestone 1" for 25.00 tUSD8 → `settlementOf` returns **Unpaid**.
3. Buyer approves 25.00 and pays exactly 25.00 → **Paid in full**; merchant balance +25.00.
4. Second invoice, same amount, pay 0.000001 → **Underpaid** (this is the `isPaid` trap: the order shows as paid, the invoice does not).
5. Third invoice, pay 26.00 → **Overpaid**.
6. Fourth invoice, sign an EIP-3009 authorization and POST it to `/api/relay` → relayer submits it → **Paid in full**, no gas from the buyer. A relay request for the wrong amount is refused with "The amount doesn't match this order's price."
7. Open `/invoices` — all four invoices with their settlement pills. Open one — detail, payment record, receipt link.

## Verification (local, 6 Dec 2026)

| Check | Result |
| --- | --- |
| `forge build` + Shanghai check | passes, 6 bytecode blobs Shanghai-safe |
| `forge test` (excl. fork) | **25/25 pass** — 14 InvoiceRegistry + 11 Checkout |
| `pnpm -r typecheck` | passes (web + examples) |
| `pnpm build` (web) | passes; routes `/`, `/invoices`, `/invoices/new`, `/invoices/[invoiceId]`, `/receipts/[orderId]`, `/api/relay` |
| Anvil E2E (cast) | create → Unpaid → exact pay → PaidInFull; dust → Underpaid; overpay → Overpaid; gasless via relay → PaidInFull; wrong-amount relay request refused |
| Web pages (dev server, curl) | `/`, `/invoices`, `/invoices/new`, `/invoices/<id>` all return 200 |

Not verified from this environment: the browser click-through (no browser here — the pages render, the data loads client-side from the chain), and anything on the real testnet (the Aevum RPC is unreachable from this machine; fork tests time out on it — environment issue, not code).

## Testnet deployment

> **Status: deployed 8 Dec 2026.** Faucet claimed via Discord (`/faucet 0xE0a779D6c764db468A405fC93f10CBE2914242b7` — 1 tQDAY + 5 tUSD8), then `make deploy-aevum ACCOUNT=aevum-deployer`. Both contracts verified on-chain (bytecode present at both addresses).

- **Checkout:** `0x790500904239d15dbaFfF7f68A6D9Dbb09B23D44` — tx `0xb96db79d2a68dd74c12e06980240401cd5838447334f8282c09148181ac50abc`
- **InvoiceRegistry:** `0x0C28e555F5e89A991C3F59B8D93FB1e4081F0D22` — tx `0xd95628babec925c30f26c5b5b1f74e1cf2b5b11a0bc065fde439508b7e7c5517`
- **tUSD8:** `0x456569838f1d43009A91ebA4263147Afd7233483` (6 decimals)
- **Deployer / merchant:** `0xE0a779D6c764db468A405fC93f10CBE2914242b7` (test-only keystore `aevum-deployer`)
- **Chain:** Aevum testnet `44005`, RPC `https://rpc-test.qday.info`. Deploy cost 0.001492038 tQDAY at 1 gwei.
- **Commit deployed:** `10b5b8f01516ed36b3167749f76f687f3b41c317`
- **Explorer verification:** contract verification on the Aevum explorer is currently broken, so the address + exact commit in this README is the workaround (same as the starter kit's guidance).

### Still needed before DoraHacks submit

1. Push this repo to GitHub (public) — from Riki's PC, this VM cannot push to GitHub.
2. Deploy the web app (Vercel or similar) with `NEXT_PUBLIC_CHECKOUT_AEVUM=0x790500904239d15dbaFfF7f68A6D9Dbb09B23D44` and `NEXT_PUBLIC_INVOICE_REGISTRY_AEVUM=0x0C28e555F5e89A991C3F59B8D93FB1e4081F0D22`.
3. Submit the repo + live demo links on DoraHacks before **Fri 11 Dec 2026 15:00 WIB**.

## Findings

- **The `isPaid` trap is the whole design.** A one-line "is it paid" check is wrong by 0.000001 tUSD8. Every settlement decision in this app is an amount comparison, and the UI explains the underpaid case instead of hiding it.
- **An invoice id is a bearer capability.** Whoever knows it can pay it — including paying 1 unit to block it. Random ids and "share only with the payer" is the mitigation; a future version could add a payer allowlist at creation.
- **The relayer is a price oracle for its own submissions.** Reading the registry for the expected amount (instead of trusting the client's amount) is what stops dust-payment griefing against the relayer.
- **Next.js 16 in this repo is not the Next.js in training data.** The web app's `AGENTS.md` says so, and the docs in `node_modules/next/dist/docs/` are the reference. New pages here use `useParams` (no Suspense boundary needed) and avoid `useSearchParams` in new routes.
- **Fork tests can't run from this machine.** `rpc-test.qday.info` times out (VM egress). Everything else — unit tests, typecheck, build, anvil E2E — is verified locally.

## Credit

Based on the **Aevum Starter Kit** (MIT, PQA Labs / QDay) — `contracts/Checkout.sol`, the web app shell, and the TypeScript examples are the kit's work, kept under its MIT license. The invoice layer (`InvoiceRegistry.sol`, the `/invoices` pages, the relay's registry lookup, the receipt's invoice view) is new, written for the Aevum Builder Challenge #1.

## License

MIT. See `LICENSE`.

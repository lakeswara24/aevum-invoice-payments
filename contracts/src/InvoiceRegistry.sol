// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Checkout} from "./Checkout.sol";

/// @title InvoiceRegistry
/// @notice Payment requests on top of Checkout. A merchant creates an invoice whose id IS the
///         Checkout orderId, so paying the invoice is just paying that order — standard
///         (approve + pay) or gasless (EIP-3009 + relayer). The money always goes to the
///         Checkout's merchant, which is why an invoice's payee must be that merchant:
///         an invoice promising payment to anyone else could never be fulfilled.
///
///         Settlement is verified on-chain: an invoice is only "paid in full" when
///         Checkout.paymentOf(id).amount equals the invoice amount. Never trust isPaid
///         alone — pay(id, 1) would mark any order paid for 0.000001 tUSD8, and the
///         real buyer's transaction would then revert with AlreadyPaid.
contract InvoiceRegistry {
    struct Invoice {
        address payee;
        uint256 amount;
        string description;
        uint64 dueDate;
        address creator;
        uint64 createdAt;
    }

    /// @notice Settlement of an invoice, read from Checkout.paymentOf.
    ///         Unknown = no such invoice; the rest compare the paid amount to the invoice amount.
    enum Settlement {
        Unknown,
        Unpaid,
        PaidInFull,
        Underpaid,
        Overpaid
    }

    Checkout public immutable checkout;

    /// @notice Descriptions are kept short on purpose: they live on chain, so every byte costs gas.
    uint256 public constant MAX_DESCRIPTION_BYTES = 280;

    mapping(bytes32 invoiceId => Invoice) private _invoices;

    event InvoiceCreated(
        bytes32 indexed invoiceId, address indexed payee, address indexed creator, uint256 amount, uint64 dueDate
    );

    error ZeroAmount();
    error ZeroAddress();
    error PayeeNotMerchant(address payee, address merchant);
    error AlreadyExists(bytes32 invoiceId);
    error DescriptionTooLong(uint256 length);

    constructor(Checkout checkout_) {
        if (address(checkout_) == address(0)) revert ZeroAddress();
        checkout = checkout_;
    }

    /// @notice Create an invoice. The id must be unguessable (the app uses 32 random bytes):
    ///         anyone who learns an id early could pay 1 unit and block the real payment.
    function createInvoice(bytes32 invoiceId, address payee, uint256 amount, string calldata description, uint64 dueDate)
        external
    {
        if (amount == 0) revert ZeroAmount();
        if (payee == address(0)) revert ZeroAddress();
        if (payee != checkout.merchant()) revert PayeeNotMerchant(payee, checkout.merchant());
        if (_invoices[invoiceId].payee != address(0)) revert AlreadyExists(invoiceId);
        if (bytes(description).length > MAX_DESCRIPTION_BYTES) {
            revert DescriptionTooLong(bytes(description).length);
        }
        _invoices[invoiceId] = Invoice({
            payee: payee,
            amount: amount,
            description: description,
            dueDate: dueDate,
            creator: msg.sender,
            createdAt: uint64(block.timestamp)
        });
        emit InvoiceCreated(invoiceId, payee, msg.sender, amount, dueDate);
    }

    function invoiceOf(bytes32 invoiceId) external view returns (Invoice memory) {
        return _invoices[invoiceId];
    }

    function exists(bytes32 invoiceId) external view returns (bool) {
        return _invoices[invoiceId].payee != address(0);
    }

    /// @notice The settlement state of an invoice, decided by the chain alone.
    function settlementOf(bytes32 invoiceId) external view returns (Settlement) {
        Invoice memory inv = _invoices[invoiceId];
        if (inv.payee == address(0)) return Settlement.Unknown;
        Checkout.Payment memory p = checkout.paymentOf(invoiceId);
        if (p.payer == address(0)) return Settlement.Unpaid;
        if (p.amount == inv.amount) return Settlement.PaidInFull;
        if (p.amount < inv.amount) return Settlement.Underpaid;
        return Settlement.Overpaid;
    }
}

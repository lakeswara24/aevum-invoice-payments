// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Checkout} from "../src/Checkout.sol";
import {InvoiceRegistry} from "../src/InvoiceRegistry.sol";
import {MockUSD8} from "../src/mocks/MockUSD8.sol";
import {Signing} from "./Signing.sol";

contract InvoiceRegistryTest is Test {
    MockUSD8 token;
    Checkout checkout;
    InvoiceRegistry registry;
    address merchant = makeAddr("merchant");
    address buyer;
    uint256 buyerKey;
    address relayer = makeAddr("relayer");

    bytes32 constant INVOICE = keccak256("invoice-1");
    uint256 constant PRICE = 25e6; // 25 tUSD8

    function setUp() public {
        (buyer, buyerKey) = makeAddrAndKey("buyer");
        token = new MockUSD8();
        checkout = new Checkout(IERC20(address(token)), merchant);
        registry = new InvoiceRegistry(checkout);
        token.mint(buyer, 100e6);
    }

    function _create() internal {
        registry.createInvoice(INVOICE, merchant, PRICE, "Website redesign, milestone 1", 0);
    }

    function _sign(bytes32 invoiceId, uint256 value, uint256 validBefore)
        internal
        view
        returns (uint8 v, bytes32 r, bytes32 s)
    {
        Signing.Auth memory a = Signing.Auth({
            from: buyer,
            to: address(checkout),
            value: value,
            validAfter: 0,
            validBefore: validBefore,
            nonce: checkout.authorizationNonce(invoiceId)
        });
        return Signing.signReceive(vm, buyerKey, token.DOMAIN_SEPARATOR(), a);
    }

    function _payStandard(bytes32 invoiceId, uint256 amount) internal {
        vm.startPrank(buyer);
        token.approve(address(checkout), amount);
        checkout.pay(invoiceId, amount);
        vm.stopPrank();
    }

    // ---------- create ----------

    function test_createInvoice_storesFieldsAndEmits() public {
        uint64 due = uint64(block.timestamp + 7 days);
        vm.expectEmit(true, true, true, true, address(registry));
        emit InvoiceRegistry.InvoiceCreated(INVOICE, merchant, address(this), PRICE, due);
        registry.createInvoice(INVOICE, merchant, PRICE, "Website redesign, milestone 1", due);

        InvoiceRegistry.Invoice memory inv = registry.invoiceOf(INVOICE);
        assertEq(inv.payee, merchant);
        assertEq(inv.amount, PRICE);
        assertEq(inv.description, "Website redesign, milestone 1");
        assertEq(inv.dueDate, due);
        assertEq(inv.creator, address(this));
        assertEq(inv.createdAt, block.timestamp);
        assertTrue(registry.exists(INVOICE));
    }

    function test_createInvoice_revertsOnDuplicate() public {
        _create();
        vm.expectRevert(abi.encodeWithSelector(InvoiceRegistry.AlreadyExists.selector, INVOICE));
        registry.createInvoice(INVOICE, merchant, PRICE, "again", 0);
    }

    function test_createInvoice_revertsOnZeroAmount() public {
        vm.expectRevert(InvoiceRegistry.ZeroAmount.selector);
        registry.createInvoice(INVOICE, merchant, 0, "free?", 0);
    }

    function test_createInvoice_revertsOnZeroPayee() public {
        vm.expectRevert(InvoiceRegistry.ZeroAddress.selector);
        registry.createInvoice(INVOICE, address(0), PRICE, "nobody", 0);
    }

    function test_createInvoice_revertsWhenPayeeIsNotMerchant() public {
        address stranger = makeAddr("stranger");
        vm.expectRevert(
            abi.encodeWithSelector(InvoiceRegistry.PayeeNotMerchant.selector, stranger, merchant)
        );
        registry.createInvoice(INVOICE, stranger, PRICE, "not the merchant", 0);
    }

    function test_createInvoice_revertsOnLongDescription() public {
        string memory tooLong = new string(281);
        vm.expectRevert(
            abi.encodeWithSelector(InvoiceRegistry.DescriptionTooLong.selector, 281)
        );
        registry.createInvoice(INVOICE, merchant, PRICE, tooLong, 0);
    }

    function test_constructor_rejectsZeroCheckout() public {
        vm.expectRevert(InvoiceRegistry.ZeroAddress.selector);
        new InvoiceRegistry(Checkout(address(0)));
    }

    // ---------- settlement ----------

    function test_settlement_unknownForMissingInvoice() public {
        assertEq(uint8(registry.settlementOf(keccak256("nope"))), uint8(InvoiceRegistry.Settlement.Unknown));
    }

    function test_settlement_unpaidBeforePayment() public {
        _create();
        assertEq(uint8(registry.settlementOf(INVOICE)), uint8(InvoiceRegistry.Settlement.Unpaid));
    }

    function test_settlement_paidInFull() public {
        _create();
        _payStandard(INVOICE, PRICE);
        assertEq(uint8(registry.settlementOf(INVOICE)), uint8(InvoiceRegistry.Settlement.PaidInFull));
        assertEq(token.balanceOf(merchant), PRICE);
    }

    function test_settlement_underpaidOnDustPayment() public {
        // The classic trap: pay(id, 1) marks the order paid for 0.000001 tUSD8.
        // The registry must NOT call that settled.
        _create();
        _payStandard(INVOICE, 1);
        assertEq(uint8(registry.settlementOf(INVOICE)), uint8(InvoiceRegistry.Settlement.Underpaid));
        assertTrue(checkout.isPaid(INVOICE)); // Checkout alone would say "paid"
    }

    function test_settlement_overpaid() public {
        _create();
        _payStandard(INVOICE, PRICE + 1e6);
        assertEq(uint8(registry.settlementOf(INVOICE)), uint8(InvoiceRegistry.Settlement.Overpaid));
    }

    function test_settlement_gaslessPaidInFull() public {
        _create();
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _sign(INVOICE, PRICE, deadline);

        vm.prank(relayer); // the buyer never sends a transaction
        checkout.payWithAuthorization(INVOICE, buyer, PRICE, 0, deadline, v, r, s);

        assertEq(uint8(registry.settlementOf(INVOICE)), uint8(InvoiceRegistry.Settlement.PaidInFull));
        assertEq(checkout.paymentOf(INVOICE).payer, buyer);
    }

    function testFuzz_settlement(uint256 amount) public {
        amount = bound(amount, 1, 100e6);
        _create();
        _payStandard(INVOICE, amount);
        uint8 expected = amount == PRICE
            ? uint8(InvoiceRegistry.Settlement.PaidInFull)
            : amount < PRICE ? uint8(InvoiceRegistry.Settlement.Underpaid) : uint8(InvoiceRegistry.Settlement.Overpaid);
        assertEq(uint8(registry.settlementOf(INVOICE)), expected);
    }
}

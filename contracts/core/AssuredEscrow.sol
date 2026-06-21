// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IERC3009 {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

interface IReputationTierLens {
    enum Tier {
        UNKNOWN,
        STANDARD,
        TRUSTED
    }

    function getTier(uint256 agentId) external view returns (Tier);
}

interface IIdentityRegistry {
    function getAgentWallet(
        uint256 agentId
    ) external view returns (address);
}

interface IValidationRegistry {
    function isValidationComplete(
        bytes32 requestHash
    ) external view returns (bool);

    function getValidationStatus(
        bytes32 requestHash
    )
        external
        view
        returns (
            address validatorAddress,
            uint256 agentId,
            uint8 response,
            bytes32 responseHash,
            string memory tag,
            uint256 lastUpdate
        );
}

/// @notice Atomically receives an ERC-3009 payment and records escrow metadata.
contract AssuredEscrow is ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum Status {
        NONE,
        PENDING,
        RELEASED,
        REFUNDED,
        DISPUTED
    }

    struct Payment {
        address payer;
        uint96 amount;
        uint256 providerAgentId;
        address providerWallet;
        bytes32 requestHash;
        uint40 deadline;
        uint40 disputeWindow;
        Status status;
    }

    uint40 public constant UNKNOWN_DISPUTE_WINDOW = 1 hours;
    uint40 public constant STANDARD_DISPUTE_WINDOW = 10 minutes;
    uint8 public constant VALIDATION_PASS_SCORE = 100;

    IERC20 public immutable usdc;
    IIdentityRegistry public immutable identity;
    IValidationRegistry public immutable validation;
    IReputationTierLens public immutable tierLens;
    address public immutable feeReceiver;
    uint16 public immutable feeBps;

    mapping(bytes32 paymentId => Payment payment) public payments;

    event Deposited(
        bytes32 indexed paymentId,
        address indexed payer,
        uint256 indexed providerAgentId,
        uint256 amount,
        bytes32 requestHash,
        uint40 deadline
    );
    event Released(bytes32 indexed paymentId, uint256 payout, uint256 fee);
    event Refunded(bytes32 indexed paymentId, uint256 amount);

    error InvalidStatus();
    error InvalidAddress();
    error InvalidAmount();
    error InvalidPaymentId();
    error InvalidRequestHash();
    error InvalidAuthorizationNonce();
    error AgentWalletNotSet();
    error DeadlineNotFuture();
    error AmountTooLarge();
    error FeeTooHigh();
    error NoValidation();
    error ValidationFailed();
    error ValidationAgentMismatch();
    error DisputeWindowActive();
    error DeadlineNotReached();
    error PassingValidationExists();

    constructor(
        IERC20 usdc_,
        IIdentityRegistry identity_,
        IValidationRegistry validation_,
        IReputationTierLens tierLens_,
        address feeReceiver_,
        uint16 feeBps_
    ) {
        if (feeBps_ > 500) revert FeeTooHigh();
        if (
            address(usdc_) == address(0) ||
            address(identity_) == address(0) ||
            address(validation_) == address(0) ||
            address(tierLens_) == address(0) ||
            feeReceiver_ == address(0)
        ) revert InvalidAddress();

        usdc = usdc_;
        identity = identity_;
        validation = validation_;
        tierLens = tierLens_;
        feeReceiver = feeReceiver_;
        feeBps = feeBps_;
    }

    function settleAndRecord(
        address from,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s,
        bytes32 paymentId,
        uint256 providerAgentId,
        bytes32 requestHash,
        uint40 deadline
    ) external nonReentrant {
        if (payments[paymentId].status != Status.NONE) revert InvalidStatus();
        if (value == 0) revert InvalidAmount();
        if (paymentId == bytes32(0)) revert InvalidPaymentId();
        if (requestHash == bytes32(0)) revert InvalidRequestHash();
        if (deadline <= block.timestamp) revert DeadlineNotFuture();
        if (value > type(uint96).max) revert AmountTooLarge();
        if (
            nonce !=
            keccak256(
                abi.encode(
                    paymentId,
                    providerAgentId,
                    requestHash,
                    deadline
                )
            )
        ) revert InvalidAuthorizationNonce();

        address providerWallet = identity.getAgentWallet(providerAgentId);
        if (providerWallet == address(0)) revert AgentWalletNotSet();

        IReputationTierLens.Tier tier = tierLens.getTier(providerAgentId);
        uint40 disputeWindow = tier == IReputationTierLens.Tier.TRUSTED
            ? 0
            : tier == IReputationTierLens.Tier.STANDARD
                ? STANDARD_DISPUTE_WINDOW
                : UNKNOWN_DISPUTE_WINDOW;

        IERC3009(address(usdc)).receiveWithAuthorization(
            from,
            address(this),
            value,
            validAfter,
            validBefore,
            nonce,
            v,
            r,
            s
        );

        payments[paymentId] = Payment({
            payer: from,
            amount: uint96(value),
            providerAgentId: providerAgentId,
            providerWallet: providerWallet,
            requestHash: requestHash,
            deadline: deadline,
            disputeWindow: disputeWindow,
            status: Status.PENDING
        });

        emit Deposited(
            paymentId,
            from,
            providerAgentId,
            value,
            requestHash,
            deadline
        );
    }

    function release(bytes32 paymentId) external nonReentrant {
        Payment storage payment = payments[paymentId];
        if (payment.status != Status.PENDING) revert InvalidStatus();
        if (!validation.isValidationComplete(payment.requestHash)) {
            revert NoValidation();
        }

        (
            ,
            uint256 validatedAgentId,
            uint8 response,
            ,
            ,
            uint256 validationTimestamp
        ) = validation.getValidationStatus(payment.requestHash);

        if (validatedAgentId != payment.providerAgentId) {
            revert ValidationAgentMismatch();
        }
        if (response != VALIDATION_PASS_SCORE) revert ValidationFailed();

        uint256 releaseTime = validationTimestamp + payment.disputeWindow;
        if (block.timestamp < releaseTime) revert DisputeWindowActive();

        uint256 amount = payment.amount;
        uint256 fee = (amount * feeBps) / 10_000;
        uint256 payout = amount - fee;

        payment.status = Status.RELEASED;
        if (fee != 0) usdc.safeTransfer(feeReceiver, fee);
        usdc.safeTransfer(payment.providerWallet, payout);

        emit Released(paymentId, payout, fee);
    }

    function claimRefund(bytes32 paymentId) external nonReentrant {
        Payment storage payment = payments[paymentId];
        if (payment.status != Status.PENDING) revert InvalidStatus();
        if (block.timestamp <= payment.deadline) revert DeadlineNotReached();

        if (validation.isValidationComplete(payment.requestHash)) {
            (
                ,
                uint256 validatedAgentId,
                uint8 response,
                ,
                ,
            ) = validation.getValidationStatus(payment.requestHash);

            if (
                validatedAgentId == payment.providerAgentId &&
                response == VALIDATION_PASS_SCORE
            ) {
                revert PassingValidationExists();
            }
        }

        uint256 amount = payment.amount;
        payment.status = Status.REFUNDED;
        usdc.safeTransfer(payment.payer, amount);

        emit Refunded(paymentId, amount);
    }
}

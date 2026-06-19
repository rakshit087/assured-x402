// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IReputationRegistry {
    function getClients(
        uint256 agentId
    ) external view returns (address[] memory);

    function getSummary(
        uint256 agentId,
        address[] calldata clientAddresses,
        string calldata tag1,
        string calldata tag2
    )
        external
        view
        returns (
            uint64 count,
            int128 summaryValue,
            uint8 summaryValueDecimals
        );
}

/// @notice Converts ERC-8004 "starred" feedback into escrow policy tiers.
contract ReputationTierLens {
    enum Tier {
        UNKNOWN,
        STANDARD,
        TRUSTED
    }

    string public constant SCORE_TAG = "starred";
    uint64 public constant STANDARD_MIN_FEEDBACK = 3;
    uint64 public constant TRUSTED_MIN_FEEDBACK = 10;
    uint256 public constant STANDARD_MIN_SCORE = 65 * 1e18;
    uint256 public constant TRUSTED_MIN_SCORE = 85 * 1e18;

    IReputationRegistry public immutable reputation;

    constructor(IReputationRegistry reputation_) {
        reputation = reputation_;
    }

    function getTier(uint256 agentId) external view returns (Tier) {
        address[] memory clients = reputation.getClients(agentId);
        if (clients.length == 0) return Tier.UNKNOWN;

        (
            uint64 count,
            int128 summaryValue,
            uint8 summaryValueDecimals
        ) = reputation.getSummary(agentId, clients, SCORE_TAG, "");

        if (count == 0 || summaryValue <= 0 || summaryValueDecimals > 18) {
            return Tier.UNKNOWN;
        }

        uint256 normalizedScore = uint256(uint128(summaryValue)) *
            (10 ** (18 - summaryValueDecimals));

        if (
            count >= TRUSTED_MIN_FEEDBACK &&
            normalizedScore >= TRUSTED_MIN_SCORE
        ) {
            return Tier.TRUSTED;
        }

        if (
            count >= STANDARD_MIN_FEEDBACK &&
            normalizedScore >= STANDARD_MIN_SCORE
        ) {
            return Tier.STANDARD;
        }

        return Tier.UNKNOWN;
    }
}

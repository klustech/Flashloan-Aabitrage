// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IFlashLoanRecipient {
    function receiveFlashLoan(
        address[] calldata tokens,
        uint256[] calldata amounts,
        uint256[] calldata feeAmounts,
        bytes calldata userData
    ) external;
}

/// @title MockBalancerVault
/// @notice Balancer V2 Vault flash-loan stand-in. Like the Vault it lends any
/// token it holds, charges the fee percentage (1e18 = 100%) rounded up, checks
/// repayment by its own balance after the callback, and holds one reentrancy
/// lock shared by flash loans and swaps. It is its own fees collector.
contract MockBalancerVault {
    uint256 public flashLoanFeePercentage;
    bool public tamperUserData;
    bool private locked;

    event FlashLoan(address indexed recipient, address indexed token, uint256 amount, uint256 feeAmount);

    modifier nonReentrant() {
        require(!locked, "BAL#400");
        locked = true;
        _;
        locked = false;
    }

    function setFlashLoanFeePercentage(uint256 pct) external {
        flashLoanFeePercentage = pct;
    }

    /// @notice Test hook: pass the recipient different userData than requested.
    function setTamperUserData(bool tamper) external {
        tamperUserData = tamper;
    }

    function getProtocolFeesCollector() external view returns (address) {
        return address(this);
    }

    function getFlashLoanFeePercentage() external view returns (uint256) {
        return flashLoanFeePercentage;
    }

    function flashLoan(
        address recipient,
        address[] memory tokens,
        uint256[] memory amounts,
        bytes memory userData
    ) external nonReentrant {
        uint256[] memory fees = new uint256[](tokens.length);
        uint256[] memory before = new uint256[](tokens.length);
        for (uint256 i = 0; i < tokens.length; i++) {
            before[i] = IERC20(tokens[i]).balanceOf(address(this));
            require(before[i] >= amounts[i], "BAL#528");
            uint256 product = amounts[i] * flashLoanFeePercentage;
            fees[i] = product == 0 ? 0 : ((product - 1) / 1e18) + 1;
            require(IERC20(tokens[i]).transfer(recipient, amounts[i]), "send failed");
        }
        if (tamperUserData) userData = abi.encodePacked(userData, uint8(1));
        IFlashLoanRecipient(recipient).receiveFlashLoan(tokens, amounts, fees, userData);
        for (uint256 i = 0; i < tokens.length; i++) {
            require(IERC20(tokens[i]).balanceOf(address(this)) >= before[i] + fees[i], "BAL#602");
            emit FlashLoan(recipient, tokens[i], amounts[i], fees[i]);
        }
    }

    /// @notice Stand-in for Vault.swap: it only exercises the shared lock.
    function swap(bytes calldata) external nonReentrant returns (uint256) {
        return 0;
    }
}

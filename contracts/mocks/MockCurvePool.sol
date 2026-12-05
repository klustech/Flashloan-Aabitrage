// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Curve StableSwap stand-in with a fixed rate per coin pair. Newer
/// Curve pools return the output amount from `exchange`.
contract MockCurvePool {
    address[] public coins;
    mapping(int128 => mapping(int128 => uint256)) public rateBps;

    constructor(address[] memory _coins) {
        coins = _coins;
    }

    function setRate(int128 i, int128 j, uint256 bps) external {
        rateBps[i][j] = bps;
    }

    function balances(uint256 i) external view returns (uint256) {
        return IERC20(coins[i]).balanceOf(address(this));
    }

    function get_dy(int128 i, int128 j, uint256 dx) public view returns (uint256) {
        return (dx * rateBps[i][j]) / 10000;
    }

    function _exchange(int128 i, int128 j, uint256 dx, uint256 min_dy) internal returns (uint256 dy) {
        dy = get_dy(i, j, dx);
        require(dy >= min_dy, "Exchange resulted in fewer coins than expected");
        IERC20(coins[uint256(uint128(i))]).transferFrom(msg.sender, address(this), dx);
        IERC20(coins[uint256(uint128(j))]).transfer(msg.sender, dy);
    }

    function exchange(int128 i, int128 j, uint256 dx, uint256 min_dy) external virtual returns (uint256) {
        return _exchange(i, j, dx, min_dy);
    }
}

/// @notice Like the original DAI/USDC/USDT 3pool (Vyper 0.2.4): `exchange`
/// returns nothing.
contract MockCurveLegacyPool {
    MockCurvePool private immutable pricing;
    address[] public coins;

    constructor(address[] memory _coins) {
        coins = _coins;
        pricing = new MockCurvePool(_coins);
    }

    function setRate(int128 i, int128 j, uint256 bps) external {
        pricing.setRate(i, j, bps);
    }

    function get_dy(int128 i, int128 j, uint256 dx) public view returns (uint256) {
        return pricing.get_dy(i, j, dx);
    }

    function balances(uint256 i) external view returns (uint256) {
        return IERC20(coins[i]).balanceOf(address(this));
    }

    function exchange(int128 i, int128 j, uint256 dx, uint256 min_dy) external {
        uint256 dy = get_dy(i, j, dx);
        require(dy >= min_dy, "Exchange resulted in fewer coins than expected");
        IERC20(coins[uint256(uint128(i))]).transferFrom(msg.sender, address(this), dx);
        IERC20(coins[uint256(uint128(j))]).transfer(msg.sender, dy);
    }
}

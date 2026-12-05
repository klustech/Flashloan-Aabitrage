// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import {ArbitrageFlashloan} from "../../contracts/ArbitrageFlashloan.sol";
import {MockERC20} from "../../contracts/mocks/MockERC20.sol";
import {MockLendingPool} from "../../contracts/mocks/MockLendingPool.sol";
import {MockProvider} from "../../contracts/mocks/MockProvider.sol";
import {MockUniswapV2Router} from "../../contracts/mocks/MockUniswapV2Router.sol";
import {MockBalancerVault} from "../../contracts/mocks/MockBalancerVault.sol";
import {MockCurveLegacyPool} from "../../contracts/mocks/MockCurvePool.sol";

/// Minimal Uniswap V3 SwapRouter stand-in. It pays `paid`/1000 of the input,
/// but reports `reported`/1000, so tests can check that the executor measures
/// output by balance change rather than trusting the router's return value.
contract MockV3Router {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    uint256 public paid = 1000;
    uint256 public reported = 1000;
    uint24 public lastFee;
    address public lastRecipient;

    function setRates(uint256 _paid, uint256 _reported) external {
        paid = _paid;
        reported = _reported;
    }

    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256) {
        lastFee = p.fee;
        lastRecipient = p.recipient;
        MockERC20(p.tokenIn).transferFrom(msg.sender, address(this), p.amountIn);
        MockERC20(p.tokenOut).transfer(p.recipient, (p.amountIn * paid) / 1000);
        return (p.amountIn * reported) / 1000;
    }
}

// The few Foundry cheatcodes used here (forge-std is not vendored).
interface Vm {
    function prank(address) external;
    function expectRevert(bytes calldata) external;
    function assume(bool) external;
}

/// Property tests for the executor's money path. Every route is a two-leg
/// cycle DAI -> WETH -> DAI: leg A is 1:1, leg B pays `rate`/1000 DAI per WETH.
/// The fuzzer picks the rate, size and minimum profit; the executor must
/// either settle exactly the predicted profit or revert with nothing moved.
contract ArbitrageFlashloanFuzz {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint16 private constant PREMIUM_BPS = 9;
    address private constant ADMIN = address(0xA11CE);
    address private constant RECIPIENT = address(0xBEEF);

    ArbitrageFlashloan private arb;
    MockERC20 private dai;
    MockERC20 private weth;
    MockUniswapV2Router private routerA;
    MockUniswapV2Router private routerB;
    MockLendingPool private pool;
    MockV3Router private routerV3;
    MockBalancerVault private vault;
    MockCurveLegacyPool private curve;

    function setUp() public {
        dai = new MockERC20("Mock DAI", "DAI", 18);
        weth = new MockERC20("Mock WETH", "WETH", 18);
        routerA = new MockUniswapV2Router();
        routerB = new MockUniswapV2Router();
        pool = new MockLendingPool(PREMIUM_BPS);
        routerV3 = new MockV3Router();
        vault = new MockBalancerVault();
        address[] memory coins = new address[](2);
        coins[0] = address(dai);
        coins[1] = address(weth);
        curve = new MockCurveLegacyPool(coins);
        address[] memory routers = new address[](4);
        routers[0] = address(routerA);
        routers[1] = address(routerB);
        routers[2] = address(routerV3);
        routers[3] = address(curve);
        // This test contract is the executor (hot signer); ADMIN is governance.
        arb = new ArbitrageFlashloan(address(new MockProvider(address(pool))), RECIPIENT, ADMIN, address(this), routers, address(vault));
        dai.mint(address(pool), 1e30);
        dai.mint(address(vault), 1e30);
        dai.mint(address(curve), 1e30);
        weth.mint(address(routerA), 1e30);
        dai.mint(address(routerB), 1e30);
        dai.mint(address(routerV3), 1e30);
        routerA.setRate(address(dai), address(weth), 1, 1);
    }

    function _bound(uint256 x, uint256 lo, uint256 hi) private pure returns (uint256) {
        return lo + (x % (hi - lo + 1));
    }

    function _step(address router, address tokenIn, address tokenOut)
        private
        pure
        returns (ArbitrageFlashloan.SwapStep memory s)
    {
        s.dexType = ArbitrageFlashloan.DexType.UNISWAP_V2;
        s.router = router;
        s.tokenIn = tokenIn;
        s.tokenOut = tokenOut;
        s.minAmountOut = 1;
    }

    function _route(uint256 amount, uint256 minProfit)
        private
        view
        returns (ArbitrageFlashloan.ArbitrageData memory d)
    {
        d.borrowToken = address(dai);
        d.borrowAmount = amount;
        d.steps = new ArbitrageFlashloan.SwapStep[](2);
        d.steps[0] = _step(address(routerA), address(dai), address(weth));
        d.steps[1] = _step(address(routerB), address(weth), address(dai));
        d.minProfit = minProfit;
        d.route = "DAI->WETH->DAI";
    }

    function testFuzz_flashLoanSettlesExactProfitOrReverts(uint256 rate, uint256 amount, uint256 minProfit) public {
        rate = _bound(rate, 800, 1300);
        amount = _bound(amount, 1e6, 1e24);
        minProfit = _bound(minProfit, 0, amount / 10);
        routerB.setRate(address(weth), address(dai), rate, 1000);

        uint256 finalOut = (amount * rate) / 1000;
        uint256 debt = amount + (amount * PREMIUM_BPS) / 10000;
        bool profitable = finalOut >= debt + minProfit;
        uint256 poolBefore = dai.balanceOf(address(pool));

        try arb.initiateFlashLoan(_route(amount, minProfit)) {
            require(profitable, "a losing route settled");
            require(dai.balanceOf(RECIPIENT) == finalOut - debt, "profit != prediction");
            require(dai.balanceOf(address(pool)) == poolBefore + debt - amount, "pool not repaid");
        } catch {
            require(!profitable, "a profitable route reverted");
            require(dai.balanceOf(RECIPIENT) == 0, "value moved on revert");
        }
        require(dai.balanceOf(address(arb)) == 0 && weth.balanceOf(address(arb)) == 0, "executor kept funds");
    }

    function testFuzz_capitalTradeNeverSpendsCapital(uint256 rate, uint256 amount, uint256 minProfit) public {
        rate = _bound(rate, 800, 1300);
        amount = _bound(amount, 1e6, 1e24);
        minProfit = _bound(minProfit, 0, amount / 10);
        routerB.setRate(address(weth), address(dai), rate, 1000);
        dai.mint(address(arb), amount);

        uint256 finalOut = (amount * rate) / 1000;
        bool profitable = finalOut >= amount + minProfit;

        try arb.executeCapitalArbitrage(_route(amount, minProfit)) {
            require(profitable, "a losing capital route settled");
            require(dai.balanceOf(RECIPIENT) == finalOut - amount, "profit != prediction");
        } catch {
            require(!profitable, "a profitable capital route reverted");
            require(dai.balanceOf(RECIPIENT) == 0, "value moved on revert");
        }
        require(dai.balanceOf(address(arb)) == amount, "starting capital changed");
    }

    function testFuzz_onlyExecutorsTrade(address caller) public {
        vm.assume(caller != address(this));
        routerB.setRate(address(weth), address(dai), 1100, 1000);
        dai.mint(address(arb), 1e18);
        ArbitrageFlashloan.ArbitrageData memory d = _route(1e18, 0);
        vm.prank(caller);
        vm.expectRevert(bytes("unauthorized"));
        arb.initiateFlashLoan(d);
        vm.prank(caller);
        vm.expectRevert(bytes("unauthorized"));
        arb.executeCapitalArbitrage(d);
    }

    function testFuzz_unapprovedRouterIsRejected(address router) public {
        vm.assume(router != address(routerA) && router != address(routerB));
        ArbitrageFlashloan.ArbitrageData memory d = _route(1e18, 0);
        d.steps[1].router = router;
        vm.expectRevert(bytes("router not approved"));
        arb.initiateFlashLoan(d);
    }

    function testFuzz_routeMustReturnToBorrowToken(address tokenOut) public {
        vm.assume(tokenOut != address(dai) && tokenOut != address(0));
        ArbitrageFlashloan.ArbitrageData memory d = _route(1e18, 0);
        d.steps[1].tokenOut = tokenOut;
        vm.expectRevert(bytes("last step tokenOut mismatch"));
        arb.initiateFlashLoan(d);
    }

    function test_pausedExecutorRefusesTrades() public {
        arb.pause();
        routerB.setRate(address(weth), address(dai), 1100, 1000);
        vm.expectRevert(bytes("Pausable: paused"));
        arb.initiateFlashLoan(_route(1e18, 0));
    }

    function _v3Route(uint256 amount, uint24 fee, uint256 minOut)
        private
        view
        returns (ArbitrageFlashloan.ArbitrageData memory d)
    {
        d = _route(amount, 0);
        d.steps[1] = _step(address(routerV3), address(weth), address(dai));
        d.steps[1].dexType = ArbitrageFlashloan.DexType.UNISWAP_V3;
        d.steps[1].v3Fee = fee;
        d.steps[1].minAmountOut = minOut;
    }

    function testFuzz_v3LegSettlesOnBalanceChangeNotReportedOutput(uint256 paid, uint256 reported, uint24 fee)
        public
    {
        paid = _bound(paid, 1001, 1300);
        reported = _bound(reported, 0, 5000);
        fee = uint24(_bound(fee, 1, 1_000_000));
        routerV3.setRates(paid, reported);
        uint256 amount = 1e21;
        uint256 debt = amount + (amount * PREMIUM_BPS) / 10000;
        uint256 finalOut = (amount * paid) / 1000;
        try arb.initiateFlashLoan(_v3Route(amount, fee, 1)) {
            require(finalOut >= debt, "a losing V3 route settled");
            require(dai.balanceOf(RECIPIENT) == finalOut - debt, "profit != actual balance change");
            require(routerV3.lastFee() == fee, "fee tier not passed to the router");
            require(routerV3.lastRecipient() == address(arb), "output sent elsewhere");
        } catch {
            require(finalOut < debt, "a profitable V3 route reverted");
        }
        require(weth.balanceOf(address(arb)) == 0, "executor kept the intermediate token");
    }

    function test_v3RouterThatUnderpaysIsRejectedWhateverItReports() public {
        // Pays 0.5x but claims 10x: the minimum is checked against what arrived.
        routerV3.setRates(500, 10_000);
        vm.expectRevert(bytes("swap output below minimum"));
        arb.initiateFlashLoan(_v3Route(1e21, 3000, 9e20));
    }

    function test_v3StepWithoutFeeTierIsRejected() public {
        vm.expectRevert(bytes("missing v3 fee"));
        arb.initiateFlashLoan(_v3Route(1e21, 0, 1));
    }

    // ─── Executor v5: Balancer Vault loans and Curve pools ────────────────────

    /// The Vault's fee, rounded up as Balancer's FixedPoint.mulUp does.
    function _balancerFee(uint256 amount, uint256 pct) private pure returns (uint256) {
        uint256 product = amount * pct;
        return product == 0 ? 0 : ((product - 1) / 1e18) + 1;
    }

    function testFuzz_balancerLoanSettlesExactProfitOrReverts(
        uint256 rate,
        uint256 amount,
        uint256 minProfit,
        uint256 pct
    ) public {
        rate = _bound(rate, 800, 1300);
        amount = _bound(amount, 1e6, 1e24);
        minProfit = _bound(minProfit, 0, amount / 10);
        pct = _bound(pct, 0, 1e16); // up to 1%
        routerB.setRate(address(weth), address(dai), rate, 1000);
        vault.setFlashLoanFeePercentage(pct);

        uint256 finalOut = (amount * rate) / 1000;
        uint256 debt = amount + _balancerFee(amount, pct);
        bool profitable = finalOut >= debt + minProfit;
        uint256 vaultBefore = dai.balanceOf(address(vault));

        try arb.initiateBalancerFlashLoan(_route(amount, minProfit)) {
            require(profitable, "a losing Balancer route settled");
            require(dai.balanceOf(RECIPIENT) == finalOut - debt, "profit != prediction");
            require(dai.balanceOf(address(vault)) == vaultBefore + debt - amount, "vault not repaid");
        } catch {
            require(!profitable, "a profitable Balancer route reverted");
            require(dai.balanceOf(RECIPIENT) == 0, "value moved on revert");
            require(dai.balanceOf(address(vault)) == vaultBefore, "vault balance moved on revert");
        }
        require(dai.balanceOf(address(arb)) == 0 && weth.balanceOf(address(arb)) == 0, "executor kept funds");
    }

    function testFuzz_onlyTheVaultsOwnLoanIsAccepted(address caller, uint256 amount) public {
        vm.assume(caller != address(vault));
        amount = _bound(amount, 1, 1e24);
        address[] memory tokens = new address[](1);
        uint256[] memory amounts = new uint256[](1);
        uint256[] memory fees = new uint256[](1);
        tokens[0] = address(dai);
        amounts[0] = amount;
        // Anyone may ask the Vault to lend to the executor; it must refuse.
        vm.prank(caller);
        vm.expectRevert(bytes("unexpected callback"));
        vault.flashLoan(address(arb), tokens, amounts, abi.encode(_route(amount, 0)));
        vm.prank(caller);
        vm.expectRevert(bytes("only vault"));
        arb.receiveFlashLoan(tokens, amounts, fees, abi.encode(_route(amount, 0)));
    }

    /// Leg B through a pool whose exchange returns nothing, like the 3pool.
    function testFuzz_curveLegSettlesOnBalanceChange(uint256 rateBps, uint256 amount) public {
        rateBps = _bound(rateBps, 8000, 13000);
        amount = _bound(amount, 1e6, 1e24);
        curve.setRate(1, 0, rateBps);
        ArbitrageFlashloan.ArbitrageData memory d = _route(amount, 0);
        d.steps[1] = _step(address(curve), address(weth), address(dai));
        d.steps[1].dexType = ArbitrageFlashloan.DexType.CURVE;
        d.steps[1].curveIndexIn = 1;
        d.steps[1].curveIndexOut = 0;

        uint256 finalOut = (amount * rateBps) / 10000;
        try arb.initiateBalancerFlashLoan(d) {
            require(finalOut >= amount, "a losing Curve route settled");
            require(dai.balanceOf(RECIPIENT) == finalOut - amount, "profit != pool output");
        } catch {
            require(finalOut < amount, "a profitable Curve route reverted");
        }
        require(weth.balanceOf(address(arb)) == 0, "executor kept the intermediate token");
    }
}

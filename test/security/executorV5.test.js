// Executor v5: Balancer Vault flash loans and Curve pools whose exchange
// returns nothing (the DAI/USDC/USDT 3pool).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deployExecutor } = require("../helpers/executor");

describe("Executor v5: Balancer flash loans and Curve pools", function () {
  const AMOUNT = ethers.utils.parseEther("100");
  const ONE = ethers.utils.parseEther("1");
  const DEX = { UNISWAP_V2: 0, BALANCER: 3, CURVE: 4 };
  const MODE = { REENTER_FLASHLOAN: 2, CALL_CALLBACK: 5 };
  const Z = ethers.constants.AddressZero;
  let executor,
    governance,
    attacker,
    a,
    b,
    r1,
    evil,
    pool,
    vault,
    curve,
    legacy,
    arb,
    provider;

  function step(router, tokenIn, tokenOut, extra = {}) {
    return {
      dexType: DEX.UNISWAP_V2,
      router,
      tokenIn,
      tokenOut,
      minAmountOut: 1,
      v3Fee: 0,
      balancerPoolId: ethers.constants.HashZero,
      curveIndexIn: 0,
      curveIndexOut: 0,
      curveUnderlying: false,
      v2Path: [],
      ...extra,
    };
  }
  // A -> B on a V2 router at 1:1, then B -> A at +10% on `second`.
  function data({ second, minProfit = 1, secondStep = {} } = {}) {
    return {
      borrowToken: a.address,
      borrowAmount: AMOUNT,
      minProfit,
      route: "A-B-A",
      steps: [
        step(r1.address, a.address, b.address),
        step(second || evil.address, b.address, a.address, secondStep),
      ],
    };
  }
  const curveStep = (min = 1) => ({
    dexType: DEX.CURVE,
    curveIndexIn: 1,
    curveIndexOut: 0,
    minAmountOut: min,
  });

  beforeEach(async () => {
    const signers = await ethers.getSigners();
    [executor, attacker] = signers;
    governance = signers[signers.length - 1];
    const Token = await ethers.getContractFactory("MockERC20");
    a = await Token.deploy("A", "A", 18);
    b = await Token.deploy("B", "B", 18);
    r1 = await (
      await ethers.getContractFactory("MockUniswapV2Router")
    ).deploy();
    evil = await (await ethers.getContractFactory("MaliciousRouter")).deploy();
    pool = await (await ethers.getContractFactory("MockLendingPool")).deploy(9);
    vault = await (
      await ethers.getContractFactory("MockBalancerVault")
    ).deploy();
    curve = await (
      await ethers.getContractFactory("MockCurvePool")
    ).deploy([a.address, b.address]);
    legacy = await (
      await ethers.getContractFactory("MockCurveLegacyPool")
    ).deploy([a.address, b.address]);
    provider = await (
      await ethers.getContractFactory("MockProvider")
    ).deploy(pool.address);
    ({ arb } = await deployExecutor(
      ethers,
      provider.address,
      executor.address,
      [r1.address, evil.address, curve.address, legacy.address],
      vault.address
    ));
    await r1.setRate(a.address, b.address, 1, 1);
    await evil.setRate(11, 10);
    for (const p of [curve, legacy]) await p.setRate(1, 0, 11000);
    for (const venue of [r1]) await b.mint(venue.address, AMOUNT.mul(10));
    for (const venue of [evil, curve, legacy, pool, vault])
      await a.mint(venue.address, AMOUNT.mul(10));
  });

  describe("Balancer Vault flash loans", () => {
    it("reports version 5 and the Vault it was deployed with", async () => {
      expect(await arb.executorVersion()).to.equal(5);
      expect(await arb.balancerVault()).to.equal(vault.address);
    });

    it("borrows from the Vault, repays principal plus the rounded-up fee and pays out only profit", async () => {
      // 0.0333...% does not divide 100e18 evenly, so the Vault rounds the fee up.
      await vault.setFlashLoanFeePercentage("333333333333333");
      const fee = AMOUNT.mul("333333333333333").sub(1).div(ONE).add(1);
      await a.mint(arb.address, AMOUNT); // prefunded capital must stay untouched
      const recipientBefore = await a.balanceOf(executor.address),
        vaultBefore = await a.balanceOf(vault.address);
      await expect(arb.initiateBalancerFlashLoan(data()))
        .to.emit(vault, "FlashLoan")
        .withArgs(arb.address, a.address, AMOUNT, fee);
      expect(
        (await a.balanceOf(executor.address)).sub(recipientBefore)
      ).to.equal(AMOUNT.div(10).sub(fee));
      expect((await a.balanceOf(vault.address)).sub(vaultBefore)).to.equal(fee);
      expect(await a.balanceOf(arb.address)).to.equal(AMOUNT);
      expect(await a.allowance(arb.address, r1.address)).to.equal(0);
      expect(await a.allowance(arb.address, vault.address)).to.equal(0);
    });

    it("with a zero fee the whole spread is profit", async () => {
      const before = await a.balanceOf(executor.address);
      await arb.initiateBalancerFlashLoan(data());
      expect((await a.balanceOf(executor.address)).sub(before)).to.equal(
        AMOUNT.div(10)
      );
    });

    it("a fee that eats the profit reverts on the profit floor", async () => {
      await vault.setFlashLoanFeePercentage(ONE.div(5)); // 20%
      await expect(arb.initiateBalancerFlashLoan(data())).to.be.revertedWith(
        "profit<minProfit"
      );
    });

    it("an executor deployed without a Vault refuses Balancer loans but still borrows from Aave", async () => {
      const { arb: plain } = await deployExecutor(
        ethers,
        provider.address,
        executor.address,
        [r1.address, evil.address]
      );
      expect(await plain.balancerVault()).to.equal(Z);
      await expect(plain.initiateBalancerFlashLoan(data())).to.be.revertedWith(
        "balancer disabled"
      );
      await plain.initiateFlashLoan(data());
    });

    it("refuses a loan the executor did not open, from the Vault or anyone else", async () => {
      // Anyone can ask the Vault to lend to any recipient.
      await expect(
        vault
          .connect(attacker)
          .flashLoan(arb.address, [a.address], [AMOUNT], "0x")
      ).to.be.revertedWith("unexpected callback");
      await expect(
        arb.connect(attacker).receiveFlashLoan([a.address], [AMOUNT], [0], "0x")
      ).to.be.revertedWith("only vault");
    });

    it("refuses callback data that differs from the committed route", async () => {
      await vault.setTamperUserData(true);
      await expect(arb.initiateBalancerFlashLoan(data())).to.be.revertedWith(
        "callback data mismatch"
      );
    });

    it("cannot finance a route that swaps through the Vault it borrows from", async () => {
      const d = data({
        secondStep: {
          dexType: DEX.BALANCER,
          balancerPoolId: ethers.utils.hexZeroPad("0x01", 32),
        },
      });
      await expect(arb.initiateBalancerFlashLoan(d)).to.be.revertedWith(
        "balancer swap in balancer loan"
      );
    });

    it("only the executor may open one, and not while paused", async () => {
      await expect(
        arb.connect(attacker).initiateBalancerFlashLoan(data())
      ).to.be.revertedWith("unauthorized");
      await expect(
        arb.connect(governance).initiateBalancerFlashLoan(data())
      ).to.be.revertedWith("unauthorized");
      await arb.pause();
      await expect(arb.initiateBalancerFlashLoan(data())).to.be.revertedWith(
        "Pausable: paused"
      );
    });

    it("a router mid-swap cannot open a nested loan or fake the callback", async () => {
      await arb.connect(governance).setExecutor(evil.address, true);
      await a.mint(arb.address, AMOUNT);
      const attacks = [
        [
          MODE.REENTER_FLASHLOAN,
          arb.address,
          arb.interface.encodeFunctionData("initiateBalancerFlashLoan", [
            data(),
          ]),
        ],
        [
          MODE.REENTER_FLASHLOAN,
          arb.address,
          arb.interface.encodeFunctionData("initiateFlashLoan", [data()]),
        ],
        [
          MODE.CALL_CALLBACK,
          arb.address,
          arb.interface.encodeFunctionData("receiveFlashLoan", [
            [a.address],
            [AMOUNT],
            [0],
            "0x",
          ]),
        ],
        // The Vault's own lock refuses a second loan while the first is open.
        [
          MODE.CALL_CALLBACK,
          vault.address,
          vault.interface.encodeFunctionData("flashLoan", [
            arb.address,
            [a.address],
            [AMOUNT],
            "0x",
          ]),
        ],
      ];
      for (const [mode, target, payload] of attacks) {
        await evil.configure(mode, target, payload);
        await arb.initiateBalancerFlashLoan(data());
        expect(await evil.attackAttempted()).to.equal(true);
        expect(await evil.attackSucceeded()).to.equal(false);
      }
      expect(await a.balanceOf(arb.address)).to.equal(AMOUNT);
    });

    it("clears its loan state, so Aave and Balancer loans can follow one another", async () => {
      await arb.initiateBalancerFlashLoan(data());
      await arb.initiateFlashLoan(data());
      await arb.initiateBalancerFlashLoan(data());
      await expect(
        arb.initiateBalancerFlashLoan({
          ...data(),
          borrowAmount: AMOUNT.mul(11),
        })
      ).to.be.revertedWith("BAL#528");
    });
  });

  describe("Curve pools", () => {
    for (const [name, which] of [
      ["whose exchange returns nothing (3pool)", () => legacy],
      ["whose exchange returns the amount", () => curve],
    ])
      it(`swaps through a pool ${name}`, async () => {
        const p = which();
        const before = await a.balanceOf(executor.address);
        await arb.initiateFlashLoan(
          data({ second: p.address, secondStep: curveStep() })
        );
        expect((await a.balanceOf(executor.address)).sub(before)).to.equal(
          AMOUNT.div(10).sub(AMOUNT.mul(9).div(10000))
        );
        expect(await b.allowance(arb.address, p.address)).to.equal(0);
        await a.mint(arb.address, AMOUNT);
        await arb.executeCapitalArbitrage(
          data({ second: p.address, secondStep: curveStep() })
        );
        await arb.initiateBalancerFlashLoan(
          data({ second: p.address, secondStep: curveStep() })
        );
        expect(await a.balanceOf(arb.address)).to.equal(AMOUNT);
      });

    it("bubbles the pool's revert when it cannot meet the minimum output", async () => {
      await expect(
        arb.initiateFlashLoan(
          data({ second: legacy.address, secondStep: curveStep(AMOUNT.mul(2)) })
        )
      ).to.be.revertedWith("Exchange resulted in fewer coins than expected");
    });

    it("a pool rate worse than quoted reverts on the profit floor, though the pool reports nothing", async () => {
      await legacy.setRate(1, 0, 5000);
      await expect(
        arb.initiateFlashLoan(
          data({ second: legacy.address, secondStep: curveStep(1) })
        )
      ).to.be.revertedWith("profit<minProfit");
    });

    it("settles the step the scanner's Curve adapter quotes and builds", async () => {
      const { CurveAdapter } = require("../../server/dex/curve");
      const { TokenRegistry } = require("../../server/market/tokenRegistry");
      const {
        PoolRegistry,
        edge,
      } = require("../../server/market/poolRegistry");
      await legacy.setRate(0, 1, 9990);
      const tokens = new TokenRegistry(null, 1);
      tokens.register({ symbol: "A", address: a.address, decimals: 18 });
      tokens.register({ symbol: "B", address: b.address, decimals: 18 });
      const adapter = new CurveAdapter(
        ethers.provider,
        {
          kind: "curve",
          pool: legacy.address,
          router: legacy.address,
          coins: [a.address, b.address],
        },
        "curve_3pool"
      );
      const blockNumber = await ethers.provider.getBlockNumber();
      const [view] = await adapter.discoverPools(
        [a.address, b.address],
        blockNumber
      );
      const leg = edge(new PoolRegistry(tokens).add(view), b.address);
      const quoted = await adapter.quoteExactInput(leg, AMOUNT, blockNumber);
      expect(quoted).to.equal(AMOUNT.mul(11000).div(10000));
      const before = await a.balanceOf(executor.address);
      await arb.initiateBalancerFlashLoan(
        data({
          second: legacy.address,
          secondStep: adapter.buildSwapStep(leg, quoted, 30),
        })
      );
      expect((await a.balanceOf(executor.address)).sub(before)).to.equal(
        quoted.sub(AMOUNT)
      );
    });

    it("refuses a pool governance has not approved and a call to an address with no code", async () => {
      const unapproved = await (
        await ethers.getContractFactory("MockCurveLegacyPool")
      ).deploy([a.address, b.address]);
      await expect(
        arb.initiateFlashLoan(
          data({ second: unapproved.address, secondStep: curveStep() })
        )
      ).to.be.revertedWith("router not approved");
      await arb.connect(governance).setRouter(attacker.address, true);
      await expect(
        arb.initiateFlashLoan(
          data({ second: attacker.address, secondStep: curveStep() })
        )
      ).to.be.revertedWith("Address: call to non-contract");
    });
  });
});

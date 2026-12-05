const path = require("path");
const test = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const Module = require("module");

test("run-bot entry point", { concurrency: false }, async (t) => {
  const botLogicPath = path.resolve(__dirname, "../../server/botLogic.js");
  const runBotPath = path.resolve(__dirname, "../../scripts/run-bot.js");
  let originalBotLogic;
  let originalModuleLoad;

  t.beforeEach(() => {
    originalModuleLoad = Module._load;
    Module._load = function stubLoader(request, parent, isMain) {
      if (request === "coingecko-api") {
        return class CoinGeckoStub {};
      }
      return originalModuleLoad.call(this, request, parent, isMain);
    };
    originalBotLogic = require.cache[botLogicPath];
    require.cache[botLogicPath] = {
      id: botLogicPath,
      filename: botLogicPath,
      loaded: true,
      exports: {
        simulateAndExecuteArb: async () => ({
          executed: false,
          estimatedProfitInDai: ethers.BigNumber.from(0),
        }),
      },
    };
    delete require.cache[runBotPath];
  });

  t.afterEach(() => {
    delete require.cache[runBotPath];
    Module._load = originalModuleLoad;
    if (originalBotLogic) {
      require.cache[botLogicPath] = originalBotLogic;
    } else {
      delete require.cache[botLogicPath];
    }
  });

  await t.test(
    "runs configured number of cycles and returns last result",
    async () => {
      const calls = [];
      const responses = [
        { executed: false, estimatedProfitInDai: ethers.BigNumber.from(0) },
        { executed: true, estimatedProfitInDai: ethers.BigNumber.from(42) },
      ];

      require.cache[botLogicPath].exports.simulateAndExecuteArb = async (
        useFlashbots
      ) => {
        calls.push(useFlashbots);
        return responses.shift();
      };

      const { runBot } = require(runBotPath);
      const result = await runBot({
        maxCycles: 2,
        pollIntervalMs: 0,
        useFlashbots: false,
      });

      assert.deepEqual(calls, [false, false]);
      assert.deepEqual(result, {
        executed: true,
        estimatedProfitInDai: ethers.BigNumber.from(42),
      });
      assert.equal(responses.length, 0);
    }
  );
});

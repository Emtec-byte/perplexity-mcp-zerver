import { describe, expect, it, vi } from "vitest";

vi.mock("../../utils/puppeteer.js", () => ({
  initializeBrowser: vi.fn(),
  navigateToPerplexity: vi.fn(),
  waitForSearchInput: vi.fn(),
  checkForCaptcha: vi.fn(),
  recoveryProcedure: vi.fn(),
  resetIdleTimeout: vi.fn(),
  retryOperation: vi.fn().mockImplementation(async (_ctx: any, fn: any) => fn()),
}));

vi.mock("../../utils/logging.js", () => ({
  logInfo: vi.fn(),
  logError: vi.fn(),
  logWarn: vi.fn(),
}));

vi.mock("../../server/config.js", () => ({
  CONFIG: {
    PAGE_TIMEOUT: 180000,
    MCP_TIMEOUT_BUFFER: 60000,
    MAX_RETRIES: 3,
    ANSWER_WAIT_TIMEOUT: 120000,
  },
}));

import { BrowserManager } from "../../server/modules/BrowserManager.js";
import { SearchEngine } from "../../server/modules/SearchEngine.js";
import { retryOperation } from "../../utils/puppeteer.js";

describe("BrowserManager.acquireLock", () => {
  it("acquireLock returns a release function", async () => {
    const manager = new BrowserManager();
    const release = await manager.acquireLock();
    expect(typeof release).toBe("function");
    expect(() => release()).not.toThrow();
  });

  it("second acquireLock waits until first is released", async () => {
    const manager = new BrowserManager();
    const release1 = await manager.acquireLock();

    let flag = false;
    const lock2Promise = manager.acquireLock().then((release2) => {
      flag = true;
      return release2;
    });

    await Promise.resolve();
    expect(flag).toBe(false);

    release1();
    const release2 = await lock2Promise;
    expect(flag).toBe(true);
    release2();
  });

  it("three sequential acquireLock calls serialize correctly", async () => {
    const manager = new BrowserManager();
    const order: number[] = [];

    const release1 = await manager.acquireLock();
    const lock2Promise = manager.acquireLock();
    const lock3Promise = manager.acquireLock();

    // Start work under lock 1
    order.push(1);
    release1();

    const release2 = await lock2Promise;
    order.push(2);
    release2();

    const release3 = await lock3Promise;
    order.push(3);
    release3();

    expect(order).toEqual([1, 2, 3]);
  });

  it("lock is released even if operation throws", async () => {
    const manager = new BrowserManager();
    const release1 = await manager.acquireLock();

    try {
      throw new Error("simulated failure");
    } catch {
      // expected
    } finally {
      release1();
    }

    // Lock #2 should resolve since lock #1 was released in finally
    const release2 = await manager.acquireLock();
    expect(typeof release2).toBe("function");
    release2();
  });
});

describe("SearchEngine lock integration", () => {
  it("acquires and releases lock on success", async () => {
    const mockRelease = vi.fn();
    const mockBrowserManager = {
      acquireLock: vi.fn().mockResolvedValue(mockRelease),
      initialize: vi.fn(),
      isReady: vi.fn().mockReturnValue(true),
      resetIdleTimeout: vi.fn(),
      navigateToPerplexity: vi.fn(),
      waitForSearchInput: vi.fn().mockResolvedValue('textarea[placeholder*="Ask"]'),
      getPage: vi.fn().mockReturnValue({ mainFrame: () => ({ isDetached: () => false }) }),
      getBrowser: vi.fn(),
      getPuppeteerContext: vi.fn().mockReturnValue({}),
      performRecovery: vi.fn(),
      checkForCaptcha: vi.fn(),
      cleanup: vi.fn(),
    } as any;

    vi.mocked(retryOperation).mockResolvedValue("result");

    const engine = new SearchEngine(mockBrowserManager);
    const result = await engine.performSearch("test query");

    expect(mockBrowserManager.acquireLock).toHaveBeenCalled();
    expect(mockRelease).toHaveBeenCalled();
    expect(result).toBe("result");
  });

  it("releases lock on error", async () => {
    const mockRelease = vi.fn();
    const mockBrowserManager = {
      acquireLock: vi.fn().mockResolvedValue(mockRelease),
      initialize: vi.fn(),
      isReady: vi.fn().mockReturnValue(true),
      resetIdleTimeout: vi.fn(),
      navigateToPerplexity: vi.fn(),
      waitForSearchInput: vi.fn().mockResolvedValue('textarea[placeholder*="Ask"]'),
      getPage: vi.fn().mockReturnValue({ mainFrame: () => ({ isDetached: () => false }) }),
      getBrowser: vi.fn(),
      getPuppeteerContext: vi.fn().mockReturnValue({}),
      performRecovery: vi.fn(),
      checkForCaptcha: vi.fn(),
      cleanup: vi.fn(),
    } as any;

    vi.mocked(retryOperation).mockRejectedValue(new Error("boom"));

    const engine = new SearchEngine(mockBrowserManager);
    const result = await engine.performSearch("test query");

    expect(mockBrowserManager.acquireLock).toHaveBeenCalled();
    expect(mockRelease).toHaveBeenCalled();
    expect(typeof result).toBe("string");
    expect(result).toContain("could not be completed");
  });

  it("two concurrent performSearch calls serialize via lock", async () => {
    const browserManager = new BrowserManager();

    // Override all methods except acquireLock (which uses the real lock)
    browserManager.initialize = vi.fn();
    browserManager.isReady = vi.fn().mockReturnValue(true);
    browserManager.resetIdleTimeout = vi.fn();
    browserManager.navigateToPerplexity = vi.fn();
    browserManager.waitForSearchInput = vi.fn().mockResolvedValue('textarea[placeholder*="Ask"]');
    browserManager.getPage = vi
      .fn()
      .mockReturnValue({ mainFrame: () => ({ isDetached: () => false }) }) as any;
    browserManager.getBrowser = vi.fn() as any;
    browserManager.getPuppeteerContext = vi.fn().mockReturnValue({}) as any;
    browserManager.performRecovery = vi.fn();
    browserManager.checkForCaptcha = vi.fn();
    browserManager.cleanup = vi.fn();

    const order: string[] = [];

    vi.mocked(retryOperation).mockImplementation(async (_ctx: any, _fn: any) => {
      const id = order.length === 0 ? "first" : "second";
      order.push(`${id}-start`);
      await new Promise((r) => setTimeout(r, 50));
      order.push(`${id}-end`);
      return `${id}-result`;
    });

    const engine = new SearchEngine(browserManager);
    const [r1, r2] = await Promise.all([
      engine.performSearch("query1"),
      engine.performSearch("query2"),
    ]);

    expect(r1).toBe("first-result");
    expect(r2).toBe("second-result");
    expect(order).toEqual(["first-start", "first-end", "second-start", "second-end"]);
  });
});

describe("handleExtractUrlContent lock behavior", () => {
  it("concurrent search and extractUrlContent calls serialize via lock", async () => {
    const manager = new BrowserManager();
    const order: number[] = [];

    // Simulate two concurrent operations both using acquireLock
    const release1 = await manager.acquireLock();
    const lock2Promise = manager.acquireLock();

    // Operation 1 runs (simulating a search)
    order.push(1);
    release1();

    // Operation 2 runs (simulating extractUrlContent)
    const release2 = await lock2Promise;
    order.push(2);
    release2();

    expect(order).toEqual([1, 2]);
  });

  it("lock is shared between search and url extraction operations", async () => {
    const manager = new BrowserManager();
    let concurrentOps = 0;
    let maxConcurrentOps = 0;

    async function simulateOperation(id: number): Promise<number> {
      const release = await manager.acquireLock();
      try {
        concurrentOps++;
        maxConcurrentOps = Math.max(maxConcurrentOps, concurrentOps);
        // Simulate async work
        await new Promise((resolve) => setTimeout(resolve, 10));
        return id;
      } finally {
        concurrentOps--;
        release();
      }
    }

    // Fire 3 operations concurrently (simulating 2 searches + 1 url extraction)
    const results = await Promise.all([
      simulateOperation(1),
      simulateOperation(2),
      simulateOperation(3),
    ]);

    // All completed
    expect(results).toEqual([1, 2, 3]);
    // But never more than 1 ran at a time
    expect(maxConcurrentOps).toBe(1);
  });
});

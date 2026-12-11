import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { MeshWallet, YaciProvider } from "@meshsdk/core";
import { type Browser, launch, type Page } from "puppeteer-core";
import { createServer, type Plugin } from "vite";

// The whole journey through the page, in a real Chrome against a local devnet:
// a seller funds a payment, collects part of it and sells the right; a buyer
// buys it and collects the rest. Each person's wallet is a CIP-30 wallet whose
// keys stay in this process, so nothing in the app is made for the test.

const CHROMES = [
  process.env.CHROME,
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];
const INDEXER_URL = process.env.INDEXER_URL || "http://localhost:8080/api/v1/";
const ADMIN_URL = process.env.YACI_ADMIN_URL || "http://localhost:10000";
const SHOTS = process.env.E2E_SCREENSHOTS;

const here = fileURLToPath(new URL("..", import.meta.url));
const offChain = resolve(here, "../off-chain");
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const step = (text: string): void => console.log(`• ${text}`);

type Person = { page: Page; wallet: MeshWallet; address: string; decline: boolean; errors: string[] };

async function newWallet(provider: YaciProvider): Promise<{ wallet: MeshWallet; words: string[] }> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : brewed.split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  return { wallet, words };
}

async function openPage(browser: Browser, url: string, provider: YaciProvider): Promise<Person> {
  const { wallet } = await newWallet(provider);
  const address = await wallet.getChangeAddress();
  for (const ada of ["10", "100"]) await provider.addressTopup(address, ada);

  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.setViewport({ width: 375, height: 812 });
  const person: Person = { page, wallet, address, decline: false, errors: [] };
  page.on("pageerror", (error) => person.errors.push(String(error)));
  await page.exposeFunction("testWallet", async (method: string, tx?: string) => {
    switch (method) {
      case "getChangeAddress":
        return wallet.getChangeAddressHex();
      case "getUtxos":
        return wallet.getUtxosHex();
      case "signTx":
        return person.decline ? null : wallet.signTxWitnesses(tx!);
      default:
        throw new Error(`Unexpected call to ${method}`);
    }
  });
  await page.evaluateOnNewDocument(`
    window.cardano = { test: { name: "Test", icon: "", apiVersion: "1", enable: async () => ({
      getNetworkId: async () => 0,
      getChangeAddress: () => window.testWallet("getChangeAddress"),
      getUtxos: () => window.testWallet("getUtxos"),
      signTx: async (tx) => {
        const witnesses = await window.testWallet("signTx", tx);
        if (witnesses === null) throw { code: 2, info: "User declined to sign the transaction." };
        return witnesses;
      },
    }) } };
  `);
  await page.goto(url);
  await click(person, "Connect Test");
  await see(person, "Your claim rights");
  return person;
}

/** Wait until the page shows `text`. */
async function see({ page }: Person, text: string, timeout = 120_000): Promise<void> {
  await page.waitForFunction(
    `document.body.innerText.includes(${JSON.stringify(text)})`,
    { timeout },
  );
}

/** Click the first enabled button whose text starts with `text`, once there is one. */
async function click({ page }: Person, text: string, timeout = 120_000): Promise<void> {
  const button = await page.waitForFunction(
    `[...document.querySelectorAll("button:not(:disabled)")]
       .find((b) => b.textContent.trim().startsWith(${JSON.stringify(text)}))`,
    { timeout },
  );
  await (button as unknown as { click(): Promise<void> }).click();
}

async function type({ page }: Person, label: string, text: string): Promise<void> {
  const input = await page.waitForSelector(`aria/${label}[role="textbox"]`);
  await input!.click({ count: 3 });
  await input!.type(text);
}

/** Wait until the transaction in progress ends, and check it ended well. */
async function done(person: Person): Promise<void> {
  const ended = await person.page.waitForSelector(
    '.activity[data-step="done"], .activity[data-step="failed"], .activity[data-step="slow"]',
    { timeout: 180_000 },
  );
  const text = await ended!.evaluate((element) => element.textContent);
  if (!text?.includes("Done.")) throw new Error(`The transaction failed: ${text}`);
  await click(person, "Close");
}

async function shoot({ page }: Person, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  for (const [size, width] of [["mobile", 375], ["desktop", 1280]] as const) {
    await page.setViewport({ width, height: 812 });
    await wait(300);
    const overflow = await page.evaluate("document.documentElement.scrollWidth > innerWidth");
    if (overflow) throw new Error(`The page overflows sideways at ${width}px`);
    await page.screenshot({ path: join(SHOTS, `${name}-${size}.png`) as `${string}.png`, fullPage: true });
  }
  await page.setViewport({ width: 375, height: 812 });
}

const chrome = CHROMES.find((path) => path !== undefined && existsSync(path));
if (chrome === undefined) throw new Error("No Chrome found; set CHROME to its path.");

const deployments = mkdtempSync(join(tmpdir(), "anticipo-e2e-"));
const provider = new YaciProvider(INDEXER_URL, ADMIN_URL);
Object.assign(process.env, {
  INDEXER_URL,
  YACI_ADMIN_URL: ADMIN_URL,
  DEPLOYMENTS_DIR: deployments,
});

step("Deploying Anticipo on the devnet");
const { words } = await newWallet(provider);
await promisify(execFile)("npx", ["tsx", "src/cli.ts", "deploy"], {
  cwd: offChain,
  env: { ...process.env, MNEMONIC: words.join(" ") },
});

let loseAnswers = false;
/** While `loseAnswers`, transactions reach the chain but the connection drops before it answers. */
const unreliable: Plugin = {
  name: "unreliable-connection",
  configureServer: ({ middlewares }) => {
    middlewares.use((request, response, next) => {
      if (loseAnswers && request.method === "POST" && request.url?.includes("submit")) {
        response.writeHead = () => {
          response.socket?.destroy();
          return response;
        };
      }
      next();
    });
  },
};
const server = await createServer({
  root: here,
  configFile: join(here, "vite.config.ts"),
  plugins: [unreliable],
});
await server.listen(0);
const address = server.httpServer!.address();
if (address === null || typeof address === "string") throw new Error("The server has no port");
const url = `http://localhost:${address.port}/`;
const browser = await launch({ executablePath: chrome, headless: true, protocolTimeout: 600_000 });
const people: Person[] = [];
try {
  step("Connecting the seller");
  const seller = await openPage(browser, url, provider);
  people.push(seller);
  await see(seller, "No claim rights for sale right now.");

  step("Funding a payment of 20 ada, declined in the wallet first");
  await type(seller, "Amount (ada)", "1");
  await click(seller, "Use mine");
  await type(seller, "Unlocks evenly over", "4");
  await seller.page.select('select[aria-label="Unit of time"]', "minutes");
  await click(seller, "Fund it");
  await see(seller, "The amount must be at least 2 ada.");
  await type(seller, "Amount (ada)", "20");
  seller.decline = true;
  await click(seller, "Fund it");
  await see(seller, "You declined it in the wallet. Nothing was sent.");
  await click(seller, "Close");
  seller.decline = false;
  step("Funding it, with the provider's answer lost");
  loseAnswers = true;
  await click(seller, "Fund it");
  await done(seller);
  loseAnswers = false;
  await see(seller, "Still to collect");
  const left = await seller.page.evaluate("document.querySelector('.fund input').value");
  if (left !== "") throw new Error("The form still invites to fund it again");

  step("Collecting what has unlocked");
  await click(seller, "Collect ");
  await done(seller);
  await shoot(seller, "seller-right");

  step("Putting the right up for sale for 15 ada");
  await wait(15_000); // the indexer and the wallet catch up with the claim
  await type(seller, "Sell it for (ada)", "15");
  await see(seller, "You get 13.5 ada; the fee is 1.5.");
  await click(seller, "Put up for sale");
  await done(seller);
  await see(seller, "Withdraw from sale");
  await shoot(seller, "seller-listed");

  step("Withdrawing it, and putting it up again");
  await click(seller, "Withdraw from sale");
  await done(seller);
  await see(seller, "Put up for sale");
  await wait(15_000);
  await type(seller, "Sell it for (ada)", "15");
  await click(seller, "Put up for sale");
  await done(seller);

  step("Connecting the buyer, who buys it");
  const buyer = await openPage(browser, url, provider);
  people.push(buyer);
  await see(buyer, "Buy for 15 ada");
  await shoot(buyer, "buyer-market");
  await click(buyer, "Buy for 15 ada");
  await done(buyer);
  await see(buyer, "No claim rights for sale right now.");
  const deployment = JSON.parse(
    readFileSync(join(deployments, "devnet.json"), "utf-8"),
  ) as { scripts: { treasuryAddress: string; rightPolicy: string } };
  const fees = await provider.fetchAddressUTxOs(deployment.scripts.treasuryAddress);
  const paid = fees.map((utxo) => utxo.output.amount[0]?.quantity);
  if (paid.join() !== "1500000") throw new Error(`The treasury got ${paid.join()}`);
  const bought = (await provider.fetchAddressUTxOs(buyer.address)).some((utxo) =>
    utxo.output.amount.some(({ unit }) => unit.startsWith(deployment.scripts.rightPolicy)),
  );
  if (!bought) throw new Error("The buyer does not hold the right");
  await see(seller, "This wallet holds none yet.", 60_000);

  step("Waiting for the end of the payment and collecting the rest");
  await buyer.page.waitForSelector('[role="progressbar"][aria-valuenow="100"]', {
    timeout: 400_000,
  });
  await wait(5_000);
  await click(buyer, "Collect ");
  await done(buyer);
  await see(buyer, "This wallet holds none yet.", 60_000);
  await shoot(buyer, "buyer-after");

  const errors = people.flatMap((person) => person.errors);
  if (errors.length > 0) throw new Error(`Errors in the page: ${errors.join("; ")}`);
  console.log("✓ The whole journey works in the browser.");
} catch (error) {
  for (const [index, { page }] of people.entries()) {
    console.error(`--- page ${index}:`, await page.evaluate("document.body.innerText").catch(() => ""));
  }
  throw error;
} finally {
  await browser.close();
  await server.close();
}

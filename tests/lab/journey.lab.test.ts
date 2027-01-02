// A person away from the desk, end to end: phone -> relay -> desktop app -> remote host, losing one part
// at a time, and phone -> relay -> desktop app -> Claude Code, deciding what it may do.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { StandInModel } from "../harness/stand-in-model";
import { DesktopApp } from "./desktop-app";
import { askedHosts, Lab, sleep, until } from "./lab";
import { Phone, type Steps } from "./phone";
import { Relay } from "./relay";

describe("a phone away from the desk", () => {
  const closing: (() => Promise<unknown> | void)[] = [];
  let lab: Lab;
  let relay: Relay;
  let app: DesktopApp;
  let phone: Phone;
  let model: StandInModel;
  let failed = false;

  beforeAll(async () => {
    lab = await Lab.open(askedHosts(["ubuntu", "mac"], ["ubuntu"]).slice(0, 1));
    closing.push(() => lab.close());
    relay = await Relay.open(lab.root);
    closing.push(() => relay.close());
    model = await StandInModel.open();
    closing.push(() => model.close());
    [app, phone] = await Promise.all([DesktopApp.open(lab, model), Phone.open()]);
    closing.push(
      () => app.close(failed),
      () => phone.close(),
      app.watchRelay(),
    );
  });
  afterAll(async () => {
    const results = await Promise.allSettled(closing.reverse().map(async (close) => close()));
    const problem = results.find((result) => result.status === "rejected");
    if (problem && !failed) throw problem.reason;
  });

  /** Pairs a phone that was never paired, opens the session on it and types there. */
  async function journey(test: string, name: string, steps: Steps, words = ["before", "after"]): Promise<void> {
    const [host] = lab.hosts;
    const session = await app.startShell(host, name);
    const invitation = relay.forPhone(await app.pairingLink(relay.settings));
    const ran = (word: string) => () =>
      until(
        `${word} on the host`,
        () => host.run(`cat ${name}`),
        (text) => text.split("\n").includes(word),
        30_000,
      );
    const from = relay.log.length;
    try {
      await phone.run(
        `LabJourneyUITests/${test}`,
        "LabFixture",
        { invitation, session, log: name },
        {
          "ran before": ran("before"),
          "ran after": ran("after"),
          ...steps,
        },
      );
      // Every line the phone typed ran exactly once.
      expect((await host.run(`cat ${name}`)).split("\n")).toEqual(words);
    } catch (error) {
      failed = true;
      console.log(`[lab] relay during ${name}:\n${relay.log.slice(from).join("\n")}`);
      throw error;
    }
  }

  it("gets its terminal back after the Mac loses the host", () =>
    journey("testTerminalComesBackAfterTheMacLosesTheHost", "host-lost", {
      "cut host": async () => {
        lab.hosts[0].link.break("cut");
        await sleep(3_000);
      },
      "heal host": async () => lab.hosts[0].link.heal(),
    }));

  it("gets its terminal back after the phone loses the network", () =>
    journey("testTerminalComesBackAfterThePhoneLosesTheNetwork", "phone-lost", {
      "cut phone": async () => relay.phoneLink.break("cut"),
      "heal phone": async () => relay.phoneLink.heal(),
    }));

  const restart: Steps = {
    "restart desktop": async () => {
      await app.driver.restart();
      await app.relayState("connected");
    },
  };

  it("gets its terminal back after the desktop app restarts", () =>
    journey("testTerminalComesBackAfterTheDesktopAppRestarts", "app-restarted", restart));

  it("keeps the line somebody is writing while the desktop app restarts", () =>
    journey("testKeepsWritingWhileTheDesktopAppRestarts", "writing", restart, ["before"]));

  it("decides what an agent on the Mac may do and keeps talking to it", async () => {
    const price = join(app.driver.getIsolationRoot(), "workspaces", "shop", "price.txt");
    const reads = (text: string) => async () => expect(await readFile(price, "utf8")).toBe(text);
    const write = { name: "Write", input: { file_path: price, content: "8\n" } };
    await writeFile(price, "10\n");
    model.script("降价", { text: "我来改价格。", tools: [write] }, { text: "改完了。" });
    const again = { ...write, input: { ...write.input, content: "6\n" } };
    model.script("再来一次", { tools: [again] }, { text: "好的，不改。" });
    const { chat } = await app.startAgent("降价到 8");
    const invitation = relay.forPhone(await app.pairingLink(relay.settings));
    try {
      await phone.run(
        "LabJourneyUITests/testDecidesForAnAgentAndKeepsTalking",
        "LabFixture",
        { invitation, session: chat },
        {
          "still unchanged": reads("10\n"),
          changed: () => until("the new price", reads("8\n"), () => true, 10_000),
        },
      );
      expect(model.asked).toEqual(["降价", "再来一次"]);
    } catch (error) {
      failed = true;
      throw error;
    }
  });
});

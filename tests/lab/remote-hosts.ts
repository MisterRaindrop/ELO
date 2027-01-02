// What must hold on real hosts when the network, the daemon or the whole machine goes away.
// Everything goes through the app's own SSH runner, deployer, DaemonBackend and terminal adapter.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDaemonPty } from "../../src/main/terminal/daemon-pty";
import type { RemoteDaemonEngine } from "../../src/main/remote-daemon/remote-daemon-artifacts";
import { askedHosts, Lab, sleep, until, type Desktop, type HostKind, type LabHost } from "./lab";

/** The numbers a counting command printed, in the order the screen and its history show them. */
const counted = (text: string) => [...text.matchAll(/^n(\d+)$/gmu)].map((match) => Number(match[1]));
const oneTo = (last: number) => Array.from({ length: last }, (_, index) => index + 1);

/** One file per engine calls this, so the engines are tested side by side on hosts of their own. */
export function remoteHostSuite(engine: RemoteDaemonEngine, supported: HostKind[]): void {
  const kinds = askedHosts(supported, ["ubuntu", "alma", "alpine"]);
  describe.skipIf(!kinds.length)(`${engine} daemon on ${kinds.join(", ")}`, () => {
    let lab: Lab;
    let desktop: Desktop;

    beforeAll(async () => {
      lab = await Lab.open(kinds);
      desktop = lab.desktop(engine);
      await Promise.all(lab.hosts.map((host) => desktop.ready(host)));
    });
    afterAll(async () => {
      await lab?.close();
    });

    const type = (host: LabHost, id: string, text: string) =>
      desktop.remote.client(host.record).request("sendText", { id, text: `${text}\r` });
    const screen = (host: LabHost, id: string, lines = 2_000) => desktop.backend.capture(host.record, id, { lines });
    const shellPid = async (host: LabHost, id: string) => {
      const mark = `pid${Math.random().toString(36).slice(2, 8)}`;
      await type(host, id, `echo ${mark}=$$`);
      const text = await until(
        "the shell's pid",
        () => screen(host, id),
        (value) => new RegExp(`^${mark}=\\d+$`, "mu").test(value),
      );
      return new RegExp(`^${mark}=(\\d+)$`, "mu").exec(text)![1];
    };
    const back = (host: LabHost, timeoutMs: number) => desktop.ready(host, timeoutMs);

    it("keeps sessions of the same name on different hosts apart", async () => {
      const ids = await Promise.all(lab.hosts.map((host) => desktop.session(host, "same")));
      await Promise.all(
        lab.hosts.map((host, index) =>
          type(host, ids[index], `echo only-${host.record.id} > ~/where; echo done-${index}`),
        ),
      );
      await Promise.all(
        lab.hosts.map((host, index) =>
          until(
            "the command to end",
            () => screen(host, ids[index]),
            (text) => text.includes(`\ndone-${index}`),
          ),
        ),
      );
      for (const host of lab.hosts) expect(await host.run("cat ~/where")).toBe(`only-${host.record.id}`);
    });

    it("loses and repeats no output when the link is cut while a command prints", async () => {
      await Promise.all(
        lab.hosts.map(async (host) => {
          const id = await desktop.session(host, "count");
          const pid = await shellPid(host, id);
          const view = await openDaemonPty(desktop.remote.client(host.record), id, 100, 30);
          const ended = new Promise<unknown>((done) => view.onExit(done));
          // Typed differently from what it prints, so only the output itself counts.
          await type(host, id, "clear; for i in $(seq 1 120); do echo n$i; sleep 0.05; done; echo all-'printed'");
          await until(
            "output to start",
            () => screen(host, id),
            (text) => counted(text).length > 10,
          );
          host.link.break("cut");
          expect(await ended).toMatchObject({ reason: "daemon-disconnected" });
          await until(
            "the command to end without us",
            () => host.run("pgrep -f 'slee[p] 0.05' | wc -l"),
            (count) => Number(count) === 0,
            30_000,
          );
          host.link.heal();
          await back(host, 20_000);
          const again = await openDaemonPty(desktop.remote.client(host.record), id, 100, 30);
          let drawn = "";
          again.onData((data) => {
            drawn += data;
          });
          await until(
            "the whole output",
            () => screen(host, id),
            (text) => /^all-printed$/mu.test(text),
          );
          expect(counted(await screen(host, id))).toEqual(oneTo(120));
          await until(
            "the view to be drawn",
            () => drawn,
            (text) => text.includes("all-printed"),
          );
          expect(drawn.match(/all-printed/gu)).toHaveLength(1);
          expect(drawn.match(/n120(?!\d)/gu)).toHaveLength(1);
          again.kill();
          expect(await shellPid(host, id)).toBe(pid);
        }),
      );
    });

    it("never sends a command again when its confirmation is lost, and says when it was not sent", async () => {
      await Promise.all(
        lab.hosts.map(async (host) => {
          const id = await desktop.session(host, "once");
          await host.run(": > ~/effects");
          const rounds = (["mute", "deaf", "mute", "deaf"] as const).map((fault, round) => ({
            fault,
            line: `${fault}-${round}`,
          }));
          for (const { fault, line } of rounds) {
            host.link.break(fault);
            const answer = type(host, id, `echo ${line} >> ~/effects`).then(
              () => "confirmed",
              () => "unconfirmed",
            );
            if (fault === "mute")
              await until(
                `${line} to run`,
                () => host.run("cat ~/effects"),
                (text) => text.includes(line),
              );
            else await sleep(200);
            host.link.break("cut");
            expect(await answer).toBe("unconfirmed");
            host.link.heal();
            await back(host, 20_000);
          }
          await type(host, id, "echo settled >> ~/effects");
          const effects = await until(
            "the shell to settle",
            () => host.run("cat ~/effects"),
            (text) => text.includes("settled"),
          );
          expect(effects.split("\n")).toEqual(["mute-0", "mute-2", "settled"]);
        }),
      );
    });

    it("notices a link that silently swallows everything and recovers once it is back", async () => {
      const [host] = lab.hosts;
      const id = await desktop.session(host, "silent");
      const pid = await shellPid(host, id);
      const view = await openDaemonPty(desktop.remote.client(host.record), id, 100, 30);
      const ended = new Promise<unknown>((done) => view.onExit(done));
      host.link.break("blackhole");
      const started = Date.now();
      await type(host, id, "echo swallowed >> ~/swallowed").catch(() => undefined);
      await ended;
      const noticed = Date.now() - started;
      host.link.heal();
      const healed = Date.now();
      await back(host, 60_000);
      console.log(
        `[lab] ${engine} ${host.record.id}: silent link noticed after ${noticed} ms, back ${Date.now() - healed} ms after it healed`,
      );
      expect(noticed).toBeLessThan(45_000);
      expect(await shellPid(host, id)).toBe(pid);
      expect(Number(await host.run("grep -c swallowed ~/swallowed 2>/dev/null || true"))).toBeLessThanOrEqual(1);
    });

    it("keeps the other hosts quick while one is unreachable", async () => {
      const [down, ...up] = lab.hosts;
      const ids = await Promise.all(up.map((host) => desktop.session(host, "quick")));
      down.link.break("blackhole");
      try {
        void desktop.backend.listSessions(down.record).catch(() => undefined);
        const slowest = Math.max(
          ...(await Promise.all(
            up.map(async (host, index) => {
              const started = Date.now();
              await type(host, ids[index], "echo quick-$((40+2))");
              await until(
                "the echo",
                () => screen(host, ids[index]),
                (text) => /^quick-42$/mu.test(text),
              );
              return Date.now() - started;
            }),
          )),
        );
        expect(slowest).toBeLessThan(2_000);
      } finally {
        down.link.heal();
        await back(down, 90_000);
      }
    });

    it("brings the session and its history back after the daemon is killed", async () => {
      await Promise.all(
        lab.hosts.map(async (host) => {
          const id = await desktop.session(host, "killed");
          await type(host, id, "for i in $(seq 1 30); do echo n$i; done; echo before-kill");
          await until(
            "the output",
            () => screen(host, id),
            (text) => /^before-kill$/mu.test(text),
          );
          await sleep(6_000); // History reaches the disk every few seconds.
          await host.run("pkill -KILL -f 'moshi-daemo[n]|daemon-entr[y]' || true");
          await back(host, 60_000);
          const names = await until(
            "the session list",
            () => desktop.backend.listSessions(host.record),
            (list) => list.some(({ name }) => name === "killed"),
            30_000,
          );
          expect(names.filter(({ name }) => name === "killed")).toHaveLength(1);
          const text = await until(
            "the history",
            () => screen(host, id),
            (value) => value.includes("before-kill"),
            30_000,
          );
          expect(counted(text)).toEqual(oneTo(30));
          expect(await shellPid(host, id)).toMatch(/^\d+$/u);
        }),
      );
    });

    it("brings the session and its history back after the host restarts", async () => {
      await Promise.all(
        lab.hosts.map(async (host) => {
          const id = await desktop.session(host, "rebooted");
          await type(host, id, "for i in $(seq 1 30); do echo n$i; done; echo before-reboot");
          await until(
            "the output",
            () => screen(host, id),
            (text) => /^before-reboot$/mu.test(text),
          );
          await sleep(6_000);
          await host.reboot();
          await back(host, 90_000);
          await until(
            "the session list",
            () => desktop.backend.listSessions(host.record),
            (list) => list.some(({ name }) => name === "rebooted"),
            30_000,
          );
          expect(
            counted(
              await until(
                "the history",
                () => screen(host, id),
                (value) => value.includes("before-reboot"),
                30_000,
              ),
            ),
          ).toEqual(oneTo(30));
          expect(await shellPid(host, id)).toMatch(/^\d+$/u);
        }),
      );
    });

    it("shows two desktops the same terminal and runs each one's input once", async () => {
      const [host] = lab.hosts;
      const other = lab.desktop(engine);
      await other.ready(host);
      const id = await desktop.session(host, "shared");
      expect((await other.backend.listSessions(host.record)).map(({ name }) => name)).toContain("shared");
      await host.run(": > ~/both");
      for (let round = 0; round < 10; round += 1) {
        await type(host, id, `echo a${round} >> ~/both`);
        await other.remote.client(host.record).request("sendText", { id, text: `echo b${round} >> ~/both\r` });
      }
      const lines = (
        await until(
          "both inputs",
          () => host.run("cat ~/both"),
          (text) => text.split("\n").length >= 20,
        )
      ).split("\n");
      expect(lines).toEqual(oneTo(10).flatMap((round) => [`a${round - 1}`, `b${round - 1}`]));
      expect(await other.backend.capture(host.record, id)).toBe(await desktop.backend.capture(host.record, id));
    });
  });
}

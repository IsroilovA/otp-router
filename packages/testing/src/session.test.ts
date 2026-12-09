import { connect } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startSession, type Session } from "./session.js";

const frame = (type: string, ...parts: readonly Buffer[]) => {
  const body = Buffer.concat(parts);
  const header = Buffer.alloc(5);
  header.write(type, 0);
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
};
const text = (value: string) => Buffer.from(`${value}\0`);
const int16 = (value: number) => Buffer.from([value >> 8, value & 0xff]);
const int32 = (value: number) => {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value);
  return buffer;
};
const startup = () => {
  const body = Buffer.concat([int32(196_608), text("user"), text("postgres"), Buffer.from([0])]);
  return Buffer.concat([int32(body.length + 4), body]);
};
const parse = (query: string) => frame("P", text(""), text(query), int16(0));
const bind = frame("B", text(""), text(""), int16(0), int16(0), int16(0));
const execute = frame("E", text(""), int32(0));
const sync = frame("S");

// A raw frontend that collects backend messages so tests control message chunking exactly.
const open = (session: Session) =>
  new Promise<{
    readonly send: (...messages: readonly Buffer[]) => void;
    readonly until: (type: string, count?: number) => Promise<readonly Buffer[]>;
    readonly close: () => void;
  }>((resolve, reject) => {
    const port = Number(new URL(session.url).port);
    const socket = connect(port, "127.0.0.1", () =>
      resolve({
        send: (...messages) => socket.write(Buffer.concat(messages)),
        until: (type, count = 1) =>
          new Promise((done) => {
            const check = () => {
              if (received.filter((message) => message[0] === type.charCodeAt(0)).length < count)
                return;
              socket.off("data", check);
              done([...received]);
            };
            socket.on("data", check);
            check();
          }),
        close: () => socket.destroy(),
      }),
    );
    socket.on("error", reject);
    let pending = Buffer.alloc(0);
    const received: Buffer[] = [];
    socket.prependListener("data", (data: Buffer) => {
      pending = Buffer.concat([pending, data]);
      while (pending.length >= 5 && pending.length >= 1 + pending.readInt32BE(1)) {
        const end = 1 + pending.readInt32BE(1);
        received.push(pending.subarray(0, end));
        pending = pending.subarray(end);
      }
    });
  });

let session: Session;
beforeAll(async () => {
  session = await startSession();
}, 60_000);
afterAll(() => session.close());

it("keeps ownership across an extended-protocol sequence that starts in a chunk ending another", async () => {
  const first = await open(session);
  const second = await open(session);
  first.send(startup());
  await first.until("Z");
  second.send(startup());
  await second.until("Z");
  // Sync completes one sequence; the Parse in the same chunk starts the next one.
  first.send(parse("SELECT 1"), sync, parse("SELECT 'first'"));
  await first.until("1", 2);
  // Another client must not replace the unnamed statement before the first client's Sync.
  second.send(parse("SELECT 'second'"), bind, execute, sync);
  await Promise.race([second.until("Z", 2), new Promise((resume) => setTimeout(resume, 200))]);
  first.send(bind, execute, sync);
  const row = (await first.until("Z", 3)).find((message) => message[0] === "D".charCodeAt(0));
  // DataRow: type, length, column count, column length, then the value.
  expect(row?.subarray(11).toString()).toBe("first");
  await second.until("Z", 2);
  first.close();
  second.close();
});

/// <reference types="emscripten" />
import { createServer, type Socket } from "node:net";
import { PGlite } from "@electric-sql/pglite";

// PGlite runs one PostgreSQL backend session. This local socket server lets the router's pools
// share it: a client owns the session from its first message until PGlite reports ReadyForQuery
// with idle status, so extended-protocol sequences and transactions never interleave.
const SSL_REQUEST = 80_877_103;
const GSSENC_REQUEST = 80_877_104;
const READY_FOR_QUERY = 0x5a;
const IDLE = 0x49;
const TERMINATE = 0x58;

const makeOwnership = () => {
  let owner: number | undefined;
  const waiting: { readonly id: number; readonly resume: () => void }[] = [];
  const release = (id: number): void => {
    if (owner !== id) return;
    const next = waiting.shift();
    owner = next?.id;
    next?.resume();
  };
  return {
    acquire: (id: number): Promise<void> => {
      if (owner === undefined || owner === id) {
        owner = id;
        return Promise.resolve();
      }
      return new Promise((resume) => waiting.push({ id, resume }));
    },
    release,
    drop: (id: number): void => {
      for (let index = waiting.length - 1; index >= 0; index -= 1)
        if (waiting[index]?.id === id) waiting.splice(index, 1);
      release(id);
    },
    owns: (id: number): boolean => owner === id,
  };
};

// Tracks backend messages across chunks and reports whether the last ReadyForQuery was idle.
const makeReadyScanner = () => {
  let pending = Buffer.alloc(0);
  let idle = true;
  return {
    busy: () => {
      idle = false;
    },
    scan: (chunk: Uint8Array): void => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 5) {
        const end = 1 + pending.readInt32BE(1);
        if (pending.length < end) break;
        if (pending[0] === READY_FOR_QUERY) idle = pending[5] === IDLE;
        pending = pending.subarray(end);
      }
    },
    idle: () => idle,
  };
};

export interface Session {
  readonly url: string;
  // Runs work directly on the session while no client owns it.
  readonly exclusive: <A>(work: (database: PGlite) => Promise<A>) => Promise<A>;
  readonly dump: () => Promise<Blob>;
  readonly close: () => Promise<void>;
}

export const startSession = async (snapshot?: Blob): Promise<Session> => {
  const database = await PGlite.create(snapshot === undefined ? {} : { loadDataDir: snapshot });
  const ownership = makeOwnership();
  const sockets = new Set<Socket>();
  let nextId = 1;
  const connect = (socket: Socket): void => {
    const id = nextId;
    nextId += 1;
    sockets.add(socket);
    socket.setNoDelay(true);
    const ready = makeReadyScanner();
    let input = Buffer.alloc(0);
    let started = false;
    let chain = Promise.resolve();
    const run = async (message: Uint8Array): Promise<void> => {
      await ownership.acquire(id);
      // Mark busy as each message executes: an earlier Sync in the same chunk must not
      // release ownership after a later Parse has started the next sequence.
      ready.busy();
      await database.execProtocolRawStream(message, {
        onRawData: (data) => {
          ready.scan(data);
          if (socket.writable) socket.write(data);
        },
      });
      if (ready.idle()) ownership.release(id);
    };
    const enqueue = (message: Uint8Array): void => {
      chain = chain
        .then(() => run(message))
        .catch(() => {
          socket.destroy();
        });
    };
    // Returns the next complete frontend message, or undefined until more bytes arrive.
    const take = (): Uint8Array | "skip" | undefined => {
      const header = started ? 5 : 8;
      if (input.length < header) return undefined;
      const length = started ? 1 + input.readInt32BE(1) : input.readInt32BE(0);
      if (input.length < length) return undefined;
      const message = new Uint8Array(input.subarray(0, length));
      input = input.subarray(length);
      if (started) return message;
      const code = Buffer.from(message).readInt32BE(4);
      if (code === SSL_REQUEST || code === GSSENC_REQUEST) {
        socket.write("N");
        return "skip";
      }
      started = true;
      return message;
    };
    socket.on("data", (data: Buffer) => {
      input = Buffer.concat([input, data]);
      for (let message = take(); message !== undefined; message = take()) {
        if (message === "skip") continue;
        // Never forward Terminate: it would end the only backend session.
        if (message[0] === TERMINATE) {
          socket.end();
          return;
        }
        enqueue(message);
      }
    });
    socket.on("close", () => {
      sockets.delete(socket);
      chain = chain
        .then(async () => {
          if (ownership.owns(id) && database.isInTransaction()) await database.exec("ROLLBACK");
          ownership.drop(id);
        })
        .catch(() => undefined);
    });
    socket.on("error", () => socket.destroy());
  };
  const server = createServer(connect);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("PGlite session server has no TCP address");
  const exclusiveId = 0;
  return {
    url: `postgres://postgres:postgres@127.0.0.1:${String(address.port)}/postgres`,
    exclusive: async (work) => {
      await ownership.acquire(exclusiveId);
      try {
        return await work(database);
      } finally {
        ownership.release(exclusiveId);
      }
    },
    dump: () => database.dumpDataDir("none"),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await database.close();
    },
  };
};

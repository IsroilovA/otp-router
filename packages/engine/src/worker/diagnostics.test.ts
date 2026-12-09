import { expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, Logger } from "effect";
import { SqlError } from "effect/sql";
import { observeJob } from "./diagnostics.js";

it.effect(
  "redacts worker failures while distinguishing expected errors, defects and interruption",
  () =>
    Effect.gen(function* () {
      const sensitive = "credential=private code=123456 recipient=+14155552671";
      const output: string[] = [];
      const captureLogs = Logger.layer([
        Logger.map(Logger.formatJson, (line) => output.push(line)),
      ]);
      const cases = [
        {
          effect: Effect.fail(
            new SqlError.SqlError({
              reason: new SqlError.ConnectionError({ message: sensitive, cause: sensitive }),
            }),
          ),
          category: "database_connection",
        },
        { effect: Effect.die(new Error(sensitive)), category: "defect" },
        { effect: Effect.interrupt, category: "interrupted" },
      ];
      for (const entry of cases) {
        output.length = 0;
        const exit = yield* observeJob(entry.effect, {
          queue: "otp-delivery-v1",
          jobId: "job-1",
        }).pipe(Effect.exit, Effect.provide(captureLogs));
        expect(Exit.isFailure(exit)).toBe(true);
        if (!Exit.isFailure(exit)) throw new Error("Expected failure");
        expect(Cause.hasDies(exit.cause)).toBe(entry.category === "defect");
        expect(Cause.hasInterruptsOnly(exit.cause)).toBe(entry.category === "interrupted");
        if (entry.category === "database_connection")
          expect(Cause.findErrorOption(exit.cause)).toMatchObject({
            _tag: "Some",
            value: { _tag: "QueueOperationError" },
          });
        const logs = output.join("\n");
        expect(logs).toContain(`"failureCategory":"${entry.category}"`);
        expect(logs).toContain('"jobId":"job-1"');
        expect(logs).toContain('"queue":"otp-delivery-v1"');
        expect(logs).not.toContain(sensitive);
        expect(JSON.stringify(exit)).not.toContain(sensitive);
      }
    }),
);

import { Effect, Schema } from "effect";
import { DomainError } from "../errors.js";

/** Reject a malformed service request, including unknown properties. */
export const decodeRequest = <A, I>(schema: Schema.Codec<A, I>, input: A) =>
  Schema.decodeUnknownEffect(schema)(input, { onExcessProperty: "error" }).pipe(
    Effect.mapError(() => new DomainError({ code: "invalid_request" })),
  );

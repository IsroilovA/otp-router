import { deliveryTransaction as transaction } from "./transaction.js";
import { lockProject } from "../projects/store.js";
import { SqlClient } from "effect/sql";
import { Effect } from "effect";
import type { RuntimeConfiguration } from "../config/config.js";
import { lockOperation } from "./store.js";
import { findAttemptReference, findIntent, routeFacts } from "./read.js";
import type { Attempt } from "./records.js";
import { availableProviders, intentEligible, loadSendFacts, nextProvider } from "./eligibility.js";
import { schedule } from "./schedule.js";
import { decideOutcome, type Outcome } from "./decision.js";
import {
  appendEvidence,
  requireAttempt,
  routeStep,
  sendCount,
  suppressPendingAttempts,
  transitionAttempt,
  updateOperation,
  type LockedOperation,
} from "./work.js";

export type { Outcome } from "./decision.js";

const advance = (config: RuntimeConfiguration, locked: LockedOperation, failed: Attempt) =>
  Effect.gen(function* () {
    const { operation, time } = locked;
    const { policy } = operation.snapshot;
    if (policy.fallback !== "confirmed_failure" || sendCount(locked) >= policy.maxSends) return;
    const route = yield* routeFacts(locked);
    const intent = yield* findIntent(failed.intent_id);
    if (!intentEligible(route, intent)) return;
    const facts = yield* loadSendFacts(config.settings, operation.recipient_token, { route, time });
    const next = nextProvider(availableProviders(facts, operation, intent), failed.route_position, {
      earliest: time,
      expiresAt: operation.expires_at,
    });
    if (next === undefined || next.retryAt !== undefined) return;
    yield* schedule(locked, {
      position: next.position,
      reason: "fallback",
      intentId: failed.intent_id,
    });
  });
export const mergeOutcome = (
  config: RuntimeConfiguration,
  locked: LockedOperation,
  attemptId: string,
  outcome: Outcome,
) =>
  Effect.gen(function* () {
    const attempt = appendEvidence(locked, yield* requireAttempt(locked, attemptId), outcome);
    const { operation } = locked;
    const decision = decideOutcome(operation, attempt, outcome);
    if (outcome.retryAt !== undefined) {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO otp_router.provider_restrictions(provider_instance_id,retry_at) VALUES (${routeStep(locked, attempt).providerInstanceId},${outcome.retryAt}) ON CONFLICT (provider_instance_id) DO UPDATE SET retry_at = GREATEST(provider_restrictions.retry_at,EXCLUDED.retry_at)`;
    }
    const invocation = outcome.notInvoked === true ? "not_invoked" : attempt.invocation;
    const next = transitionAttempt(
      locked,
      attempt,
      decision.applies ? { invocation, ...decision.evidence } : { invocation },
    );
    if (!decision.applies) return;
    if (operation.state === "active" && decision.changed) locked.stale = true;
    if (decision.stopAutomatic)
      updateOperation(locked, {
        automatic_stopped: true,
        recipient_invalid: decision.recipientInvalid,
      });
    if (decision.suppressPending === "all") suppressPendingAttempts(locked);
    else if (decision.suppressPending === "fallback") suppressPendingAttempts(locked, "fallback");
    if (decision.advance) yield* advance(config, locked, next);
  });

export const recordOutcome = (config: RuntimeConfiguration, id: string, outcome: Outcome) =>
  transaction(
    config,
    Effect.gen(function* () {
      const reference = yield* findAttemptReference(id);
      yield* lockProject(reference.project_id);
      yield* mergeOutcome(config, yield* lockOperation(reference.id), id, outcome);
    }),
  );

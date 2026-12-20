import { type Context, Effect, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { ProviderCallbackError, ProviderCallbacks } from "@otp-router/engine";
import { Router } from "@otp-router/engine/challenges";
import { Delivery } from "@otp-router/engine/delivery";
import { DeliveryHistory } from "@otp-router/engine/history";
import { Projects } from "@otp-router/engine/projects";
import { RuntimeAdministration } from "@otp-router/engine/runtime";
import {
  type HttpTransportOptions,
  makeApplicationHttpLayer,
} from "../apps/server/src/http/transport.js";

export interface HttpServices {
  readonly projects: Context.Service.Shape<typeof Projects>;
  readonly runtime: Context.Service.Shape<typeof RuntimeAdministration>;
  readonly router: Context.Service.Shape<typeof Router>;
  readonly delivery: Context.Service.Shape<typeof Delivery>;
  readonly history: Context.Service.Shape<typeof DeliveryHistory>;
  readonly callbacks?: Context.Service.Shape<typeof ProviderCallbacks>;
}

const unknownInstance = () => Effect.fail(new ProviderCallbackError({ code: "unknown_instance" }));

/** The production HTTP layer over explicitly supplied engine services. */
export const testHttpLayer = (options: HttpTransportOptions, services: HttpServices) =>
  makeApplicationHttpLayer(options).pipe(
    HttpRouter.provideRequest(
      Layer.mergeAll(
        Layer.succeed(Projects, services.projects),
        Layer.succeed(RuntimeAdministration, services.runtime),
        Layer.succeed(Router, services.router),
        Layer.succeed(Delivery, services.delivery),
        Layer.succeed(DeliveryHistory, services.history),
        Layer.succeed(
          ProviderCallbacks,
          services.callbacks ?? { decode: unknownInstance, ingest: unknownInstance },
        ),
      ),
    ),
  );

export const testWebHandler = (options: HttpTransportOptions, services: HttpServices) =>
  HttpRouter.toWebHandler(
    testHttpLayer(options, services).pipe(Layer.provide(HttpServer.layerServices)),
    { disableLogger: true },
  );

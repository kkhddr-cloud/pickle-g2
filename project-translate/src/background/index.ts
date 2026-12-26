/**
 * 피클 G2 실시간 번역 — background entry point.
 * The MentraOS host evaluates this bundle in a per-miniapp JSContext and
 * calls the handler registered below. All logic lives in ./app.ts.
 */

import {registerMiniapp} from "@mentra/miniapp/background"
import "../shared/channels"
import type {Channels} from "../shared/channels"
import {startMiniapp} from "./app"

registerMiniapp<Channels>((session) => startMiniapp(session))

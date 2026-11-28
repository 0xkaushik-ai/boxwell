// Compile-time only: fails `npm run typecheck` if the real SDKs drift from what the adapters expect.
import type * as E2B from "e2b";
import type { Daytona, Sandbox as DaytonaSandbox } from "@daytonaio/sdk";
import type { E2BSdkLike, E2BSandboxLike, DaytonaClientLike, DaytonaSandboxLike } from "../src/index.js";

type Assert<T extends true> = T;
export type E2BSandboxOk = Assert<E2B.Sandbox extends E2BSandboxLike ? true : false>;
export type DaytonaSandboxOk = Assert<DaytonaSandbox extends DaytonaSandboxLike ? true : false>;
export type DaytonaClientOk = Assert<Daytona extends DaytonaClientLike ? true : false>;
export type E2BStaticOk = Assert<typeof E2B.Sandbox extends E2BSdkLike["Sandbox"] ? true : false>;

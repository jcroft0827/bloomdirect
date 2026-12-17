import mongoose from "mongoose";
import { isStripeTestCheckout, authorizeSandboxToken, isApprovedSandboxDatabase } from "../payments/checkoutPaymentPolicy";

/** Private scripted tests retain their token, but must use the same isolated database. */
export function authorizeCouponSandboxPreparation({
  token,
  paymentProvider,
  env = process.env,
}: {
  token: string;
  paymentProvider: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  return authorizeSandboxToken({ token, paymentProvider, env, databaseReady: couponOwnerSandboxDatabaseReady() });
}

/**
 * This deployment's existing development Atlas URI has no database pathname;
 * Mongoose therefore uses its default `test` database. Bind that fallback to
 * the known development cluster instead of accepting any URI as a safe test DB.
 * Do not infer safety solely from NODE_ENV or the existence of MONGODB_URI.
 */
export function couponOwnerSandboxDatabaseReady({
  mongoUri = process.env.MONGODB_URI,
  databaseName = mongoose.connection.db?.databaseName,
  connected = mongoose.connection.readyState === 1,
}: {
  mongoUri?: string;
  databaseName?: string;
  connected?: boolean;
} = {}): boolean {
  return isApprovedSandboxDatabase({ mongoUri, databaseName, connected });
}

/** UI-based test payments must be owner-authenticated by the API route.
 * Never infer test safety from `npm run dev` alone.
 */
export function couponOwnerUiSandboxReady(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    isStripeTestCheckout(env) &&
    couponOwnerSandboxDatabaseReady()
  );
}

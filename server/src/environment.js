import flow from "dotenv-flow";
import { z } from "zod";

const mode = process.env.NODE_ENV || "development";
flow.config({
  node_env: { dev: "development", prod: "production" }[mode] || mode,
  silent: true,
});
z.object({
  PORT: z.coerce.number().int().min(1).max(65535).optional(),
  STELLAR_RPC_URL: z.string().url().optional(),
  REQUEST_SIGNING_MAX_AGE_SECONDS: z.coerce
    .number()
    .int()
    .positive()
    .optional(),
  REDIS_URL: /^1$|^true$|^yes$|^on$/i.test(
    process.env.REQUEST_SIGNING_ENABLED || "",
  )
    ? z
        .string()
        .url()
        .regex(/^rediss?:\/\//)
    : z.string().optional(),
}).parse(process.env);

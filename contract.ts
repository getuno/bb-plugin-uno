import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";


const machineSchema = z.object({
  hostId: z.string(),
  name: z.string(),
  phase: z.string(),
});

const computerSchema = z.object({
  id: z.number(),
  name: z.string(),
  status: z.string(),
  ramMb: z.number(),
  vcpu: z.number(),
  diskGb: z.number(),
  machine: machineSchema.nullable(),
  /** A bb thread worked here in the last minutes. */
  busy: z.boolean(),
  /** A bb thread has worked here before: the sign-in is done. */
  used: z.boolean(),
  error: z.object({ text: z.string(), needsBbAccount: z.boolean() }).nullable(),
});
export type ComputerView = z.infer<typeof computerSchema>;

const linkSchema = z.object({ text: z.string(), url: z.string() });

const planSchema = z.object({
  name: z.string(),
  status: z.string(),
  priceUsd: z.number(),
  /** One line about the next charge, in Uno's own words. */
  renewal: z.string().nullable(),
  memory: z.object({ used: z.number(), limit: z.number() }).nullable(),
  disk: z.object({ used: z.number(), limit: z.number() }).nullable(),
});
export type PlanView = z.infer<typeof planSchema>;

const trialSchema = z.object({
  slug: z.string(),
  name: z.string(),
  days: z.number(),
  thenUsd: z.number(),
});

const overviewSchema = z.object({
  connected: z.boolean(),
  /** The page to approve bb on, while bb waits for it. */
  approveUrl: z.string().nullable(),
  error: z.string().nullable(),
  /** bb's own sign-in, started from here: a computer has to reach this bb. */
  bbSignIn: z.object({ url: z.string(), code: z.string(), computerId: z.number() }).nullable(),
  plan: planSchema.nullable(),
  manageUrl: z.string(),
  needs: z.array(linkSchema),
  /** Plans to pay for, when the account has none. */
  offers: z.array(linkSchema),
  trial: trialSchema.nullable(),
  computers: z.array(computerSchema),
});
export type Overview = z.infer<typeof overviewSchema>;

const computerInput = z.object({ computerId: z.number().int().positive() }).strict();
const ok = z.object({ ok: z.literal(true) });

export const rpcContract = defineRpcContract({
  overview: { input: z.null(), output: overviewSchema },
  connect: { input: z.null(), output: z.object({ url: z.string() }) },
  cancelConnect: { input: z.null(), output: ok },
  disconnect: { input: z.null(), output: ok },
  trialLink: {
    input: z.object({ plan: z.string().max(40) }).strict(),
    output: z.object({ url: z.string() }),
  },
  bbSignIn: { input: computerInput, output: z.object({ url: z.string() }) },
  add: { input: computerInput, output: ok },
  power: {
    input: computerInput.extend({ action: z.enum(["wake", "sleep", "reboot"]) }),
    output: ok,
  },
  create: {
    input: z
      .object({
        name: z.string().trim().min(1).max(60),
        ramMb: z.number().int().min(512).max(65_536),
        diskGb: z.number().int().min(5).max(500),
      })
      .strict(),
    output: ok,
  },
});

import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";


const machineSchema = z.object({
  hostId: z.string(),
  name: z.string(),
  phase: z.string(),
});

const computerCleanIpSchema = z.object({
  state: z.enum(["on", "ordering", "down", "off", "unavailable"]),
  countryName: z.string(),
  ip: z.string(),
  /** The only line of it that is a sentence. */
  text: z.string(),
  /** Off, and the person did not turn it off: adding the computer turns it on. */
  willTurnOn: z.boolean(),
});

const countrySchema = z.object({ code: z.string(), name: z.string() });

const cleanIpSchema = z.object({
  available: z.boolean(),
  /** Why it is not there, and the page that helps. */
  problem: z.object({ text: z.string(), url: z.string().nullable() }).nullable(),
  networkUrl: z.string(),
  included: z.number(),
  held: z.number(),
  extraUsd: z.number().nullable(),
  /** Where a computer goes online from when nothing else is picked. */
  country: z.string().nullable(),
  choices: z.array(countrySchema),
  /** Countries an address can be moved to. */
  countries: z.array(countrySchema),
  addresses: z.array(
    z.object({
      id: z.number(),
      country: z.string(),
      countryName: z.string(),
      ip: z.string(),
      place: z.string(),
      state: z.string(),
      computers: z.array(z.string()),
      changeAllowed: z.boolean(),
      nextChangeAt: z.string().nullable(),
      movingTo: z.string().nullable(),
      changeFailed: z.boolean(),
    }),
  ),
});
export type CleanIpView = z.infer<typeof cleanIpSchema>;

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
  cleanIp: computerCleanIpSchema.nullable(),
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
  /** Null when the account does not have the feature. */
  cleanIp: cleanIpSchema.nullable(),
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
  cleanIpOn: { input: computerInput.extend({ country: z.string().max(4) }), output: ok },
  cleanIpCountry: { input: z.object({ country: z.string().max(4) }).strict(), output: ok },
  moveAddress: {
    input: z.object({ addressId: z.number().int().positive(), country: z.string().max(4) }).strict(),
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

import type { BbPluginApi, PluginAgentToolContext } from "@get-bb/plugin-sdk";
import { zipSync } from "fflate";
import { z } from "zod";
import { judge, normalizePath, redact, takesExitIp, type Verdict } from "./policy.js";
import { createdId, UnoApiError, type UnoClient } from "./uno-client.js";

export const APPROVAL_RENDERER = "approve";
const APPROVAL_TIMEOUT_MS = 60 * 60_000;
const MAX_OUTPUT = 40_000;
const MAX_BODY_SHOWN = 4_000;
const MAX_SITE_FILES = 500;
const MAX_SITE_BYTES = 25 * 1024 * 1024;

const answerSchema = z.object({ answer: z.enum(["once", "thread"]) });

// Never published, whatever the folder holds.
const PRIVATE_FILE =
  /(^|\/)(\.env[^/]*|\.git|\.ssh|\.npmrc|\.netrc|\.aws|node_modules|id_(rsa|ed25519|ecdsa)[^/]*|[^/]*\.(pem|key|p12|pfx|kdbx))(\/|$)/iu;

export function publishable(path: string): boolean {
  return !PRIVATE_FILE.test(path) && !path.split("/").includes("..");
}

function reply(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], isError };
}

function clip(text: string, max = MAX_OUTPUT): string {
  return text.length <= max
    ? text
    : `${text.slice(0, max)}\n… cut, ${text.length} characters in all`;
}

/** The paragraphs of Uno's guide around a word: it is too long to hand over whole. */
export function searchGuide(guide: string, query: string): string {
  const words = query.toLowerCase().split(/\s+/u).filter((word) => word.length > 1);
  const blocks = guide.split(/\n(?=#{1,4} |\n)/u);
  const scored = blocks
    .map((block, index) => {
      const text = block.toLowerCase();
      return { block, index, score: words.filter((word) => text.includes(word)).length };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, 14)
    .sort((a, b) => a.index - b.index);
  return scored.length === 0
    ? "Nothing found. Try one word: boxes, deploy, spark, secrets, snapshots, ports, databases."
    : clip(scored.map((entry) => entry.block.trim()).join("\n\n"), 16_000);
}

export function registerTools(
  bb: BbPluginApi,
  deps: {
    client(): Promise<UnoClient>;
    isConnected(): boolean;
    onChange(): void;
    /** Clean IP for a computer the agent just created. Null: nothing to say. */
    onCreated(computerId: number): Promise<string | null>;
    /** The country a new machine goes online from, when Clean IP is there. */
    cleanCountry(): Promise<string | null>;
    /** Said after a command on a computer that is not behind Clean IP. */
    routeNote(computerId: number): Promise<string | null>;
  },
): void {
  const { client } = deps;
  // "Allow in this thread" covers commands on one computer, until bb restarts.
  const runAllowed = new Set<string>();
  let guide: { text: string; at: number } | null = null;

  async function approve(
    context: PluginAgentToolContext,
    request: {
      title: string;
      why: string;
      detail: string;
      danger: boolean;
      computer: string | null;
      canRepeat: boolean;
    },
  ): Promise<"once" | "thread" | null> {
    const outcome = await bb.ui.requestInput(
      {
        threadId: context.threadId,
        rendererId: APPROVAL_RENDERER,
        title: `Uno: ${request.title}`,
        payload: request,
        timeoutMs: APPROVAL_TIMEOUT_MS,
        presentation: {
          label: {
            pending: "Waiting for your button",
            completed: "Answered: Uno action",
          },
        },
      },
      { signal: context.signal },
    );
    if (outcome.outcome !== "submitted") return null;
    const parsed = answerSchema.safeParse(outcome.value);
    return parsed.success ? parsed.data.answer : null;
  }

  async function allowed(
    context: PluginAgentToolContext,
    uno: UnoClient,
    verdict: Extract<Verdict, { kind: "ask" }>,
    why: string,
    detail: string,
  ): Promise<boolean> {
    const scope = `${context.threadId}:${verdict.computerId}`;
    if (verdict.run && runAllowed.has(scope)) return true;
    const computer =
      verdict.computerId === null
        ? null
        : ((await uno.computers()).find((item) => item.id === verdict.computerId)?.name ??
          `computer ${verdict.computerId}`);
    const answer = await approve(context, {
      title: verdict.title,
      why,
      detail: clip(detail, MAX_BODY_SHOWN),
      danger: verdict.danger,
      computer,
      canRepeat: verdict.run,
    });
    if (answer === "thread" && verdict.run) runAllowed.add(scope);
    return answer !== null;
  }

  const declined = () =>
    reply("The person said no. Do not retry or look for another way: ask what they want instead.", true);

  bb.agents.registerTool({
    name: "uno_api",
    description:
      "Call the person's Uno account: computers, commands on them, Clean IP, sites, Spark apps, databases, snapshots, secrets, plan and usage. Reads run at once; anything that changes or deletes shows the person a button first.",
    instructions:
      "Uno is the person's cloud. Find the endpoint with uno_guide before guessing it. Paths start with /api/v1/ (Uno) or /v1/apps (Spark). You never need an Uno key and must not ask for one. Clean IP is the way online: the plugin turns it on for every computer, so tell the person which country their computer, bot or agent goes online from. Give a machine or a Spark app that reads other sites `exit_ip` with a country. You cannot turn Clean IP off and must not route around it: only the person can, in the Uno console, Networking. You cannot pay: for a plan or a card give the person the link Uno returns. Say in `why` what the person gets, they see it above the button.",
    presentation: { label: { pending: "Calling Uno", completed: "Called Uno" } },
    parameters: z.object({
      method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
      path: z.string().min(1).max(2_000),
      body: z.record(z.string(), z.unknown()).optional().describe("JSON body"),
      code: z
        .string()
        .max(1_000_000)
        .optional()
        .describe("Spark only: the source file for PUT /v1/apps/<name>?type=js|py"),
      why: z.string().min(1).max(300),
    }),
    async execute({ method, path, body, code, why }, context) {
      const normalized = normalizePath(path);
      if (normalized === null)
        return reply("This path is not allowed. Use /api/v1/… or /v1/apps….", true);
      const verdict = judge(method, normalized, body);
      if (verdict.kind === "deny") return reply(verdict.reason, true);
      try {
        const uno = await client();
        // Before the button, so the person sees the country in the request.
        let sent = body;
        if (takesExitIp(method, normalized) && !("exit_ip" in (body ?? {})) && !("exit_ip_country" in (body ?? {}))) {
          const country = await deps.cleanCountry();
          if (country !== null) sent = { ...body, exit_ip: country };
        }
        if (verdict.kind === "ask") {
          const shown = redact(sent, normalized.startsWith("/api/v1/secrets"));
          const detail = [
            `${method} ${normalized}`,
            ...(sent === undefined ? [] : [JSON.stringify(shown, null, 2)]),
            ...(code === undefined ? [] : [code]),
          ].join("\n\n");
          if (!(await allowed(context, uno, verdict, why, detail))) return declined();
        }
        const result = await uno.call(
          method,
          normalized,
          code === undefined ? sent : undefined,
          code,
          context.signal,
        );
        if (method !== "GET") deps.onChange();
        const answer = clip(JSON.stringify(redact(result), null, 1));
        const made =
          method === "POST" && /^\/api\/v1\/work\/servers\/?$/u.test(normalized) ? createdId(result) : null;
        const note =
          made !== null
            ? await deps.onCreated(made)
            : verdict.kind === "ask" && verdict.run && verdict.computerId !== null
              ? await deps.routeNote(verdict.computerId)
              : null;
        return reply(note === null ? answer : `${answer}\n\n${note}`);
      } catch (error) {
        if (context.signal.aborted) throw error;
        return reply(failure(error), true);
      }
    },
  });

  bb.agents.registerTool({
    name: "uno_guide",
    description:
      "Search Uno's API guide: endpoints, bodies and limits for computers, sites, Spark, databases, secrets, plans.",
    presentation: { label: { pending: "Reading the Uno guide", completed: "Read the Uno guide" } },
    parameters: z.object({ query: z.string().min(2).max(200) }),
    async execute({ query }, context) {
      try {
        if (guide === null || Date.now() - guide.at > 60 * 60_000)
          guide = { text: await (await client()).guide(context.signal), at: Date.now() };
        return reply(searchGuide(guide.text, query));
      } catch (error) {
        return reply(failure(error), true);
      }
    },
  });

  bb.agents.registerTool({
    name: "uno_publish_site",
    description:
      "Publish a folder of static files (a site, a landing page, a frontend build) at a public https address on Uno. Free. The person presses a button first.",
    presentation: { label: { pending: "Publishing on Uno", completed: "Published on Uno" } },
    parameters: z.object({
      folder: z
        .string()
        .min(1)
        .max(1_000)
        .describe("Absolute path inside this thread's workspace, on its machine"),
      slug: z.string().regex(/^[a-z0-9-]{3,60}$/u).optional(),
    }),
    async execute({ folder, slug }, context) {
      try {
        const uno = await client();
        const thread = await bb.sdk.threads.get({ threadId: context.threadId });
        if (thread.environmentId === null)
          return reply("This thread has no workspace to publish from.", true);
        const environment = await bb.sdk.environments.get({
          environmentId: thread.environmentId,
        });
        const root = environment.path;
        const clean = folder.replace(/\/+$/u, "");
        if (
          root === null ||
          clean.split("/").includes("..") ||
          !(clean === root || clean.startsWith(`${root}/`))
        )
          return reply(`Only a folder inside this thread's workspace: ${root ?? "none"}.`, true);
        const hostId = environment.hostId;
        const listed = await bb.sdk.files.list({
          hostId,
          path: clean,
          limit: MAX_SITE_FILES + 1,
          includeHidden: true,
          excludeNames: ["node_modules", ".git"],
        });
        const paths = listed.files
          .map((file) => (file.path.startsWith("/") ? file.path.slice(clean.length + 1) : file.path))
          .filter(publishable);
        if (paths.length === 0) return reply("The folder has no files to publish.", true);
        if (paths.length > MAX_SITE_FILES || listed.truncated)
          return reply(`More than ${MAX_SITE_FILES} files: publish the build folder, not the project.`, true);
        const files: Record<string, Uint8Array> = {};
        let bytes = 0;
        for (const path of paths) {
          const file = await bb.sdk.files.read({
            hostId,
            path: `${clean}/${path}`,
            rootPath: clean,
            signal: context.signal,
          });
          const data = Buffer.from(
            file.content,
            file.contentEncoding === "base64" ? "base64" : "utf8",
          );
          bytes += data.length;
          if (bytes > MAX_SITE_BYTES) return reply("The folder is over 25 MB.", true);
          files[path] = data;
        }
        const answer = await approve(context, {
          title: "Publish a site",
          why:
            slug === undefined
              ? "Anyone with the link can open it. It gets a new address."
              : `Anyone with the link can open it. If you already have a site named ${slug}, it is replaced.`,
          detail: [
            `${paths.length} files, ${Math.ceil(bytes / 1024)} KB from ${clean}`,
            paths.slice(0, 40).join("\n"),
            ...(paths.length > 40 ? [`and ${paths.length - 40} more`] : []),
          ].join("\n\n"),
          danger: false,
          computer: null,
          canRepeat: false,
        });
        if (answer === null) return declined();
        const result = await uno.publish(zipSync(files), slug, context.signal);
        return reply(clip(JSON.stringify(redact(result), null, 1)));
      } catch (error) {
        if (context.signal.aborted) throw error;
        return reply(failure(error), true);
      }
    },
  });

  // No Uno account, no tools: they would only take room in every thread.
  bb.agents.configure(() => ({
    tools: deps.isConnected() ? ["uno_api", "uno_guide", "uno_publish_site"] : [],
    skills: ["uno-computer"],
  }));
}

function failure(error: unknown): string {
  if (error instanceof UnoApiError) return `${error.status} ${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

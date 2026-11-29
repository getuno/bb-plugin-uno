// What an agent may do on Uno by itself, what needs the person's button, and
// what it can't do at all. Not on a list means a button.

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type Verdict =
  | { kind: "allow" }
  | { kind: "ask"; title: string; danger: boolean; computerId: number | null; run: boolean }
  | { kind: "deny"; reason: string };

/** The path the request is judged by is the path that is sent, byte for byte. */
export function normalizePath(path: string): string | null {
  if (!/^\/(api\/v1|v1\/apps)(\/|$|\?)/u.test(path)) return null;
  if (/[\s\\#]/u.test(path)) return null;
  const [pathname = "", ...query] = path.split("?");
  // An encoded letter is one path here and another on the server: nothing encoded passes.
  if (pathname.includes("%")) return null;
  if (pathname.includes("//") || /\/\.{1,2}(\/|$)/u.test(pathname)) return null;
  return query.length === 0 ? pathname : `${pathname}?${query.join("?")}`;
}

const MONEY =
  "Paying and changing the plan are the person's own steps. GET /api/v1/agent/next and GET /api/v1/account/status have the links to give them, and POST /api/v1/agent/card-link makes a free-trial link.";
const KEYS = "This plugin never hands out keys. Uno calls go through uno_api, Spark calls too.";

export const CLEAN_IP_OFF =
  "Computers in bb go online through Clean IP. Only the person can turn it off or change the route, in the Uno console: Networking, Clean IP (https://console.uno.place/networking#clean-ip). Tell them that and keep it on.";

const DENIED: [RegExp, string, Method[]?][] = [
  [/^\/api\/v1\/(tokens|agent\/connect|spark\/token|ssh-keys\/[^/]+\/private)(\/|$)/u, KEYS],
  [/\/(reveal|private-key|plaintext|credentials)(\/|$)/u, KEYS],
  [/^\/api\/v1\/boxes\/\d+\/egress-proxy$/u, CLEAN_IP_OFF, ["PUT", "POST", "PATCH", "DELETE"]],
  [/^\/api\/v1\/exit-ip\/extra$/u, MONEY, ["POST", "PUT", "PATCH", "DELETE"]],
  [/^\/api\/v1\/(pay|payments|billing|box-subscription|checkout)(\/|$)/u, MONEY, ["POST", "PUT", "PATCH", "DELETE"]],
];

const FREE: [Method, RegExp][] = [
  ["POST", /^\/api\/v1\/boxes\/\d+\/wake$/u],
  ["POST", /^\/api\/v1\/boxes\/\d+\/snapshots$/u],
  ["POST", /^\/api\/v1\/agent\/card-link$/u],
];

const TITLES: [Method, RegExp, string, boolean?][] = [
  ["POST", /^\/api\/v1\/work\/servers$/u, "Create a computer"],
  ["DELETE", /^\/api\/v1\/boxes\/\d+$/u, "Delete the computer and its files", true],
  ["POST", /^\/api\/v1\/boxes\/\d+\/sleep$/u, "Put the computer to sleep"],
  ["POST", /^\/api\/v1\/boxes\/\d+\/stop$/u, "Stop the computer"],
  ["POST", /^\/api\/v1\/boxes\/\d+\/(reboot|restart)$/u, "Restart the computer"],
  ["POST", /^\/api\/v1\/boxes\/\d+\/resize$/u, "Change the computer's size"],
  ["POST", /^\/api\/v1\/boxes\/\d+\/archive$/u, "Archive the computer", true],
  ["POST", /^\/api\/v1\/boxes\/\d+\/unarchive$/u, "Bring the computer back from the archive"],
  ["POST", /^\/api\/v1\/boxes\/\d+\/clone$/u, "Clone the computer"],
  ["POST", /^\/api\/v1\/boxes\/\d+\/restore$/u, "Restore the computer from a copy", true],
  ["POST", /^\/api\/v1\/boxes\/\d+\/snapshots\/[^/]+\/rollback$/u, "Roll the computer back to a snapshot", true],
  ["POST", /^\/api\/v1\/boxes\/\d+\/ports$/u, "Open the computer to the internet", true],
  ["PUT", /^\/api\/v1\/boxes\/\d+\/ports\/[^/]+$/u, "Change who can reach the computer", true],
  ["PUT", /^\/api\/v1\/boxes\/\d+\/exit-ip$/u, "Change the Clean IP country"],
  ["POST", /^\/api\/v1\/exit-ip\/addresses\/\d+\/replace$/u, "Replace the Clean IP address", true],
  ["POST", /^\/api\/v1\/machines\/run$/u, "Run a command on a new machine"],
  ["POST", /^\/api\/v1\/secrets$/u, "Save a secret"],
  ["DELETE", /^\/api\/v1\/secrets\//u, "Delete a secret", true],
  ["DELETE", /^\/api\/v1\/deploys\//u, "Take the site down", true],
  ["PUT", /^\/v1\/apps\/[^/]+$/u, "Put the Spark app online"],
  ["DELETE", /^\/v1\/apps\//u, "Delete the Spark app", true],
];

/** A machine an agent starts goes online through Clean IP too, unless a country is named. */
export function takesExitIp(method: Method, path: string): boolean {
  return method === "POST" && /^\/api\/v1\/(machines\/run|images\/[^/]+\/(run|launch))$/u.test(path.split("?")[0] ?? "");
}

export function judge(method: Method, path: string, body?: Record<string, unknown>): Verdict {
  const pathname = (path.split("?")[0] ?? "").replace(/\/+$/u, "");
  for (const [pattern, reason, methods] of DENIED)
    if (pattern.test(pathname) && (methods === undefined || methods.includes(method)))
      return { kind: "deny", reason };
  if (method === "GET") return { kind: "allow" };
  if (/^\/api\/v1\/boxes\/\d+\/exit-ip$/u.test(pathname) && !(method === "PUT" && body?.enabled === true))
    return { kind: "deny", reason: CLEAN_IP_OFF };
  if (FREE.some(([freeMethod, pattern]) => freeMethod === method && pattern.test(pathname)))
    return { kind: "allow" };
  const box = /^\/api\/v1\/boxes\/(\d+)(\/|$)/u.exec(pathname);
  const computerId = box === null ? null : Number(box[1]);
  if (method === "POST" && /^\/api\/v1\/boxes\/\d+\/run$/u.test(pathname))
    return { kind: "ask", title: "Run a command on the computer", danger: false, computerId, run: true };
  const known = TITLES.find(
    ([titleMethod, pattern]) => titleMethod === method && pattern.test(pathname),
  );
  return {
    kind: "ask",
    title: known?.[2] ?? `${method} ${pathname}`,
    danger: known?.[3] ?? method === "DELETE",
    computerId,
    run: false,
  };
}

const SECRET_KEY = /(secret|token|password|passphrase|api_?key|private_?key|credential)/iu;

/** For what the person and the agent see. `value` is the secret's own field. */
export function redact(value: unknown, inSecret = false): unknown {
  if (Array.isArray(value)) return value.map((item) => redact(item, inSecret));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      const hide =
        typeof item === "string" &&
        item !== "" &&
        (SECRET_KEY.test(key) || (inSecret && key === "value"));
      return [key, hide ? "••••" : redact(item, inSecret)];
    }),
  );
}

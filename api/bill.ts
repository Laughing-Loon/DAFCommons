// Ask Bill: the DAF Commons chat agent.
// Vercel Function (Node runtime). The browser never talks to Claude directly.
//
// Env vars (set in Vercel, never in the repo):
//   ANTHROPIC_API_KEY          key from Bill's own Claude Console workspace ($30/mo cap)
//   SUPABASE_SERVICE_ROLE_KEY  server-only; reads bill_* tables, writes logs
//   BILL_HASH_SALT             random string; salts the hashed client IP
//   BILL_DAILY_LIMIT_USD       optional, default 1
//   BILL_ENABLED               optional kill switch: set to "false" to pause Bill
//   BILL_EVAL_TOKEN            optional; requests with a matching x-bill-eval header skip per-visitor limits

import Anthropic from "@anthropic-ai/sdk";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";

const SUPABASE_URL = "https://gkwbloqfhkpdtctsqqwk.supabase.co";
const MODEL = "claude-haiku-5-5";
const MAX_TOKENS = 1024;

// Claude Haiku 5.5 pricing per token (prompts up to 100K tokens).
const PRICE = {
  input: 0.1 / 1e6,
  output: 0.5 / 1e6,
  cacheRead: 0.01 / 1e6,
  cacheWrite: 0.125 / 1e6,
};

const LIMITS = {
  perTenMinutes: 10,
  perDay: 40,
  maxTurns: 12,
  maxCharsPerMessage: 1500,
};

const ALLOWED_ORIGINS = [
  /^https:\/\/(www\.)?dafcommons\.com$/,
  /^https:\/\/daf-commons-[a-z0-9-]+\.vercel\.app$/,
  /^http:\/\/localhost:\d+$/,
];

const SITE = "https://www.dafcommons.com";

// Lines Bill says when the system itself has to step in.
const LINES = {
  resting:
    "I’ve been chatting all day and need to sit in the cookie jar for a bit. Try me again tomorrow, or email dafcommons@gmail.com and a human will help.",
  slowDown:
    "Whoa, that’s a lot of questions! Give me a few minutes to catch my breath and try again.",
  refusal:
    "That one’s outside what I can help with. I stick to DAF questions. Want a human? Email dafcommons@gmail.com.",
  error:
    "Something went wrong on my end. Try again in a moment, or email dafcommons@gmail.com.",
  paused:
    "Bill is taking a short break. In the meantime, our Education Hub has lots to read: https://www.dafcommons.com/education",
};

type ChatTurn = { role: "user" | "assistant"; content: string };

type Source = { title: string; url: string | null; body: string };

type Context = {
  systemPrompt: string;
  sources: Source[];
  links: string[];
  loadedAt: number;
};

// Links Bill may always use. Anything else must appear in an approved source.
const FIXED_LINKS = [
  `${SITE}/directory`,
  `${SITE}/education`,
  `${SITE}/education#stories`,
  `${SITE}/what-is-a-daf`,
  `${SITE}/get-involved`,
  `${SITE}/get-involved#eir`,
  `${SITE}/meet-bill`,
  `${SITE}/about`,
  `${SITE}/guides/multi-donor-daf-field-guide.pdf`,
  "https://dafcommons.substack.com",
  "https://forms.gle/Bv7dGsKVR7UJ1WnCA",
];

export function collectLinks(sources: Source[]): string[] {
  const set = new Set(FIXED_LINKS);
  for (const s of sources) {
    if (s.url) set.add(s.url);
    for (const m of s.body.matchAll(/https?:\/\/[^\s<>()"]+/g)) {
      set.add(m[0].replace(/[).,;:!?]+$/, ""));
    }
  }
  return [...set];
}

let cachedContext: Context | null = null;
const CONTEXT_TTL_MS = 5 * 60 * 1000;

function supabase(): SupabaseClient {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not set");
  return createClient(SUPABASE_URL, key, { auth: { persistSession: false } });
}

// Everything Bill may cite, in a stable order so the prompt cache keeps hitting.
async function loadContext(db: SupabaseClient): Promise<Context> {
  if (cachedContext && Date.now() - cachedContext.loadedAt < CONTEXT_TTL_MS) {
    return cachedContext;
  }

  const [config, sources, hub, involved, events] = await Promise.all([
    db.from("bill_config").select("value").eq("key", "system_prompt").single(),
    db
      .from("bill_sources")
      .select("title, public_url, body")
      .eq("status", "approved")
      .eq("mode", "always")
      .order("display_order")
      .order("title"),
    db
      .from("education_resources")
      .select("title, author, type, description, resource_url")
      .order("display_order", { nullsFirst: false })
      .order("title"),
    db
      .from("site_content")
      .select("section, content_key, content")
      .eq("page", "get_involved")
      .in("section", ["hero", "membership", "events", "dafluencer", "eir"])
      .order("section")
      .order("display_order")
      .order("id"),
    db
      .from("community_events")
      .select("title, event_date, location, registration_url, status")
      .gte("event_date", new Date().toISOString().slice(0, 10))
      .order("event_date"),
  ]);

  for (const r of [config, sources, hub, involved, events]) {
    if (r.error) throw new Error(`Supabase: ${r.error.message}`);
  }

  const list: Source[] = (sources.data ?? []).map((s) => ({
    title: s.title,
    url: s.public_url,
    body: s.body,
  }));

  // Education Hub catalog. Full text of most items is searched per question (findPassages).
  const catalog = (hub.data ?? [])
    .map(
      (r) =>
        `- "${r.title}"${r.author ? ` by ${r.author}` : ""} (${r.type})\n  ${r.description ?? ""}\n  Link: ${r.resource_url ?? `${SITE}/education`}`,
    )
    .join("\n");
  list.push({
    title: "Education Hub catalog",
    url: `${SITE}/education`,
    body:
      "Reading list from the DAF Commons Education Hub. Only one-line summaries are here. Passages from the full articles are added to a question when they match it: attribute specific claims only to passages you were given.\n\n" +
      catalog,
  });

  // Get Involved page, read live so dates and deadlines are never stale.
  const involvedText = (involved.data ?? [])
    .filter((r) => !/_url$|_photo$/.test(r.content_key) && r.content.trim())
    .map((r) => r.content.trim())
    .join("\n");
  const today = new Date().toISOString().slice(0, 10);
  const upcoming = (events.data ?? [])
    .map(
      (e) =>
        `- ${e.title}, ${String(e.event_date).slice(0, 10)}${e.location ? `, ${e.location}` : ""}${e.status === "closed" ? " (closed)" : ""}`,
    )
    .join("\n");
  list.push({
    title: "Get Involved with DAF Commons",
    url: `${SITE}/get-involved`,
    body: `${involvedText}\n\nUpcoming events (as of ${today}):\n${upcoming || "None listed right now."}`,
  });

  cachedContext = {
    systemPrompt: config.data?.value ?? "",
    sources: list,
    links: collectLinks(list),
    loadedAt: Date.now(),
  };
  return cachedContext;
}

function clientHash(req: Request): string {
  const ip =
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip") ||
    "unknown";
  return createHash("sha256")
    .update(`${process.env.BILL_HASH_SALT ?? ""}:${ip}`)
    .digest("hex")
    .slice(0, 32);
}

// Strip things people shouldn't paste into a chat before we log it.
export function redact(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]")
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, "[ssn]")
    .replace(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g, "[phone]")
    .replace(/\b\d[\d\s-]{7,}\d\b/g, "[number]");
}

export function validateTurns(body: unknown): ChatTurn[] | string {
  const raw = (body as { messages?: unknown })?.messages;
  if (!Array.isArray(raw) || raw.length === 0) return "No messages";
  const turns = raw.slice(-LIMITS.maxTurns);
  const out: ChatTurn[] = [];
  for (const t of turns) {
    const role = (t as ChatTurn)?.role;
    const content = (t as ChatTurn)?.content;
    if ((role !== "user" && role !== "assistant") || typeof content !== "string") {
      return "Bad message";
    }
    const trimmed = content.trim().slice(0, LIMITS.maxCharsPerMessage);
    if (!trimmed) return "Empty message";
    out.push({ role, content: trimmed });
  }
  while (out.length && out[0].role !== "user") out.shift();
  if (!out.length || out[out.length - 1].role !== "user") return "Last message must be from the user";
  for (let i = 1; i < out.length; i++) {
    if (out[i].role === out[i - 1].role) return "Turns must alternate";
  }
  return out;
}

async function overLimit(db: SupabaseClient, hash: string, isEval: boolean): Promise<"slowDown" | "resting" | null> {
  const now = Date.now();
  const tenMin = new Date(now - 10 * 60 * 1000).toISOString();
  const day = new Date(now - 24 * 60 * 60 * 1000).toISOString();
  const midnightUtc = new Date().toISOString().slice(0, 10) + "T00:00:00Z";

  const [recent, daily, spend] = await Promise.all([
    db.from("bill_logs").select("id", { count: "exact", head: true }).eq("client_hash", hash).gte("created_at", tenMin),
    db.from("bill_logs").select("id", { count: "exact", head: true }).eq("client_hash", hash).gte("created_at", day),
    db.from("bill_logs").select("cost_usd").gte("created_at", midnightUtc),
  ]);

  const dailyLimit = Number(process.env.BILL_DAILY_LIMIT_USD ?? "1");
  const spent = (spend.data ?? []).reduce((sum, r) => sum + Number(r.cost_usd ?? 0), 0);
  if (spent >= dailyLimit) return "resting";
  if (isEval) return null;
  if ((recent.count ?? 0) >= LIMITS.perTenMinutes || (daily.count ?? 0) >= LIMITS.perDay) {
    return "slowDown";
  }
  return null;
}

// Best-matching passages from the full-text library (bill_sources with mode 'search').
// Short follow-ups ("tell me more") also search with the previous question.
export async function findPassages(db: SupabaseClient, turns: ChatTurn[]): Promise<Source[]> {
  const asked = turns.filter((t) => t.role === "user").map((t) => t.content);
  const last = asked[asked.length - 1] ?? "";
  const q = last.length < 60 && asked.length > 1 ? `${asked[asked.length - 2]} ${last}` : last;
  const { data, error } = await db.rpc("bill_search", { q, k: 6 });
  if (error) {
    console.error("bill_search failed", error.message);
    return [];
  }
  return ((data ?? []) as { title: string; public_url: string | null; content: string }[]).map((r) => ({
    title: r.title,
    url: r.public_url,
    body: r.content,
  }));
}

function toDocument(s: Source, cache: boolean): Anthropic.DocumentBlockParam {
  return {
    type: "document",
    source: { type: "text", media_type: "text/plain", data: s.body },
    title: s.title,
    context: s.url ? `Public link: ${s.url}` : undefined,
    citations: { enabled: true },
    ...(cache ? { cache_control: { type: "ephemeral" as const } } : {}),
  };
}

// Standing sources go in the first user turn (cached); passages for this
// question go in the last one. Citation indexes follow that order.
export function buildMessages(ctx: Context, turns: ChatTurn[], passages: Source[] = []): Anthropic.MessageParam[] {
  const docs = ctx.sources.map((s, i) => toDocument(s, i === ctx.sources.length - 1));
  const extra = passages.map((s) => toDocument(s, false));
  const lastIndex = turns.length - 1;

  return turns.map((t, i) => {
    if (t.role !== "user") return { role: t.role, content: t.content };
    const blocks: Anthropic.ContentBlockParam[] = [];
    if (i === 0) blocks.push(...docs);
    if (i === lastIndex) blocks.push(...extra);
    if (!blocks.length) return { role: "user", content: t.content };
    return { role: "user", content: [...blocks, { type: "text", text: t.content }] };
  });
}

function sse(event: string, data: unknown): Uint8Array {
  return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function cannedStream(text: string, reason: string): Response {
  return new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(sse("links", { links: FIXED_LINKS }));
        c.enqueue(sse("text", { text }));
        c.enqueue(sse("done", { stop_reason: reason }));
        c.close();
      },
    }),
    { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } },
  );
}

export async function POST(req: Request): Promise<Response> {
  const origin = req.headers.get("origin") ?? "";
  if (!ALLOWED_ORIGINS.some((re) => re.test(origin))) {
    return new Response("Forbidden", { status: 403 });
  }
  if (process.env.BILL_ENABLED === "false") return cannedStream(LINES.paused, "paused");

  let turns: ChatTurn[] | string;
  try {
    turns = validateTurns(await req.json());
  } catch {
    turns = "Invalid JSON";
  }
  if (typeof turns === "string") return new Response(turns, { status: 400 });

  const db = supabase();
  const hash = clientHash(req);
  const question = turns[turns.length - 1].content;

  const evalToken = process.env.BILL_EVAL_TOKEN;
  const isEval = !!evalToken && req.headers.get("x-bill-eval") === evalToken;
  const limited = await overLimit(db, isEval ? "eval" : hash, isEval);
  if (limited) return cannedStream(LINES[limited], limited);

  let ctx: Context;
  try {
    ctx = await loadContext(db);
  } catch (err) {
    console.error(err);
    return cannedStream(LINES.error, "error");
  }

  const passages = await findPassages(db, turns);
  const allSources = [...ctx.sources, ...passages];
  const links = [...new Set([...ctx.links, ...collectLinks(passages)])];

  const anthropic = new Anthropic();
  const stream = new ReadableStream({
    async start(controller) {
      let answer = "";
      const cited = new Map<string, string | null>();
      let log: Record<string, unknown> = {};
      controller.enqueue(sse("links", { links }));

      try {
        const reply = anthropic.messages.stream({
          model: MODEL,
          max_tokens: MAX_TOKENS,
          thinking: { type: "disabled" },
          output_config: { effort: "low" },
          system: [{ type: "text", text: ctx.systemPrompt, cache_control: { type: "ephemeral" } }],
          messages: buildMessages(ctx, turns as ChatTurn[], passages),
        });

        for await (const event of reply) {
          if (event.type !== "content_block_delta") continue;
          if (event.delta.type === "text_delta") {
            answer += event.delta.text;
            controller.enqueue(sse("text", { text: event.delta.text }));
          } else if (event.delta.type === "citations_delta") {
            const c = event.delta.citation;
            if (c.type !== "char_location") continue;
            const source = allSources[c.document_index];
            if (!source || cited.has(source.title)) continue;
            cited.set(source.title, source.url);
            controller.enqueue(sse("source", { title: source.title, url: source.url }));
          }
        }

        const final = await reply.finalMessage();
        if (final.stop_reason === "refusal") {
          const text = answer ? `\n\n${LINES.refusal}` : LINES.refusal;
          answer += text;
          controller.enqueue(sse("text", { text }));
        }
        controller.enqueue(sse("done", { stop_reason: final.stop_reason }));

        const u = final.usage;
        const cost =
          u.input_tokens * PRICE.input +
          u.output_tokens * PRICE.output +
          (u.cache_read_input_tokens ?? 0) * PRICE.cacheRead +
          (u.cache_creation_input_tokens ?? 0) * PRICE.cacheWrite;
        log = {
          stop_reason: final.stop_reason,
          input_tokens: u.input_tokens,
          cache_read_tokens: u.cache_read_input_tokens ?? 0,
          cache_write_tokens: u.cache_creation_input_tokens ?? 0,
          output_tokens: u.output_tokens,
          cost_usd: cost.toFixed(6),
        };
      } catch (err) {
        console.error(err);
        const status = err instanceof Anthropic.APIError ? err.status : undefined;
        log = { stop_reason: "error", error: status ? `api_${status}` : "exception" };
        controller.enqueue(sse("text", { text: answer ? `\n\n${LINES.error}` : LINES.error }));
        controller.enqueue(sse("done", { stop_reason: "error" }));
      } finally {
        controller.close();
        const { error } = await db.from("bill_logs").insert({
          client_hash: isEval ? "eval" : hash,
          question: redact(question),
          answer: redact(answer),
          cited_titles: [...cited.keys()],
          ...log,
        });
        if (error) console.error("bill_logs insert failed", error.message);
      }
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

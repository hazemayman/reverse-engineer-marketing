// Creative style check: send an ad's preview image to Claude and ask what kind of
// creative it is (real person, talking-head avatar, studio product shot, screenshot, ...)
// and whether it carries the signs typical of AI generation.
//
// Honest limits, repeated in every report line:
//  - it reads ONE frame (the video's preview image), not the motion or the sound;
//  - nobody can tell from a frame which TOOL made a video (HeyGen, Higgsfield, Sora...).
//    The answer is "looks like a talking-head avatar video", with a confidence, never a brand;
//  - the strongest evidence is Meta's own "made with AI" label, which is read separately
//    (`ai_label` on the ad) and is reported as a fact, not a guess.
import { cached } from "./http.js";
import { recordSpend } from "./ledger.js";

export const CREATIVE_STYLES = ["real_person_ugc", "talking_head_avatar", "studio_product", "lifestyle_scene", "screenshot_or_text_card", "collage_or_carousel_card", "other"] as const;
export type CreativeStyle = (typeof CREATIVE_STYLES)[number];
export type Confidence = "low" | "medium" | "high";

export interface CreativeRead {
  id: string;
  style: CreativeStyle;
  /** Visible signs that point to AI generation (plastic skin, odd hands, garbled text, perfect symmetry...). */
  aiSigns: string[];
  /** How likely the picture is AI generated, from the picture alone. */
  aiLikelihood: Confidence;
  /** What a viewer sees in the first second: the hook. */
  hook: string;
  confidence: Confidence;
}

export interface VisionItem {
  id: string;
  imageUrl: string;
}

const MODEL = () => process.env.REM_VISION_MODEL || "claude-haiku-5-5";

export function visionKeyFromEnv(): string | undefined {
  return process.env.ANTHROPIC_API_KEY || undefined;
}

const PROMPT = `You are reviewing frames from paid social ads. For each numbered image answer with one JSON object.
Reply with ONLY a JSON array, one object per image, in order:
{"n": <number>, "style": one of ${CREATIVE_STYLES.join("|")}, "aiSigns": [short phrases of what you can actually SEE that suggests AI generation, empty if none], "aiLikelihood": "low"|"medium"|"high", "hook": "what a viewer sees first, max 12 words", "confidence": "low"|"medium"|"high"}
Rules: judge only from the picture. Never name an AI tool. "talking_head_avatar" means a person facing the camera in a way typical of avatar / presenter videos (static background, centered, upper body). Use "high" aiLikelihood only with several clear visual signs. If the image is unreadable, use style "other" and confidence "low".`;

/** Pull the JSON array out of a model reply (it may be wrapped in a code fence). */
export function parseCreativeReply(text: string, ids: string[]): CreativeRead[] {
  const m = text.match(/\[[\s\S]*\]/);
  if (!m) return [];
  let rows: any[];
  try {
    rows = JSON.parse(m[0]);
  } catch {
    return [];
  }
  const conf = (v: any): Confidence => (v === "high" || v === "medium" ? v : "low");
  const out: CreativeRead[] = [];
  for (const r of rows) {
    const id = ids[Number(r?.n) - 1];
    if (!id) continue;
    out.push({
      id,
      style: (CREATIVE_STYLES as readonly string[]).includes(r.style) ? r.style : "other",
      aiSigns: Array.isArray(r.aiSigns) ? r.aiSigns.map((x: any) => String(x).slice(0, 80)).slice(0, 5) : [],
      aiLikelihood: conf(r.aiLikelihood),
      hook: String(r.hook ?? "").slice(0, 120),
      confidence: conf(r.confidence),
    });
  }
  return out;
}

/**
 * Read up to `batch` pictures per request (one request is cheaper than one per ad).
 * Image URLs are fetched by Anthropic, not downloaded here. Failures return what worked.
 */
export async function readCreatives(items: VisionItem[], opts: { key?: string; batch?: number; log?: (m: string) => void } = {}): Promise<CreativeRead[]> {
  const key = opts.key ?? visionKeyFromEnv();
  if (!key || !items.length) return [];
  const batch = opts.batch ?? 4;
  const out: CreativeRead[] = [];
  for (let i = 0; i < items.length; i += batch) {
    const part = items.slice(i, i + batch);
    try {
      const reads = await cached(`vision:${MODEL()}:${part.map(p => p.imageUrl.split("?")[0]).join("|")}`, async () => {
        const content: any[] = [];
        part.forEach((p, j) => {
          content.push({ type: "text", text: `Image ${j + 1}:` }, { type: "image", source: { type: "url", url: p.imageUrl } });
        });
        content.push({ type: "text", text: PROMPT });
        const res = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
          body: JSON.stringify({ model: MODEL(), max_tokens: 900, messages: [{ role: "user", content }] }),
          signal: AbortSignal.timeout(60_000),
        });
        const json = (await res.json().catch(() => null)) as any;
        if (!res.ok) throw new Error(`anthropic: ${json?.error?.message ?? `HTTP ${res.status}`}`);
        recordSpend("anthropic", Number(json?.usage?.input_tokens ?? 0) + Number(json?.usage?.output_tokens ?? 0), "tokens", MODEL());
        const text = (json?.content ?? []).map((c: any) => c?.text ?? "").join("");
        return parseCreativeReply(text, part.map(p => p.id));
      });
      out.push(...reads);
    } catch (e) {
      opts.log?.(`  creative check skipped for ${part.length} ad(s): ${e instanceof Error ? e.message.slice(0, 120) : String(e)}`);
    }
  }
  return out;
}

/** Plain-language line for a report. */
export function describeCreative(r: CreativeRead): string {
  const style = r.style.replace(/_/g, " ");
  const ai = r.aiLikelihood === "low" ? "no clear AI signs" : `AI signs ${r.aiLikelihood}${r.aiSigns.length ? ` (${r.aiSigns.slice(0, 3).join("; ")})` : ""}`;
  return `${style}; ${ai}; confidence ${r.confidence} (one frame, a guess)`;
}

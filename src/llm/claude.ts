import Anthropic from "@anthropic-ai/sdk";
import { config } from "../config.js";
import { aiUsage } from "../db.js";
import { runTool, tools } from "../tools.js";
import { MAX_TOOL_ROUNDS, SAFE_FALLBACK, type Provider } from "./types.js";

type Msg = Anthropic.Beta.BetaMessageParam;

let client: Anthropic | undefined;
const claude = () => (client ??= new Anthropic());

const claudeTools: Anthropic.Beta.BetaTool[] = tools.map((t) => ({ ...t, strict: true }));

export const claudeProvider: Provider = async ({ tenant, system, turnContext, history, attachments = [], state }) => {
  const convo: Msg[] = history.map((h) => ({ role: h.role, content: h.text }));

  const last = convo[convo.length - 1];
  const blocks: Anthropic.Beta.BetaContentBlockParam[] = [];
  let voice = false;
  for (const a of attachments) {
    const mime = a.mimeType.split(";")[0].trim();
    if (/^image\/(jpeg|png|gif|webp)$/.test(mime)) {
      blocks.push({ type: "image", source: { type: "base64", media_type: mime as "image/jpeg" | "image/png" | "image/gif" | "image/webp", data: a.data.toString("base64") } });
    } else if (mime === "application/pdf") {
      blocks.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: a.data.toString("base64") } });
    } else if (mime.startsWith("audio/")) voice = true;
  }
  if (blocks.length || voice) {
    const note = voice && !/🎙️/.test(String(last.content)) ? "\n[Envió una nota de voz que no puedes escuchar: pide amablemente que lo escriba en texto]" : "";
    last.content = [...blocks, { type: "text", text: (last.content as string) + note }];
  }
  // Contexto dinámico como mensaje de sistema al final => no rompe la caché del prompt
  convo.push({ role: "system", content: turnContext });

  const effort = (tenant.effort ?? config.defaultEffort) as "low" | "medium" | "high";

  for (let i = 0; i < MAX_TOOL_ROUNDS; i++) {
    const response = await claude().beta.messages.create({
      model: tenant.model || config.claudeModel,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort },
      cache_control: { type: "ephemeral" },
      system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
      tools: claudeTools,
      messages: convo,
    });

    const u = response.usage;
    aiUsage.add(tenant.id, "claude", (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), u.output_tokens ?? 0);
    if (response.stop_reason === "refusal") return SAFE_FALLBACK;
    if (response.stop_reason === "pause_turn") {
      convo.push({ role: "assistant", content: response.content });
      continue;
    }

    const toolUses = response.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
    if (!toolUses.length || response.stop_reason !== "tool_use") {
      const text = response.content
        .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      return text || null;
    }

    convo.push({ role: "assistant", content: response.content });
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    for (const tu of toolUses) {
      try {
        results.push({ type: "tool_result", tool_use_id: tu.id, content: await runTool(tu.name, tu.input, state) });
      } catch (e) {
        results.push({ type: "tool_result", tool_use_id: tu.id, is_error: true, content: (e as Error).message });
      }
    }
    convo.push({ role: "user", content: results });
  }
  return null;
};

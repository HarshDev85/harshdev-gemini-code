import { GoogleGenAI } from '@google/genai';

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface AttachedContext {
  path: string;
  label: string;
  content: string;
}

export interface UsageResult {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface TurnResult {
  text: string;
  usage: UsageResult;
}

export interface StreamOptions {
  apiKey: string;
  model: string;
  thinkingLevel: string;
  streaming: boolean;
  systemInstruction: string;
  messages: ChatTurn[];
  attachments: AttachedContext[];
  signal: AbortSignal;
  onDelta: (chunk: string) => void;
}

function buildPrompt(messages: ChatTurn[], attachments: AttachedContext[]): string {
  const parts: string[] = [];

  if (attachments.length > 0) {
    const fileList = attachments.map((a) => `- ${a.path || a.label}`).join('\n');
    const blocks = attachments
      .map((a) => `### ${a.path || a.label}\n\`\`\`\n${a.content}\n\`\`\``)
      .join('\n\n');
    parts.push(`<project_context>\nFichiers joints :\n${fileList}\n\n${blocks}\n</project_context>`);
  }

  const history = messages.slice(0, -1).slice(-14);
  if (history.length > 0) {
    const transcript = history
      .map((m) => `${m.role === 'assistant' ? 'Assistant' : 'Utilisateur'} :\n${m.content}`)
      .join('\n\n---\n\n');
    parts.push(`<conversation_history>\n${transcript}\n</conversation_history>`);
  }

  const current = messages[messages.length - 1];
  parts.push(current ? current.content : '');

  return parts.join('\n\n');
}

function extractUsage(rawInteraction: unknown, inputStr: string, outputStr: string): UsageResult {
  const usage = (
    rawInteraction as {
      usage?: {
        total_input_tokens?: number;
        total_output_tokens?: number;
        total_tokens?: number;
        input_tokens?: number;
        output_tokens?: number;
      };
    }
  )?.usage;

  if (usage) {
    const inputTokens = Number(usage.total_input_tokens ?? usage.input_tokens ?? 0) || 0;
    const outputTokens = Number(usage.total_output_tokens ?? usage.output_tokens ?? 0) || 0;
    const totalTokens = Number(usage.total_tokens ?? inputTokens + outputTokens) || inputTokens + outputTokens;
    return { inputTokens, outputTokens, totalTokens };
  }

  const inputTokens = Math.max(1, Math.round(inputStr.length / 4));
  const outputTokens = Math.max(1, Math.round(outputStr.length / 4));
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
}

export async function runGeminiTurn(options: StreamOptions): Promise<TurnResult> {
  const ai = new GoogleGenAI({ apiKey: options.apiKey });
  const input = buildPrompt(options.messages, options.attachments);

  const supportsMinimal =
    options.model === 'gemini-helium' || options.model === 'gemini-3.5-flash-lite';
  const effectiveThinking =
    options.thinkingLevel === 'minimal' && !supportsMinimal ? 'low' : options.thinkingLevel;

  if (!options.streaming) {
    const interaction = await ai.interactions.create({
      model: options.model,
      input,
      system_instruction: options.systemInstruction,
      generation_config: {
        thinking_level: effectiveThinking as 'minimal' | 'low' | 'medium' | 'high',
      },
      store: false,
    }, {
      fetch_options: { signal: options.signal },
    });
    const text = interaction.output_text ?? '';
    options.onDelta(text);
    return {
      text,
      usage: extractUsage(interaction, options.systemInstruction + input, text),
    };
  }

  const stream = await ai.interactions.create({
    model: options.model,
    input,
    system_instruction: options.systemInstruction,
    generation_config: {
      thinking_level: effectiveThinking as 'minimal' | 'low' | 'medium' | 'high',
    },
    stream: true,
    store: false,
  }, {
    fetch_options: { signal: options.signal },
  });

  let fullText = '';
  let lastInteraction: unknown = undefined;

  for await (const event of stream) {
    if (options.signal.aborted) {
      break;
    }
    if (event.event_type === 'step.delta' && event.delta?.type === 'text' && event.delta.text) {
      fullText += event.delta.text;
      options.onDelta(event.delta.text);
    } else if (event.event_type === 'interaction.completed') {
      lastInteraction = event.interaction;
    }
  }

  return {
    text: fullText,
    usage: extractUsage(lastInteraction, options.systemInstruction + input, fullText),
  };
}

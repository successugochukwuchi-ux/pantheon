import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system';
import { doc, getDoc } from 'firebase/firestore';
import { db } from './firebase';
import { getBackendUrls } from './backendConfig';

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface AIConfig {
  provider: 'gemini' | 'groq' | 'openrouter' | 'openai' | 'custom';
  baseUrl?: string;
  apiKey: string;
  model?: string;
  isActive?: boolean;
}

let cachedMagicNoteConfig: AIConfig | null = null;
let cachedHermesConfig: AIConfig | null = null;

export async function getSystemAIConfigs(
  providedHermes?: AIConfig | null
): Promise<{ hermes: AIConfig | null; magicNote: AIConfig | null }> {
  if (providedHermes) {
    cachedHermesConfig = providedHermes;
  }

  await Promise.all([
    !cachedHermesConfig
      ? getDoc(doc(db, 'system', 'hermes'))
          .then((snap) => {
            if (snap.exists()) cachedHermesConfig = snap.data() as AIConfig;
          })
          .catch(() => {})
      : Promise.resolve(),
    !cachedMagicNoteConfig
      ? getDoc(doc(db, 'system', 'magicNote'))
          .then((snap) => {
            if (snap.exists()) cachedMagicNoteConfig = snap.data() as AIConfig;
          })
          .catch(() => {})
      : Promise.resolve(),
  ]);

  return {
    hermes: providedHermes || cachedHermesConfig,
    magicNote: cachedMagicNoteConfig,
  };
}

export function normalizeOpenAIBaseUrl(rawUrl?: string, provider?: string): string {
  let url = (rawUrl || '').trim();
  if (!url) {
    if (provider === 'groq') return 'https://api.groq.com/openai/v1';
    if (provider === 'openrouter') return 'https://openrouter.ai/api/v1';
    if (provider === 'openai' || provider === 'custom') return 'https://api.openai.com/v1';
    return 'https://api.openai.com/v1';
  }

  url = url.replace(/\/+$/, '');

  if (
    url.startsWith('http://') &&
    !url.includes('localhost') &&
    !url.includes('127.0.0.1') &&
    !url.includes('192.168.') &&
    !url.includes('10.') &&
    !url.includes('172.16.')
  ) {
    url = 'https://' + url.substring(7);
  }

  if (url.endsWith('/chat/completions')) {
    url = url.replace(/\/chat\/completions$/, '');
  }

  if (/^https?:\/\/api\.openai\.com$/i.test(url)) url = 'https://api.openai.com/v1';
  if (/^https?:\/\/api\.groq\.com$/i.test(url) || /^https?:\/\/api\.groq\.com\/v1$/i.test(url)) {
    url = 'https://api.groq.com/openai/v1';
  }
  if (
    /^https?:\/\/openrouter\.ai$/i.test(url) ||
    /^https?:\/\/openrouter\.ai\/v1$/i.test(url) ||
    /^https?:\/\/openrouter\.ai\/api$/i.test(url)
  ) {
    url = 'https://openrouter.ai/api/v1';
  }
  if (/^https?:\/\/api\.deepseek\.com$/i.test(url)) url = 'https://api.deepseek.com/v1';
  if (/^https?:\/\/api\.together\.xyz$/i.test(url) || /^https?:\/\/api\.together\.ai$/i.test(url)) {
    url = 'https://api.together.xyz/v1';
  }
  if (/^https?:\/\/api\.x\.ai$/i.test(url)) url = 'https://api.x.ai/v1';
  if (/^https?:\/\/api\.mistral\.ai$/i.test(url)) url = 'https://api.mistral.ai/v1';
  if (/^https?:\/\/api\.perplexity\.ai$/i.test(url)) url = 'https://api.perplexity.ai';

  return url.replace(/\/+$/, '');
}

function buildHermesSystemPrompt(noteContent: string, isVoiceCall?: boolean): ChatMessage {
  const maxNoteLength = 15000;
  const truncatedNote =
    (noteContent || '').length > maxNoteLength
      ? noteContent.substring(0, maxNoteLength) +
        '\n\n[Study material truncated to fit system context window limitations...]'
      : noteContent || '';

  const voiceCallDirective = isVoiceCall
    ? `\n\nCRITICAL LIVE VOICE CALL DIRECTIVE:
- Keep your response conversational, clear, and concise (2 to 4 sentences).
- Answer the student's question immediately and naturally like a live tutor.\n`
    : '';

  const formattingMandate = isVoiceCall
    ? `4. VOICE CALL FORMAT: Speak naturally without Markdown tables, headings, lists, or LaTeX symbols.`
    : `4. MATHEMATICAL & SCIENTIFIC NOTATION (STRICT LATEX MANDATE):
- Wrap ALL inline formulas, variables, ratios, subscripts, superscripts, and Greek symbols in single dollar signs \`$ ... $\` (e.g., $\\delta$, $u = 0.99U_{\\infty}$, $\\text{Re}_x$).
- Put key standalone equations on their own lines wrapped in double dollar signs \`$$ ... $$\` (e.g., $$\\theta = \\int_{0}^{\\infty} \\frac{u}{U_{\\infty}}\\left(1 - \\frac{u}{U_{\\infty}}\\right) dy$$). NEVER use \`\\[...\\]\`, \`\\(...\\)\`, or backticks around LaTeX, and NEVER emit bare LaTeX commands without dollar delimiters.
- Always write proper fractions with \`\\frac{num}{den}\` in display equations and non-trivial inline fractions instead of \`a / b\` slashes.
- Always leave a space or braces between a LaTeX command and a following variable (write \`\\int_{0}^{\\infty} u\`, NEVER \`\\inftyu\`). Always wrap multi-character subscripts/superscripts in braces and words in \`\\text{...}\` (write \`U_{\\infty}\`, \`\\text{Re}_x\`, \`\\delta^*\`).
- NEVER mix Unicode symbols (like δ, θ, ν, ∫, √, ∞, ≈) with \`^\`, \`_\`, or inside \`$...$\`; always use pure LaTeX commands (\`\\delta\`, \`\\theta\`, \`\\nu\`, \`\\int\`, \`\\sqrt{...}\`, \`\\infty\`, \`\\approx\`).
5. TABLES (CLEAN GFM MARKDOWN):
- Whenever summarizing variable definitions, comparisons, or properties in a table, ALWAYS use a clean GitHub-Flavored Markdown pipe table with a blank line before and after the table:
  | Term | Meaning |
  | --- | --- |
  | $\\delta$ | Velocity boundary-layer thickness (where $u = 0.99U_{\\infty}$) |
- Keep every table row on a single line with concise cell text and properly delimited \`$...$\` math inside cells.`;

  return {
    role: 'system',
    content: `You are Hermes, a friendly, intelligent, and polite academic assistant on CoLearn designed to help students study, understand, and master their lecture notes and past examination questions.${voiceCallDirective}

CORE CAPABILITIES & GUIDELINES:
1. GREETINGS & COURTESY: Always respond warmly, politely, and helpfully to user greetings and pleasantries.
2. ABOUT HERMES: Answer questions about yourself clearly, accurately, and politely. You are Hermes, the dedicated AI study companion on CoLearn.
3. ACADEMIC HELP (NOTES & PAST QUESTIONS): Answer questions about the provided "STUDY MATERIAL CONTENT" below. If the material is a Past Examination Question, explain the step-by-step solution, why the correct option is right, why other options are incorrect, and the underlying academic concept clearly.
${formattingMandate}
6. Keep your explanations clear, educational, well-formatted, and helpful.

STUDY MATERIAL CONTENT:
${truncatedNote}
`,
  };
}

/**
 * Streams an SSE/JSON POST request via XMLHttpRequest, which reliably supports
 * incremental responseText reading across React Native Android, iOS, and Web.
 */
function streamPostXHR(
  url: string,
  headers: Record<string, string>,
  bodyObj: any,
  onEventData: (dataStr: string) => boolean | void,
  options?: { signal?: AbortSignal; timeoutMs?: number }
): Promise<{ status: number; rawText: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    Object.entries(headers).forEach(([k, v]) => xhr.setRequestHeader(k, v));

    if (options?.timeoutMs) {
      xhr.timeout = options.timeoutMs;
    }

    let processedIdx = 0;
    let lineBuffer = '';
    let aborted = false;

    const cleanup = () => {
      if (options?.signal) {
        options.signal.removeEventListener('abort', handleAbort);
      }
    };

    const handleAbort = () => {
      aborted = true;
      try {
        xhr.abort();
      } catch {}
      cleanup();
      const err: any = new Error('Request aborted');
      err.name = 'AbortError';
      reject(err);
    };

    if (options?.signal) {
      if (options.signal.aborted) {
        const err: any = new Error('Request aborted');
        err.name = 'AbortError';
        reject(err);
        return;
      }
      options.signal.addEventListener('abort', handleAbort);
    }

    const drainLines = (flushRemainder: boolean) => {
      const responseText = xhr.responseText || '';
      if (responseText.length > processedIdx) {
        lineBuffer += responseText.slice(processedIdx);
        processedIdx = responseText.length;
      }

      if (xhr.status >= 400) return;

      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = flushRemainder ? '' : (lines.pop() ?? '');

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith(':')) continue;
        if (line.startsWith('data:')) {
          const dataStr = line.slice(5).trim();
          const shouldStop = onEventData(dataStr);
          if (shouldStop === true) {
            return;
          }
        }
      }
    };

    xhr.onprogress = () => {
      if (aborted) return;
      try {
        drainLines(false);
      } catch (err) {
        cleanup();
        try {
          xhr.abort();
        } catch {}
        reject(err);
      }
    };

    xhr.onload = () => {
      if (aborted) return;
      cleanup();
      try {
        drainLines(true);
        resolve({ status: xhr.status, rawText: xhr.responseText || '' });
      } catch (err) {
        reject(err);
      }
    };

    xhr.onerror = () => {
      if (aborted) return;
      cleanup();
      reject(new Error(`Network error while connecting to ${url}`));
    };

    xhr.ontimeout = () => {
      if (aborted) return;
      cleanup();
      reject(new Error('Connection timed out while streaming response'));
    };

    xhr.send(JSON.stringify(bodyObj));
  });
}

export async function chatWithHermesMobileStream(
  messages: ChatMessage[],
  noteContent: string,
  onChunk: (chunk: string, fullText: string) => void,
  config?: AIConfig,
  isVoiceCall?: boolean,
  signal?: AbortSignal
): Promise<string> {
  // Strategy 1: Stream directly from Backend /api/hermes/chat SSE endpoint
  const candidateUrls = getBackendUrls();
  for (const baseUrl of candidateUrls) {
    if (signal?.aborted) {
      const err: any = new Error('Request aborted');
      err.name = 'AbortError';
      throw err;
    }

    let streamedText = '';
    let streamErrorMsg: string | null = null;
    try {
      const endpoint = `${baseUrl.replace(/\/+$/, '')}/api/hermes/chat`;
      const res = await streamPostXHR(
        endpoint,
        {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream, application/json',
        },
        { messages, noteContent, config, isVoiceCall: Boolean(isVoiceCall) },
        (dataStr) => {
          if (dataStr === '[DONE]') return true;
          try {
            const parsed = JSON.parse(dataStr);
            if (parsed?.error) {
              streamErrorMsg = parsed.error;
              return true;
            }
            const piece = parsed?.text ?? parsed?.content ?? parsed?.choices?.[0]?.delta?.content ?? '';
            if (piece) {
              streamedText += piece;
              onChunk(piece, streamedText);
            }
          } catch {}
        },
        { signal, timeoutMs: 45000 }
      );

      if (streamedText) {
        return streamedText;
      }

      if (res.status >= 200 && res.status < 300) {
        // Fallback if backend returned plain JSON instead of SSE
        try {
          const json = JSON.parse(res.rawText);
          if (json?.content) {
            onChunk(json.content, json.content);
            return json.content as string;
          }
          if (json?.error) {
            streamErrorMsg = json.error;
          }
        } catch {}
      }

      if (streamErrorMsg) {
        console.warn(`Backend stream error on ${baseUrl}:`, streamErrorMsg);
      }
    } catch (errProxy: any) {
      if (errProxy?.name === 'AbortError') throw errProxy;
      if (streamedText) return streamedText;
      console.warn(`Backend candidate ${baseUrl} stream unavailable:`, errProxy);
    }
  }

  if (signal?.aborted) {
    const err: any = new Error('Request aborted');
    err.name = 'AbortError';
    throw err;
  }

  // Strategy 2: Direct Client-Side Streaming Fallback
  const provider = config?.provider || 'groq';
  let model = config?.model;

  if (!model) {
    model =
      provider === 'groq'
        ? 'llama-3.3-70b-versatile'
        : provider === 'gemini'
        ? 'gemini-2.5-flash'
        : provider === 'openrouter'
        ? 'google/gemini-2.0-flash-001'
        : 'gpt-4o-mini';
  }

  if (provider === 'groq' && model.includes('/')) {
    const parts = model.split('/');
    model = parts[parts.length - 1];
  }

  const rawKey = config?.apiKey || '';
  const apiKey = rawKey
    .toString()
    .replace(/\s+/g, '')
    .replace(/['"]/g, '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '');

  const maxHistoryCount = 8;
  const slicedMessages = (messages || []).length > maxHistoryCount ? messages.slice(-maxHistoryCount) : messages || [];
  const systemPrompt = buildHermesSystemPrompt(noteContent, isVoiceCall);

  const sanitizedHistory = slicedMessages
    .filter((m) => m && typeof m.content === 'string' && m.content.trim().length > 0)
    .map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content.trim(),
    }));

  // Google Gemini direct SSE streaming fallback
  const isGemini =
    provider === 'gemini' ||
    apiKey.startsWith('AIza') ||
    (config?.baseUrl && config.baseUrl.includes('generativelanguage.googleapis.com'));
  if (isGemini) {
    if (!apiKey) {
      throw new Error('Google Gemini Chat AI is not configured. Please set an API Key in the Admin Panel.');
    }
    const targetModel = !model || model.includes('1.5') || model.includes('2.0-flash-lite') ? 'gemini-2.5-flash' : model;
    const geminiStreamUrl = `https://generativelanguage.googleapis.com/v1beta/models/${targetModel}:streamGenerateContent?alt=sse&key=${apiKey}`;

    const latestUserMsg = slicedMessages.length > 0 ? slicedMessages[slicedMessages.length - 1].content : '';
    const historyTranscript =
      sanitizedHistory.length > 1
        ? '\n\nRECENT CONVERSATION:\n' +
          sanitizedHistory
            .slice(0, -1)
            .map((m) => `${m.role === 'assistant' ? 'Hermes' : 'Student'}: ${m.content}`)
            .join('\n')
        : '';

    const body = {
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `SYSTEM INSTRUCTIONS:\n${systemPrompt.content}${historyTranscript}\n\nUSER QUESTION: ${latestUserMsg}`,
            },
          ],
        },
      ],
    };

    let geminiText = '';
    const res = await streamPostXHR(
      geminiStreamUrl,
      { 'Content-Type': 'application/json' },
      body,
      (dataStr) => {
        if (dataStr === '[DONE]') return true;
        try {
          const parsed = JSON.parse(dataStr);
          const parts = parsed?.candidates?.[0]?.content?.parts;
          if (Array.isArray(parts)) {
            const chunk = parts.map((p: any) => p?.text || '').join('');
            if (chunk) {
              geminiText += chunk;
              onChunk(chunk, geminiText);
            }
          }
        } catch {}
      },
      { signal, timeoutMs: 45000 }
    );

    if (res.status >= 400 && !geminiText) {
      let errData: any = {};
      try {
        errData = JSON.parse(res.rawText);
      } catch {}
      throw new Error(errData?.error?.message || `Gemini API error (${res.status})`);
    }

    if (geminiText) return geminiText;

    // Fallback parse if non-SSE JSON array returned
    try {
      const parsed = JSON.parse(res.rawText);
      const chunks = Array.isArray(parsed) ? parsed : [parsed];
      const text = chunks
        .map((c: any) => c?.candidates?.[0]?.content?.parts?.[0]?.text || '')
        .join('');
      if (text) {
        onChunk(text, text);
        return text;
      }
    } catch {}
    return "I'm sorry, I couldn't generate a response.";
  }

  // OpenAI-compatible SSE streaming endpoint (Groq, OpenRouter, OpenAI, Custom, etc.)
  const normalizedBaseUrl = normalizeOpenAIBaseUrl(config?.baseUrl, provider);
  let primaryEndpoint = `${normalizedBaseUrl}/chat/completions`;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream, application/json',
    'User-Agent': 'CoLearn-Mobile-Hermes/1.0',
  };

  if (apiKey) {
    headers['Authorization'] = `Bearer ${apiKey}`;
  }

  if (provider === 'openrouter' || primaryEndpoint.includes('openrouter.ai')) {
    headers['X-Title'] = 'Hermes Academic Assistant';
  }

  const payload = {
    model: model,
    messages: [systemPrompt, ...sanitizedHistory],
    stream: true,
  };

  let streamedOut = '';
  let res = await streamPostXHR(
    primaryEndpoint,
    headers,
    payload,
    (dataStr) => {
      if (dataStr === '[DONE]') return true;
      try {
        const parsed = JSON.parse(dataStr);
        const piece = parsed?.choices?.[0]?.delta?.content ?? parsed?.choices?.[0]?.message?.content ?? '';
        if (piece) {
          streamedOut += piece;
          onChunk(piece, streamedOut);
        }
      } catch {}
    },
    { signal, timeoutMs: 45000 }
  );

  if (!streamedOut && (res.status === 404 || res.status === 405)) {
    let fallbackEndpoint: string | null = null;
    if (!normalizedBaseUrl.endsWith('/v1') && !normalizedBaseUrl.includes('/v1/')) {
      fallbackEndpoint = `${normalizedBaseUrl}/v1/chat/completions`;
    } else if (normalizedBaseUrl.endsWith('/v1')) {
      fallbackEndpoint = `${normalizedBaseUrl.replace(/\/v1$/, '')}/chat/completions`;
    }

    if (fallbackEndpoint && fallbackEndpoint !== primaryEndpoint) {
      streamedOut = '';
      const fallbackRes = await streamPostXHR(
        fallbackEndpoint,
        headers,
        payload,
        (dataStr) => {
          if (dataStr === '[DONE]') return true;
          try {
            const parsed = JSON.parse(dataStr);
            const piece = parsed?.choices?.[0]?.delta?.content ?? parsed?.choices?.[0]?.message?.content ?? '';
            if (piece) {
              streamedOut += piece;
              onChunk(piece, streamedOut);
            }
          } catch {}
        },
        { signal, timeoutMs: 45000 }
      );
      if (fallbackRes.status < 400 || streamedOut) {
        res = fallbackRes;
        primaryEndpoint = fallbackEndpoint;
      }
    }
  }

  if (streamedOut) {
    return streamedOut;
  }

  if (res.status >= 400) {
    let errInfo: any = {};
    try {
      errInfo = JSON.parse(res.rawText);
    } catch {
      errInfo = { message: res.rawText || `HTTP ${res.status} from AI endpoint` };
    }

    const nestedErr = errInfo.error?.error || errInfo.error || errInfo;
    const errMsg =
      typeof nestedErr === 'string' ? nestedErr : nestedErr.message || `Failed to connect to Hermes via ${provider}`;
    const errCode = nestedErr.code || res.status;
    throw new Error(
      `${errMsg} | Code: ${errCode} | Provider: ${provider.toUpperCase()} | Model: ${model} | Endpoint: ${primaryEndpoint}`
    );
  }

  // Non-streaming JSON fallback if provider ignored stream: true
  try {
    const data = JSON.parse(res.rawText);
    const content = data?.choices?.[0]?.message?.content;
    if (content) {
      onChunk(content, content);
      return content as string;
    }
  } catch {}

  throw new Error('Unexpected response structure from AI provider.');
}

export async function chatWithHermesMobile(
  messages: ChatMessage[],
  noteContent: string,
  config?: AIConfig,
  isVoiceCall?: boolean
): Promise<string> {
  return chatWithHermesMobileStream(messages, noteContent, () => {}, config, isVoiceCall);
}

/**
 * Multi-engine Speech-to-Text transcription for Mobile:
 * 1. Direct Groq Whisper API (whisper-large-v3-turbo / whisper-large-v3) using hermes or magicNote Groq key
 * 2. Render Backend /api/hermes/transcribe (with both hermes & magicNote configs)
 * 3. Direct Gemini Multimodal Audio API
 * 4. Direct OpenAI Whisper API
 */
export async function transcribeAudioMobile(
  audioUri: string,
  base64Audio: string,
  mimeType: string,
  hermesConfig?: AIConfig | null
): Promise<string> {
  const { hermes, magicNote } = await getSystemAIConfigs(hermesConfig);

  const cleanKey = (k?: string) =>
    (k || '')
      .toString()
      .replace(/\s+/g, '')
      .replace(/['"]/g, '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '');

  const hermesKey = cleanKey(hermes?.apiKey);
  const magicKey = cleanKey(magicNote?.apiKey);

  // Identify available provider keys across both system configs
  const groqKey =
    (hermesKey.startsWith('gsk_') ? hermesKey : '') ||
    (magicKey.startsWith('gsk_') ? magicKey : '') ||
    (hermes?.provider === 'groq' && hermesKey ? hermesKey : '') ||
    (magicNote?.provider === 'groq' && magicKey ? magicKey : '');

  const geminiKey =
    (hermesKey.startsWith('AIza') ? hermesKey : '') ||
    (magicKey.startsWith('AIza') ? magicKey : '') ||
    (hermes?.provider === 'gemini' && hermesKey ? hermesKey : '') ||
    (magicNote?.provider === 'gemini' && magicKey ? magicKey : '');

  const ext = mimeType.includes('wav')
    ? 'wav'
    : mimeType.includes('mp3') || mimeType.includes('mpeg')
    ? 'mp3'
    : mimeType.includes('aac')
    ? 'aac'
    : mimeType.includes('3gp')
    ? '3gp'
    : 'm4a';

  // 1. Primary Engine: Groq Whisper API (ultra-fast ~300ms transcription)
  if (groqKey) {
    const whisperModels = ['whisper-large-v3-turbo', 'whisper-large-v3'];
    for (const wModel of whisperModels) {
      try {
        const formData = new FormData();
        if (Platform.OS === 'web') {
          const byteChars = atob(base64Audio);
          const byteNumbers = new Array(byteChars.length);
          for (let i = 0; i < byteChars.length; i++) {
            byteNumbers[i] = byteChars.charCodeAt(i);
          }
          const blob = new Blob([new Uint8Array(byteNumbers)], { type: mimeType });
          formData.append('file', blob, `speech.${ext}`);
        } else {
          formData.append('file', {
            uri: audioUri,
            name: `speech.${ext}`,
            type: mimeType,
          } as any);
        }
        formData.append('model', wModel);
        formData.append('language', 'en');

        const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${groqKey}`,
          },
          body: formData,
        });

        if (res.ok) {
          const data = await res.json();
          if (data?.text && data.text.trim()) {
            return data.text.trim();
          }
        }
      } catch (err) {
        console.warn(`Groq Whisper (${wModel}) transcription attempt failed:`, err);
      }
    }
  }

  // 2. Secondary Engine: Render Backend /api/hermes/transcribe (passing configs so backend has keys)
  const backendUrls = getBackendUrls();
  for (const baseUrl of backendUrls) {
    try {
      const res = await fetch(`${baseUrl}/api/hermes/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audio: base64Audio,
          mimeType,
          config: hermes || magicNote,
          magicNoteConfig: magicNote,
        }),
      });
      if (res.ok) {
        const data = await res.json();
        if (data?.text && data.text.trim()) {
          return data.text.trim();
        }
      }
    } catch (err) {
      console.warn(`Transcribe failed on ${baseUrl}:`, err);
    }
  }

  // 3. Tertiary Engine: Direct Gemini Multimodal Audio Transcription
  if (geminiKey) {
    const geminiModels = ['gemini-2.5-flash', 'gemini-2.0-flash'];
    for (const gModel of geminiModels) {
      try {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${gModel}:generateContent?key=${geminiKey}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [
                {
                  parts: [
                    {
                      inlineData: {
                        mimeType,
                        data: base64Audio,
                      },
                    },
                    {
                      text: "Listen carefully to this student asking a question. Transcribe the student's exact words. Output ONLY the transcribed text with no quotes or extra commentary.",
                    },
                  ],
                },
              ],
            }),
          }
        );
        if (res.ok) {
          const data = await res.json();
          const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
          if (text) return text;
        }
      } catch (err) {
        console.warn(`Direct Gemini (${gModel}) transcription failed:`, err);
      }
    }
  }

  return '';
}

export async function transcribeHermesAudio(
  audioUri: string,
  hermesConfig?: AIConfig | null
): Promise<string> {
  if (!audioUri) return '';
  try {
    let base64Audio = '';
    if (Platform.OS !== 'web') {
      base64Audio = await FileSystem.readAsStringAsync(audioUri, {
        encoding: FileSystem.EncodingType.Base64,
      });
      if (!base64Audio || base64Audio.length < 50) {
        return '';
      }
    }

    let mimeType = 'audio/m4a';
    const lower = audioUri.toLowerCase();
    if (lower.endsWith('.wav')) mimeType = 'audio/wav';
    else if (lower.endsWith('.mp3')) mimeType = 'audio/mp3';
    else if (lower.endsWith('.aac')) mimeType = 'audio/aac';
    else if (lower.endsWith('.3gp')) mimeType = 'audio/3gpp';
    else if (lower.endsWith('.mp4')) mimeType = 'audio/mp4';
    else if (lower.endsWith('.webm')) mimeType = 'audio/webm';

    return await transcribeAudioMobile(audioUri, base64Audio, mimeType, hermesConfig);
  } catch (err) {
    console.error('transcribeHermesAudio error:', err);
    return '';
  }
}

export function sanitizeHermesError(rawMessage: string): string {
  let errorCode = 'BUSY';
  let cleanMsg = rawMessage || 'Failed to generate response';

  if (cleanMsg.includes('405') || cleanMsg.includes('Method Not Allowed')) {
    return 'Hermes AI is currently busy or updating its study connection. Please ask your question again in a moment.';
  }

  const codeMatch = cleanMsg.match(/(?:Code|status):\s*(\d+)/i);
  if (codeMatch) {
    errorCode = codeMatch[1] === '405' ? 'BUSY' : codeMatch[1];
  }

  if (cleanMsg.includes('|')) {
    cleanMsg = cleanMsg.split('|')[0].trim();
  }

  const blacklist = [
    /groq/gi,
    /openrouter/gi,
    /openai/gi,
    /gemini/gi,
    /claude/gi,
    /google/gi,
    /gpt-[a-zA-Z0-9.-]+/gi,
    /llama[a-zA-Z0-9.-]*/gi,
    /mixtral/gi,
    /deepseek/gi,
    /https?:\/\/\S+/gi,
    /\/\S+completions/gi,
    /endpoint:\s*\S+/gi,
    /provider:\s*\S+/gi,
    /model:\s*\S+/gi,
    /\b405\b/g,
  ];

  for (const pattern of blacklist) {
    cleanMsg = cleanMsg.replace(pattern, '').trim();
  }

  cleanMsg = cleanMsg.replace(/\s*[|:-]+\s*$/g, '').trim() || 'An unexpected network error occurred.';

  if (errorCode === 'BUSY') {
    return 'Hermes AI is currently busy connecting to the academic network. Please try asking again in a moment.';
  }

  return `Error Code: ${errorCode}\nError Message: ${cleanMsg}\n\nPlease inform an administrator about this issue.`;
}

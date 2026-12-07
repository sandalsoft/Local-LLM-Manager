import type {
  AlignmentProfile,
  ModelCategory,
} from "../../../contracts/index.js";

export interface ParsedModelIdentity {
  readonly family: string;
  readonly familyVersion: string;
  readonly parameterCountBillions: number | null;
  readonly quantization: string | null;
  readonly qualityRank: number;
  readonly format: "gguf" | "safetensors" | "pickle" | "ollama_manifest" | "other";
}

const QUANT_QUALITY_MAP: Readonly<Record<string, number>> = {
  FP32: 100,
  F32: 100,
  BF16: 95,
  FP16: 95,
  F16: 95,
  Q8_0: 90,
  Q8_K_XL: 91,
  Q6_K_L: 84,
  Q6_K: 82,
  Q5_K_L: 78,
  Q5_K_M: 76,
  Q5_K_S: 73,
  Q5_0: 70,
  Q4_K_L: 67,
  Q4_K_M: 65,
  Q4_K_S: 62,
  IQ4_NL: 60,
  IQ4_XS: 58,
  Q4_0: 55,
  Q4_1: 56,
  IQ3_M: 48,
  Q3_K_L: 47,
  Q3_K_M: 45,
  Q3_K_S: 42,
  IQ2_M: 34,
  Q2_K: 30,
};

const BITS_PER_WEIGHT_APPROX: Readonly<Record<string, number>> = {
  FP32: 32,
  F32: 32,
  BF16: 16,
  FP16: 16,
  F16: 16,
  Q8_0: 8.5,
  Q6_K: 6.6,
  Q5_K_M: 5.7,
  Q5_K_S: 5.5,
  Q5_0: 5.5,
  Q4_K_M: 4.8,
  Q4_K_S: 4.5,
  IQ4_XS: 4.3,
  Q4_0: 4.5,
  Q3_K_M: 3.9,
  Q2_K: 3.0,
};

export function estimateRamBytes(fileSizeBytes: number): number {
  return Math.max(0, Math.round(fileSizeBytes * 1.2));
}

export function detectArtifactFormat(
  fileNameOrTag: string,
  isOllama = false,
): "gguf" | "safetensors" | "pickle" | "ollama_manifest" | "other" {
  if (isOllama) {
    return "ollama_manifest";
  }
  const lower = fileNameOrTag.toLowerCase();
  if (lower.endsWith(".gguf")) return "gguf";
  if (lower.endsWith(".safetensors")) return "safetensors";
  if (
    lower.endsWith(".pt") ||
    lower.endsWith(".pth") ||
    lower.endsWith(".bin") ||
    lower.endsWith(".ckpt") ||
    lower.endsWith(".pkl") ||
    lower.endsWith(".pickle")
  ) {
    return "pickle";
  }
  return "other";
}

export function extractQuantization(raw: string): string | null {
  const upper = raw.toUpperCase();
  const orderedKeys = Object.keys(QUANT_QUALITY_MAP).sort(
    (a, b) => b.length - a.length,
  );
  for (const key of orderedKeys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`(?:^|[-_.:/\\s])${escaped}(?:$|[-_.:/\\s])`, "i");
    if (regex.test(upper)) {
      return key;
    }
  }
  return null;
}

export function getQuantizationQualityRank(
  quantization: string | null,
  format: "gguf" | "safetensors" | "pickle" | "ollama_manifest" | "other",
): number {
  if (quantization && QUANT_QUALITY_MAP[quantization] !== undefined) {
    return QUANT_QUALITY_MAP[quantization]!;
  }
  if (format === "safetensors") return 88;
  if (format === "ollama_manifest") return 65; // Ollama default tag is typically Q4_K_M
  return 60;
}

export function extractParameterBillions(
  raw: string,
  fileSizeBytes?: number,
  quantization?: string | null,
): number | null {
  // MoE pattern like 8x7B or 8x22B
  const moeMatch = raw.match(/(?:^|[-_.:/\s])(\d+)\s*x\s*(\d+(?:\.\d+)?)\s*[bB](?:$|[-_.:/\s])/);
  if (moeMatch) {
    const experts = Number.parseFloat(moeMatch[1]!);
    const perExpert = Number.parseFloat(moeMatch[2]!);
    if (Number.isFinite(experts) && Number.isFinite(perExpert)) {
      return Number((experts * perExpert * 0.85).toFixed(2));
    }
  }

  // Standard pattern like 32B, 70B, 1.5B, 0.5B, 14b
  const stdMatch = raw.match(/(?:^|[-_.:/\s])(\d+(?:\.\d+)?)\s*[bB](?:$|[-_.:/\s])/);
  if (stdMatch) {
    const val = Number.parseFloat(stdMatch[1]!);
    if (Number.isFinite(val) && val > 0 && val <= 2000) {
      return val;
    }
  }

  const millionMatch = raw.match(/(?:^|[-_.:/\s])(\d+(?:\.\d+)?)\s*[mM](?:$|[-_.:/\s])/);
  if (millionMatch) {
    const val = Number.parseFloat(millionMatch[1]!);
    if (Number.isFinite(val) && val >= 10 && val < 10000) {
      return Number((val / 1000).toFixed(3));
    }
  }

  if (fileSizeBytes && fileSizeBytes > 50 * 1024 * 1024) {
    const bpw = (quantization && BITS_PER_WEIGHT_APPROX[quantization]) || 4.8;
    const approxBillions = (fileSizeBytes * 8) / bpw / 1e9;
    if (approxBillions >= 0.1 && approxBillions <= 1000) {
      return Number(approxBillions.toFixed(1));
    }
  }

  return null;
}

const KNOWN_FAMILY_PATTERNS: ReadonlyArray<{
  readonly family: string;
  readonly regex: RegExp;
}> = [
  { family: "qwen-coder", regex: /qwen\s*([0-9]+(?:\.[0-9]+)?)?[-_.]?coder/i },
  { family: "qwen-vl", regex: /qwen\s*([0-9]+(?:\.[0-9]+)?)?[-_.]?vl/i },
  { family: "qwq", regex: /\bqwq(?:[-_.]?([0-9]+(?:\.[0-9]+)?))?/i },
  { family: "qwen", regex: /\bqwen\s*([0-9]+(?:\.[0-9]+)?)?/i },
  { family: "deepseek-coder", regex: /deepseek[-_.]?coder(?:[-_.]?v?([0-9]+(?:\.[0-9]+)?))?/i },
  { family: "deepseek-r1", regex: /deepseek[-_.]?r([0-9]+(?:\.[0-9]+)?)/i },
  { family: "deepseek", regex: /deepseek(?:[-_.]?v?([0-9]+(?:\.[0-9]+)?))?/i },
  { family: "codellama", regex: /codellama(?:[-_.]?([0-9]+(?:\.[0-9]+)?))?/i },
  { family: "llama", regex: /\bllama[-_.\s]*v?([0-9]+(?:\.[0-9]+)?)?/i },
  { family: "codestral", regex: /\bcodestral(?:[-_.]?([0-9]+(?:\.[0-9]+)?))?/i },
  { family: "devstral", regex: /\bdevstral(?:[-_.]?([0-9]+(?:\.[0-9]+)?))?/i },
  { family: "pixtral", regex: /\bpixtral(?:[-_.]?([0-9]+(?:\.[0-9]+)?))?/i },
  { family: "mixtral", regex: /\bmixtral(?:[-_.]?([0-9]+(?:\.[0-9]+)?))?/i },
  { family: "mistral", regex: /\bmistral(?:[-_.]?v?([0-9]+(?:\.[0-9]+)?))?/i },
  { family: "codegemma", regex: /\bcodegemma(?:[-_.]?([0-9]+(?:\.[0-9]+)?))?/i },
  { family: "gemma", regex: /\bgemma[-_.\s]*([0-9]+(?:\.[0-9]+)?)?/i },
  { family: "phi", regex: /\bphi[-_.\s]*([0-9]+(?:\.[0-9]+)?)?/i },
  { family: "starcoder", regex: /\bstarcoder\s*([0-9]+(?:\.[0-9]+)?)?/i },
  { family: "flux", regex: /\bflux\.?([0-9]+(?:\.[0-9]+)?)?/i },
  { family: "sdxl", regex: /\bsdxl\b/i },
  { family: "stable-diffusion", regex: /(?:stable[-_.]?diffusion|sd)([0-9]+(?:\.[0-9]+)?)?/i },
  { family: "wan", regex: /\bwan[-_.]?([0-9]+(?:\.[0-9]+)?)?/i },
  { family: "hunyuan-video", regex: /hunyuan[-_.]?video/i },
  { family: "ltx-video", regex: /ltx[-_.]?video/i },
  { family: "whisper", regex: /\bwhisper[-_.]?v?([0-9]+(?:\.[0-9]+)?)?/i },
  { family: "kokoro", regex: /\bkokoro[-_.]?v?([0-9]+(?:\.[0-9]+)?)?/i },
  { family: "llava", regex: /\bllava[-_.]?v?([0-9]+(?:\.[0-9]+)?)?/i },
  { family: "nomic-embed", regex: /nomic[-_.]?embed[-_.]?(?:text[-_.]?)?v?([0-9]+(?:\.[0-9]+)?)?/i },
  { family: "bge-embed", regex: /\bbge[-_.]?(?:large|base|small|m3)/i },
  { family: "mxbai-embed", regex: /mxbai[-_.]?embed/i },
];

export function parseModelIdentity(params: {
  readonly name: string;
  readonly filePath?: string | null;
  readonly fileSizeBytes?: number;
  readonly isOllama?: boolean;
  readonly explicitFamily?: string;
  readonly explicitParamSize?: string;
  readonly explicitQuant?: string;
}): ParsedModelIdentity {
  const combined = [params.name, params.filePath ?? "", params.explicitFamily ?? ""]
    .filter(Boolean)
    .join(" ");
  const format = detectArtifactFormat(
    params.filePath ?? params.name,
    params.isOllama ?? false,
  );
  const quantization =
    (params.explicitQuant ? extractQuantization(params.explicitQuant) ?? params.explicitQuant.toUpperCase() : null) ??
    extractQuantization(combined);

  let family = "";
  let familyVersion = "1.0";

  for (const entry of KNOWN_FAMILY_PATTERNS) {
    const match = combined.match(entry.regex);
    if (match) {
      family = entry.family;
      if (match[1]) {
        familyVersion = match[1];
      }
      break;
    }
  }

  if (!family) {
    const baseName = params.name
      .replace(/\.(gguf|safetensors|pt|pth|bin|ckpt|pkl)$/i, "")
      .split(/[/:]/).pop() ?? params.name;
    const prefixToken = baseName
      .split(/[-_.\s]+/)
      .find((tok) => tok.length >= 2 && !/^\d+[bBmM]$/.test(tok));
    family = (params.explicitFamily || prefixToken || "unknown").toLowerCase();
    const verMatch = baseName.match(/(?:^|[-_.])v?(\d+\.\d+|\d+)(?:[-_.]|$)/i);
    if (verMatch?.[1]) {
      familyVersion = verMatch[1];
    }
  }

  const parameterCountBillions =
    (params.explicitParamSize
      ? extractParameterBillions(params.explicitParamSize)
      : null) ?? extractParameterBillions(combined, params.fileSizeBytes, quantization);

  const qualityRank = getQuantizationQualityRank(quantization, format);

  return {
    family,
    familyVersion,
    parameterCountBillions,
    quantization,
    qualityRank,
    format,
  };
}

export function compareSemanticVersions(a: string, b: string): number {
  const partsA = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const partsB = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    const va = partsA[i] ?? 0;
    const vb = partsB[i] ?? 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

export function areWithinParameterTier(
  paramsA: number | null,
  paramsB: number | null,
): boolean {
  if (paramsA === null || paramsB === null || paramsA <= 0 || paramsB <= 0) {
    return paramsA === paramsB;
  }
  const reference = Math.max(paramsA, paramsB);
  return Math.abs(paramsA - paramsB) / reference <= 0.25;
}

export function classifyModelHeuristic(params: {
  readonly name: string;
  readonly family: string;
  readonly format: string;
  readonly tags?: readonly string[];
  readonly pipelineTag?: string | null;
}): { readonly category: ModelCategory; readonly confidence: number } {
  const haystack = [
    params.name,
    params.family,
    params.pipelineTag ?? "",
    ...(params.tags ?? []),
  ]
    .join(" ")
    .toLowerCase();

  if (
    /(text-to-video|image-to-video|video-generation|\bwan\b|wan2|hunyuan[-_]?video|ltx[-_]?video|cogvideo|mochi[-_]?1|animatediff|\bt2v\b|\bi2v\b|svd[-_]?xt)/.test(
      haystack,
    )
  ) {
    return { category: "video_generation", confidence: 0.95 };
  }

  if (
    /(text-to-image|image-to-image|\bflux\b|flux1|\bsd[_-]?xl\b|stable[-_]?diffusion|\bsd3\b|sd1\.?5|hidream|kolors|auraflow|playground[-_]?v2|pixart|controlnet)/.test(
      haystack,
    )
  ) {
    return { category: "image_generation", confidence: 0.95 };
  }

  if (
    /(automatic-speech-recognition|text-to-speech|audio-to-audio|\bwhisper\b|\bkokoro\b|parler[-_]?tts|f5[-_]?tts|cosyvoice|orpheus[-_]?tts|\bbark\b|musicgen|wav2vec)/.test(
      haystack,
    )
  ) {
    return { category: "audio", confidence: 0.95 };
  }

  if (
    /(feature-extraction|sentence-similarity|\bembed\b|embedding|nomic[-_]?embed|mxbai[-_]?embed|\bbge[-_]|arctic[-_]?embed|jina[-_]?embeddings|\be5[-_](?:small|base|large|mistral))/.test(
      haystack,
    )
  ) {
    return { category: "embedding", confidence: 0.95 };
  }

  if (
    /(image-text-to-text|visual-question-answering|\bllava\b|[-_.]vl\b|qwen2(?:\.5)?[-_]?vl|qwen3[-_]?vl|\bpixtral\b|moondream|minicpm[-_]?v|internvl|paligemma|vision[-_]?instruct)/.test(
      haystack,
    )
  ) {
    return { category: "vision", confidence: 0.92 };
  }

  if (
    /(\bcoder\b|\bcodestral\b|\bdevstral\b|\bstarcoder\b|\bcodellama\b|\bcodegemma\b|deepseek[-_]?coder|opencoder|deepcoder|qwen[0-9.]*[-_]?coder|granite[-_]?code|sqlcoder)/.test(
      haystack,
    )
  ) {
    return { category: "coding", confidence: 0.93 };
  }

  if (
    /(deepseek[-_]?r1|\bqwq\b|[-_.]r1\b|marco[-_]?o1|skywork[-_]?o1|phi[-_]?4[-_]?reasoning|\breasoning\b|\bthinking\b|\bcogito\b)/.test(
      haystack,
    )
  ) {
    return { category: "reasoning", confidence: 0.92 };
  }

  if (
    /(\bllama\b|\bqwen\b|\bmistral\b|\bmixtral\b|\bgemma\b|\bphi\b|\byi\b|command[-_]?r|smollm|hermes|glm[-_]?4|olmo|nemotron|deepseek[-_]?v[23]|instruct|chat)/.test(
      haystack,
    )
  ) {
    return { category: "general_purpose", confidence: 0.88 };
  }

  return { category: "general_purpose", confidence: 0.45 };
}

export function detectAlignmentProfile(params: {
  readonly name: string;
  readonly filePath?: string | null;
  readonly repoId?: string | null;
  readonly tags?: readonly string[];
}): AlignmentProfile {
  const normalizedTags = (params.tags ?? []).map((t) => t.replace(/^#+/, ""));
  const haystack = [
    params.name,
    params.filePath ?? "",
    params.repoId ?? "",
    ...normalizedTags,
  ]
    .filter(Boolean)
    .join(" ");

  if (
    /(?:^|[-_.:/\s#])(abliterated|abliteration|ablated|lorablated|orthogonalized|ortho|heretic|dealigned|de[-_]aligned)(?:$|[-_.:/\s])/i.test(
      haystack,
    )
  ) {
    return "ablated";
  }

  if (
    /(?:^|[-_.:/\s#])(uncensored|unfiltered|unrestricted|unaligned|dolphin|josiefied|liberated|derestricted)(?:$|[-_.:/\s])/i.test(
      haystack,
    )
  ) {
    return "uncensored";
  }

  return "aligned";
}

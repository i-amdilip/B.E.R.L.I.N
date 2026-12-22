import type {
  Attachment,
  ManualOverride,
  NormalizedMessage,
  ProviderId,
  TaskCategory,
  TaskClassification,
  TaskComplexity
} from '../shared/types.js';

export type LlmClassifierFn = (prompt: string) => Promise<{
  category: TaskCategory;
  complexity: TaskComplexity;
  needsFreshData: boolean;
  reason?: string;
} | null>;

function parseProviderAlias(raw: string): ProviderId | null {
  const lower = raw.toLowerCase().trim();
  if (lower === 'openai' || lower === 'chatgpt' || lower === 'gpt') return 'openai';
  if (lower === 'claude' || lower === 'anthropic') return 'claude';
  if (lower === 'gemini' || lower === 'google' || lower === 'google gemini') return 'gemini';
  return null;
}

export interface OverrideParseResult {
  override: ManualOverride | null;
  clearStickyOverride: boolean;
  cleanedPrompt: string;
}

const RESET_AUTO_PATTERNS: RegExp[] = [
  /^(?:hey\s+)?berlin[,:\s]+(?:use|switch\s+(?:back\s+)?to|enable|reset\s+to)\s+(?:auto|automatic)(?:\s+(?:routing|mode|model))?[.!]*$/i,
  /^(?:switch\s+(?:back\s+)?to|use)\s+(?:auto|automatic)(?:\s+(?:routing|mode|model))?[.!]*$/i
];

const STICKY_PATTERNS: RegExp[] = [
  /^(?:hey\s+)?berlin[,:\s]+switch\s+to\s+(openai|chatgpt|gpt|claude|anthropic|gemini|google\s+gemini)(?:\s+for\s+now|\s+until\s+i\s+(?:say|change\s+it))?[.!]*$/i,
  /^(?:hey\s+)?berlin[,:\s]+use\s+(openai|chatgpt|gpt|claude|anthropic|gemini|google\s+gemini)\s+(?:from\s+now\s+on|by\s+default|going\s+forward)[.!]*$/i,
  /^switch\s+to\s+(openai|chatgpt|gpt|claude|anthropic|gemini|google\s+gemini)[.!]*$/i
];

const ONCE_PREFIX_PATTERNS: RegExp[] = [
  /^(?:hey\s+)?berlin[,:\s]+(?:use|ask|have)\s+(openai|chatgpt|gpt|claude|anthropic|gemini|google\s+gemini)\s+(?:for\s+this|to\s+answer\s+this|on\s+this)[,:.\s-]*(.+)$/is,
  /^(?:hey\s+)?berlin[,:\s]+(?:use|ask)\s+(openai|chatgpt|gpt|claude|anthropic|gemini|google\s+gemini)\s*(?:to|:|,|-)\s*(.+)$/is,
  /^(?:use|ask)\s+(openai|chatgpt|gpt|claude|anthropic|gemini|google\s+gemini)\s+(?:for\s+this|for\s+that)[,:.\s-]*(.*)$/is,
  /^(?:with|using)\s+(openai|chatgpt|gpt|claude|anthropic|gemini|google\s+gemini)[,:\s]+(.+)$/is
];

export function detectManualOverride(prompt: string): OverrideParseResult {
  const trimmed = prompt.trim();

  for (const pat of RESET_AUTO_PATTERNS) {
    if (pat.test(trimmed)) {
      return { override: null, clearStickyOverride: true, cleanedPrompt: trimmed };
    }
  }

  for (const pat of STICKY_PATTERNS) {
    const match = trimmed.match(pat);
    if (match) {
      const provider = parseProviderAlias(match[1]);
      if (provider) {
        return {
          override: { provider, scope: 'sticky', rawPhrase: match[0] },
          clearStickyOverride: false,
          cleanedPrompt: ''
        };
      }
    }
  }

  for (const pat of ONCE_PREFIX_PATTERNS) {
    const match = trimmed.match(pat);
    if (match) {
      const provider = parseProviderAlias(match[1]);
      if (provider) {
        const rest = (match[2] ?? '').trim();
        return {
          override: { provider, scope: 'once', rawPhrase: match[0] },
          clearStickyOverride: false,
          cleanedPrompt: rest
        };
      }
    }
  }

  return { override: null, clearStickyOverride: false, cleanedPrompt: trimmed };
}

interface ScoreBucket {
  news: number;
  research: number;
  coding: number;
  debugging: number;
  architecture: number;
  codeAnalysis: number;
  reasoning: number;
  general: number;
  explanation: number;
}

function countMatches(text: string, patterns: RegExp[]): number {
  let count = 0;
  for (const pat of patterns) {
    if (pat.test(text)) count += 1;
  }
  return count;
}

const NEWS_PATTERNS: RegExp[] = [
  /\b(latest|current|breaking|recent|newest|today'?s?|yesterday'?s?|this\s+week'?s?|this\s+month'?s?)\b/i,
  /\b(news|headlines|current\s+events?|updates?|announcements?|release\s+notes?)\b/i,
  /\b(right\s+now|as\s+of\s+today|up\s+to\s+date|real[- ]?time|live)\b/i,
  /\b(who\s+won|stock\s+price|weather|score|exchange\s+rate|election|version\s+of)\b/i,
  /\b202[6-9]\b/
];

const RESEARCH_PATTERNS: RegExp[] = [
  /\b(search\s+(?:the\s+web|online|google)|look\s+up|fact[- ]?check|verify\s+online|cite\s+sources?)\b/i,
  /\b(compare\s+current|market\s+share|benchmark|pricing|regulations?|recent\s+study|paper\s+on)\b/i,
  /\b(what\s+happened\s+(?:with|to|in)|what\s+is\s+happening)\b/i
];

const DEBUGGING_PATTERNS: RegExp[] = [
  /\b(debug|fix\s+(?:this|the|my)|bug|broken|crash(?:es|ing)?|fails?|failing|not\s+working)\b/i,
  /\b(error|exception|stack\s*trace|nullpointer|typeerror|syntaxerror|referenceerror|segfault|panic|traceback)\b/i,
  /\b(undefined\s+is\s+not|cannot\s+read\s+propert|exit\s+code\s+[1-9]|compilation\s+failed)\b/i
];

const ARCHITECTURE_PATTERNS: RegExp[] = [
  /\b(architect(?:ure|ural)?|system\s+design|design\s+pattern|microservices?|monolith|event[- ]driven)\b/i,
  /\b(scalab(?:le|ility)|distributed|trade[- ]?offs?|schema\s+design|data\s+model|pipeline\s+design)\b/i,
  /\b(refactor|decouple|modularize|folder\s+structure|clean\s+architecture|ipc\s+design)\b/i
];

const CODING_PATTERNS: RegExp[] = [
  /```[\s\S]*?```/,
  /\b(implement|write\s+(?:a|an|the)?\s*(?:function|class|script|module|api|query|component|test)|code)\b/i,
  /\b(typescript|javascript|python|java|kotlin|swift|rust|go|golang|c\+\+|sql|react|electron|node\.?js|docker|git)\b/i,
  /\b(algorithm|regex|endpoint|async\/await|promise|compiler|linter|unit\s+test|pull\s+request)\b/i,
  /[{};]\s*\n|\b(?:function|class|interface|const|let|def|public\s+class|import\s+\{)\b/
];

const CODE_ANALYSIS_PATTERNS: RegExp[] = [
  /\b(review\s+(?:this|my)\s+code|analyze\s+(?:this|the)\s+(?:code|repo|file|function)|code\s+review)\b/i,
  /\b(time\s+complexity|space\s+complexity|memory\s+leak|race\s+condition|deadlock|bottleneck|security\s+audit)\b/i
];

const REASONING_PATTERNS: RegExp[] = [
  /\b(prove|proof|derive|optimize|deduce|logical(?:ly)?|step[- ]by[- ]step|paradox|puzzle)\b/i,
  /\b(evaluate\s+all|multi[- ]step|edge\s+cases?|root\s+cause|deep\s+analysis|first\s+principles)\b/i
];

const EXPLANATION_PATTERNS: RegExp[] = [
  /^(?:what\s+is|what\s+are|explain|define|how\s+does|why\s+do|tell\s+me\s+about|summarize)\b/i,
  /\b(in\s+simple\s+terms|eli5|for\s+a\s+beginner|basic\s+explanation|briefly|quickly)\b/i
];

const GENERAL_PATTERNS: RegExp[] = [
  /^(?:hi|hello|hey|good\s+(?:morning|afternoon|evening)|thanks?|thank\s+you|how\s+are\s+you)\b/i,
  /\b(idea|brainstorm|draft\s+an?\s+email|rewrite|grammar|joke|translate|plan\s+my\s+day)\b/i
];

function estimateComplexity(prompt: string, bucket: ScoreBucket, hasCodeBlock: boolean): TaskComplexity {
  const length = prompt.length;
  const technicalWeight =
    bucket.architecture + bucket.debugging + bucket.codeAnalysis + bucket.reasoning;

  if (
    hasCodeBlock ||
    length > 900 ||
    technicalWeight >= 3 ||
    (bucket.coding >= 2 && technicalWeight >= 1)
  ) {
    return 'high';
  }
  if (
    length > 260 ||
    technicalWeight >= 1 ||
    bucket.coding >= 2 ||
    bucket.research >= 2
  ) {
    return 'medium';
  }
  return 'low';
}

export function classifyByRules(
  prompt: string,
  attachments: Attachment[] = [],
  recentHistory: NormalizedMessage[] = []
): TaskClassification {
  const hasMediaAttachment = attachments.some(
    (a) => a.kind === 'image' || a.kind === 'audio' || a.kind === 'document'
  );

  if (hasMediaAttachment) {
    return {
      category: 'multimodal',
      complexity: prompt.length > 400 ? 'high' : 'medium',
      needsFreshData: false,
      isMultimodal: true,
      confidence: 0.94,
      source: 'rule',
      reason: 'Request includes non-text multimodal attachment.'
    };
  }

  const trimmed = prompt.trim();
  const hasCodeBlock = /```[\s\S]*?```/.test(trimmed);

  // Subtle conversational carry-over for short follow-ups like "now fix that" or "why?"
  const lastAssistant = [...recentHistory].reverse().find((m) => m.role === 'assistant');
  const isShortFollowUp = trimmed.split(/\s+/).length <= 7;

  const bucket: ScoreBucket = {
    news: countMatches(trimmed, NEWS_PATTERNS) * 1.35,
    research: countMatches(trimmed, RESEARCH_PATTERNS) * 1.25,
    debugging: countMatches(trimmed, DEBUGGING_PATTERNS) * 1.65,
    architecture: countMatches(trimmed, ARCHITECTURE_PATTERNS) * 1.45,
    coding: countMatches(trimmed, CODING_PATTERNS) * (hasCodeBlock ? 1.5 : 1.0),
    codeAnalysis: countMatches(trimmed, CODE_ANALYSIS_PATTERNS) * 1.4,
    reasoning: countMatches(trimmed, REASONING_PATTERNS) * 1.25,
    explanation: countMatches(trimmed, EXPLANATION_PATTERNS) * 1.0,
    general: countMatches(trimmed, GENERAL_PATTERNS) * 1.0
  };

  // Boost "basic explanation of X" toward OpenAI unless heavy code/debugging is present.
  if (
    /\b(basic|simple|briefly|eli5|beginner)\b/i.test(trimmed) &&
    bucket.debugging === 0 &&
    bucket.architecture === 0 &&
    !hasCodeBlock
  ) {
    bucket.explanation += 1.6;
  }

  // Freshness / live news takes priority when the prompt explicitly asks for current data.
  if (/\b(latest|breaking|today|yesterday|this\s+week|current\s+news|right\s+now|live)\b/i.test(trimmed)) {
    bucket.news += 1.2;
  }

  if (trimmed.length > 1_200 && bucket.coding > 0) {
    bucket.codeAnalysis += 1.2;
  }

  // Short coding follow-ups stay with Claude when the prior turn was coding/debugging.
  if (
    isShortFollowUp &&
    lastAssistant?.taskCategory &&
    ['coding', 'debugging', 'architecture', 'code_analysis'].includes(lastAssistant.taskCategory) &&
    /\b(fix|that|it|refactor|optimize|handle|edge\s+case|compile|run|error)\b/i.test(trimmed)
  ) {
    bucket.debugging += 1.1;
  }

  const complexity = estimateComplexity(trimmed, bucket, hasCodeBlock);

  const ranked: Array<{ category: TaskCategory; score: number }> = (
    [
      { category: 'current_news', score: bucket.news },
      { category: 'research', score: bucket.research },
      { category: 'debugging', score: bucket.debugging },
      { category: 'architecture', score: bucket.architecture },
      { category: 'code_analysis', score: bucket.codeAnalysis },
      { category: 'coding', score: bucket.coding },
      { category: 'reasoning', score: bucket.reasoning },
      { category: 'explanation', score: bucket.explanation },
      { category: 'general', score: bucket.general }
    ] as Array<{ category: TaskCategory; score: number }>
  ).sort((a, b) => b.score - a.score);

  const top = ranked[0];
  const second = ranked[1];

  // Clear everyday greeting / short general question -> zero-cost confident OpenAI route.
  if (top.score === 0) {
    const confidence = complexity === 'low' && trimmed.length < 140 ? 0.78 : 0.48;
    return {
      category: 'general',
      complexity,
      needsFreshData: false,
      isMultimodal: false,
      confidence,
      source: 'default',
      reason:
        confidence >= 0.62
          ? 'Short everyday prompt routed directly to general assistant.'
          : 'Ambiguous prompt with no strong heuristic match.'
    };
  }

  // Compute margin-based confidence.
  const margin = Math.max(0, top.score - second.score);
  const rawConfidence = Math.min(0.96, 0.48 + top.score * 0.14 + margin * 0.16);
  const needsFreshData =
    top.category === 'current_news' ||
    top.category === 'research' ||
    bucket.news >= 1.3;

  // Keep basic conceptual Java/coding explanations on OpenAI when complexity is low.
  let chosenCategory: TaskCategory = top.category;
  if (
    chosenCategory === 'coding' &&
    complexity === 'low' &&
    bucket.explanation >= 1.0 &&
    bucket.debugging === 0 &&
    bucket.architecture === 0 &&
    !hasCodeBlock
  ) {
    chosenCategory = 'explanation';
  }

  return {
    category: chosenCategory,
    complexity,
    needsFreshData,
    isMultimodal: false,
    confidence: Number(rawConfidence.toFixed(2)),
    source: 'rule',
    reason: `Rule classification matched "${chosenCategory}" (score ${top.score.toFixed(2)}, margin ${margin.toFixed(2)}).`
  };
}

export class TaskClassifier {
  private readonly minConfidenceThreshold: number;
  private readonly enableLlmClassifier: boolean;

  constructor(options?: { minConfidenceThreshold?: number; enableLlmClassifier?: boolean }) {
    this.minConfidenceThreshold = options?.minConfidenceThreshold ?? 0.62;
    this.enableLlmClassifier = options?.enableLlmClassifier ?? true;
  }

  public async classify(params: {
    prompt: string;
    attachments?: Attachment[];
    recentHistory?: NormalizedMessage[];
    stickyOverride?: ProviderId | null;
    llmClassify?: LlmClassifierFn;
  }): Promise<TaskClassification> {
    const overrideResult = detectManualOverride(params.prompt);
    const hasEmptyStickyPrompt =
      overrideResult.clearStickyOverride ||
      (overrideResult.override?.scope === 'sticky' && overrideResult.cleanedPrompt.length === 0);
    const effectivePrompt = hasEmptyStickyPrompt
      ? ''
      : overrideResult.cleanedPrompt || params.prompt;

    if (overrideResult.clearStickyOverride) {
      const base = classifyByRules(params.prompt, params.attachments, params.recentHistory);
      return {
        ...base,
        clearStickyOverride: true,
        cleanedPrompt: '',
        reason: 'User cleared manual provider override and restored automatic routing.'
      };
    }

    if (overrideResult.override) {
      const base = classifyByRules(effectivePrompt || params.prompt, params.attachments, params.recentHistory);
      return {
        ...base,
        source: 'override',
        confidence: 1,
        override: overrideResult.override,
        cleanedPrompt: effectivePrompt,
        reason: `Manual ${overrideResult.override.scope} override to ${overrideResult.override.provider}.`
      };
    }

    const ruleResult = classifyByRules(effectivePrompt, params.attachments, params.recentHistory);

    // If a sticky override is active, skip extra classifier LLM calls.
    if (params.stickyOverride) {
      return {
        ...ruleResult,
        cleanedPrompt: effectivePrompt,
        override: { provider: params.stickyOverride, scope: 'sticky' },
        source: 'override',
        reason: `Sticky manual override to ${params.stickyOverride} (task looks like ${ruleResult.category}).`
      };
    }

    // Only pay for an LLM classifier call when rules are genuinely ambiguous.
    if (
      this.enableLlmClassifier &&
      params.llmClassify &&
      ruleResult.confidence < this.minConfidenceThreshold
    ) {
      try {
        const llmPick = await params.llmClassify(effectivePrompt);
        if (llmPick) {
          return {
            category: llmPick.category,
            complexity: llmPick.complexity,
            needsFreshData: llmPick.needsFreshData || llmPick.category === 'current_news' || llmPick.category === 'research',
            isMultimodal: false,
            confidence: 0.78,
            source: 'llm_classifier',
            reason: llmPick.reason ?? `LLM tiebreaker selected "${llmPick.category}".`,
            cleanedPrompt: effectivePrompt
          };
        }
      } catch {
        // Fall through cleanly to rule-based result on any classifier error.
      }
    }

    return {
      ...ruleResult,
      cleanedPrompt: effectivePrompt
    };
  }
}

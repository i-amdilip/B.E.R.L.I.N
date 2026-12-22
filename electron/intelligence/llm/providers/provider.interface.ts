import type {
  NormalizedResponse,
  ProviderId,
  ProviderRequest
} from '../../shared/types.js';

export interface LLMProviderAdapter {
  readonly id: ProviderId;
  readonly displayName: string;
  readonly defaultModel: string;
  readonly fastModel: string;
  readonly supportsWebSearch: boolean;
  readonly supportsMultimodal: boolean;
  readonly supportsTools: boolean;

  isConfigured(): boolean;
  generate(request: ProviderRequest): Promise<NormalizedResponse>;
}

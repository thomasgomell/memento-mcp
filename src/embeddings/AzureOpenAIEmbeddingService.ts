import axios from 'axios';
import { EmbeddingService, type EmbeddingModelInfo } from './EmbeddingService.js';
import { logger } from '../utils/logger.js';

/**
 * Embeddings over Azure OpenAI / Azure AI Foundry.
 * Default: v1 API  POST {endpoint}/openai/v1/embeddings  { model: <deployment>, input }
 * Classic (if AZURE_OPENAI_API_VERSION is set):
 *          POST {endpoint}/openai/deployments/<deployment>/embeddings?api-version=<version>
 * Authentication: header "api-key".
 */
export interface AzureOpenAIEmbeddingConfig {
  endpoint: string;
  apiKey: string;
  deployment: string;
  dimensions?: number;
  apiVersion?: string;
}

interface EmbeddingResponse {
  data: Array<{ embedding: number[]; index: number }>;
}

export class AzureOpenAIEmbeddingService extends EmbeddingService {
  private url: string;
  private apiKey: string;
  private deployment: string;
  private dimensions: number;
  private classic: boolean;

  constructor(config: AzureOpenAIEmbeddingConfig) {
    super();
    if (!config.endpoint || !config.apiKey || !config.deployment) {
      throw new Error(
        'Azure embeddings need AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_API_KEY and AZURE_OPENAI_EMBEDDING_DEPLOYMENT'
      );
    }
    const base = config.endpoint.replace(/\/+$/, '').replace(/\/openai(\/v1)?$/, '');
    this.classic = !!config.apiVersion;
    this.url = this.classic
      ? `${base}/openai/deployments/${encodeURIComponent(config.deployment)}/embeddings?api-version=${encodeURIComponent(config.apiVersion as string)}`
      : `${base}/openai/v1/embeddings`;
    this.apiKey = config.apiKey;
    this.deployment = config.deployment;
    this.dimensions = config.dimensions || 3072;
  }

  private async embed(input: string | string[]): Promise<number[][]> {
    const body: Record<string, unknown> = { input };
    if (!this.classic) body.model = this.deployment;
    try {
      const res = await axios.post<EmbeddingResponse>(this.url, body, {
        headers: { 'api-key': this.apiKey, 'Content-Type': 'application/json' },
        timeout: 30000,
      });
      const vecs = (res.data?.data || []).sort((a, b) => a.index - b.index).map((d) => d.embedding);
      if (vecs.length === 0) throw new Error('Invalid response from Azure OpenAI - missing embeddings');
      for (const v of vecs) {
        if (v.length !== this.dimensions) {
          throw new Error(
            `Azure deployment ${this.deployment} returned ${v.length} dimensions, expected ${this.dimensions} (NEO4J_VECTOR_DIMENSIONS)`
          );
        }
        let m = 0;
        for (const x of v) m += x * x;
        m = Math.sqrt(m) || 1;
        for (let i = 0; i < v.length; i++) v[i] /= m;
      }
      return vecs;
    } catch (error: unknown) {
      const ax = error as { isAxiosError?: boolean; response?: { status?: number; data?: unknown }; message?: string };
      if (ax.isAxiosError) {
        logger.error('Azure OpenAI API error', { status: ax.response?.status, data: ax.response?.data });
        const s = ax.response?.status;
        if (s === 401) throw new Error('Azure OpenAI: authentication failed - check AZURE_OPENAI_API_KEY');
        if (s === 404) throw new Error(`Azure OpenAI: deployment "${this.deployment}" or endpoint not found`);
        if (s === 429) throw new Error('Azure OpenAI: rate limit / quota exceeded');
        throw new Error(`Azure OpenAI error (${s ?? 'unknown'}): ${JSON.stringify(ax.response?.data ?? ax.message).slice(0, 200)}`);
      }
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  override async generateEmbedding(text: string): Promise<number[]> {
    return (await this.embed(text))[0];
  }

  override async generateEmbeddings(texts: string[]): Promise<number[][]> {
    return this.embed(texts);
  }

  override getModelInfo(): EmbeddingModelInfo {
    return { name: this.deployment, dimensions: this.dimensions, version: this.classic ? 'azure-classic' : 'azure-v1' };
  }

  override getProviderInfo() {
    return { provider: 'azure', model: this.deployment, dimensions: this.dimensions };
  }
}
